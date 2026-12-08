// LoggerSession against the REAL Poller with a scripted ELM stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDb, FakeElm, hex16, waitFor, sleep } from './helpers.mjs';
import { Poller } from '../js/core/poller.js';
import { ElmError } from '../js/device/elm327.js';
import { LoggerSession, detectSource } from '../js/logger/session.js';
import { DemoTransport } from '../js/device/demo.js';
import { SerialTransport } from '../js/device/transport.js';

const V = '7ec.623203.24', I = '7ec.623204.24', SOC = '42e.0';
const PROFILE = {
  id: 'unit', label: 'Unit test', car: 'ZOE',
  intervals: { fast: 250, medium: 250, slow: 250, session: 1000, cells: 5000 },
  entries: [{ sid: V, tier: 'fast' }, { sid: I, tier: 'fast' }, { sid: SOC, tier: 'fast' }],
};

/** respond: V = 371.5 V, I = +10 A, 42e frame with SOC raw 4000 (= 80 %). */
function healthy(kind, id) {
  if (kind === 'free' && id === '42e') return '7d00000000000000'; // bits 0-12 = 4000 → 80 %
  if (id === '223203') return '623203' + hex16(743);
  if (id === '223204') return '623204' + hex16(32768 + 40);
  throw new ElmError('unexpected request ' + id);
}

async function setup(respond = healthy, sessionOpts = {}) {
  const db = await loadDb('ZOE');
  const elm = new FakeElm(respond);
  const poller = new Poller(db, elm);
  const session = new LoggerSession({ poller, profile: PROFILE, source: 'simulated', ...sessionOpts });
  return { db, elm, poller, session };
}

test('lifecycle: start → pause → resume → stop with ownership and hook restore', async () => {
  const { poller, session } = await setup();
  const prevA = () => {}, prevE = () => {};
  poller.onActivity = prevA; poller.onError = prevE;
  assert.throws(() => session.pause(), /state "idle"/);
  session.start();
  assert.equal(session.state, 'running');
  assert.notEqual(poller.onActivity, prevA);
  const owned = () => [...poller.jobs.values()].filter(j => [...j.owners.keys()].some(k => k.startsWith(session.owner + ':')));
  assert.equal(owned().length, 3); // 223203, 223204, free 42e
  session.pause();
  assert.equal(session.state, 'paused');
  assert.equal(owned().length, 0);
  assert.equal(poller.jobs.size, 0);
  session.resume();
  assert.equal(owned().length, 3);
  session.stop();
  assert.equal(session.state, 'stopped');
  assert.equal(poller.jobs.size, 0);
  assert.equal(poller.onActivity, prevA);
  assert.equal(poller.onError, prevE);
  assert.deepEqual(session.events.toArray().map(e => e.type), ['start', 'pause', 'resume', 'stop']);
  assert.throws(() => session.start(), /state "stopped"/);
});

test('records timestamped fresh samples with ECU, SID, value, unit, source and quality', async () => {
  const { poller, session } = await setup();
  session.start();
  poller.start();
  await waitFor(() => session.samples.size >= 9);
  await poller.stop();
  session.stop();
  const rows = session.samples.toArray();
  const v = rows.find(r => r.sid === V);
  assert.equal(v.value, 371.5);
  assert.equal(v.raw, 743);
  assert.equal(v.unit, 'V');
  assert.equal(v.ecu, 'EVC');
  assert.equal(v.job, 'd:7ec.223203');
  assert.equal(v.quality, 'ok');
  assert.equal(v.fresh, true);
  assert.equal(v.source, 'simulated');
  assert.equal(rows.find(r => r.sid === I).value, 10);
  const soc = rows.find(r => r.sid === SOC);
  assert.equal(soc.value, 80);
  assert.equal(soc.ecu, 'EVC');
  assert.equal(soc.job, 'f:42e');
  // acquisition timing is preserved: wall time comes from the decode, mono time increases
  const field = session.db.registry.getBySid(V);
  // Field sets lastUpdated, then calls listeners; the logger stamps the response in that
  // listener, so the two host-clock reads can straddle a millisecond tick (flaky as `<=`).
  const skew = rows.filter(r => r.sid === V).at(-1).t - field.lastUpdated;
  assert.ok(Math.abs(skew) <= 5, `decode stamp within 5 ms of the field update, got ${skew} ms`);
  for (let k = 1; k < rows.length; k++) assert.ok(rows[k].tMono >= rows[k - 1].tMono);
  // repeated samples of one SID have distinct acquisition times
  const ts = rows.filter(r => r.sid === V).map(r => r.t);
  assert.equal(new Set(ts).size, ts.length);
});

