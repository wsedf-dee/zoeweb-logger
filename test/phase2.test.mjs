// Phase 2: persistence (MemoryBackend with failure injection), crash recovery,
// export from storage, controller lifecycle with the real Poller/Elm327 and the
// bundled DemoTransport (synthesized values — plumbing only, no vehicle claims).
// Real IndexedDB + UI are covered by test/browser/logger.browser.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDb, waitFor, sleep, FakeLocks } from './helpers.mjs';
import { Poller } from '../js/core/poller.js';
import { Elm327, ElmError } from '../js/device/elm327.js';
import { DemoTransport } from '../js/device/demo.js';
import { SerialTransport } from '../js/device/transport.js';
import { LoggerSession } from '../js/logger/session.js';
import { MemoryBackend, StorageError } from '../js/logger/storage.js';
import { Recorder, recoverInterrupted, STATUS, LOCK_PREFIX } from '../js/logger/recorder.js';
import { exportStored, exportJsonl } from '../js/logger/export.js';
import { LoggerController } from '../js/logger/controller.js';
import { SAMPLE_COLUMNS } from '../js/logger/serialize.js';

/**
 * Test-only stand-in for a USB adapter: IS-A SerialTransport (so the logger
 * classifies it as a real vehicle link) but answers via the demo simulator.
 * Only the wiring is real; the values are synthesized.
 */
class UsbLikeTransport extends SerialTransport {
  constructor(db) { super(115200); this.sim = new DemoTransport(); this.sim.db = db; }
  set onData(fn) { if (this.sim) this.sim.onData = fn; }
  get onData() { return this.sim?.onData; }
  get info() { return 'USB serial (test double)'; }
  async connect() {}
  async disconnect() {}
  /** unplugged = true behaves like the field log of a pulled USB plug on Windows Chrome. */
  write(str) {
    if (this.unplugged) return Promise.reject(new DOMException('An unknown system error has occurred.', 'UnknownError'));
    return this.sim.write(str);
  }
}

async function demoApp({ usb = false } = {}) {
  const db = await loadDb('ZOE');
  const transport = usb ? new UsbLikeTransport(db) : new DemoTransport();
  transport.db = db;
  const sent = [];
  const write = transport.write.bind(transport);
  transport.write = async str => { for (const l of str.split('\r')) if (l.trim()) sent.push(l.trim().toLowerCase()); return write(str); };
  const elm = new Elm327(transport);
  await elm.init();
  const poller = new Poller(db, elm);
  const app = { db, poller, transport, elm, connected: true };
  app.disconnect = async () => { app.connected = false; await poller.stop(); app.elm.initialized = false; };
  app.reconnect = async () => {
    app.elm = new Elm327(transport); await app.elm.init();
    poller.elm = app.elm; app.connected = true; poller.start();
  };
  poller.start();
  return { app, db, poller, transport, sent };
}

const ctlFor = (app, backend, extra = {}) => new LoggerController({
  app, backend, appVersion: 'test', tickMs: 50, gapMs: 100000,
  recorder: { flushMs: 50, maxBatch: 200 }, sessionOptions: { watchdogMs: 50 },
  env: { document: null, window: null, navigator: null }, ...extra,
});

const readOnly = sent => sent.filter(l => /^[0-9a-f]+$/.test(l)).map(l => l.substring(2, 2 + parseInt(l[1], 16) * 2))
  .every(p => /^(21[0-9a-f]{2}|22[0-9a-f]{4})$/.test(p));

