// 界面层：设备列表 / 发送面板 / 接收确认 / 传输进度与结果

import { Net } from './net.js';

const $ = (s) => document.querySelector(s);

function h(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}

/* ---------------- 格式化 ---------------- */

function fmtBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return Math.round(n) + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < units.length - 1);
  return n.toFixed(n < 10 ? 2 : 1) + ' ' + units[i];
}
const fmtSpeed = (n) => fmtBytes(n) + '/s';

function kindOf(file) {
  if (file.type.startsWith('image/')) return 'image';
  if (file.type.startsWith('video/')) return 'video';
  return 'file';
}
const iconFor = (kind) => (kind === 'image' ? '🖼' : kind === 'video' ? '🎬' : '📄');
const isPhoneName = (name) => /iPhone|iPad|Android|手机/i.test(name);

function defaultName() {
  const ua = navigator.userAgent;
  const os = /iPhone/.test(ua) ? 'iPhone'
    : /iPad/.test(ua) ? 'iPad'
    : /Android/.test(ua) ? 'Android'
    : /Mac OS X/.test(ua) ? 'Mac'
    : /Windows/.test(ua) ? 'Windows'
    : /Linux/.test(ua) ? 'Linux' : '设备';
  const br = /Edg\//.test(ua) ? 'Edge'
    : /OPR\//.test(ua) ? 'Opera'
    : /Chrome\//.test(ua) ? 'Chrome'
    : /Firefox\//.test(ua) ? 'Firefox'
    : /Safari\//.test(ua) ? 'Safari' : '浏览器';
  return `${os}·${br}`;
}

// 同一网址即同一个房间，打开就能互相发现，无需任何配置
const getSecret = () => 'site::' + location.origin + location.pathname;

/* ---------------- 状态 & 网络 ---------------- */

const state = {
  selectedPeerId: null,
  queue: [],          // { key, file, kind }
  sending: false,
  sendingLabel: '发送中…',
};

const cards = new Map();   // transferId -> card
const pendingReqs = [];    // 待确认的接收请求
let modalTr = null;

const net = new Net({
  name: defaultName(),
  secret: getSecret(),
  hooks: {
    onStatus: renderStatus,
    onPeers: renderPeers,
    onRequest: onIncomingRequest,
    onTransfer: onTransferUpdate,
  },
});

/* ---------------- 状态栏 ---------------- */

function renderStatus(s) {
  const pill = $('#netStatus');
  const text = $('#netStatusText');
  if (s === 'online') {
    pill.dataset.tone = 'ok';
    text.textContent = '在线 · 可被发现';
  } else if (s === 'connecting') {
    pill.dataset.tone = 'wait';
    text.textContent = '连接中…';
  } else {
    pill.dataset.tone = 'bad';
    text.textContent = '离线，重连中…';
  }
}

/* ---------------- 附近设备 ---------------- */