test('short response → not_decoded, never a carried-over value', async () => {
  let short = false;
  const { poller, session } = await setup((kind, id) => {
    if (short && id === '223203') return '623203'; // positive answer but no data bytes
    return healthy(kind, id);
  });
  session.start();
  poller.start();
  await waitFor(() => session.samples.toArray().some(r => r.sid === V && r.quality === 'ok'));
  short = true;
  await waitFor(() => session.samples.toArray().some(r => r.sid === V && r.quality === 'not_decoded'));
  await poller.stop();
  session.stop();
  const nd = session.samples.toArray().filter(r => r.quality === 'not_decoded');
  assert.ok(nd.length > 0);
  for (const r of nd) {
    assert.equal(r.sid, V);
    assert.equal(r.value, null);
    assert.equal(r.fresh, false);
  }
  // the Field itself still holds the old value — the logger must not report it as current
  assert.equal(session.db.registry.getBySid(V).value, 371.5);
  assert.equal(session.latest(V).fresh, false);
  assert.equal(session.latest(V).quality, 'not_decoded');
});

test('ECU errors → error records + job_error events; other SIDs keep logging', async () => {
  const { poller, session } = await setup((kind, id) => {
    if (id === '223204') throw new ElmError('ECU refused 223204 (conditions not correct)', '22');
    return healthy(kind, id);
  });
  session.start();
  poller.start();
  await waitFor(() => session.samples.toArray().some(r => r.sid === I && r.quality === 'error'));
  await waitFor(() => session.samples.toArray().filter(r => r.sid === V && r.quality === 'ok').length >= 2);
  await poller.stop();
  session.stop();
  const err = session.samples.toArray().find(r => r.sid === I);
  assert.equal(err.quality, 'error');
  assert.equal(err.value, null);
  assert.equal(err.fresh, false);
  assert.match(err.error, /conditions not correct/);
  const ev = session.events.toArray().find(e => e.type === 'job_error');
  assert.equal(ev.job, 'd:7ec.223204');
  assert.equal(ev.nrc, '22');
  assert.ok(session.stats().jobErrors >= 1);
});

test('shares jobs with screens: no duplicate requests, never concurrent, screens unaffected', async () => {
  const { poller, session, elm } = await setup();
  poller.subscribe(V, 300, 'battery');          // a screen already polls V
  poller.subscribe('42e.44', 300, 'dashboard'); // and another field of frame 42e
  session.start();
  assert.equal(poller.jobs.size, 3);            // V, I and 42e — no duplicates
  poller.start();
  await sleep(900);
  await poller.stop();
  assert.equal(elm.maxInFlight, 1);
  // no request was repeated faster than the poller floor (80 ms)
  const byKey = new Map();
  for (const c of elm.calls) {
    const k = c.kind + c.id;
    if (byKey.has(k)) assert.ok(c.t - byKey.get(k) >= 75, `${k} repeated after ${c.t - byKey.get(k)} ms`);
    byKey.set(k, c.t);
  }
  session.stop();
  assert.equal(poller.jobs.size, 2);            // the screens' jobs survive the logger
  assert.ok(poller.jobs.has('d:7ec.223203'));
  assert.ok(poller.jobs.has('f:42e'));
  // the logger only ever caused read requests
  for (const c of elm.calls) if (c.kind === 'diag') assert.match(c.id, /^(21[0-9a-f]{2}|22[0-9a-f]{4})$/);
});

