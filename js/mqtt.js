// 极简 MQTT 3.1.1 over WebSocket 客户端（仅用到 QoS 0 发布/订阅、心跳、自动重连）
// 不依赖第三方库，浏览器直接可用。

const ENC = new TextEncoder();
const DEC = new TextDecoder();

function utf8(str) {
  return ENC.encode(str);
}

function join(...parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function encodeVarint(n) {
  const bytes = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 128;
    bytes.push(b);
  } while (n > 0);
  return new Uint8Array(bytes);
}

function readVarint(buf, pos) {
  let mult = 1;
  let val = 0;
  let i = pos;
  while (true) {
    if (i >= buf.length) return null; // 数据还没收全
    const b = buf[i++];
    val += (b & 127) * mult;
    if ((b & 128) === 0) break;
    mult *= 128;
    if (mult > 268435456) throw new Error('MQTT 报文长度非法');
  }
  return { val, next: i };
}

function packet(firstByte, body) {
  const head = encodeVarint(body.length);
  const out = new Uint8Array(1 + head.length + body.length);
  out[0] = firstByte;
  out.set(head, 1);
  out.set(body, 1 + head.length);
  return out;
}

function mqttStr(str) {
  const b = utf8(str);
  const out = new Uint8Array(2 + b.length);
  out[0] = (b.length >> 8) & 255;
  out[1] = b.length & 255;
  out.set(b, 2);
  return out;
}

export class MqttClient {
  constructor(urls, clientId) {
    this.urls = urls.slice();
    this.clientId = clientId;
    this.urlIndex = 0;
    this.retryCount = 0;
    this.topics = new Set();
    this.online = false;
    this.ws = null;
    this.rx = new Uint8Array(0);
    this.packetId = 1;
    this.running = false;
    this.onmessage = null; // (topic, payloadString) => void
    this.onstatus = null;  // (state: 'connecting' | 'online' | 'offline') => void
  }

  start() {
    this.running = true;
    this._open();
  }

  stop() {
    this.running = false;
    clearTimeout(this.retryTimer);
    clearTimeout(this.connectTimer);
    clearInterval(this.pingTimer);
    try { this.ws?.close(); } catch {}
    this.ws = null;
    this.online = false;
  }

  subscribe(topic) {
    this.topics.add(topic);
    if (this.online) this._sendSubscribe(topic);
  }

  publish(topic, payload) {
    if (!this.online || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      const body = join(mqttStr(topic), utf8(payload));
      this.ws.send(packet(0x30, body)); // PUBLISH, QoS 0
      return true;
    } catch {
      return false;
    }
  }

  _setStatus(s) {
    if (this._status === s) return;
    this._status = s;
    this.onstatus?.(s);
  }

  _open() {
    if (!this.running) return;
    this._setStatus('connecting');
    const url = this.urls[this.urlIndex % this.urls.length];
    let ws;
    try {
      ws = new WebSocket(url, 'mqtt');
    } catch {
      this._scheduleRetry();
      return;
    }
    this.ws = ws;
    ws.binaryType = 'arraybuffer';
    this.rx = new Uint8Array(0);

    // 连上 WebSocket 但很久没收到 CONNACK，视为该服务器不可用，换下一个
    clearTimeout(this.connectTimer);
    this.connectTimer = setTimeout(() => {
      if (!this.online) {
        try { ws.close(); } catch {}
      }
    }, 7000);

    ws.onopen = () => {
      try {
        ws.send(this._connectPacket());
      } catch {}
    };
    ws.onmessage = (ev) => {
      try {
        this._append(new Uint8Array(ev.data));
        this._parse();
      } catch (e) {
        console.warn('[mqtt] parse error', e);
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this._cleanup();
      this.urlIndex++; // 下次换一个服务器试
      this._scheduleRetry();
    };
    ws.onerror = () => {};
  }

  _cleanup() {
    clearTimeout(this.connectTimer);
    clearInterval(this.pingTimer);
    this.online = false;
    this.ws = null;
  }

  _scheduleRetry() {
    this._setStatus('offline');
    if (!this.running) return;
    const delay = Math.min(1000 + this.retryCount * 1000, 4000);
    this.retryCount = Math.min(this.retryCount + 1, 10);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this._open(), delay);
  }

  _connectPacket() {
    const varHeader = join(
      mqttStr('MQTT'),              // 协议名
      new Uint8Array([4, 0x02, 0, 30]) // 协议级别 4；clean session；keepalive 30s
    );
    const payload = mqttStr(this.clientId);
    return packet(0x10, join(varHeader, payload));
  }

  _sendSubscribe(topic) {
    const id = this.packetId;
    this.packetId = (this.packetId % 65535) + 1;
    const body = join(new Uint8Array([(id >> 8) & 255, id & 255]), mqttStr(topic), new Uint8Array([0]));
    try { this.ws?.send(packet(0x82, body)); } catch {}
  }

  _append(chunk) {
    const next = new Uint8Array(this.rx.length + chunk.length);
    next.set(this.rx);
    next.set(chunk, this.rx.length);
    this.rx = next;
  }

  _parse() {
    while (this.rx.length >= 2) {
      const v = readVarint(this.rx, 1);
      if (!v) return;
      const total = v.next + v.val;
      if (this.rx.length < total) return;
      const type = this.rx[0] & 0xf0;
      const body = this.rx.slice(v.next, total);
      this.rx = this.rx.slice(total);
      this._handle(type, body);
    }
  }

  _handle(type, body) {
    if (type === 0x20) {
      // CONNACK
      if (body[1] !== 0) {
        try { this.ws?.close(); } catch {}
        return;
      }
      this.online = true;
      this.retryCount = 0;
      this._setStatus('online');
      for (const t of this.topics) this._sendSubscribe(t);
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        try { this.ws?.send(new Uint8Array([0xc0, 0x00])); } catch {}
      }, 15000);
    } else if (type === 0x30) {
      // PUBLISH（只接受 QoS 0）
      const tlen = (body[0] << 8) | body[1];
      const topic = DEC.decode(body.subarray(2, 2 + tlen));
      const payload = DEC.decode(body.subarray(2 + tlen));
      this.onmessage?.(topic, payload);
    }
    // SUBACK / PINGRESP 无需处理
  }
}