function renderPeers() {
  const list = [...net.peers.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  const nameCount = {};
  for (const p of list) nameCount[p.name] = (nameCount[p.name] || 0) + 1;

  // 附近只有一台设备时自动选中，少点一步
  if (state.selectedPeerId && !net.peers.has(state.selectedPeerId)) {
    state.selectedPeerId = null;
  }
  if (!state.selectedPeerId && list.length === 1) {
    state.selectedPeerId = list[0].id;
  }

  const box = $('#peersList');
  box.innerHTML = '';
  for (const p of list) {
    const conn = net.conns.get(p.id);
    const open = !!conn?.isOpen();
    const connecting = !!conn?.pc && !open;

    const card = h('button', 'peer');
    card.dataset.id = p.id;
    if (state.selectedPeerId === p.id) card.classList.add('selected');
    card.append(h('span', 'peer-avatar', isPhoneName(p.name) ? '📱' : '💻'));

    const info = h('div', 'peer-info');
    const displayName = p.name + (nameCount[p.name] > 1 ? ` (${p.id.slice(0, 4)})` : '');
    info.append(h('div', 'peer-name', displayName));
    const st = h('span', 'peer-state');
    st.dataset.tone = open ? 'ok' : 'wait';
    st.append(h('i'), h('span', null, open ? '已就绪 · 可即时传输' : connecting ? '连接中…' : '在线'));
    info.append(st);

    card.append(info, h('span', 'peer-check', '✓'));
    card.onclick = () => selectPeer(p.id);
    box.append(card);
  }

  $('#peersCount').textContent = String(list.length);
  $('#peersEmpty').classList.toggle('hidden', list.length > 0);
  refreshTarget();
}

function selectPeer(id) {
  state.selectedPeerId = state.selectedPeerId === id ? null : id;
  renderPeers();
}

function refreshTarget() {
  const p = state.selectedPeerId ? net.peers.get(state.selectedPeerId) : null;
  $('#targetName').textContent = p ? p.name : '未选择设备';
  updateSendUI();
}

/* ---------------- 发送面板 ---------------- */

function updateSendUI() {
  const hasContent = !!$('#textInput').value.trim() || state.queue.length > 0;
  const btn = $('#sendBtn');
  btn.disabled = !state.selectedPeerId || !hasContent || state.sending;
  btn.textContent = state.sending ? state.sendingLabel : '发送';
}

function renderQueue() {
  const box = $('#queue');
  box.innerHTML = '';
  for (const q of state.queue) {
    const row = h('div', 'q-item');
    row.append(h('span', 'q-ico', iconFor(q.kind)));
    row.append(h('span', 'q-name', q.file.name || '未命名文件'));
    row.append(h('span', 'q-size', fmtBytes(q.file.size)));
    const rm = h('button', 'q-remove', '×');
    rm.title = '移除';
    rm.onclick = () => {
      state.queue = state.queue.filter((x) => x !== q);
      renderQueue();
    };
    row.append(rm);
    box.append(row);
  }
  updateSendUI();
}

function addFiles(files) {
  let added = 0;
  for (const f of files) {
    state.queue.push({ key: Math.random().toString(36).slice(2, 9), file: f, kind: kindOf(f) });
    added++;
  }
  if (added) renderQueue();
}

async function doSend() {
  if (!state.selectedPeerId || state.sending) return;
  const peerId = state.selectedPeerId;
  const peerName = net.peers.get(peerId)?.name || '对方';
  const text = $('#textInput').value.trim();
  const files = state.queue.map((q) => q.file);
  if (!text && !files.length) return;

  state.sending = true;
  state.sendingLabel = net.conns.get(peerId)?.isOpen() ? '发送中…' : '正在连接…';
  updateSendUI();
  const labelTimer = setTimeout(() => {
    if (state.sending && state.sendingLabel === '正在连接…') {
      state.sendingLabel = '发送中…';
      updateSendUI();
    }
  }, 500);

  try {
    await net.send(peerId, { text, files });
    state.queue = [];
    $('#textInput').value = '';
    renderQueue();
    toast(`已向 ${peerName} 发起传输，等待对方接收`);
  } catch (e) {
    toast(e?.message || '发送失败');
  } finally {
    clearTimeout(labelTimer);
    state.sending = false;
    updateSendUI();
  }
}

/* ---------------- 接收确认 ---------------- */

function onIncomingRequest(tr) {
  pendingReqs.push(tr);
  if (!modalTr) showNextRequest();
}

function showNextRequest() {
  const tr = pendingReqs.shift();
  if (!tr || tr.status !== 'pending') {
    if (tr) return showNextRequest();
    modalTr = null;
    $('#requestModal').classList.add('hidden');
    return;
  }
  modalTr = tr;
  $('#reqFrom').textContent = tr.peerName;
  const ul = $('#reqItems');
  ul.innerHTML = '';
  if (tr.hasText) ul.append(reqRow('💬', '文字消息', '接收后可查看'));
  for (const it of tr.items) ul.append(reqRow(iconFor(it.kind), it.name, fmtBytes(it.size)));
  $('#requestModal').classList.remove('hidden');
}

function reqRow(icon, name, sub) {
  const li = h('li');
  li.append(h('span', 'ri', icon), h('b', null, name), h('small', null, sub));
  return li;
}

function answerRequest(ok) {
  const tr = modalTr;
  if (!tr) return;
  net.respond(tr, ok);
  showNextRequest();
}

/* ---------------- 传输卡片 ---------------- */

function summaryOf(tr) {
  const n = { text: 0, image: 0, video: 0, file: 0 };
  if (tr.text || tr.hasText) n.text = 1;
  for (const it of tr.items) n[it.kind] = (n[it.kind] || 0) + 1;
  const parts = [];
  if (n.text) parts.push('文字');
  if (n.image) parts.push(n.image + ' 张照片');
  if (n.video) parts.push(n.video + ' 个视频');
  if (n.file) parts.push(n.file + ' 个文件');
  return parts.join(' · ') || '内容';
}

function createCard(tr) {
  const el = h('div', 'card transfer');
  el.dataset.dir = tr.dir;
  el.innerHTML = `
    <div class="t-head">
      <div class="t-ico ${tr.dir}">${tr.dir === 'out' ? '↑' : '↓'}</div>
      <div class="t-titles">
        <div class="t-title"></div>
        <div class="t-sub"></div>
      </div>
      <div class="t-status"></div>
    </div>
    <div class="t-bar"><i></i></div>
    <div class="t-meta"></div>
    <div class="t-items"></div>`;
  return {
    el,
    title: el.querySelector('.t-title'),
    sub: el.querySelector('.t-sub'),
    status: el.querySelector('.t-status'),
    barWrap: el.querySelector('.t-bar'),
    bar: el.querySelector('.t-bar i'),
    meta: el.querySelector('.t-meta'),
    items: el.querySelector('.t-items'),
    renderedItems: false,
    sample: null,
    speed: 0,
  };
}

function onTransferUpdate(tr) {
  if (tr.dir === 'in' && tr.status === 'pending') return; // 还没确认的请求由弹窗处理
  let card = cards.get(tr.id);
  if (!card) {
    card = createCard(tr);
    cards.set(tr.id, card);
    $('#transfers').prepend(card.el);
    $('#transfersEmpty').classList.add('hidden');
  }
  updateCard(card, tr);
}

function updateCard(card, tr) {
  const active = tr.status === 'sending' || tr.status === 'receiving';
  let pct = 0;
  if (tr.total > 0) pct = Math.max(0, Math.min(100, (tr.bytes / tr.total) * 100));
  else pct = tr.status === 'done' ? 100 : active ? 35 : 0;

  let statusText = '';
  let tone = 'go';
  switch (tr.status) {
    case 'waiting': statusText = '等待接收…'; tone = 'wait'; break;
    case 'sending': statusText = `传输中 ${Math.floor(pct)}%`; tone = 'go'; break;
    case 'receiving': statusText = `接收中 ${Math.floor(pct)}%`; tone = 'go'; break;
    case 'done': statusText = tr.dir === 'in' ? '已接收' : '已送达'; tone = 'ok'; break;
    case 'rejected': statusText = tr.dir === 'in' ? '已拒绝' : '对方已拒绝'; tone = 'bad'; break;
    default: statusText = '失败'; tone = 'bad';
  }

  card.title.textContent = (tr.dir === 'out' ? '发送给 ' : '来自 ') + tr.peerName;
  card.sub.textContent = summaryOf(tr);
  card.status.textContent = statusText;
  card.status.dataset.tone = tone;
  card.bar.style.width = pct.toFixed(1) + '%';
  card.barWrap.dataset.tone = tone;

  // 速度采样（平滑一下，避免数字乱跳）
  const now = performance.now();
  if (active) {
    if (!card.sample) card.sample = { t: now, bytes: tr.bytes };
    const dt = (now - card.sample.t) / 1000;
    if (dt >= 0.35) {
      const inst = Math.max(0, (tr.bytes - card.sample.bytes) / dt);
      card.speed = card.speed ? card.speed * 0.55 + inst * 0.45 : inst;
      card.sample = { t: now, bytes: tr.bytes };
    }
  }

  let meta = '';
  if (tr.status === 'done') {
    const dur = ((tr.finishedAt || Date.now()) - (tr.startedAt || tr.createdAt)) / 1000;
    if (tr.total > 0) {
      const avg = dur > 0.05 ? tr.total / dur : 0;
      meta = `${fmtBytes(tr.total)} · 用时 ${dur.toFixed(1)}s` + (avg ? ` · 平均 ${fmtSpeed(avg)}` : '');
    } else {
      meta = `用时 ${dur.toFixed(2)}s`;
    }
  } else if (active && tr.total > 0) {
    const eta = card.speed > 0 ? (tr.total - tr.bytes) / card.speed : 0;
    meta = `${fmtBytes(tr.bytes)} / ${fmtBytes(tr.total)}`;
    if (card.speed > 0) meta += ` · ${fmtSpeed(card.speed)}`;
    if (eta > 0.05) meta += ` · 剩余 ${eta < 10 ? eta.toFixed(1) : Math.round(eta)}s`;
  } else if (active) {
    meta = '正在发送…';
  } else if (tr.status === 'waiting') {
    meta = (tr.total > 0 ? fmtBytes(tr.total) + ' · ' : '') + '等待对方点击“接收”';
  } else if (tr.status === 'failed') {
    meta = tr.error || '连接中断或对方已离线';
  } else if (tr.status === 'rejected') {
    meta = tr.dir === 'out' ? '对方拒绝了本次传输' : '已拒绝';
  }
  card.meta.textContent = meta;

  if (tr.status === 'done' && !card.renderedItems) {
    card.renderedItems = true;
    renderItems(card.items, tr);
  }
}

function renderItems(container, tr) {
  container.innerHTML = '';

  if (tr.text) {
    const bubble = h('div', 'bubble');
    bubble.append(h('div', 'bubble-text', tr.text));
    const copy = h('button', 'mini', '复制');
    copy.onclick = () => {
      const p = navigator.clipboard?.writeText(tr.text);
      if (p) p.then(() => toast('已复制文字'), () => toast('复制失败'));
    };
    bubble.append(copy);
    container.append(bubble);
  }

  const thumbs = [];
  for (const it of tr.items) {
    const url = it.url || (it.file ? (it.url = URL.createObjectURL(it.file)) : '');
    if (it.kind === 'image' && url) {
      const wrap = h('div', 'thumb-wrap');
      const a = h('a', 'thumb');
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener';
      a.title = it.name;
      const img = h('img');
      img.src = url;
      img.alt = it.name;
      a.append(img);
      const dl = h('a', 'thumb-dl', '下载');
      dl.href = url;
      dl.download = it.name;
      wrap.append(a, dl);
      thumbs.push(wrap);
      continue;
    }

    if (it.kind === 'video' && url) {
      const v = h('video', 'vid');
      v.src = url;
      v.controls = true;
      v.preload = 'metadata';
      v.playsInline = true;
      container.append(v);
    }

    const row = h('div', 'filerow');
    row.append(h('span', 'fi', iconFor(it.kind)));
    const info = h('div', 'finfo');
    info.append(h('b', null, it.name), h('small', null, fmtBytes(it.size)));
    const dl = h('a', 'dl', url ? '下载' : '不可用');
    if (url) {
      dl.href = url;
      dl.download = it.name;
    }
    row.append(info, dl);
    container.append(row);
  }

  if (thumbs.length) {
    const grid = h('div', 'thumbs');
    grid.append(...thumbs);
    container.prepend(grid);
  }
}

/* ---------------- 提示 ---------------- */

function toast(msg, ms = 2600) {
  const el = h('div', 'toast', msg);
  $('#toasts').append(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 320);
  }, ms);
}