test('recorder: batched writes, committed counts match storage, complete status, export from storage', { timeout: 30000 }, async () => {
  const { app, poller, sent } = await demoApp();
  const backend = new MemoryBackend();
  const ctl = ctlFor(app, backend);
  const session = await ctl.start('driving', { intervals: { fast: 300, medium: 500 } });
  assert.equal((await backend.getSession(session.id)).status, STATUS.RECORDING);
  await waitFor(() => (backend.samples.get(session.id)?.size ?? 0) >= 60, 15000);
  assert.ok(backend.writes >= 2, 'written in several batches, not at the end');
  const meta = await ctl.stop();
  await poller.stop();
  assert.equal(meta.status, STATUS.COMPLETE, JSON.stringify(meta.incompleteReasons));
  assert.equal(meta.source, 'demo');
  assert.equal(await backend.countSamples(session.id), meta.committed.samples);
  assert.equal(meta.committed.samples, session.samples.total);
  assert.equal(meta.committed.events, session.events.total);
  assert.ok(readOnly(sent));

  const csv = await exportStored(backend, session.id, 'csv');
  const text = csv.chunks.join('');
  const lines = text.trim().split('\r\n');
  assert.equal(lines[0], SAMPLE_COLUMNS.join(','));
  assert.equal(lines.length - 1, meta.committed.samples);
  assert.equal(text, session.toCSV(), 'export from storage is byte-identical to the in-memory Phase 1 CSV');
  assert.match(csv.fileName, /^zoeweb-driving-DEMO-\d{8}T\d{6}Z\.csv$/);

  const j = await exportStored(backend, session.id, 'jsonl');
  const recs = j.chunks.join('').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(recs[0].record, 'manifest');
  assert.equal(recs[0].storage.status, 'complete');
  assert.match(recs[0].notices[0], /^DEMO DATA/);
  assert.equal(recs.filter(r => r.record === 'sample').length, meta.committed.samples);
  assert.equal(recs.filter(r => r.record === 'event').length, meta.committed.events);
  const monos = recs.slice(1).map(r => r.host_mono_ms);
  assert.deepEqual(monos, [...monos].sort((a, b) => a - b), 'merged in acquisition order');
  const s0 = recs.find(r => r.record === 'sample' && r.quality === 'ok');
  for (const k of ['host_time_ms', 'unit', 'ecu', 'source', 'quality', 'time_basis']) assert.ok(k in s0, k);
  const ev = await exportStored(backend, session.id, 'events.csv');
  assert.match(ev.chunks.join(''), /,start,/);
  ctl.dispose();
});

test('storage failure: quota errors are retried, reported as events and nothing is lost', { timeout: 30000 }, async () => {
  const { app, poller } = await demoApp();
  const backend = new MemoryBackend();
  const errs = [];
  const ctl = ctlFor(app, backend);
  const session = await ctl.start('driving', { intervals: { fast: 300 } });
  ctl.recorder.onError = (e, info) => errs.push(info);
  backend.failNextWrites(3, 'QuotaExceededError');
  await waitFor(() => errs.length >= 3, 10000);
  assert.ok(errs.every(e => e.quota));
  assert.match(ctl.status().storageError || ctl.recorder.meta.storageErrors[0].name, /QuotaExceededError/);
  await waitFor(() => ctl.recorder.lastError === null, 15000);
  const meta = await ctl.stop();
  await poller.stop();
  assert.equal(meta.lost.writeFailures, 3);
  assert.equal(meta.lost.samples, 0);
  assert.equal(meta.storageErrors.length, 3);
  assert.equal(meta.committed.samples, session.samples.total, 'every sample written after recovery');
  const types = (await backend.readEvents(session.id, { limit: 1e6 })).map(e => e.type);
  assert.ok(types.includes('storage_error') && types.includes('storage_recovered'));
  assert.equal(meta.status, STATUS.COMPLETE);
  ctl.dispose();
});

test('storage permanently full: overflow is counted, recording ends INCOMPLETE and is marked in exports', { timeout: 30000 }, async () => {
  const { app, poller } = await demoApp();
  const backend = new MemoryBackend({ quotaRecords: 40 });
  const ctl = ctlFor(app, backend, { recorder: { flushMs: 50, maxBatch: 10, maxPending: 30 } });
  const session = await ctl.start('driving', { intervals: { fast: 250 } });
  await waitFor(() => ctl.recorder.meta.lost.samples > 0, 15000);
  assert.ok(ctl.warnings.some(w => /Storage is full/.test(w.text)));
  const meta = await ctl.stop();
  await poller.stop();
  assert.equal(meta.status, STATUS.INCOMPLETE);
  assert.ok(meta.incompleteReasons.some(r => /not saved|queue full|could not be written/.test(r)));
  assert.ok(meta.committed.samples < session.samples.total);
  assert.ok(session.events.toArray().some(e => e.type === 'storage_overflow'));
  const j = await exportJsonl(backend, session.id);
  const man = JSON.parse(j.chunks[0]);
  assert.ok(man.notices.some(n => /^INCOMPLETE RECORDING/.test(n)));
  assert.match((await exportStored(backend, session.id, 'csv')).fileName, /-DEMO-INCOMPLETE-/);
  ctl.dispose();
});

