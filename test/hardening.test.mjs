// Regression tests for the Phase 1 hardening review: source mixing, link loss,
// database/poller replacement, timestamp semantics, callback restoration and
// explicit data-loss reporting. Real Poller + scripted ELM stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDb, FakeElm, hex16, waitFor, sleep } from './helpers.mjs';
import { Poller } from '../js/core/poller.js';
import { ElmError } from '../js/device/elm327.js';
import { LoggerSession } from '../js/logger/session.js';
import { DemoTransport } from '../js/device/demo.js';
import { SerialTransport } from '../js/device/transport.js';
import { SAMPLE_COLUMNS } from '../js/logger/serialize.js';

const V = '7ec.623203.24', I = '7ec.623204.24';
const PROFILE = {
  id: 'hard', car: 'ZOE', intervals: { fast: 250, medium: 250, slow: 250, session: 1000, cells: 5000 },
  entries: [{ sid: V, tier: 'fast' }, { sid: I, tier: 'fast' }],
};
const healthy = (kind, id) => {
  if (id === '223203') return '623203' + hex16(743);
  if (id === '223204') return '623204' + hex16(32768 + 40);
  throw new ElmError('unexpected ' + id);
};
/** A scripted ELM that the session classifies by its transport object (no data is ever labelled by a fake). */
const elmWith = (transport, respond = healthy) => Object.assign(new FakeElm(respond), { transport, initialized: true });

const ownerJobs = (poller, s) => [...poller.jobs.values()].filter(j => [...j.owners.keys()].some(k => k.startsWith(s.owner + ':')));
const listenerCount = (db) => db.registry.getBySid(V).listeners.size + db.registry.getBySid(I).listeners.size;
const types = s => s.events.toArray().map(e => e.type);

/* ---------------------------------------------------------------- 1. sources */

test('a transport swap to another source pauses the session; nothing from it is recorded', async () => {
  const db = await loadDb();
  const poller = new Poller(db, elmWith(new DemoTransport()));
  const s = new LoggerSession({ poller, profile: PROFILE, watchdogMs: 0 }).start();
  poller.start();
  await waitFor(() => s.samples.size > 0);
  poller.elm = elmWith(new SerialTransport()); // a real dongle appears mid-session
  await waitFor(() => s.state === 'paused');
  await sleep(400);
  await poller.stop();
  assert.ok(s.samples.toArray().every(r => r.source === 'demo'));
  assert.deepEqual(s.sources, ['demo']);
  assert.ok(types(s).includes('transport_replaced'));
  assert.equal(s.events.toArray().find(e => e.type === 'pause').reason, 'transport_replaced');
  assert.ok(s.dataLoss().discardedDecodes + s.dataLoss().discardedJobs >= 1);
  assert.equal(s.dataLoss().complete, false);
  // resuming onto the vehicle transport is refused; the session stays paused
  assert.throws(() => s.resume(), /records "demo" only|contradicts/);
  assert.equal(s.state, 'paused');
  // back on a demo link (new instance): resume is allowed and logged
  poller.elm = elmWith(new DemoTransport());
  s.resume();
  assert.ok(types(s).includes('transport_reattached'));
  s.stop();
});

test('an unrecognised transport is never recorded as demo or vehicle', async () => {
  const db = await loadDb();
  const poller = new Poller(db, elmWith(new DemoTransport()));
  const s = new LoggerSession({ poller, profile: PROFILE, watchdogMs: 0 }).start();
  poller.elm = new FakeElm(healthy); // no transport → unknown
  assert.equal(s.checkHealth(), 'paused');
  assert.equal(s.events.toArray().find(e => e.type === 'transport_replaced').to, 'unknown');
  assert.throws(() => s.resume(), /unrecognised transport/);
  assert.equal(s.state, 'paused');
  s.stop();
  assert.equal(s.samples.size, 0);
});

/* ------------------------------------------------------- 2. link and context */

