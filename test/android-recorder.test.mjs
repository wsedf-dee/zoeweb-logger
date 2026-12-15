// Phase C (B2 step 6): the web UI side of the native recorder (js/platform/android-recorder.js),
// against a simulated ZoeWebRec object. Not a device test: no service, no USB.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDb } from './helpers.mjs';
import { resolveProfile } from '../js/logger/profiles.js';
import { RawDecoder } from '../js/logger/raw-decode.js';
import { exportStored } from '../js/logger/export.js';
import { NATIVE_SAMPLE_COLUMNS, SAMPLE_COLUMNS } from '../js/logger/serialize.js';
import { AndroidUsbTransport } from '../js/platform/android-usb.js';
import {
  RecChannel, AndroidLoggerController, NativeBackend, nativeStoredMeta, detectAndroidRec, isNativeId,
  batteryStopSetting, setBatteryStopSetting,
} from '../js/platform/android-recorder.js';

const SID = '0f8fad5b-d9cb-469f-a165-70867728950e';

/** In-memory stand-in for the native side of ZoeWebRec (store + engine states). */
class FakeNative {
  constructor() {
    this.sessions = new Map();   // id → { row, raw: [], events: [] }
    this.listeners = new Set();
    this.sent = [];
    this.onRequest = null;       // optional hook (type, msg) → result | throws {code,message}
    this.state = { state: 'IDLE', sessionId: null, adapterAttached: true, adapterPermitted: true, notificationsAllowed: true, recovered: [] };
  }
  addEventListener(_t, fn) { this.listeners.add(fn); }
  removeEventListener(_t, fn) { this.listeners.delete(fn); }
  push(m) { const data = JSON.stringify({ v: 1, ...m }); for (const fn of this.listeners) fn({ data }); }
  postMessage(json) {
    const m = JSON.parse(json);
    this.sent.push(m);
    queueMicrotask(() => {
      try {
        const result = this._handle(m);
        this.push({ type: 'rec.reply', id: m.id, ok: true, result: result ?? null });
      } catch (e) {
        this.push({ type: 'rec.reply', id: m.id, ok: false, code: e.code || 'ERR', message: e.message });
      }
    });
  }
  _handle(m) {
    const hook = this.onRequest?.(m.type, m);
    if (hook !== undefined) return hook;
    const s = this.sessions.get(m.sessionId);
    switch (m.type) {
      case 'rec.status': return { ...this.state };
      case 'rec.list': return [...this.sessions.values()].map(x => x.row);
      case 'rec.get': return s ? s.row : null;
      case 'rec.readRaw': return (s?.raw || []).filter(r => r.seq > m.afterSeq).slice(0, m.limit);
      case 'rec.readEvents': return (s?.events || []).filter(r => r.seq > m.afterSeq).slice(0, m.limit);
      case 'rec.delete': this.sessions.delete(m.sessionId); return null;
      case 'rec.start': case 'rec.pause': case 'rec.resume': case 'rec.stop': return null;
      default: throw Object.assign(new Error('unknown'), { code: 'INVALID_REQUEST' });
    }
  }
}

function prng(seed) { let x = seed; return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x & 0xff; }; }

/** n raw rows over the charging profile's jobs, with every outcome. */
function rawRows(db, n, mono0 = 10_000) {
  const resolved = resolveProfile('charging', db);
  const keys = [...resolved.jobs.keys()];
  const rnd = prng(7);
  const rows = [];
  for (let i = 0; i < n; i++) {
    const key = keys[i % keys.length];
    const f = resolved.entries.find(e => e.jobKey === key).field;
    const fields = f.isIsoTp ? db.registry.fieldsForResponse(f.frameIdHex, f.responseId) : db.registry.fieldsForFreeFrame(f.frameIdHex);
    const bytes = Math.ceil((Math.max(...fields.map(x => x.to)) + 1) / 8);
    const prefix = f.isIsoTp ? f.responseId : '';
    const body = Array.from({ length: bytes - prefix.length / 2 }, rnd).map(b => b.toString(16).padStart(2, '0')).join('');
    const outcome = i % 97 === 5 ? 'discarded' : i % 31 === 3 ? 'no_data' : 'ok';
    const t = mono0 + i * 50;
    rows.push({ seq: i + 1, jobKey: key, requestSentMs: 1_700_000_000_000 + t, requestSentMono: t,
      responseEndMs: 1_700_000_000_000 + t + 30, responseEndMono: t + 30, outcome,
      errorText: outcome === 'no_data' ? 'NO DATA' : null, payloadHex: outcome === 'ok' ? prefix + body : null });
  }
  return rows;
}