test('crash recovery (heartbeat mode, no Web Locks): stale → INTERRUPTED, committed data kept and exportable', { timeout: 30000 }, async () => {
  const { app, poller } = await demoApp();
  const backend = new MemoryBackend();
  const ctl = ctlFor(app, backend);                 // env.navigator null → no locks, deterministic
  const session = await ctl.start('charging', { intervals: { fast: 300, medium: 600 } });
  assert.equal(ctl.recorder.meta.lockMode, 'heartbeat');
  await waitFor(() => (backend.samples.get(session.id)?.size ?? 0) >= 20, 15000);
  // simulate the tab dying: timers stop, nothing is finalized, queued records are gone
  session.stop('crash'); ctl.dispose(); await poller.stop();
  const before = await backend.getSession(session.id);
  const rowsBefore = await backend.readSamples(session.id, { limit: 1e6 });
  assert.equal(before.status, STATUS.RECORDING);
  assert.equal(rowsBefore.length, before.committed.samples);

  const opts = { locks: null, staleMs: 60000 };
  // heartbeat fresh (could be a live, throttled tab) → untouched
  assert.deepEqual(await recoverInterrupted(backend, { ...opts, now: before.lastHeartbeat + 59000 }), []);
  assert.deepEqual(await backend.getSession(session.id), before);
  // next app start, heartbeat stale → interrupted
  const rec = await recoverInterrupted(backend, { ...opts, now: before.lastHeartbeat + 120000 });
  assert.equal(rec.length, 1);
  const m = await backend.getSession(session.id);
  assert.equal(m.status, STATUS.INTERRUPTED);
  assert.equal(m.committed.samples, before.committed.samples);
  assert.equal(m.committed.events, before.committed.events);
  assert.deepEqual(await backend.readSamples(session.id, { limit: 1e6 }), rowsBefore, 'records never touched');
  assert.ok(m.incompleteReasons.some(r => /interrupted/.test(r)));
  // idempotent
  assert.deepEqual(await recoverInterrupted(backend, { ...opts, now: before.lastHeartbeat + 999999 }), []);
  const csv = await exportStored(backend, session.id, 'csv');
  assert.equal(csv.rows, before.committed.samples);
  assert.match(csv.fileName, /-INCOMPLETE-/);
  const man = JSON.parse((await exportJsonl(backend, session.id)).chunks[0]);
  assert.equal(man.storage.status, 'interrupted');
  assert.ok(man.notices.some(n => /INCOMPLETE RECORDING \(status: interrupted\)/.test(n)));
});

test('crash recovery (Web Locks): a live recording is never modified, a dead one is; lock released on every path', { timeout: 30000 }, async () => {
  const { app, poller } = await demoApp();
  const backend = new MemoryBackend();
  const locks = new FakeLocks({ grantDelayMs: 5 });
  const ctl = ctlFor(app, backend, { env: { document: null, window: null, navigator: { locks } } });
  const session = await ctl.start('driving', { intervals: { fast: 300 } });
  assert.equal(ctl.recorder.meta.lockMode, 'weblock');
  assert.deepEqual((await locks.query()).held.map(l => l.name), [LOCK_PREFIX + session.id], 'lock held as soon as start() resolves');
  await waitFor(() => (backend.samples.get(session.id)?.size ?? 0) >= 20, 15000);

  // recovery from "another tab", even with an ancient heartbeat: active → untouched
  const live = await backend.getSession(session.id);
  assert.deepEqual(await recoverInterrupted(backend, { locks, now: Date.now() + 3600e3, staleMs: 1 }), []);
  assert.equal((await backend.getSession(session.id)).status, STATUS.RECORDING);
  assert.ok((await backend.getSession(session.id)).committed.samples >= live.committed.samples);

  // crash: lock released by the dying page, row still 'recording'
  session.stop('crash'); ctl.dispose(); await poller.stop();
  await waitFor(() => locks.held.size === 0, 2000);
  const dead = await backend.getSession(session.id);
  const rowsBefore = await backend.readSamples(session.id, { limit: 1e6 });
  const rec = await recoverInterrupted(backend, { locks, now: dead.lastHeartbeat + 1 }); // heartbeat irrelevant with locks
  assert.deepEqual(rec.map(m => m.id), [session.id]);
  const m = await backend.getSession(session.id);
  assert.equal(m.status, STATUS.INTERRUPTED);
  assert.equal(m.committed.samples, dead.committed.samples);
  assert.deepEqual(await backend.readSamples(session.id, { limit: 1e6 }), rowsBefore);
  assert.equal(locks.held.size, 0, 'recovery releases its own lock');
});

