import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDb } from './helpers.mjs';
import { ReadOnlyGuard, GuardError, GUARD_CODES, classifyRequest } from '../js/logger/guard.js';
import { Sid } from '../js/core/sid.js';

const db = await loadDb('ZOE', { shared: true });
const guard = new ReadOnlyGuard(db);

test('classifyRequest allows only exact-length 21xx / 22xxxx reads', () => {
  assert.equal(classifyRequest('2101').allowed, true);
  assert.equal(classifyRequest('2141').allowed, true);
  assert.equal(classifyRequest('223203').allowed, true);
  assert.equal(classifyRequest('22F18A').allowed, true);
  for (const bad of ['21', '210', '21011', '2232', '22320301', '']) {
    assert.equal(classifyRequest(bad).allowed, false, bad);
    assert.equal(classifyRequest(bad).code, GUARD_CODES.MALFORMED_REQUEST, bad);
  }
});

test('classifyRequest rejects writes, resets, session control and other unsafe services', () => {
  const cases = {
    '10c0': 'session', '1003': 'session', '1101': 'reset', '14ffffff': 'clear', '04': 'clear',
    '190209': 'dtc', '2701': 'security', '280103': 'comm', '2e010110': 'write', '2f300003': 'io',
    '3001': 'io', '3101ff00': 'routine', '3b0101': 'write', '3e00': 'tester', '8502': 'dtc-setting',
    '3400': 'download',
  };
  for (const req of Object.keys(cases)) {
    const r = classifyRequest(req);
    assert.equal(r.allowed, false, req);
    assert.equal(r.code, GUARD_CODES.FORBIDDEN_SERVICE, req);
  }
  assert.equal(classifyRequest('a0').code, GUARD_CODES.UNKNOWN_SERVICE);
  assert.equal(classifyRequest('999999').code, GUARD_CODES.PLACEHOLDER_REQUEST);
  assert.equal(classifyRequest('zz01').code, GUARD_CODES.MALFORMED_REQUEST);
  assert.equal(classifyRequest('2 1 0 1').code, GUARD_CODES.MALFORMED_REQUEST);
});

test('checkSid accepts known read-only diag and free-frame fields', () => {
  const v = guard.checkSid(Sid.TractionBatteryVoltage);
  assert.equal(v.ok, true);
  assert.equal(v.kind, 'diag');
  assert.equal(v.ecuName, 'EVC');
  assert.equal(v.request, '223203');
  assert.equal(v.jobKey, 'd:7ec.223203');
  const soc = guard.checkSid('42E.0'); // case-insensitive
  assert.equal(soc.ok, true);
  assert.equal(soc.kind, 'free');
  assert.equal(soc.jobKey, 'f:42e');
  assert.equal(guard.checkSid('7bb.6141.16').request, '2141');
});

test('checkSid rejects unknown, virtual and non-read fields from the database', () => {
  assert.equal(guard.checkSid('7bb.6141.99999').code, GUARD_CODES.UNKNOWN_SID);
  assert.equal(guard.checkSid('nonsense').code, GUARD_CODES.UNKNOWN_SID);
  assert.equal(guard.checkSid(Sid.DcPowerIn).code, GUARD_CODES.VIRTUAL_FIELD);
  // every field in the DB that sits on a control/write service must be rejected
  const nonRead = db.registry.all.filter(f => f.isIsoTp && !/^(21..|22....)$/.test(f.requestId));
  assert.ok(nonRead.length > 300, 'expected the Ph1 DB to define control-service fields');
  for (const f of nonRead) assert.equal(guard.checkSid(f.sid).ok, false, `${f.sid} (${f.requestId})`);
});

test('every accepted field in the Ph1 database maps to a read-only request', () => {
  let accepted = 0;
  for (const f of db.registry.all) {
    const r = guard.checkSid(f.sid);
    if (!r.ok) continue;
    accepted++;
    if (r.kind === 'diag') assert.match(r.request, /^(21[0-9a-f]{2}|22[0-9a-f]{4})$/);
  }
  assert.ok(accepted > 8000);
});

test('assertSid throws GuardError with a code', () => {
  assert.throws(() => guard.assertSid('7bb.6141.99999'), e => e instanceof GuardError && e.code === GUARD_CODES.UNKNOWN_SID);
});

test('checkSid warns that BCB-OBC is marked session-required', () => {
  const r = guard.checkSid(Sid.SupervisorState);
  assert.equal(r.ok, true);
  assert.equal(r.ecuName, 'BCB-OBC');
  assert.equal(r.warnings.length, 1);
});

test('checkRequest validates the ECU address pair and the service', () => {
  const evc = db.ecuByMnemonic('EVC');
  assert.equal(guard.checkRequest(evc, '223203').ok, true);
  assert.equal(guard.checkRequest(evc, '2e010110').code, GUARD_CODES.FORBIDDEN_SERVICE);
  assert.equal(guard.checkRequest({ toIdHex: '7e4', fromIdHex: '7ff' }, '223203').code, GUARD_CODES.UNKNOWN_ECU);
  assert.equal(guard.checkRequest({ toIdHex: '7e0', fromIdHex: '7ec' }, '223203').code, GUARD_CODES.ECU_MISMATCH);
});

test('checkJob validates Poller job objects', () => {
  assert.equal(guard.checkJob({ type: 'free', frameIdHex: '42e' }).ok, true);
  assert.equal(guard.checkJob({ type: 'free', frameIdHex: '7ff' }).ok, false);
  assert.equal(guard.checkJob({ type: 'diag', frameIdHex: '7bb', requestId: '2141' }).ok, true);
  assert.equal(guard.checkJob({ type: 'diag', frameIdHex: '7bb', requestId: '14ffffff' }).ok, false);
  assert.equal(guard.checkJob({ type: 'other' }).ok, false);
});

test('Ph2 placeholders (999999) are rejected; 29-bit ECUs are accepted', async () => {
  const ph2 = await loadDb('ZOE_Ph2', { shared: true });
  const g2 = new ReadOnlyGuard(ph2);
  assert.equal(g2.checkSid(Sid.HvKilometers).code, GUARD_CODES.PLACEHOLDER_REQUEST);
  const v = g2.checkSid(Sid.TractionBatteryVoltage);
  assert.equal(v.ok, true);
  assert.equal(v.ecuName, 'LBC');
  assert.equal(v.request, '229005');
});