test('USB disconnect pauses via the watchdog; resume needs a re-initialised link', async () => {
  const db = await loadDb();
  let unplugged = false;
  const respond = (k, id) => { if (unplugged) throw new ElmError('NetworkError: The device has been lost.'); return healthy(k, id); };
  const elm = elmWith(new DemoTransport(), respond);
  const poller = new Poller(db, elm);
  const s = new LoggerSession({ poller, profile: PROFILE, watchdogMs: 30 }).start();
  poller.start();
  await waitFor(() => s.samples.size > 0);
  // what App.disconnect() / a USB unplug leaves behind
  unplugged = true;
  await poller.stop();
  elm.initialized = false;
  await waitFor(() => s.state === 'paused', 2000);
  assert.ok(types(s).includes('transport_disconnected'));
  assert.equal(s.events.toArray().find(e => e.type === 'pause').reason, 'transport_disconnected');
  assert.equal(ownerJobs(poller, s).length, 0);
  assert.throws(() => s.resume(), /not initialised/);
  assert.equal(s.state, 'paused');
  // reconnect: App.connect() installs a new initialised ELM and restarts the Poller
  poller.elm = elmWith(new DemoTransport());
  poller.start();
  s.resume();
  assert.ok(types(s).includes('transport_reattached'));
  const n = s.samples.total;
  await waitFor(() => s.samples.total > n);
  await poller.stop();
  s.stop();
  assert.ok(s.samples.toArray().every(r => r.source === 'demo'));
});

test('database switch (App.autoDetectCar/reloadDb) stops the session and cleans up the old Poller', async () => {
  const db = await loadDb();
  const poller = new Poller(db, elmWith(new DemoTransport()));
  const prevA = () => {}, prevE = () => {};
  poller.onActivity = prevA; poller.onError = prevE;
  const app = { poller, db };
  const base = listenerCount(db);
  const s = new LoggerSession({ poller, app, profile: PROFILE, watchdogMs: 20 }).start();
  poller.start();
  await waitFor(() => s.samples.size > 0);
  app.db = await loadDb('ZOE_Ph2');           // what autoDetectCar() does …
  app.poller = new Poller(app.db, poller.elm); // … followed by a new Poller
  await waitFor(() => s.state === 'stopped', 2000);
  await poller.stop();
  assert.equal(s.stopReason, 'database_changed');
  assert.ok(types(s).includes('database_changed'));
  assert.equal(ownerJobs(poller, s).length, 0);
  assert.equal(listenerCount(db), base);
  assert.equal(poller.onActivity, prevA);
  assert.equal(poller.onError, prevE);
  assert.equal(s.manifest().stopReason, 'database_changed');
});

test('poller replacement alone stops the session; a paused session also notices', async () => {
  const db = await loadDb();
  const poller = new Poller(db, elmWith(new DemoTransport()));
  const app = { poller, db };
  const s = new LoggerSession({ poller, app, profile: PROFILE, watchdogMs: 0 }).start();
  s.pause();
  app.poller = new Poller(db, poller.elm);
  assert.equal(s.checkHealth(), 'stopped');
  assert.equal(s.stopReason, 'poller_replaced');
  // and a session cannot start against a stale context
  const s2 = new LoggerSession({ poller, app, profile: PROFILE, watchdogMs: 0 });
  assert.throws(() => s2.start(), /poller replaced/);
  assert.equal(s2.state, 'idle');
});

/* ------------------------------------------------------------ 3. timestamps */