test('recorder lock timing: recovery racing begin() never marks the new recording; dispose before grant leaks no lock', async () => {
  const fake = id => ({ id, profileId: 'driving', appVersion: 't', db: { carKey: 'ZOE' },
    resolved: { profile: { label: 'Driving' }, intervals: {}, entries: [] },
    stopReason: 'user', stoppedAt: Date.now(), dataLoss: () => ({ complete: true }), manifest: () => ({}), logEvent() {} });
  const backend = new MemoryBackend();
  const locks = new FakeLocks({ grantDelayMs: 20 });
  // recovery runs concurrently with begin() (another tab starting up)
  const r = new Recorder({ backend, locks, flushMs: 1e6 });
  const [, rec] = await Promise.all([r.begin(fake('race1')), (async () => { await sleep(25); return recoverInterrupted(backend, { locks, now: Date.now() + 1e9 }); })()]);
  assert.deepEqual(rec, []);
  assert.equal((await backend.getSession('race1')).status, STATUS.RECORDING);
  await r.finish();
  await waitFor(() => locks.held.size === 0, 1000); // release is asynchronous, as in browsers
  assert.equal((await backend.getSession('race1')).status, STATUS.COMPLETE);
  // disposed while the grant is still pending
  const r2 = new Recorder({ backend, locks, flushMs: 1e6 });
  const p = r2.begin(fake('early'));
  r2.dispose();
  await p;
  await sleep(60);
  assert.equal(locks.held.size, 0, 'no leaked lock');
  // storage write failing at begin releases the lock too
  backend.failNextWrites(1, 'QuotaExceededError');
  const r3 = new Recorder({ backend, locks, flushMs: 1e6 });
  await assert.rejects(r3.begin(fake('nostore')), StorageError);
  await sleep(30);
  assert.equal(locks.held.size, 0);
});

test('final status write failure is never reported as complete', async () => {
  const backend = new MemoryBackend();
  const r = new Recorder({ backend, locks: null, flushMs: 1e6 });
  const s = { id: 'fw', profileId: 'driving', appVersion: 't', db: { carKey: 'ZOE' }, stopReason: 'user', stoppedAt: Date.now(),
    resolved: { profile: { label: 'Driving' }, intervals: {}, entries: [] }, dataLoss: () => ({ complete: true }), manifest: () => ({}), logEvent() {} };
  await r.begin(s);
  const put = backend.putSession.bind(backend);
  backend.putSession = async () => { throw new StorageError('disk full', 'QuotaExceededError'); };
  const meta = await r.finish({ retries: 1 });
  backend.putSession = put;
  assert.equal(meta.status, STATUS.INCOMPLETE);
  assert.equal(meta.finalWriteFailed, true);
  assert.equal((await backend.getSession('fw')).status, STATUS.RECORDING, 'disk still says recording …');
  const rec = await recoverInterrupted(backend, { locks: null, now: Date.now() + 1e9 });
  assert.equal(rec[0].status, STATUS.INTERRUPTED, '… so the next start reports it interrupted');
});

test('start refuses when disconnected or when storage cannot be written; nothing is polled', { timeout: 30000 }, async () => {
  const { app, poller } = await demoApp();
  const backend = new MemoryBackend();
  const ctl = ctlFor(app, backend);
  app.connected = false;
  await assert.rejects(ctl.start('driving'), /connect/);
  app.connected = true;
  backend.failNextWrites(1, 'QuotaExceededError');
  const jobsBefore = poller.jobs.size;
  await assert.rejects(ctl.start('driving'), StorageError);
  assert.equal(poller.jobs.size, jobsBefore, 'no logger job was subscribed');
  assert.equal(ctl.active, false);
  assert.deepEqual(await backend.listSessions(), []);
  await poller.stop();
  ctl.dispose();
});