/* ---------------- 事件绑定 ---------------- */

function bindEvents() {
  $('#textInput').addEventListener('input', updateSendUI);
  $('#sendBtn').addEventListener('click', doSend);
  $('#acceptBtn').addEventListener('click', () => answerRequest(true));
  $('#rejectBtn').addEventListener('click', () => answerRequest(false));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modalTr) answerRequest(false);
  });

  // 选择文件
  const filePick = $('#filePick');
  const accepts = { image: 'image/*', video: 'video/*', file: '' };
  for (const btn of document.querySelectorAll('.pick')) {
    btn.addEventListener('click', () => {
      filePick.accept = accepts[btn.dataset.kind] ?? '';
      filePick.value = '';
      filePick.click();
    });
  }
  filePick.addEventListener('change', () => {
    if (filePick.files?.length) addFiles(filePick.files);
    filePick.value = '';
  });

  // 拖拽添加
  const overlay = $('#dropOverlay');
  let dragDepth = 0;
  const hasFiles = (e) => !!e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth++;
    overlay.classList.remove('hidden');
  });
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
  });
  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) overlay.classList.add('hidden');
  });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    overlay.classList.add('hidden');
    if (e.dataTransfer.files?.length) addFiles(e.dataTransfer.files);
  });

  // 粘贴图片/文件
  window.addEventListener('paste', (e) => {
    const files = e.clipboardData?.files;
    if (files?.length) {
      e.preventDefault();
      addFiles(files);
      toast('已添加粘贴的文件');
    }
  });
}

/* ---------------- 启动 ---------------- */

function boot() {
  $('#meName').textContent = net.me.name;
  $('#meAvatar').textContent = isPhoneName(net.me.name) ? '📱' : '💻';
  renderStatus('connecting');
  renderQueue();
  renderPeers();
  bindEvents();

  net.start().then(() => {
    if (!net.mqtt?.online) renderStatus('connecting');
  }).catch((e) => {
    $('#netStatus').dataset.tone = 'bad';
    $('#netStatusText').textContent = '无法启动';
    toast(e?.message || '初始化失败，请通过 HTTPS 或 localhost 打开', 5000);
  });
}

boot();