function sessionRow(over = {}) {
  return {
    id: SID, acq: 'native', source: 'vehicle', profile: 'charging', car: 'ZOE', appVersion: '0.3.0-phase-c',
    status: 'complete', stopReason: 'user', startedAtMs: 1_700_000_010_000, endedAtMs: 1_700_000_200_000, lastHeartbeatMs: 1_700_000_200_000,
    committed: { raw: 0, samples: 0, events: 2 }, lost: { raw: 0, samples: 0, events: 0 }, incompleteReasons: [],
    meta: { startedAtMono: 10_000, intervals: null, baud: 115200, adapter: 'USB vLinker FS', userThreshold: 15, jobs: [] },
    manifest: { acq: 'native', source: 'vehicle', stopReason: 'user', adapter: 'USB vLinker FS', linkLosses: 0,
      schedulerLate: { count: 0, totalMs: 0, maxMs: 0 }, discardedJobs: 0, responses: 0 },
    ...over,
  };
}

const events = [
  { seq: 1, t: 1_700_000_010_000, mono: 9_990, type: 'start_requested', detail: { batteryPct: 80 } },
  { seq: 2, t: 1_700_000_010_100, mono: 10_100, type: 'started', detail: {} },
];

function fakeInner() {
  const calls = [];
  return {
    calls, warnings: [], storageInfo: { backend: 'indexeddb' }, active: false, session: null,
    backend: { getSession: async () => null, readSamples: async () => [], readEvents: async () => [] },
    init: async () => {}, onChange: () => () => {},
    start: async p => { calls.push(['start', p]); return { id: 'zlweb1' }; },
    list: async () => [{ id: 'zlweb1', startedAt: 5, status: 'complete', committed: { samples: 3 } }],
    remove: async ids => { calls.push(['remove', ids]); },
    status: () => ({ state: 'idle', connected: true, warnings: [], storage: {} }),
    rates: () => [], refreshStorageInfo: async () => {}, requestPersistence: async () => null, dispose: () => {},
  };
}

async function setup({ connected = true } = {}) {
  const db = await loadDb('ZOE');
  const native = new FakeNative();
  const rec = new RecChannel(native, { timeoutMs: 2000 });
  const store = new Map();
  const storage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const app = {
    db, connected, statuses: [], disconnects: 0,
    transport: new AndroidUsbTransport(115200, { postMessage() {}, addEventListener() {} }),
    async disconnect() { this.disconnects++; this.connected = false; },
    connects: 0,
    async connect() { this.connects++; this.connected = true; },
    setStatus(t) { this.statuses.push(t); },
    holds: [],
    setRecorderHoldsAdapter(on) { if (this.holds.at(-1) !== on) this.holds.push(on); },
  };
  const inner = fakeInner();
  const ctl = new AndroidLoggerController({ app, inner, rec, appVersion: '0.3.0-test', storage });
  return { db, native, rec, app, inner, ctl, storage };
}

test('outside the Android app nothing is detected; native ids are UUIDs', () => {
  assert.equal(detectAndroidRec(undefined), null);
  assert.equal(detectAndroidRec({ location: { origin: 'https://example.org' }, ZoeWebRec: { postMessage() {} } }), null);
  assert.ok(detectAndroidRec({ location: { origin: 'https://appassets.androidplatform.net' }, ZoeWebRec: { postMessage() {} } }));
  assert.ok(isNativeId(SID));
  assert.ok(!isNativeId('zlabc1'));
});