test('controller lifecycle: pause/resume, USB disconnect → auto-resume on reconnect, rates', { timeout: 40000 }, async () => {
  const { app, poller, sent } = await demoApp();
  const backend = new MemoryBackend();
  const ctl = ctlFor(app, backend);
  const session = await ctl.start('driving', { intervals: { fast: 300, medium: 600 } });
  await waitFor(() => session.samples.total > 30, 10000);
  ctl.pause();
  assert.equal(ctl.status().state, 'paused');
  await sleep(120);
  assert.equal((await backend.getSession(session.id)).status, STATUS.PAUSED);
  ctl.resume();
  await waitFor(() => ctl.recorder.meta.status === STATUS.RECORDING, 2000);

  // USB unplug
  await app.disconnect();
  await waitFor(() => session.state === 'paused', 3000);
  assert.equal(ctl.status().pauseReason, 'transport_disconnected');
  await sleep(200);
  assert.equal(session.state, 'paused', 'no auto-resume while disconnected');
  // reconnect (new Elm327 on the same demo transport) → auto resume
  await app.reconnect();
  await waitFor(() => session.state === 'running', 5000);
  const types = session.events.toArray().map(e => e.type);
  for (const t of ['transport_disconnected', 'auto_resume', 'transport_reattached']) assert.ok(types.includes(t), t);
  const n = session.samples.total;
  await waitFor(() => session.samples.total > n + 10, 10000);

  const rates = ctl.rates();
  const r = rates.find(x => x.job === 'f:5d7') || rates.find(x => x.acquisitions > 2);
  assert.ok(r.acquisitions > 2 && r.actualMs > 0, JSON.stringify(r));
  const st = ctl.status();
  assert.equal(st.source, 'demo');
  assert.ok(st.saved > 0 && st.activeMs <= st.durationMs);

  const meta = await ctl.stop();
  await poller.stop();
  // the link was lost once: the recording has a gap, so it is not complete
  assert.equal(meta.status, STATUS.INCOMPLETE);
  assert.equal(meta.gaps.linkLosses, 1);
  assert.ok(meta.incompleteReasons.some(r => /vehicle link lost 1× .*transport_disconnected/.test(r)), JSON.stringify(meta.incompleteReasons));
  assert.ok(readOnly(sent));
  assert.equal(ctl.status().state, 'idle');
  ctl.dispose();
});

test('vehicle source: reconnect does NOT auto-resume; resume needs explicit confirmation', { timeout: 40000 }, async () => {
  const { app, poller, sent } = await demoApp({ usb: true });
  const backend = new MemoryBackend();
  const ctl = ctlFor(app, backend);
  const session = await ctl.start('driving', { intervals: { fast: 300 } });
  assert.equal(session.lockedSource, 'vehicle');
  await waitFor(() => session.samples.total > 10, 10000);
  // user pause/resume needs no reconnect confirmation
  ctl.pause(); assert.equal(ctl.status().resumeNeedsConfirm, false); ctl.resume();

  await app.disconnect();
  await waitFor(() => session.state === 'paused', 3000);
  assert.equal(ctl.status().resumeNeedsConfirm, true);
  assert.equal(ctl.status().reconnectReady, false);
  await app.reconnect();
  await waitFor(() => ctl.status().reconnectReady, 3000);
  await sleep(400);                                   // many ticks: must stay paused
  assert.equal(session.state, 'paused');
  const n = session.samples.total;
  assert.ok(ctl.warnings.some(w => /stays PAUSED until you confirm/.test(w.text)));
  assert.equal(session.events.toArray().filter(e => e.type === 'reconnect_awaiting_confirmation').length, 1, 'notified once');
  assert.throws(() => ctl.resume(), /Confirm/);
  assert.equal(session.state, 'paused');
  assert.equal(session.samples.total, n, 'nothing recorded while awaiting confirmation');

  ctl.resume({ confirmReconnect: true });
  assert.equal(session.state, 'running');
  const types = session.events.toArray().map(e => e.type);
  assert.ok(types.includes('resume_confirmed') && types.includes('transport_reattached'));
  assert.ok(!types.includes('auto_resume'));
  await waitFor(() => session.samples.total > n + 5, 10000);
  const meta = await ctl.stop();
  await poller.stop();
  assert.equal(meta.source, 'vehicle');
  assert.ok(readOnly(sent));
  ctl.dispose();
});

