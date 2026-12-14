import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDb } from './helpers.mjs';
import {
  PROFILES, CELL_VOLTAGE_SIDS, MODULE_TEMPERATURE_SIDS, BALANCING_SIDS,
  resolveProfile, resolveIntervals, DEFAULT_INTERVALS,
} from '../js/logger/profiles.js';
import { GuardError } from '../js/logger/guard.js';

const db = await loadDb('ZOE', { shared: true });

for (const id of Object.keys(PROFILES)) {
  test(`profile "${id}": every SID resolves in assets/ZOE and passes the read-only guard`, () => {
    const r = resolveProfile(id, db);
    assert.equal(r.rejected.length, 0);
    assert.ok(r.entries.length > 0);
    for (const en of r.entries) {
      if (en.kind === 'diag') assert.match(en.request, /^(21[0-9a-f]{2}|22[0-9a-f]{4})$/, en.sid);
      assert.ok(db.registry.getBySid(en.sid), en.sid);
    }
  });
}

test('cell voltage SIDs are the 96 LBC 2141/2142 cell fields, 1 mV resolution', () => {
  assert.equal(CELL_VOLTAGE_SIDS.length, 96);
  assert.equal(new Set(CELL_VOLTAGE_SIDS).size, 96);
  CELL_VOLTAGE_SIDS.forEach((sid, i) => {
    const f = db.registry.getBySid(sid);
    assert.ok(f, sid);
    assert.equal(f.requestId, i < 62 ? '2141' : '2142');
    assert.equal(f.unit, 'V');
    assert.equal(f.resolution, 0.001);
    assert.match(f.name, /cell/i);
    assert.equal(f.to - f.from, 15);
  });
  assert.equal(MODULE_TEMPERATURE_SIDS.length, 12);
  assert.equal(BALANCING_SIDS.length, 12);
  for (const s of [...MODULE_TEMPERATURE_SIDS, ...BALANCING_SIDS]) assert.ok(db.registry.getBySid(s), s);
});

test('battery profile: the 96 cells cost exactly two Poller jobs (2141 + 2142)', () => {
  const r = resolveProfile('battery', db);
  const cellJobs = new Set(r.entries.filter(e => e.tier === 'cells').map(e => e.jobKey));
  assert.deepEqual([...cellJobs].sort(), ['d:7bb.2141', 'd:7bb.2142']);
  assert.equal(r.jobs.get('d:7bb.2141').sids.length, 62);
  assert.equal(r.jobs.get('d:7bb.2142').sids.length, 36); // 34 cells + sum + pack voltage
});

test('cell interval is configurable within 5–60 s and rejected outside', () => {
  for (const ms of [5000, 15000, 60000]) {
    const r = resolveProfile('battery', db, { intervals: { cells: ms } });
    assert.equal(r.jobs.get('d:7bb.2141').intervalMs, ms);
    assert.equal(r.jobs.get('d:7bb.2142').intervalMs, ms);
  }
  for (const ms of [4999, 60001, NaN, -1]) {
    assert.throws(() => resolveProfile('battery', db, { intervals: { cells: ms } }), RangeError, String(ms));
  }
});

test('interval overrides are validated per tier', () => {
  const iv = resolveIntervals(PROFILES.charging, { fast: 1000, medium: 5000 });
  assert.equal(iv.fast, 1000);
  assert.equal(iv.medium, 5000);
  assert.equal(iv.cells, DEFAULT_INTERVALS.cells);
  assert.throws(() => resolveIntervals(PROFILES.charging, { fast: 50 }), RangeError);
  assert.throws(() => resolveIntervals(PROFILES.charging, { turbo: 1000 }), RangeError);
});

test('shared requests collapse into one job with the fastest interval', () => {
  const r = resolveProfile('charging', db);
  const j42e = r.jobs.get('f:42e');
  assert.equal(j42e.sids.length, 4);
  assert.equal(j42e.intervalMs, r.intervals.fast);
  const j2103 = r.jobs.get('d:7bb.2103');
  assert.equal(j2103.sids.length, 3);
  assert.ok(r.jobs.size < r.entries.length);
});

test('charging profile surfaces the BCB session-required warning', () => {
  const r = resolveProfile('charging', db);
  assert.ok(r.warnings.some(w => /BCB-OBC/.test(w)));
});

test('profiles refuse a database for another car (strict) and report rejections otherwise', async () => {
  const ph2 = await loadDb('ZOE_Ph2', { shared: true });
  assert.throws(() => resolveProfile('charging', ph2), GuardError);
  const loose = resolveProfile('charging', ph2, { strict: false });
  assert.ok(loose.rejected.length > 0);
});

test('unknown profile and unknown SID in a custom profile are refused', () => {
  assert.throws(() => resolveProfile('nope', db), RangeError);
  const custom = { id: 'x', car: 'ZOE', entries: [{ sid: '7bb.6141.16', tier: 'cells' }, { sid: '7ec.999999.24', tier: 'fast' }] };
  assert.throws(() => resolveProfile(custom, db), GuardError);
  const write = { id: 'w', car: 'ZOE', entries: [{ sid: '7bb.6141.16', tier: 'fast' }] };
  assert.equal(resolveProfile(write, db).entries.length, 1);
});

test('the battery serial number (LBC 2162) is never recorded, by any profile', async () => {
  const { IDENTIFYING_DATA } = await import('../js/logger/profiles.js');
  const db = await loadDb('ZOE');
  for (const [id, p] of Object.entries(PROFILES)) {
    assert.ok(!p.entries.some(en => en.sid.startsWith('7bb.6162.')), `${id} lists a 2162 field`);
    const r = resolveProfile(id, db, { strict: false });
    assert.ok(![...r.jobs.keys()].includes('d:7bb.2162'), `${id} polls 2162`);
  }
  // a custom profile that asks for it: rejected (strict throws, non-strict drops it)
  const custom = { id: 'custom', car: 'ZOE', entries: [{ sid: '7bb.6162.16', tier: 'session' }, { sid: '7bb.6103.192', tier: 'medium' }] };
  assert.throws(() => resolveProfile(custom, db), /identifying data/);
  const r = resolveProfile(custom, db, { strict: false });
  assert.deepEqual(r.rejected.map(x => [x.sid, x.code]), [['7bb.6162.16', IDENTIFYING_DATA]]);
  assert.deepEqual(r.entries.map(x => x.sid), ['7bb.6103.192']);
});
