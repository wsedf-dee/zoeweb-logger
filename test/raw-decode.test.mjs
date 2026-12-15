// Phase C (B2): raw rows of the native recorder → logger records (js/logger/raw-decode.js).
// The decoder must produce what the real LoggerSession produces for the same responses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadDb, FakeElm, ROOT } from './helpers.mjs';
import { Poller } from '../js/core/poller.js';
import { ElmError } from '../js/device/elm327.js';
import { LoggerSession } from '../js/logger/session.js';
import { PROFILES, resolveProfile } from '../js/logger/profiles.js';
import { RawDecoder, buildJobPlan, hexToBin, nativeEvent } from '../js/logger/raw-decode.js';
import { SAMPLE_COLUMNS, NATIVE_SAMPLE_COLUMNS, sampleRow } from '../js/logger/serialize.js';

/** Deterministic bytes (xorshift), so the test is reproducible. */
function prng(seed) {
  let x = seed >>> 0 || 1;
  return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x & 0xff; };
}
const hex = bytes => bytes.map(b => b.toString(16).padStart(2, '0')).join('');

/**
 * Responses per job, cycling through: valid random data, all-ones (unavailable),
 * one byte too short (not_decoded for the last fields), NO DATA, NRC.
 */
function responder(db) {
  const rnd = prng(0xC0FFEE);
  const n = new Map();
  const bytesFor = fields => Math.ceil((Math.max(...fields.map(f => f.to)) + 1) / 8);
  return (kind, id, ecu) => {
    const key = kind === 'free' ? `f:${id}` : `d:${ecu.fromIdHex}.${id}`;
    const i = (n.get(key) || 0); n.set(key, i + 1);
    const fields = kind === 'free' ? db.registry.fieldsForFreeFrame(id)
      : db.registry.fieldsForResponse(ecu.fromIdHex, ((parseInt(id.slice(0, 2), 16) + 0x40).toString(16) + id.slice(2)));
    const len = bytesFor(fields);
    const prefix = kind === 'free' ? [] : [parseInt(id.slice(0, 2), 16) + 0x40, ...id.slice(2).match(/../g).map(h => parseInt(h, 16))];
    const body = () => Array.from({ length: len - prefix.length }, rnd);
    switch (i % 5) {
      case 0: return hex([...prefix, ...body()]);
      case 1: return hex([...prefix, ...Array(len - prefix.length).fill(0xff)]);
      case 2: return hex([...prefix, ...body()].slice(0, Math.max(prefix.length, len - 1)));
      case 3: throw new ElmError('NO DATA');
      default: throw new ElmError('negative response: request out of range (31)', '31');
    }
  };
}

/** Run the real LoggerSession on the real Poller; log every response as the native recorder would store it. */
async function recordBoth(profileId, { cycles = 10 } = {}) {
  const db = await loadDb('ZOE');
  const respond = responder(db);
  const raw = [];
  let mono = 1000;
  const elm = new FakeElm((kind, id, ecu) => {
    const jobKey = kind === 'free' ? `f:${id}` : `d:${ecu.fromIdHex}.${id}`;
    const row = { seq: raw.length + 1, jobKey, requestSentMs: 1_700_000_000_000 + mono, requestSentMono: mono,
      responseEndMs: 1_700_000_000_000 + mono + 40, responseEndMono: mono + 40, outcome: 'ok', errorText: null, payloadHex: null };
    mono += 100;
    raw.push(row);
    try {
      row.payloadHex = respond(kind, id, ecu);
      return row.payloadHex;
    } catch (e) {
      row.outcome = e.nrc ? 'nrc' : 'no_data';
      row.errorText = e.message;
      throw e;
    }
  }, { latencyMs: 0 });
  const poller = new Poller(db, elm);
  const session = new LoggerSession({ poller, profile: profileId, source: 'simulated', watchdogMs: 0 });
  session.start();
  // every job of the profile due at once: lower all intervals so the test is fast
  for (const j of poller.jobs.values()) { j.interval = 0; for (const k of j.owners.keys()) j.owners.set(k, 0); }
  const target = session.resolved.jobs.size * cycles;
  poller.start();
  while (raw.length < target) await new Promise(r => setTimeout(r, 5));
  await poller.stop();
  session.stop();
  return { db, session, raw };
}