test('auto-resume policy is configurable: demo can be switched off, vehicle can be opted in', { timeout: 40000 }, async () => {
  for (const [usb, opts, expectAuto] of [[false, { autoResumeDemo: false }, false], [true, { autoResumeVehicle: true }, true]]) {
    const { app, poller } = await demoApp({ usb });
    const ctl = ctlFor(app, new MemoryBackend(), opts);
    const session = await ctl.start('driving', { intervals: { fast: 300 } });
    await waitFor(() => session.samples.total > 5, 10000);
    await app.disconnect();
    await waitFor(() => session.state === 'paused', 3000);
    await app.reconnect();
    await sleep(500);
    assert.equal(session.state, expectAuto ? 'running' : 'paused', JSON.stringify(opts));
    assert.equal(ctl.status().resumeNeedsConfirm, false, 'no confirmation for an opted-in or demo source');
    if (!expectAuto) ctl.resume();
    await ctl.stop(); await poller.stop(); ctl.dispose();
  }
});

test('USB unplugged (field case): write fails with DOMException → pause at once, no error stream, reconnect + confirm, INCOMPLETE', { timeout: 40000 }, async () => {
  const { app, poller, transport, sent } = await demoApp({ usb: true });
  const backend = new MemoryBackend();
  const build = { version: 'test123', date: '2026-12-09', standalone: true };
  const ctl = ctlFor(app, backend, { build });
  const session = await ctl.start('driving', { intervals: { fast: 300 } });
  await waitFor(() => session.samples.total > 20, 10000);
  const errorsBefore = session.samples.toArray().filter(r => r.quality === 'error').length;

  // pull the plug: the app is NOT told (no disconnect event) — exactly the 18:39 log
  transport.unplugged = true;
  await waitFor(() => session.state === 'paused', 3000);
  assert.equal(ctl.status().pauseReason, 'transport_failure');
  const ev = session.events.toArray().find(e => e.type === 'transport_failure');
  assert.equal(ev.name, 'UnknownError');
  assert.match(ev.error, /unknown system error/);
  const errRows = session.samples.toArray().filter(r => r.quality === 'error').length - errorsBefore;
  assert.ok(errRows <= 4, `only the failing request is recorded as error, got ${errRows} rows`);
  const n = session.samples.total;
  await sleep(600);
  assert.equal(session.samples.total, n, 'nothing recorded against the dead port');
  assert.ok(ctl.warnings.some(w => /Vehicle connection lost \(transport failure\)/.test(w.text)));

  // still the dead ELM instance: resume refused even with confirmation
  assert.equal(ctl.status().reconnectReady, false);
  assert.throws(() => ctl.resume({ confirmReconnect: true }), /reconnect first/);
  assert.equal(session.state, 'paused');

  // plug back in and reconnect (new Elm327), then confirm
  transport.unplugged = false;
  await app.reconnect();
  await waitFor(() => ctl.status().reconnectReady, 3000);
  await sleep(200);
  assert.equal(session.state, 'paused', 'vehicle: no automatic resume');
  ctl.resume({ confirmReconnect: true });
  await waitFor(() => session.samples.total > n + 10, 10000);

  const meta = await ctl.stop();
  await poller.stop();
  assert.equal(meta.status, STATUS.INCOMPLETE);
  assert.equal(meta.gaps.linkLosses, 1);
  assert.ok(meta.incompleteReasons.some(r => /vehicle link lost 1× .*transport_failure/.test(r)));
  assert.deepEqual(meta.build, build);
  const man = JSON.parse((await exportJsonl(backend, session.id)).chunks[0]);
  assert.deepEqual(man.build, build);
  assert.equal(man.storage.gaps.linkLosses, 1);
  assert.match((await exportStored(backend, session.id, 'csv')).fileName, /^zoeweb-driving-INCOMPLETE-/);
  const types = session.events.toArray().map(e => e.type);
  for (const t of ['transport_failure', 'pause', 'reconnect_awaiting_confirmation', 'resume_confirmed']) assert.ok(types.includes(t), t);
  assert.ok(readOnly(sent));
  ctl.dispose();
});