test('battery stop setting: default 15 %, Off, 6–50 % only', () => {
  const m = new Map();
  const st = { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) };
  assert.equal(batteryStopSetting(st), 15);
  setBatteryStopSetting('off', st); assert.equal(batteryStopSetting(st), null);
  setBatteryStopSetting(30, st); assert.equal(batteryStopSetting(st), 30);
  m.set('zoe.logger.batteryStop', '3'); assert.equal(batteryStopSetting(st), 15);
  m.set('zoe.logger.batteryStop', '51'); assert.equal(batteryStopSetting(st), 15);
});

test('export of a native recording: decoded samples over many pages, appended columns, formatVersion 3 manifest', async () => {
  const { db, native, ctl } = await setup();
  const raw = rawRows(db, 4000);
  const discarded = raw.filter(r => r.outcome === 'discarded').length;
  native.sessions.set(SID, { row: sessionRow({ committed: { raw: raw.length, samples: 0, events: 2 },
    manifest: { ...sessionRow().manifest, discardedJobs: discarded, responses: raw.length },
    status: 'incomplete', incompleteReasons: [`${discarded} request(s) discarded at a stop or link loss`] }), raw, events });
  // what the decoder gives for the same rows in one pass
  const ref = new RawDecoder(resolveProfile('charging', db), { db, mono0: 10_000 });
  const expected = raw.flatMap(r => ref.decode(r));
  assert.ok(expected.length > 2 * 2000, 'more than two export pages');

  const csv = await exportStored(ctl.backend, SID, 'csv');
  const lines = csv.chunks.join('').trimEnd().split('\r\n');
  assert.equal(lines[0], NATIVE_SAMPLE_COLUMNS.join(','));
  assert.equal(csv.rows, expected.length);
  assert.equal(lines.length - 1, expected.length);
  const seqs = lines.slice(1).map(l => Number(l.split(',')[0]));
  assert.deepEqual(seqs, expected.map(r => r.seq), 'consecutive seq across pages, nothing twice, nothing missing');
  assert.match(csv.fileName, /^zoeweb-charging-INCOMPLETE-\d{8}T\d{6}Z\.csv$/);

  const jl = await exportStored(ctl.backend, SID, 'jsonl');
  const recs = jl.chunks.join('').trimEnd().split('\n').map(l => JSON.parse(l));
  const man = recs[0];
  assert.equal(man.record, 'manifest');
  assert.equal(man.formatVersion, 3);
  assert.equal(man.acq, 'native');
  assert.deepEqual(man.sources, ['vehicle']);
  assert.equal(man.containsVehicleData, true);
  assert.equal(man.dataLoss.discardedJobs, discarded);
  assert.equal(man.dataLoss.complete, false);
  assert.equal(man.storage.status, 'incomplete');
  assert.ok(man.notices.some(n => n.startsWith('INCOMPLETE RECORDING')));
  assert.ok(man.timing.time_basis.response);
  assert.ok(man.parameters.length > 10);
  const samples = recs.filter(r => r.record === 'sample');
  assert.equal(samples.length, expected.length);
  assert.equal(samples[0].time_basis, expected[0].timeBasis);
  assert.equal(samples[0].request_sent_ms, expected[0].requestSentMs);
  const evs = recs.filter(r => r.record === 'event');
  assert.deepEqual(evs.map(e => e.type), ['start_requested', 'started']);
  assert.equal(evs[0].host_mono_ms, -10);   // before the session row existed
  assert.equal(recs[1].record, 'event');      // merged by time: the start events come first

  const ev = await exportStored(ctl.backend, SID, 'events.csv');
  assert.equal(ev.rows, 2);
});

