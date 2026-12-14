// Android USB transport (Phase B), JS side, against a fake native channel.
// The real read-only filter is native (ReadOnlyFilter.kt, JVM tests); here the
// fake only reports what the native side would answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AndroidUsbTransport, detectAndroidUsb, androidUsb, UsbTransportError } from '../js/platform/android-usb.js';
import { ANDROID_ORIGIN, ANDROID_TRANSPORTS } from '../js/platform/android.js';
import { Elm327 } from '../js/device/elm327.js';

/** Fake `ZoeWebUsb`: records messages, answers through `native(msg, reply)`. */
function fakeChannel(native) {
  const ch = {
    sent: [], listeners: new Set(),
    addEventListener(_, fn) { this.listeners.add(fn); },
    removeEventListener(_, fn) { this.listeners.delete(fn); },
    emit(obj) { const data = JSON.stringify({ v: 1, ...obj }); for (const fn of [...this.listeners]) fn({ data }); },
    postMessage(s) { const m = JSON.parse(s); this.sent.push(m); setTimeout(() => native(m, o => ch.emit(o), ch), 0); },
  };
  return ch;
}

/** Native side that opens fine and answers like an ELM327 with no car (blocks 10C0 like the native filter). */
const adapter = (m, reply) => {
  if (m.type === 'usb.connect') reply({ type: 'usb.connected', info: 'USB vLinker FS (FtdiSerialDriver) @ 115200 Bd', device: '0x0403:0x6015' });
  else if (m.type === 'usb.disconnect') reply({ type: 'usb.closed', reason: 'user' });
  else if (m.type === 'usb.write') {
    const line = m.data.replace(/\r$/, '');
    if (line === '0210c0') { reply({ type: 'usb.writeResult', id: m.id, ok: false, code: 'FORBIDDEN_SERVICE', reason: 'blocked by the read-only filter' }); return; }
    reply({ type: 'usb.writeResult', id: m.id, ok: true });
    reply({ type: 'usb.data', data: /^at/i.test(line) || line === '' ? 'OK\r\r>' : 'NO DATA\r\r>' });
  }
};

test('not detected outside the Android app; transport list offers USB in the app', () => {
  assert.equal(androidUsb, null);
  assert.equal(AndroidUsbTransport.available, false);
  assert.equal(detectAndroidUsb({ location: { origin: 'http://localhost' }, ZoeWebUsb: { postMessage() {} } }), null);
  assert.equal(detectAndroidUsb({ location: { origin: ANDROID_ORIGIN }, ZoeWebUsb: {} }), null);
  const ch = { postMessage() {} };
  assert.equal(detectAndroidUsb({ location: { origin: ANDROID_ORIGIN }, ZoeWebUsb: ch }), ch);
  assert.deepEqual([...ANDROID_TRANSPORTS], ['demo', 'androidusb']);
});

test('connect, ELM327 init over the transport, disconnect', async () => {
  const ch = fakeChannel(adapter);
  const t = new AndroidUsbTransport(115200, ch);
  await t.connect();
  assert.equal(t.connected, true);
  assert.match(t.info, /vLinker FS/);
  assert.deepEqual(ch.sent[0], { v: 1, type: 'usb.connect', baud: 115200 });
  const elm = new Elm327(t);
  await elm.init();
  assert.equal(elm.initialized, true);
  assert.ok(ch.sent.some(m => m.type === 'usb.write' && m.data === 'atsp6\r'));
  await t.disconnect();
  assert.equal(t.connected, false);
  assert.equal(ch.listeners.size, 0);
});

test('a write blocked by the native filter rejects with READ_ONLY_BLOCKED', async () => {
  const t = new AndroidUsbTransport(115200, fakeChannel(adapter));
  await t.connect();
  await assert.rejects(t.write('0210c0\r'), e => e instanceof UsbTransportError && e.code === 'READ_ONLY_BLOCKED');
  await t.write('ati\r');
  await t.disconnect();
});

test('connect failure (no adapter / permission denied) rejects with the native message', async () => {
  const t = new AndroidUsbTransport(115200, fakeChannel((m, reply) => {
    if (m.type === 'usb.connect') reply({ type: 'usb.error', message: 'USB permission denied for the adapter' });
  }));
  await assert.rejects(t.connect(), /permission denied/);
  assert.equal(t.connected, false);
  await assert.rejects(t.write('ati\r'), e => e.code === 'NOT_CONNECTED');
});

test('unplug: pending writes fail, onClose fires once with the reason, no data after close', async () => {
  const ch = fakeChannel((m, reply) => { if (m.type === 'usb.connect') reply({ type: 'usb.connected', info: 'x' }); });
  const t = new AndroidUsbTransport(115200, ch, { writeTimeoutMs: 10000 });
  const data = []; t.onData = d => data.push(d);
  const closes = []; t.onClose = r => closes.push(r);
  await t.connect();
  ch.emit({ type: 'usb.data', data: 'ELM327 v2.2\r>' });
  const pending = t.write('ati\r');
  ch.emit({ type: 'usb.closed', reason: 'detached' });
  await assert.rejects(pending, e => e.code === 'CLOSED');
  ch.emit({ type: 'usb.data', data: 'late' });
  ch.emit({ type: 'usb.closed', reason: 'detached' });
  assert.deepEqual(data, ['ELM327 v2.2\r>']);
  assert.deepEqual(closes, ['detached']);
});

test('write timeout and foreign/invalid messages are handled', async () => {
  const ch = fakeChannel((m, reply) => { if (m.type === 'usb.connect') reply({ type: 'usb.connected', info: 'x' }); });
  const t = new AndroidUsbTransport(115200, ch, { writeTimeoutMs: 30 });
  await t.connect();
  for (const fn of ch.listeners) { fn({ data: 'not json' }); fn({ data: JSON.stringify({ v: 2, type: 'usb.data', data: 'x' }) }); }
  await assert.rejects(t.write('ati\r'), e => e.code === 'TIMEOUT');
});

test('logger: the Android USB transport is a vehicle source; its link-loss codes are transport failures', async () => {
  const { detectSource, isTransportFailure, LoggerSession } = await import('../js/logger/session.js');
  const { Poller } = await import('../js/core/poller.js');
  const { loadDb } = await import('./helpers.mjs');
  const t = new AndroidUsbTransport(115200, fakeChannel(adapter));
  assert.equal(detectSource({ transport: t }), 'vehicle');
  for (const code of ['CLOSED', 'IO_ERROR', 'NOT_CONNECTED']) assert.equal(isTransportFailure(new UsbTransportError('x', code)), true, code);
  for (const code of ['READ_ONLY_BLOCKED', 'FORBIDDEN_SERVICE', 'TIMEOUT', null]) assert.equal(isTransportFailure(new UsbTransportError('x', code)), false, String(code));
  // a recording over the USB transport starts and is labelled as vehicle data (was: "unrecognised transport")
  await t.connect();
  const elm = new Elm327(t);
  await elm.init();
  const poller = new Poller(await loadDb('ZOE'), elm);
  const s = new LoggerSession({ poller, profile: 'driving', watchdogMs: 0 }).start();
  assert.equal(s.lockedSource, 'vehicle');
  s.stop();
  await t.disconnect();
});