test('ECU not answering (ElmError, e.g. NO DATA) is not a link failure: recording keeps running', { timeout: 20000 }, async () => {
  const db = await loadDb('ZOE');
  const elm = { initialized: true, transport: null,
    requestIsoTp: async () => { await sleep(2); throw new ElmError('NO DATA'); },
    requestFreeFrame: async () => { await sleep(2); throw new ElmError('NO DATA'); } };
  const poller = new Poller(db, elm);
  const session = new LoggerSession({ poller, db, profile: 'driving', source: 'simulated', watchdogMs: 0 });
  session.start(); poller.start();
  await waitFor(() => session.samples.toArray().filter(r => r.quality === 'error').length >= 10, 10000);
  assert.equal(session.state, 'running');
  assert.ok(!session.events.toArray().some(e => e.type === 'transport_failure'));
  await poller.stop(); session.stop();
});

test('browser gaps (host_gap) make a recording INCOMPLETE with the total gap time', async () => {
  const backend = new MemoryBackend();
  const r = new Recorder({ backend, locks: null, flushMs: 1e6 });
  const s = { id: 'hg', profileId: 'charging', appVersion: 't', db: { carKey: 'ZOE' }, stopReason: 'user', stoppedAt: Date.now(),
    resolved: { profile: { label: 'Charging' }, intervals: {}, entries: [] }, dataLoss: () => ({ complete: true }), manifest: () => ({}), logEvent() {} };
  await r.begin(s);
  r.sink.event({ seq: 1, t: Date.now(), tMono: 1, type: 'host_gap', gapMs: 61000 });
  r.sink.event({ seq: 2, t: Date.now(), tMono: 2, type: 'host_gap', gapMs: 9000 });
  r.sink.event({ seq: 3, t: Date.now(), tMono: 3, type: 'pause', reason: 'user' }); // user pause is not a gap
  const meta = await r.finish();
  assert.equal(meta.status, STATUS.INCOMPLETE);
  assert.deepEqual(meta.gaps, { linkLosses: 0, linkLossAt: [], hostGaps: 2, hostGapMs: 70000 });
  assert.ok(meta.incompleteReasons.some(x => /2× \(70 s in total\)/.test(x)));
});

test('host_gap while PAUSED (e.g. a blocking confirm dialog) is logged but not counted as a data gap', async () => {
  const backend = new MemoryBackend();
  const r = new Recorder({ backend, locks: null, flushMs: 1e6 });
  const s = { id: 'hgp', profileId: 'driving', appVersion: 't', db: { carKey: 'ZOE' }, stopReason: 'user', stoppedAt: Date.now(),
    resolved: { profile: { label: 'Driving' }, intervals: {}, entries: [] }, dataLoss: () => ({ complete: true }), manifest: () => ({}), logEvent() {} };
  await r.begin(s);
  r.sink.event({ seq: 1, t: Date.now(), tMono: 1, type: 'host_gap', gapMs: 12206, state: 'paused' });
  const meta = await r.finish();
  assert.equal(meta.status, STATUS.COMPLETE);
  assert.equal(meta.gaps.hostGaps, 0);
});

test('controller: a timer gap while paused raises no warning; while running it does', { timeout: 30000 }, async () => {
  const { app, poller } = await demoApp();
  const ctl = ctlFor(app, new MemoryBackend(), { gapMs: 5000 });
  await ctl.start('driving');
  const s = ctl.session;
  ctl.pause();
  const warnsBefore = ctl.warnings.length;
  ctl._lastTick = Date.now() - 20000; ctl._tick();
  const ev = s.events.toArray().filter(e => e.type === 'host_gap');
  assert.equal(ev.length, 1); assert.equal(ev[0].state, 'paused');
  assert.equal(ctl.warnings.length, warnsBefore, 'no warning while paused');
  await ctl.resume();
  ctl._lastTick = Date.now() - 20000; ctl._tick();
  assert.equal(s.events.toArray().filter(e => e.type === 'host_gap').at(-1).state, 'running');
  assert.ok(ctl.warnings.some(w => /did not run the logger/.test(w.text)));
  const meta = await ctl.stop();
  assert.equal(meta.gaps.hostGaps, 1);
  assert.equal(meta.status, STATUS.INCOMPLETE);
  await poller.stop();
});