const comparable = r => ({
  seq: r.seq, source: r.source, profile: r.profile, ecu: r.ecu, sid: r.sid, name: r.name, value: r.value,
  unit: r.unit, quality: r.quality, fresh: r.fresh, job: r.job, error: r.error,
});

for (const profileId of Object.keys(PROFILES)) {
  test(`raw decode equals the live LoggerSession records (${profileId} profile, all outcomes)`, async () => {
    const { db, session, raw } = await recordBoth(profileId);
    const live = session.samples.toArray();
    const dec = new RawDecoder(resolveProfile(profileId, db),
      { db, mono0: raw[0].requestSentMono, source: 'simulated' });
    const out = raw.flatMap(r => dec.decode(r));
    assert.ok(live.length > 50, `enough records (${live.length})`);
    assert.equal(out.length, live.length);
    assert.deepEqual(out.map(comparable), live.map(comparable));
    for (let i = 0; i < out.length; i++) {
      const a = out[i], b = live[i];
      // the same moments: decode ↔ response, job_end ↔ job_end
      assert.equal(a.timeBasis, b.timeBasis === 'decode' ? 'response' : 'job_end');
      // an unavailable record never carries an earlier response's raw value
      if (a.quality === 'unavailable') assert.equal(a.raw, null);
      else assert.equal(a.raw, b.raw, `raw of ${a.sid} seq ${a.seq}`);
      assert.equal(a.acq, 'native');
      assert.ok(a.responseEndMs >= a.requestSentMs);
    }
    const q = new Set(out.map(r => r.quality));
    for (const want of ['ok', 'unavailable', 'not_decoded', 'error']) assert.ok(q.has(want), `covers ${want}`);
    const c = session._counts;
    assert.deepEqual(dec.counts, { ok: c.ok, unavailable: c.unavailable, not_decoded: c.not_decoded, error: c.error, jobs: c.jobs, jobErrors: c.jobErrors });
  });
}

test('raw decode: time fields come from the native stamps; discarded rows give no record and are counted', async () => {
  const db = await loadDb('ZOE');
  const resolved = resolveProfile('charging', db);
  const dec = new RawDecoder(resolved, { db, mono0: 500 });
  const [key] = resolved.jobs.keys();
  const discarded = dec.decode({ seq: 1, jobKey: key, requestSentMs: 10, requestSentMono: 600, responseEndMs: 20, responseEndMono: 610, outcome: 'discarded' });
  assert.deepEqual(discarded, []);
  assert.equal(dec.discardedJobs, 1);
  const recs = dec.decode({ seq: 2, jobKey: key, requestSentMs: 1000, requestSentMono: 700, responseEndMs: 1033, responseEndMono: 733, outcome: 'timeout', errorText: null });
  assert.ok(recs.length > 0);
  for (const r of recs) {
    assert.equal(r.t, 1033);
    assert.equal(r.tMono, 233);
    assert.equal(r.requestSentMs, 1000);
    assert.equal(r.quality, 'error');
    assert.equal(r.error, 'TIMEOUT');
    assert.equal(r.source, 'vehicle');
  }
  assert.equal(recs[0].seq, 1);   // discarded rows take no seq
  assert.deepEqual(dec.decode({ seq: 3, jobKey: 'd:7ec.229999', outcome: 'ok', payloadHex: '' }), []);
  assert.equal(dec.unknownJobs, 1);
  assert.throws(() => dec.decode({ seq: 4, jobKey: key, outcome: 'weird' }), /unknown outcome/);
});