test('an interrupted native recording is listed and exported as INTERRUPTED with the restart', async () => {
  const { db, native, ctl } = await setup();
  const raw = rawRows(db, 30);
  native.sessions.set(SID, { row: sessionRow({ status: 'interrupted', stopReason: 'process_ended', manifest: null,
    committed: { raw: 30, samples: 0, events: 3 },
    incompleteReasons: ['app process ended (killed, crashed or restarted) before Stop; data after the last committed batch is missing'] }),
  raw, events: [...events, { seq: 3, t: 1_700_000_300_000, mono: 900_000, type: 'service_restart_detected', detail: {} }] });
  const list = await ctl.list();
  const m = list.find(x => x.id === SID);
  assert.equal(m.status, 'interrupted');
  assert.equal(m.acq, 'native');
  assert.equal(m.committed.raw, 30);
  assert.equal(m.gaps.serviceRestarts, 1);
  assert.equal(m.manifest.native.serviceRestarts, 1);
  assert.ok(list.some(x => x.id === 'zlweb1' && x.store === 'indexeddb'), 'web (Demo) recordings are listed too');
  const jl = await exportStored(ctl.backend, SID, 'jsonl');
  const man = JSON.parse(jl.chunks[0]);
  assert.equal(man.storage.status, 'interrupted');
  assert.ok(man.notices.some(n => /INCOMPLETE RECORDING \(status: interrupted\)/.test(n)));
  assert.ok(jl.chunks.join('').includes('service_restart_detected'));
});

test('decoding needs the recording\'s car database; the list still works without it', async () => {
  const { native, ctl, app } = await setup();
  native.sessions.set(SID, { row: sessionRow({ car: 'ZOE_PH2' }), raw: [], events });
  const m = (await ctl.list()).find(x => x.id === SID);
  assert.equal(m.manifest.parameters, null);
  assert.ok(m.manifest.notices.some(n => n.includes('load the ZOE_PH2 vehicle database')));
  await assert.rejects(() => exportStored(ctl.backend, SID, 'csv'), /load the ZOE_PH2 vehicle database/);
  assert.equal(app.db.carKey, 'ZOE');
});

