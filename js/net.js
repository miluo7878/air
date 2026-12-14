// 网络层：在线发现（MQTT）→ WebRTC 预连接 → DataChannel 传输协议
// 思路：设备一出现就建立并保持 WebRTC 连接，点击发送时几乎零等待；
//       文件数据只走点对点 DataChannel，不经过任何服务器。

import { MqttClient } from './mqtt.js';
import { RoomCipher } from './crypto.js';

const BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://test.mosquitto.org:8081/mqtt',
];

// 同一 Wi-Fi 下用主机候选地址即可直连，无需 STUN/TURN；如需跨网络，可在这里加 STUN/TURN
const ICE_SERVERS = [];

const CHUNK = 64 * 1024;          // 每帧 64KB，兼容所有浏览器
const HIGH = 1024 * 1024;         // 发送缓冲高水位：超过就等排空，避免撑爆内存
const LOW = 256 * 1024;           // bufferedamountlow 触发阈值
const HB_MS = 4000;               // 在线心跳
const PEER_TTL = 15000;           // 心跳过期时间
const RETRY_MS = 2500;            // 建连重试间隔
const CONNECT_TIMEOUT = 6000;     // 等待通道打开的最长时间

function uid() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  return (Math.random().toString(36).slice(2, 10) + Date.now().toString(36)).slice(0, 16);
}

function kindOf(file) {
  if (file.type.startsWith('image/')) return 'image';
  if (file.type.startsWith('video/')) return 'video';
  return 'file';
}

// 一对设备之间的 WebRTC 连接（带缓冲重试与等待者队列）
class Conn {
  constructor(net, peerId) {
    this.net = net;
    this.peerId = peerId;
    this.pc = null;
    this.dc = null;
    this.pendingIce = [];
    this.waiters = [];
    this.startedAt = 0;
  }

  isOpen() {
    return !!this.dc && this.dc.readyState === 'open' && !!this.pc && this.pc.connectionState !== 'failed' && this.pc.connectionState !== 'closed';
  }

  makePc() {
    this.closePc();
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    this.pc = pc;
    this.startedAt = Date.now();
    pc.onicecandidate = (e) => {
      if (e.candidate) this.net.signal(this.peerId, { t: 'ice', c: e.candidate.toJSON() });
    };
    pc.onconnectionstatechange = () => this.net.emitPeers();
    pc.ondatachannel = (e) => this.bind(e.channel);
    return pc;
  }

  closePc() {
    if (this.pc) {
      try { this.pc.close(); } catch {}
    }
    this.pc = null;
    this.pendingIce = [];
  }

  close() {
    this.closePc();
    this.rejectWaiters();
  }

  // 发起方：创建 DataChannel 并发 offer
  async dial() {
    const pc = this.makePc();
    try {
      const dc = pc.createDataChannel('adw', { ordered: true });
      this.bind(dc);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (this.pc !== pc) return;
      this.net.signal(this.peerId, { t: 'offer', sdp: pc.localDescription.toJSON() });
    } catch (e) {
      this.net.hooks.onError?.(e);
    }
  }

  // 应答方：收到 offer，生成 answer
  async accept(sdp) {
    const pc = this.makePc();
    try {
      await pc.setRemoteDescription(sdp);
      if (this.pc !== pc) return;
      this.flushIce();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      if (this.pc !== pc) return;
      this.net.signal(this.peerId, { t: 'answer', sdp: pc.localDescription.toJSON() });
    } catch (e) {
      this.net.hooks.onError?.(e);
    }
  }

  // 发起方：收到 answer
  async answer(sdp) {
    const pc = this.pc;
    if (!pc) return;
    try {
      await pc.setRemoteDescription(sdp);
      if (this.pc !== pc) return;
      this.flushIce();
    } catch (e) {
      this.net.hooks.onError?.(e);
    }
  }

  addIce(c) {
    if (!this.pc || !this.pc.remoteDescription) {
      this.pendingIce.push(c);
      return;
    }
    this.pc.addIceCandidate(c).catch(() => {});
  }

  flushIce() {
    const list = this.pendingIce.splice(0);
    for (const c of list) this.pc?.addIceCandidate(c).catch(() => {});
  }

