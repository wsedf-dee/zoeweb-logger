/*
 * ZoeWeb — USB serial transport of the Android app (Phase B).
 *
 * The Android app injects `ZoeWebUsb` only into frames of its fixed local
 * origin (WebViewCompat.addWebMessageListener). This module wraps it in the
 * transport contract of js/device/transport.js: connect(), disconnect(),
 * write(string), onData, info. It carries ELM327 text only. Every write is
 * checked by the native read-only filter (android/.../serial/ReadOnlyFilter.kt)
 * before it reaches the adapter; a blocked write rejects with code
 * READ_ONLY_BLOCKED and nothing is sent.
 *
 * Outside the Android app `androidUsb` is null and nothing here is used.
 */
import { ANDROID_ORIGIN } from './android.js';

export const USB_PROTOCOL_VERSION = 1;

/** The injected USB object, or null outside the Android app (needs the origin AND the object). */
export function detectAndroidUsb(win = (typeof window !== 'undefined' ? window : undefined)) {
  try {
    if (!win || win.location?.origin !== ANDROID_ORIGIN) return null;
    const ch = win.ZoeWebUsb;
    return ch && typeof ch.postMessage === 'function' ? ch : null;
  } catch { return null; }
}

export const androidUsb = detectAndroidUsb();

export class UsbTransportError extends Error {
  constructor(message, code = null) { super(message); this.name = 'UsbTransportError'; this.code = code; }
}

let nextId = 1;

export class AndroidUsbTransport {
  /**
   * @param {number} baud  one of the ZoeWeb baud settings
   * @param {object} [channel]  the injected object (tests pass a fake)
   */
  constructor(baud = 115200, channel = androidUsb, { connectTimeoutMs = 60000, writeTimeoutMs = 5000 } = {}) {
    this.baud = Number(baud);
    this.channel = channel;
    this.onData = null;
    /** Called with a reason when the native side closed the port (unplugged, I/O error). */
    this.onClose = null;
    this.connected = false;
    this._info = `USB adapter (Android) @ ${this.baud} Bd`;
    this._writes = new Map();
    this._connectWaiter = null;
    this._closeWaiter = null;
    this._detach = null;
    this.connectTimeoutMs = connectTimeoutMs;
    this.writeTimeoutMs = writeTimeoutMs;
  }

  static get available() { return !!androidUsb; }
  get info() { return this._info; }

  _send(msg) { this.channel.postMessage(JSON.stringify({ v: USB_PROTOCOL_VERSION, ...msg })); }

  _listen() {
    if (this._detach) return;
    const onMessage = ev => this._onMessage(ev);
    if (typeof this.channel.addEventListener === 'function') {
      this.channel.addEventListener('message', onMessage);
      this._detach = () => this.channel.removeEventListener('message', onMessage);
    } else {
      const prev = this.channel.onmessage;
      this.channel.onmessage = ev => { onMessage(ev); if (typeof prev === 'function') prev(ev); };
      this._detach = () => { this.channel.onmessage = prev; };
    }
  }

  _onMessage(ev) {
    let m;
    try { m = JSON.parse(typeof ev === 'string' ? ev : ev?.data); } catch { return; }
    if (!m || m.v !== USB_PROTOCOL_VERSION) return;
    switch (m.type) {
      case 'usb.connected':
        if (this._connectWaiter) {
          this.connected = true;
          if (m.info) this._info = String(m.info);
          this._connectWaiter.resolve();
        }
        break;
      case 'usb.error':
        if (this._connectWaiter) this._connectWaiter.reject(new UsbTransportError(m.message || 'USB error'));
        break;
      case 'usb.writeResult': {
        const w = this._writes.get(m.id);
        if (!w) break;
        this._writes.delete(m.id);
        clearTimeout(w.timer);
        if (m.ok) w.resolve();
        else {
          const blocked = m.code && !['NOT_CONNECTED', 'IO_ERROR'].includes(m.code);
          w.reject(new UsbTransportError(m.reason || 'write refused', blocked ? 'READ_ONLY_BLOCKED' : m.code));
        }
        break;
      }
      case 'usb.data':
        if (this.connected && typeof m.data === 'string' && this.onData) this.onData(m.data);
        break;
      case 'usb.closed': {
        const wasConnected = this.connected;
        this._closed(new UsbTransportError(`USB adapter closed (${m.reason || 'unknown'})`, 'CLOSED'));
        if (this._closeWaiter) this._closeWaiter();
        else if (wasConnected && m.reason !== 'user' && typeof this.onClose === 'function') this.onClose(m.reason || 'closed');
        break;
      }
      default: break;
    }
  }

  _closed(err) {
    this.connected = false;
    for (const w of this._writes.values()) { clearTimeout(w.timer); w.reject(err); }
    this._writes.clear();
  }

  async connect() {
    if (!this.channel) throw new UsbTransportError('USB transport not available in this app build');
    this._listen();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => done(new UsbTransportError('no answer from the USB adapter (permission dialog left open?)')), this.connectTimeoutMs);
      const done = err => { clearTimeout(timer); this._connectWaiter = null; err ? reject(err) : resolve(); };
      this._connectWaiter = { resolve: () => done(), reject: e => done(e) };
      try { this._send({ type: 'usb.connect', baud: this.baud }); } catch (e) { done(e); }
    });
  }

  write(str) {
    if (!this.connected) return Promise.reject(new UsbTransportError('USB adapter not connected', 'NOT_CONNECTED'));
    const id = `${Date.now().toString(36)}-${nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._writes.delete(id);
        reject(new UsbTransportError('USB write timed out', 'TIMEOUT'));
      }, this.writeTimeoutMs);
      this._writes.set(id, { resolve, reject, timer });
      try { this._send({ type: 'usb.write', id, data: String(str) }); } catch (e) {
        clearTimeout(timer); this._writes.delete(id); reject(e);
      }
    });
  }

  async disconnect() {
    if (!this.channel) return;
    if (this.connected) {
      await new Promise(resolve => {
        const timer = setTimeout(() => { this._closeWaiter = null; resolve(); }, 2000);
        this._closeWaiter = () => { clearTimeout(timer); this._closeWaiter = null; resolve(); };
        try { this._send({ type: 'usb.disconnect' }); } catch { this._closeWaiter(); }
      });
    }
    this._closed(new UsbTransportError('USB adapter disconnected', 'CLOSED'));
    if (this._detach) { this._detach(); this._detach = null; }
  }
}