test('start with the USB adapter: disconnects the web link, sends a validated plan, waits for RUNNING; live rows feed the screens', async () => {
  const { native, ctl, app, db, storage } = await setup();
  setBatteryStopSetting(20, storage);
  native.onRequest = (type) => {
    if (type === 'rec.start') {
      assert.equal(app.disconnects, 1, 'the web connection is ended before the service takes the adapter');
      setTimeout(() => native.push({ type: 'rec.state', state: { ...native.state, state: 'STARTING' } }), 5);
      setTimeout(() => native.push({ type: 'rec.state', state: { ...native.state, state: 'RUNNING', sessionId: SID, startedAtMs: Date.now(), responses: 0, committedRaw: 0 } }), 15);
      return { notificationsAllowed: true };
    }
    return undefined;
  };
  await ctl.init();
  const r = await ctl.start('charging');
  assert.equal(r.id, SID);
  const msg = native.sent.find(m => m.type === 'rec.start');
  assert.equal(msg.baud, 115200);
  assert.equal(msg.userThreshold, 20);
  assert.equal(msg.plan.planVersion, 1);
  assert.equal(msg.plan.profileId, 'charging');
  assert.ok(msg.plan.jobs.every(j => j.type === 'free' || /^(21..|22....)$/.test(j.requestId)));
  assert.deepEqual(Object.keys(msg).sort(), ['baud', 'id', 'intervals', 'plan', 'type', 'userThreshold', 'v']);
  assert.ok(ctl.active);
  assert.equal(ctl.session.id, SID);
  assert.equal(app.holds.at(-1), true, 'Connect is blocked while the service holds the adapter');

  // live rows: counts, rates and the registry fields the screens show
  const rows = rawRows(db, 60, 50_000);
  const one = rows.find(x => x.outcome === 'ok' && x.jobKey.startsWith('d:'));
  const fld = resolveProfile('charging', db).entries.find(e => e.jobKey === one.jobKey).field;
  let fired = 0; fld.listeners.add(() => fired++);
  native.push({ type: 'rec.raw', sessionId: SID, rows });
  native.push({ type: 'rec.raw', sessionId: 'someone-else', rows });   // ignored
  const st = ctl.status();
  assert.equal(st.state, 'running');
  assert.equal(st.acq, 'native');
  assert.equal(st.source, 'vehicle');
  assert.ok(st.samples > 0);
  assert.equal(st.batteryStopPct, 20);
  assert.ok(fired > 0, 'the field decoded from the live row');
  const rates = ctl.rates();
  assert.ok(rates.some(x => x.acquisitions > 1 && x.actualMs > 0));

  // stop → FINAL → the stored metadata
  native.sessions.set(SID, { row: sessionRow({ committed: { raw: 60, samples: 0, events: 4 } }), raw: rows, events });
  native.onRequest = type => {
    if (type === 'rec.stop') {
      setTimeout(() => native.push({ type: 'rec.state', state: { ...native.state, state: 'STOPPING', sessionId: SID } }), 5);
      setTimeout(() => native.push({ type: 'rec.state', state: { ...native.state, state: 'FINAL', sessionId: SID, stopReason: 'user', storedStatus: 'complete' } }), 15);
      return null;
    }
    return undefined;
  };
  const meta = await ctl.stop();
  assert.equal(meta.id, SID);
  assert.equal(meta.committed.raw, 60);
  assert.equal(ctl.active, false);
  assert.equal(app.holds.at(-1), false, 'Connect is free again after the recording');
  assert.ok(app.statuses.some(s => /Recording ended \(user\)\. Reconnecting/.test(s)));
  await new Promise(r => setTimeout(r, 20));
  assert.equal(app.connects, 1, 'after a user stop the live USB connection comes back');
  assert.equal(app.connected, true);
});

test('no automatic reconnect after a battery stop', async () => {
  const { native, ctl, app } = await setup();
  native.onRequest = (type) => {
    if (type === 'rec.start') {
      setTimeout(() => native.push({ type: 'rec.state', state: { ...native.state, state: 'RUNNING', sessionId: SID, startedAtMs: Date.now(), responses: 0, committedRaw: 0 } }), 5);
      return { notificationsAllowed: true };
    }
    return undefined;
  };
  await ctl.init();
  await ctl.start('driving');
  native.push({ type: 'rec.state', state: { ...native.state, state: 'FINAL', sessionId: SID, stopReason: 'battery_threshold', storedStatus: 'incomplete' } });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(app.connects, 0);
  assert.equal(app.connected, false);
  assert.ok(app.statuses.some(s => /battery threshold\)\. Press Connect/.test(s)));
});

test('a refused start rejects with the reason and brings the live connection back', async () => {
  const { native, ctl, app } = await setup();
  native.onRequest = type => {
    if (type === 'rec.start') { setTimeout(() => native.push({ type: 'rec.refused', code: 'BATTERY_LOW', message: 'phone battery 14 % is at or below the stop threshold' }), 5); return {}; }
    return undefined;
  };
  await assert.rejects(() => ctl.start('driving'), /battery 14 %/);
  assert.equal(ctl.active, false);
  assert.ok(ctl.warnings.some(w => w.text.includes('Recording refused')));
  assert.ok(app.statuses.some(s => /Recording not started: .*reconnecting/.test(s)));
  await new Promise(r => setTimeout(r, 20));
  assert.equal(app.connects, 1);
});

test('a channel error on start (e.g. not in the foreground) rejects at once', async () => {
  const { native, ctl } = await setup();
  native.onRequest = type => { if (type === 'rec.start') throw Object.assign(new Error('a recording can only be started from the visible app'), { code: 'NOT_FOREGROUND' }); return undefined; };
  await assert.rejects(() => ctl.start('driving'), err => err.code === 'NOT_FOREGROUND');
});