  bind(dc) {
    this.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW;
    dc.onopen = () => {
      if (this.dc !== dc) return;
      this.resolveWaiters();
      this.net.emitPeers();
    };
    dc.onclose = () => {
      if (this.dc !== dc) return;
      this.rejectWaiters();
      this.net.onChannelClosed(this.peerId);
    };
    dc.onmessage = (e) => {
      if (this.dc !== dc) return;
      this.net.onChannelMessage(this.peerId, e.data);
    };
  }

  waitOpen(ms) {
    if (this.isOpen()) return Promise.resolve(this.dc);
    return new Promise((resolve, reject) => {
      const w = { resolve, reject, timer: 0 };
      w.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        reject(new Error('连接超时，请确认两台设备在同一 Wi-Fi 下'));
      }, ms);
      this.waiters.push(w);
    });
  }

  resolveWaiters() {
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.resolve(this.dc);
    }
  }

  rejectWaiters() {
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new Error('连接已断开'));
    }
  }
}

export class Net {
  constructor({ name, secret, hooks = {} }) {
    this.me = { id: uid(), name };
    this.secret = secret;
    this.hooks = hooks;
    this.peers = new Map();          // id -> { id, name, lastSeen }
    this.conns = new Map();          // id -> Conn
    this.transfers = new Map();      // id -> transfer
    this.incomingByPeer = new Map(); // peerId -> 正在接收的 transfer
    this.sendQueues = new Map();     // peerId -> Promise（发送串行化）
    this.roomId = '';
    this.cipher = null;
    this.mqtt = null;
    this._pubChain = Promise.resolve();
    this._byePayload = null;
    this._timers = [];
  }

  async start() {
    this.cipher = await RoomCipher.create(this.secret);
    this.roomId = this.cipher.topicId;
    this.cipher.encrypt({ t: 'bye', from: this.me.id }).then((p) => { this._byePayload = p; }).catch(() => {});

    this.mqtt = new MqttClient(BROKERS, 'adw_' + this.me.id);
    this.mqtt.onstatus = (s) => {
      this.hooks.onStatus?.(s);
      if (s === 'online') this.onOnline();
    };
    this.mqtt.onmessage = (topic, payload) => this.onMqtt(topic, payload);
    this.mqtt.start();

    this._timers.push(setInterval(() => this.tick(), 1000));
    this._timers.push(setInterval(() => this.tickAcks(), 150));
    this._timers.push(setInterval(() => this.hb(false), HB_MS));

    // 离开页面时尽力广播下线
    window.addEventListener('pagehide', () => this.bye());
  }

  stop() {
    this.bye();
    for (const t of this._timers) clearInterval(t);
    this._timers = [];
    for (const c of this.conns.values()) c.close();
    this.mqtt?.stop();
  }

  /* ---------------- MQTT 收发 ---------------- */

  onOnline() {
    this.mqtt.subscribe(`adw/${this.roomId}/p`);
    this.mqtt.subscribe(`adw/${this.roomId}/s/${this.me.id}`);
    this.hb(true);
  }

  pub(topic, obj) {
    if (!this.mqtt?.online) return;
    this._pubChain = this._pubChain
      .then(async () => {
        if (!this.mqtt?.online) return;
        const payload = await this.cipher.encrypt(obj);
        this.mqtt.publish(topic, payload);
      })
      .catch(() => {});
  }

  signal(peerId, obj) {
    this.pub(`adw/${this.roomId}/s/${peerId}`, { ...obj, from: this.me.id });
  }

  hb(hello) {
    this.pub(`adw/${this.roomId}/p`, {
      t: hello ? 'hello' : 'hb',
      from: this.me.id,
      name: this.me.name,
    });
  }

  bye() {
    if (!this.mqtt?.online || !this._byePayload) return;
    this.mqtt.publish(`adw/${this.roomId}/p`, this._byePayload);
  }

  onMqtt(topic, payload) {
    this.cipher.decrypt(payload).then((msg) => {
      if (!msg || !msg.from || msg.from === this.me.id) return;
      if (topic.endsWith('/p')) this.onPresence(msg);
      else if (topic === `adw/${this.roomId}/s/${this.me.id}`) this.onSignal(msg);
    });
  }