test('raw decode never touches the registry fields the screens show', async () => {
  const db = await loadDb('ZOE');
  const resolved = resolveProfile('driving', db);
  const en = resolved.entries.find(e => e.field.isIsoTp);
  let fired = 0;
  en.field.listeners.add(() => fired++);
  const before = en.field.value;
  const dec = new RawDecoder(resolved, { db, mono0: 0 });
  const recs = dec.decode({ seq: 1, jobKey: en.jobKey, requestSentMs: 1, requestSentMono: 1, responseEndMs: 2, responseEndMono: 2, outcome: 'ok', payloadHex: '62' + en.field.requestId.slice(2) + '00'.repeat(64) });
  assert.ok(recs.some(r => r.sid === en.sid && r.quality === 'ok'));
  assert.equal(fired, 0);
  assert.ok(Object.is(en.field.value, before));
});

test('job plan: what the Poller would request, the battery serial never; matches the shared plan fixture', async () => {
  const db = await loadDb('ZOE');
  const fixture = JSON.parse(await readFile(join(ROOT, 'test/fixtures/job-plans.json'), 'utf8'));
  const plans = {};
  for (const id of Object.keys(PROFILES)) {
    const resolved = resolveProfile(id, db);
    const plan = buildJobPlan(resolved, db, { appVersion: 'fixture' });
    plans[id] = plan;
    assert.equal(plan.planVersion, 1);
    assert.equal(plan.car, 'ZOE');
    assert.deepEqual(plan.jobs.map(j => j.key), [...resolved.jobs.keys()]);
    for (const j of plan.jobs) {
      assert.ok(j.intervalMs >= 80);
      if (j.type === 'diag') {
        assert.match(j.requestId, /^(21[0-9a-f]{2}|22[0-9a-f]{4})$/);
        assert.equal(j.key, `d:${j.frameIdHex}.${j.requestId}`);
        assert.equal(j.toIdHex, db.ecuByFromId(j.frameIdHex).toIdHex.toLowerCase());
        assert.notEqual(j.key, 'd:7bb.2162');
      } else {
        assert.equal(j.key, `f:${j.frameIdHex}`);
      }
    }
  }
  // the JVM test (JobPlanTest) parses the same file with JobPlan.parse
  assert.deepEqual(plans, fixture.plans, 'test/fixtures/job-plans.json is out of date: regenerate it');
});

test('native CSV columns are appended; web rows keep exactly the old keys', () => {
  assert.deepEqual(NATIVE_SAMPLE_COLUMNS.slice(0, SAMPLE_COLUMNS.length), [...SAMPLE_COLUMNS]);
  assert.deepEqual(NATIVE_SAMPLE_COLUMNS.slice(SAMPLE_COLUMNS.length), ['request_sent_ms', 'response_end_ms']);
  const web = sampleRow({ seq: 1, t: 0, tMono: 0, timeBasis: 'decode', source: 'demo' });
  assert.deepEqual(Object.keys(web), [...SAMPLE_COLUMNS]);
  const nat = sampleRow({ seq: 1, t: 0, tMono: 0, timeBasis: 'response', source: 'vehicle', acq: 'native', requestSentMs: 5, responseEndMs: 9 });
  assert.deepEqual(Object.keys(nat), [...NATIVE_SAMPLE_COLUMNS]);
  assert.equal(nat.request_sent_ms, 5);
});

test('native events: detail flattened, core fields win, time relative to the start', () => {
  const ev = nativeEvent({ seq: 4, t: 1000, mono: 750, type: 'pause', detail: { reason: 'transport_disconnected', type: 'x', seq: 99 } }, 500);
  assert.deepEqual(ev, { reason: 'transport_disconnected', type: 'pause', seq: 4, t: 1000, tMono: 250, source: 'vehicle' });
});

test('hexToBin matches the Poller', () => {
  assert.equal(hexToBin('a5'), '10100101');
  assert.equal(hexToBin(''), '');
});