test('timestamps: host decode time from the session clock, job_end for failures, no ECU time column', async () => {
  const db = await loadDb();
  let now = 1_000_000, mono = 0;
  const clock = { now: () => now, mono: () => mono };
  const poller = new Poller(db, elmWith(new DemoTransport(), (k, id) => {
    now += 100; mono += 100;
    if (id === '223204') throw new ElmError('ECU refused 223204', '22');
    return healthy(k, id);
  }));
  const s = new LoggerSession({ poller, profile: PROFILE, clock, watchdogMs: 0 }).start();
  poller.start();
  await waitFor(() => s.samples.toArray().some(r => r.quality === 'error') && s.samples.toArray().some(r => r.quality === 'ok'));
  await poller.stop();
  s.stop();
  const ok = s.samples.toArray().find(r => r.quality === 'ok');
  const err = s.samples.toArray().find(r => r.quality === 'error');
  assert.equal(ok.timeBasis, 'decode');
  assert.equal(err.timeBasis, 'job_end');
  assert.ok(ok.t >= 1_000_000 && ok.t < 2_000_000, `t comes from the injected clock, got ${ok.t}`);
  assert.equal(ok.t % 100, 0);
  assert.equal(err.value, null);
  const m = s.manifest();
  assert.match(m.timing.ecu_acquisition_time, /^Not available/);
  assert.match(m.timing.time_basis.decode, /AFTER the ECU sampled/);
  assert.ok(SAMPLE_COLUMNS.includes('time_basis'));
  assert.ok(!SAMPLE_COLUMNS.some(c => /ecu_time|acquisition/.test(c)));
  assert.match(s.toCSV().split('\r\n')[1], /,(decode|job_end),simulated|,(decode|job_end),demo,/);
});

/* ------------------------------------------------ 4. cleanup and callbacks */

test('an exception in the app\'s onActivity handler is not logged as a data error', async () => {
  const db = await loadDb();
  const poller = new Poller(db, elmWith(new DemoTransport()));
  let n = 0;
  poller.onActivity = () => { if (++n === 1) throw new Error('ui blink failed'); };
  const s = new LoggerSession({ poller, profile: PROFILE, watchdogMs: 0 }).start();
  poller.start();
  await waitFor(() => s.samples.size >= 4);
  await poller.stop();
  s.stop();
  assert.equal(s.samples.toArray().filter(r => r.quality === 'error').length, 0);
  assert.equal(s.events.toArray().filter(e => e.type === 'callback_error').length, 1);
  assert.equal(s.stats().jobErrors, 0);
});

test('overwritten Poller callbacks are re-wrapped, reported as a gap, and restored on stop', async () => {
  const db = await loadDb();
  let fail = false;
  const poller = new Poller(db, elmWith(new DemoTransport(), (k, id) => { if (fail) throw new ElmError('CAN ERROR'); return healthy(k, id); }));
  const s = new LoggerSession({ poller, profile: PROFILE, watchdogMs: 0 }).start();
  const appError = () => {};
  poller.onError = appError;              // e.g. app code re-assigning the handler
  fail = true;
  poller.start();
  await sleep(200);                        // errors here are invisible to the logger …
  assert.equal(s.samples.size, 0);
  s.checkHealth();                         // … until the hooks are re-wrapped
  assert.ok(types(s).includes('hooks_reinstalled'));
  assert.equal(s.dataLoss().hookGaps, 1);
  await waitFor(() => s.samples.toArray().some(r => r.quality === 'error'), 25000);
  await poller.stop();
  s.stop();
  assert.equal(poller.onError, appError);  // the app's current handler is back
});