test('denied notifications: the start goes on, with a persistent warning in the status', async () => {
  const { native, ctl } = await setup();
  native.onRequest = type => {
    if (type === 'rec.start') {
      setTimeout(() => native.push({ type: 'rec.state', state: { ...native.state, notificationsAllowed: false, state: 'RUNNING', sessionId: SID } }), 5);
      return { notificationsAllowed: false };
    }
    return undefined;
  };
  await ctl.start('driving');
  const st = ctl.status();
  assert.equal(st.notificationsAllowed, false);
  assert.ok(st.warnings.some(w => /Notifications are off/.test(w.text)));
});

test('resume after a link loss needs the confirmation; Demo and web recordings go to the web logger', async () => {
  const { native, ctl, inner, app } = await setup();
  native.onRequest = type => {
    if (type === 'rec.start') { setTimeout(() => native.push({ type: 'rec.state', state: { ...native.state, state: 'RUNNING', sessionId: SID } }), 5); return {}; }
    return undefined;
  };
  await ctl.start('driving');
  native.push({ type: 'rec.state', state: { ...native.state, state: 'PAUSED', sessionId: SID, pauseReason: 'transport_disconnected' } });
  assert.equal(ctl.status().resumeNeedsConfirm, true);
  assert.equal(ctl.status().reconnectReady, true);
  assert.throws(() => ctl.resume(), /Confirm/);
  await ctl.resume({ confirmReconnect: true });
  assert.deepEqual(native.sent.filter(m => m.type === 'rec.resume').map(m => m.confirmed), [true]);
  await assert.rejects(() => ctl.remove([SID]), /active recording/);
  native.push({ type: 'rec.state', state: { ...native.state, state: 'FINAL', sessionId: SID, stopReason: 'user' } });
  await new Promise(r => setTimeout(r, 10));

  // Demo transport: the web logger
  app.connected = true; app.transport = { info: 'demo' };
  await ctl.start('driving');
  assert.deepEqual(inner.calls[0], ['start', 'driving']);
  await ctl.remove(['zlweb1', SID]);
  assert.deepEqual(inner.calls[1], ['remove', ['zlweb1']]);
  assert.ok(native.sent.some(m => m.type === 'rec.delete' && m.sessionId === SID));
});

test('recovered sessions at init produce one warning', async () => {
  const { native, ctl } = await setup();
  native.state.recovered = [SID];
  await ctl.init();
  assert.deepEqual(ctl.recovered, [SID]);
  assert.equal(ctl.warnings.filter(w => /INTERRUPTED/.test(w.text)).length, 1);
});

test('nativeStoredMeta: complete recording without loss', () => {
  const m = nativeStoredMeta(sessionRow({ committed: { raw: 5, samples: 0, events: 2 } }), null);
  assert.equal(m.status, 'complete');
  assert.equal(m.manifest.dataLoss.complete, true);
  assert.equal(m.manifest.state, 'stopped');
  assert.equal(m.committed.samples, null);
  assert.ok(SAMPLE_COLUMNS.length < NATIVE_SAMPLE_COLUMNS.length);
});

test('NativeBackend pages restart cleanly when asked from the start again', async () => {
  const { db, native, rec } = await setup();
  const raw = rawRows(db, 300);
  native.sessions.set(SID, { row: sessionRow(), raw, events });
  const nb = new NativeBackend(rec, { getDb: () => db });
  const a = await nb.readSamples(SID, { afterSeq: 0, limit: 100 });
  const b = await nb.readSamples(SID, { afterSeq: a[a.length - 1].seq, limit: 100 });
  const again = await nb.readSamples(SID, { afterSeq: 0, limit: 100 });
  assert.deepEqual(again.map(r => r.seq), a.map(r => r.seq));
  assert.equal(b[0].seq, a[a.length - 1].seq + 1);
});