  onPresence(msg) {
    const id = msg.from;
    if (msg.t === 'bye') {
      if (this.peers.has(id)) this.dropPeer(id);
      return;
    }
    let p = this.peers.get(id);
    const known = !!p;
    if (!p) {
      p = { id, name: msg.name || '未知设备', lastSeen: 0 };
      this.peers.set(id, p);
    }
    p.lastSeen = Date.now();
    const renamed = msg.name && msg.name !== p.name;
    if (renamed) p.name = msg.name;

    if (!known) {
      // 新设备：id 小的一方立即主动建连；否则回一个心跳，让对方尽快发现我
      if (this.isInitiator(id)) this.dial(id);
      this.hb(false);
      this.emitPeers();
    } else if (renamed || msg.t === 'hello') {
      if (msg.t === 'hello') this.hb(false);
      this.emitPeers();
    }
  }

  onSignal(msg) {
    const from = msg.from;
    if (!this.peers.has(from)) return; // 还没发现对方，等心跳到了会重试
    switch (msg.t) {
      case 'offer': this.onOffer(from, msg.sdp); break;
      case 'answer': this.conns.get(from)?.answer(msg.sdp); break;
      case 'ice': this.conns.get(from)?.addIce(msg.c); break;
      case 'wake': if (this.isInitiator(from)) this.dial(from); break;
      default: break;
    }
  }

  async onOffer(peerId, sdp) {
    const c = this.conns.get(peerId);
    if (c?.isOpen()) return;
    // 我是发起方且已有进行中的连接，忽略对端（可能是过期的）offer
    if (this.isInitiator(peerId) && c?.pc) return;
    await this.conn(peerId).accept(sdp);
  }

  /* ---------------- 连接管理 ---------------- */

  isInitiator(peerId) {
    return this.me.id < peerId;
  }

  conn(peerId) {
    let c = this.conns.get(peerId);
    if (!c) {
      c = new Conn(this, peerId);
      this.conns.set(peerId, c);
    }
    return c;
  }

  dial(peerId) {
    this.conn(peerId).dial();
  }

  dropPeer(peerId) {
    const c = this.conns.get(peerId);
    if (c) {
      c.close();
      this.conns.delete(peerId);
    }
    this.peers.delete(peerId);
    this.failTransfers(peerId);
    this.emitPeers();
  }

  failTransfers(peerId) {
    this.incomingByPeer.delete(peerId);
    for (const tr of this.transfers.values()) {
      if (tr.peerId !== peerId) continue;
      if (tr.status === 'waiting' || tr.status === 'sending' || tr.status === 'receiving') {
        tr.status = 'failed';
        tr.error = '对方已离线或连接中断';
        this.emitTransfer(tr);
      }
    }
  }

  onChannelClosed(peerId) {
    this.failTransfers(peerId);
    this.emitPeers();
  }

  tick() {
    const now = Date.now();
    for (const [id, p] of this.peers) {
      if (now - p.lastSeen > PEER_TTL) {
        this.dropPeer(id);
        continue;
      }
      if (!this.isInitiator(id)) continue;
      const c = this.conns.get(id);
      if (c?.isOpen()) continue;
      if (!c || !c.pc) this.dial(id);
      else if (now - c.startedAt > RETRY_MS * 2) this.dial(id);
    }
  }

  emitPeers() {
    this.hooks.onPeers?.();
  }

  emitTransfer(tr) {
    this.hooks.onTransfer?.(tr);
  }

  touch(tr) {
    const now = performance.now();
    if (now - (tr._emitAt || 0) > 80) {
      tr._emitAt = now;
      this.emitTransfer(tr);
    }
  }

  // 拿到一条已打开的通道；没连上就立即催一下对方
  async ensureChannel(peerId) {
    if (!this.peers.has(peerId)) throw new Error('设备已离线');
    const c = this.conn(peerId);
    if (c.isOpen()) return c.dc;
    const waiting = c.waitOpen(CONNECT_TIMEOUT);
    if (this.isInitiator(peerId)) {
      if (!c.pc || Date.now() - c.startedAt > 1500) c.dial();
    } else {
      this.signal(peerId, { t: 'wake' });
    }
    return waiting;
  }

  /* ---------------- 发送 ---------------- */