test('repeated pause/resume/stop and a failed start leave no subscriptions, listeners or hooks behind', async () => {
  const db = await loadDb();
  const poller = new Poller(db, elmWith(new DemoTransport()));
  const prevA = () => {}, prevE = () => {};
  poller.onActivity = prevA; poller.onError = prevE;
  const base = listenerCount(db);
  const s = new LoggerSession({ poller, profile: PROFILE, watchdogMs: 0 }).start();
  for (let k = 0; k < 3; k++) {
    s.pause();
    assert.equal(ownerJobs(poller, s).length, 0);
    assert.equal(listenerCount(db), base);
    s.resume();
    assert.equal(ownerJobs(poller, s).length, 2);
    assert.equal(listenerCount(db), base + 2);
  }
  s.stop();
  assert.equal(poller.jobs.size, 0);
  assert.equal(listenerCount(db), base);
  assert.equal(poller.onActivity, prevA);
  assert.equal(poller.onError, prevE);

  // start that fails half-way (a job the guard refuses) must unwind completely
  class TamperedPoller extends Poller {
    subscribe(...a) { super.subscribe(...a); for (const j of this.jobs.values()) if (j.type === 'diag') j.requestId = '2e3203'; }
  }
  const tp = new TamperedPoller(db, elmWith(new DemoTransport()));
  tp.onActivity = prevA; tp.onError = prevE;
  const bad = new LoggerSession({ poller: tp, profile: PROFILE, watchdogMs: 0 });
  assert.throws(() => bad.start(), /logger refused job/);
  assert.equal(bad.state, 'stopped');
  assert.equal(bad.stopReason, 'guard_violation');
  assert.equal(tp.jobs.size, 0);
  assert.equal(tp.onActivity, prevA);
  assert.equal(tp.onError, prevE);
  assert.equal(listenerCount(db), base);
  new LoggerSession({ poller: tp, profile: { ...PROFILE, entries: [{ sid: '42e.0', tier: 'fast' }] }, watchdogMs: 0 }).start().stop(); // poller is free again
});

test('the watchdog timer is cleared on stop', async () => {
  const db = await loadDb();
  const poller = new Poller(db, elmWith(new DemoTransport()));
  const s = new LoggerSession({ poller, profile: PROFILE, watchdogMs: 10 }).start();
  assert.ok(s._watchTimer);
  s.stop();
  assert.equal(s._watchTimer, null);
});

/* -------------------------------------------------------------- 5. data loss */

test('buffer overflow is reported as events, in dataLoss, in the manifest and in the file name', async () => {
  const db = await loadDb();
  const poller = new Poller(db, elmWith(new DemoTransport()));
  const s = new LoggerSession({ poller, profile: PROFILE, maxSamples: 3, maxEvents: 50, watchdogMs: 0 }).start();
  poller.start();
  await waitFor(() => s.samples.dropped >= 4);
  await poller.stop();
  s.stop();
  const ov = s.events.toArray().filter(e => e.type === 'buffer_overflow');
  assert.ok(ov.length >= 2, 'first drop, then after another `capacity` drops');
  assert.equal(ov[0].dropped, 1);
  assert.equal(ov[0].capacity, 3);
  assert.equal(ov[1].dropped, 4);
  const loss = s.dataLoss();
  assert.equal(loss.complete, false);
  assert.equal(loss.samplesDropped, s.samples.dropped);
  assert.equal(loss.oldestRetainedSampleSeq, s.samples.toArray()[0].seq);
  const m = s.manifest();
  assert.equal(m.dataLoss.complete, false);
  assert.ok(m.notices.some(n => n.startsWith('INCOMPLETE LOG')));
  assert.match(s.fileName('csv'), /-INCOMPLETE-/);
  assert.equal(s.events.toArray().find(e => e.type === 'stop').dataLoss.samplesDropped, s.samples.dropped);
});

test('event buffer overflow is counted too; a clean log says complete', async () => {
  const db = await loadDb();
  const poller = new Poller(db, elmWith(new DemoTransport(), () => { throw new ElmError('CAN ERROR'); }));
  const s = new LoggerSession({ poller, profile: PROFILE, maxEvents: 2, watchdogMs: 0 }).start();
  poller.start();
  await waitFor(() => s.events.dropped > 0);
  await poller.stop();
  s.stop();
  assert.ok(s.dataLoss().eventsDropped > 0);
  assert.equal(s.dataLoss().complete, false);

  const p2 = new Poller(db, elmWith(new DemoTransport()));
  const clean = new LoggerSession({ poller: p2, profile: PROFILE, watchdogMs: 0 }).start();
  p2.start();
  await waitFor(() => clean.samples.size >= 2);
  await p2.stop();
  clean.stop();
  assert.equal(clean.dataLoss().complete, true);
  assert.doesNotMatch(clean.fileName('csv'), /INCOMPLETE/);
});