test('paused sessions record nothing even while screens keep the shared job running', async () => {
  const { poller, session } = await setup();
  poller.subscribe(V, 250, 'battery');
  session.start();
  poller.start();
  await waitFor(() => session.samples.size > 0);
  session.pause();
  const n = session.samples.size;
  await sleep(600);
  assert.equal(session.samples.size, n);
  session.resume();
  await waitFor(() => session.samples.size > n);
  await poller.stop();
  session.stop();
});

test('bounded storage drops the oldest samples', async () => {
  const { poller, session } = await setup(healthy, { maxSamples: 10 });
  session.start();
  poller.start();
  await waitFor(() => session.samples.total >= 25);
  await poller.stop();
  session.stop();
  assert.equal(session.samples.size, 10);
  assert.ok(session.stats().samplesDropped >= 15);
  assert.equal(session.samples.toArray()[0].seq, session.samples.total - 9);
});

test('freshness of latest() expires after the stale limit', async () => {
  const { poller, session } = await setup();
  session.start();
  poller.start();
  await waitFor(() => session.latest(V));
  const l = session.latest(V);
  assert.equal(l.fresh, true);
  assert.equal(l.staleAfterMs, 5250); // max(2 × 250, 250 + 5000)
  assert.equal(session.latest(V, l.t + 5251).fresh, false);
  assert.equal(session.snapshot().length, 3);
  await poller.stop();
  session.stop();
  assert.equal(session.latest(V).fresh, false); // nothing is fresh once the session stopped
});

test('source must be honest: unknown transports may only be "simulated"', async () => {
  const db = await loadDb('ZOE');
  const poller = new Poller(db, new FakeElm(healthy));
  assert.throws(() => new LoggerSession({ poller, profile: PROFILE }).start(), /unrecognised transport/);
  assert.throws(() => new LoggerSession({ poller, profile: PROFILE, source: 'vehicle' }).start(), /requires its real transport/);
  assert.throws(() => new LoggerSession({ poller, profile: PROFILE, source: 'demo' }).start(), /requires its real transport/);
  assert.throws(() => new LoggerSession({ poller, profile: PROFILE, source: 'bogus' }), RangeError);
  assert.equal(detectSource({ transport: new DemoTransport() }), 'demo');
  assert.equal(detectSource({ transport: new SerialTransport() }), 'vehicle');
  assert.equal(detectSource({ transport: {} }), null);
  const demoPoller = new Poller(db, { transport: new DemoTransport() });
  assert.throws(() => new LoggerSession({ poller: demoPoller, profile: PROFILE, source: 'vehicle' }).start(), /contradicts/);
  const s = new LoggerSession({ poller: demoPoller, profile: PROFILE, watchdogMs: 0 }).start();
  assert.equal(s.lockedSource, 'demo');
  s.stop();
});

test('only one active logger per poller', async () => {
  const { poller, session } = await setup();
  session.start();
  const second = new LoggerSession({ poller, profile: PROFILE, source: 'simulated' });
  assert.throws(() => second.start(), /already active/);
  session.stop();
  second.start();
  second.stop();
});

test('manifest, CSV and JSONL export carry source and decode metadata', async () => {
  const { poller, session } = await setup();
  session.start();
  poller.start();
  await waitFor(() => session.samples.size >= 3);
  await poller.stop();
  session.stop();
  const m = session.manifest();
  assert.deepEqual(m.sources, ['simulated']);
  assert.equal(m.containsVehicleData, false);
  assert.ok(m.notices[0].startsWith('SIMULATED DATA'));
  const pv = m.parameters.find(p => p.sid === V);
  assert.deepEqual([pv.resolution, pv.offset, pv.unit, pv.request, pv.ecu], [0.5, 0, 'V', '223203', 'EVC']);
  const csv = session.toCSV().trim().split('\r\n');
  assert.equal(csv.length, session.samples.size + 1);
  for (const line of csv.slice(1)) assert.match(line, /,simulated,unit,/);
  const jl = session.toJSONL().trim().split('\n').map(JSON.parse);
  assert.equal(jl[0].record, 'manifest');
  assert.equal(jl.filter(r => r.record === 'sample').length, session.samples.size);
  assert.match(session.fileName('csv'), /^zoeweb-unit-SIMULATED-\d{8}T\d{6}Z\.csv$/);
});