  async send(peerId, { text = '', files = [] } = {}) {
    const peer = this.peers.get(peerId);
    if (!peer) throw new Error('设备已离线');
    const dc = await this.ensureChannel(peerId);

    const items = files.map((file) => ({
      id: uid(),
      name: file.name || '未命名文件',
      size: file.size,
      mime: file.type || 'application/octet-stream',
      kind: kindOf(file),
      file,
    }));
    const total = items.reduce((s, it) => s + it.size, 0);
    const tr = {
      id: uid(),
      dir: 'out',
      peerId,
      peerName: peer.name,
      items,
      text: text || null,
      hasText: !!text,
      total,
      bytes: 0,
      status: 'waiting',
      createdAt: Date.now(),
    };
    this.transfers.set(tr.id, tr);
    this.emitTransfer(tr);

    dc.send(JSON.stringify({
      t: 'req',
      id: tr.id,
      from: { id: this.me.id, name: this.me.name },
      text: !!text,
      items: items.map(({ id, name, size, mime, kind }) => ({ id, name, size, mime, kind })),
    }));
    return tr;
  }

  pump(tr) {
    const prev = this.sendQueues.get(tr.peerId) || Promise.resolve();
    const run = prev.then(() => this.pumpNow(tr));
    this.sendQueues.set(tr.peerId, run.catch(() => {}));
    return run;
  }

  async pumpNow(tr) {
    const dc = this.conns.get(tr.peerId)?.dc;
    if (!dc || dc.readyState !== 'open') {
      tr.status = 'failed';
      tr.error = '连接已断开';
      this.emitTransfer(tr);
      return;
    }
    try {
      if (tr.text) dc.send(JSON.stringify({ t: 'text', id: tr.id, text: tr.text }));
      for (const it of tr.items) {
        dc.send(JSON.stringify({ t: 'start', id: tr.id, item: it.id }));
        const file = it.file;
        let off = 0;
        while (off < file.size) {
          await this.drain(dc);
          if (dc.readyState !== 'open') throw new Error('连接已断开');
          const end = Math.min(off + CHUNK, file.size);
          const buf = await file.slice(off, end).arrayBuffer();
          dc.send(buf);
          off = end;
          it.sent = off;
        }
      }
      dc.send(JSON.stringify({ t: 'done', id: tr.id }));
      tr.pumped = true;
    } catch (e) {
      tr.status = 'failed';
      tr.error = e?.message || '发送失败';
      this.emitTransfer(tr);
    }
  }