test('charging profile: BCB mains phase voltages (raw constant 32000 on the ZE40) are not polled', async () => {
  const { resolveProfile } = await import('../js/logger/profiles.js');
  const r = resolveProfile('charging', await loadDb('ZOE'));
  for (const sid of ['793.62502c.24', '793.62502d.24', '793.62502e.24']) assert.ok(!r.entries.some(e => e.sid === sid), sid);
  assert.equal(r.entries.length, 34);
  assert.equal(r.jobs.size, 24);
});

test('database change while recording stops the session; recording is finalized INCOMPLETE', { timeout: 30000 }, async () => {
  const { app, poller } = await demoApp();
  const backend = new MemoryBackend();
  const ctl = ctlFor(app, backend);
  const session = await ctl.start('charging', { intervals: { fast: 300 } });
  await waitFor(() => session.samples.total > 5, 10000);
  app.db = await loadDb('ZOE');          // what App.reloadDb()/autoDetectCar() do
  await waitFor(() => ctl.status().state === 'idle', 5000);
  await poller.stop();
  const m = await backend.getSession(session.id);
  assert.equal(m.status, STATUS.INCOMPLETE);
  assert.equal(m.stopReason, 'database_changed');
  assert.ok(m.incompleteReasons.some(r => /database_changed/.test(r)));
  ctl.dispose();
});

test('with a sink, the in-memory ring is only a window: overflow there is not data loss', async () => {
  const db = await loadDb('ZOE');
  const poller = new Poller(db, null);
  poller.running = false;
  const got = [];
  const s = new LoggerSession({ poller, db, profile: 'driving', source: 'simulated', maxSamples: 3, watchdogMs: 0,
    sink: { sample: r => got.push(r), event: () => { throw new Error('sink broken'); } } });
  // drive _record directly through a decode of all entries
  s.lockedSource = 'simulated'; s._mono0 = 0; s.state = 'running';
  for (let i = 0; i < 10; i++) s._record(s.resolved.entries[0], { t: i, mono: i, timeBasis: 'decode', value: i, raw: i, quality: 'ok', fresh: true });
  assert.equal(got.length, 10);
  assert.equal(s.samples.size, 3);
  s.logEvent('host_hidden', {});
  const loss = s.dataLoss();
  assert.equal(loss.samplesDropped, 0);
  assert.equal(loss.sinkErrors, 1, 'a failing sink is counted, never thrown');
  assert.equal(loss.complete, false);
  assert.throws(() => s.logEvent('Bad Type'), TypeError);
});

test('history: list newest first and delete selected', async () => {
  const backend = new MemoryBackend();
  const app = { connected: false };
  const ctl = ctlFor(app, backend);
  for (const [id, t] of [['a', 1], ['b', 3], ['c', 2]]) {
    await backend.putSession({ id, startedAt: t, status: STATUS.COMPLETE, committed: { samples: 0 } });
    await backend.appendBatch({ sessionId: id, samples: [{ seq: 1, t, tMono: 0 }], events: [] });
  }
  assert.deepEqual((await ctl.list()).map(m => m.id), ['b', 'c', 'a']);
  await ctl.remove(['b', 'a']);
  assert.deepEqual((await ctl.list()).map(m => m.id), ['c']);
  assert.equal(await backend.countSamples('a'), 0);
  ctl.dispose();
});

test('controller: persistRequests=false never calls navigator.storage.persist() and adds no warning', { timeout: 30000 }, async () => {
  const { app, poller } = await demoApp();
  let calls = 0;
  const storage = { persist: async () => { calls++; return false; }, persisted: async () => false };
  const mk = persistRequests => ctlFor(app, new MemoryBackend(), { persistRequests, env: { document: null, window: null, navigator: { storage } } });
  const off = mk(false);
  await off.start('driving', { intervals: { fast: 300, medium: 500 } });
  assert.equal(await off.requestPersistence(), false);   // reports the known state, does not ask
  await off.stop();
  assert.equal(calls, 0);
  assert.ok(!off.warnings.some(w => /persistent storage/.test(w.text)));
  // default (browser) behaviour unchanged: asks and warns when refused
  const on = mk(undefined);
  await on.requestPersistence();
  assert.equal(calls, 1);
  assert.ok(on.warnings.some(w => /did not grant persistent storage/.test(w.text)));
  await poller.stop();
});
