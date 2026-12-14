// 房间密钥：同一个房间码推导出相同的 AES-GCM 密钥和主题 ID。
// 信令与在线广播都经过加密，公共 MQTT 服务器只能看到密文。

const ENC = new TextEncoder();
const DEC = new TextDecoder();

function b64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function unb64(str) {
  const s = atob(str);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export class RoomCipher {
  static async create(secret) {
    if (!globalThis.crypto?.subtle) {
      throw new Error('当前环境不支持加密接口，请通过 HTTPS 或 localhost 访问');
    }
    const digest = await crypto.subtle.digest('SHA-256', ENC.encode('adw-v1|' + secret));
    const bytes = new Uint8Array(digest);
    const topicId = Array.from(bytes.slice(0, 8), (b) => b.toString(16).padStart(2, '0')).join('');
    const key = await crypto.subtle.importKey('raw', bytes.slice(8, 24), 'AES-GCM', false, ['encrypt', 'decrypt']);
    return new RoomCipher(topicId, key);
  }

  constructor(topicId, key) {
    this.topicId = topicId;
    this.key = key;
  }

  async encrypt(obj) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = ENC.encode(JSON.stringify(obj));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.key, data);
    return b64(iv) + '.' + b64(new Uint8Array(ct));
  }

  async decrypt(str) {
    try {
      const dot = str.indexOf('.');
      if (dot < 0) return null;
      const iv = unb64(str.slice(0, dot));
      const ct = unb64(str.slice(dot + 1));
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, this.key, ct);
      return JSON.parse(DEC.decode(pt));
    } catch {
      return null; // 不是同一个房间的密文
    }
  }
}