  // 等发送缓冲降到低水位，保证内存占用小且吞吐高
  drain(dc) {
    if (dc.bufferedAmount <= HIGH) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        dc.removeEventListener('bufferedamountlow', onLow);
        clearInterval(poll);
        resolve();
      };
      const onLow = () => finish();
      dc.addEventListener('bufferedamountlow', onLow);
      const poll = setInterval(() => {
        if (dc.readyState !== 'open' || dc.bufferedAmount <= HIGH) finish();
      }, 30);
    });
  }

  /* ---------------- 接收与协议处理 ---------------- */

  respond(tr, ok) {
    const dc = this.conns.get(tr.peerId)?.dc;
    if (!dc || dc.readyState !== 'open') {
      tr.status = 'failed';
      tr.error = '连接已断开';
      this.emitTransfer(tr);
      return;
    }
    if (ok) {
      tr.status = 'receiving';
      tr.startedAt = Date.now();
      this.incomingByPeer.set(tr.peerId, tr);
      dc.send(JSON.stringify({ t: 'accept', id: tr.id }));
    } else {
      tr.status = 'rejected';
      dc.send(JSON.stringify({ t: 'reject', id: tr.id }));
    }
    this.emitTransfer(tr);
  }

  onChannelMessage(peerId, data) {
    if (typeof data === 'string') {
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      this.onMsg(peerId, msg);
    } else {
      this.onBinary(peerId, data);
    }
  }

  onMsg(peerId, msg) {
    switch (msg.t) {
      case 'req': {
        if (!msg.id || this.transfers.has(msg.id)) return;
        const items = (msg.items || []).map((it) => ({
          id: it.id,
          name: it.name,
          size: it.size,
          mime: it.mime,
          kind: it.kind || 'file',
          got: 0,
          parts: [],
          blob: null,
          url: null,
        }));
        const tr = {
          id: msg.id,
          dir: 'in',
          peerId,
          peerName: msg.from?.name || this.peers.get(peerId)?.name || '未知设备',
          items,
          text: null,
          hasText: !!msg.text,
          total: items.reduce((s, it) => s + it.size, 0),
          bytes: 0,
          status: 'pending',
          createdAt: Date.now(),
          _cur: null,
        };
        this.transfers.set(tr.id, tr);
        this.hooks.onRequest?.(tr);
        break;
      }
      case 'accept': {
        const tr = this.transfers.get(msg.id);
        if (!tr || tr.dir !== 'out' || tr.status !== 'waiting') return;
        tr.status = 'sending';
        tr.startedAt = Date.now();
        this.emitTransfer(tr);
        this.pump(tr);
        break;
      }
      case 'reject': {
        const tr = this.transfers.get(msg.id);
        if (!tr || tr.dir !== 'out' || tr.status !== 'waiting') return;
        tr.status = 'rejected';
        tr.finishedAt = Date.now();
        this.emitTransfer(tr);
        break;
      }
      case 'text': {
        const tr = this.transfers.get(msg.id);
        if (!tr || tr.dir !== 'in') return;
        tr.text = msg.text;
        this.emitTransfer(tr);
        break;
      }
      case 'start': {
        const tr = this.transfers.get(msg.id);
        if (!tr || tr.dir !== 'in' || tr.status !== 'receiving') return;
        const it = tr.items.find((x) => x.id === msg.item);
        if (!it) return;
        tr._cur = it;
        it.parts = [];
        it.got = 0;
        this.incomingByPeer.set(peerId, tr);
        if (it.size === 0) {
          this.finishItem(it);
          tr._cur = null;
        }
        break;
      }
      case 'done': {
        const tr = this.transfers.get(msg.id);
        if (!tr || tr.dir !== 'in' || tr.status !== 'receiving') return;
        tr._cur = null;
        tr.status = 'done';
        tr.finishedAt = Date.now();
        tr.bytes = tr.total;
        if (this.incomingByPeer.get(peerId) === tr) this.incomingByPeer.delete(peerId);
        this.emitTransfer(tr);
        this.conns.get(peerId)?.dc?.send(JSON.stringify({ t: 'received', id: tr.id }));
        break;
      }
      case 'ack': {
        const tr = this.transfers.get(msg.id);
        if (!tr || tr.dir !== 'out' || tr.status !== 'sending') return;
        tr.bytes = Math.max(tr.bytes, Math.min(tr.total, msg.bytes || 0));
        this.touch(tr);
        break;
      }
      case 'received': {
        const tr = this.transfers.get(msg.id);
        if (!tr || tr.dir !== 'out') return;
        tr.status = 'done';
        tr.bytes = tr.total;
        tr.finishedAt = Date.now();
        this.emitTransfer(tr);
        break;
      }
      default:
        break;
    }
  }

  onBinary(peerId, buf) {
    const tr = this.incomingByPeer.get(peerId);
    if (!tr || tr.status !== 'receiving') return;
    const it = tr._cur;
    if (!it) return;
    it.parts.push(buf);
    it.got += buf.byteLength;
    tr.bytes = Math.min(tr.total, tr.bytes + buf.byteLength);
    if (it.got >= it.size) {
      this.finishItem(it);
      tr._cur = null;
    }
    this.touch(tr);
  }

  finishItem(it) {
    it.blob = new Blob(it.parts, { type: it.mime || '' });
    it.url = URL.createObjectURL(it.blob);
    it.parts = [];
  }

  tickAcks() {
    for (const tr of this.transfers.values()) {
      if (tr.dir !== 'in' || tr.status !== 'receiving') continue;
      if (tr.bytes === tr._acked) continue;
      tr._acked = tr.bytes;
      const dc = this.conns.get(tr.peerId)?.dc;
      if (dc?.readyState === 'open') {
        try { dc.send(JSON.stringify({ t: 'ack', id: tr.id, bytes: tr.bytes })); } catch {}
      }
      this.emitTransfer(tr);
    }
  }
}
