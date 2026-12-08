// End-to-end: LoggerSession + real Poller + real Elm327 + bundled DemoTransport.
// DemoTransport SYNTHESIZES values — these tests check plumbing, safety and
// labelling, never vehicle behaviour.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDb, waitFor, sleep } from './helpers.mjs';
import { Poller } from '../js/core/poller.js';
import { Elm327 } from '../js/device/elm327.js';
import { DemoTransport } from '../js/device/demo.js';
import { LoggerSession } from '../js/logger/session.js';
import { CELL_VOLTAGE_SIDS } from '../js/logger/profiles.js';

/** Connect a demo "car" exactly the way App.connect() does, recording every line sent. */
async function demoRig() {
  const db = await loadDb('ZOE');
  const transport = new DemoTransport();
  transport.db = db;
  const sent = [];
  const write = transport.write.bind(transport);
  transport.write = async str => { for (const l of str.split('\r')) if (l.trim()) sent.push(l.trim().toLowerCase()); return write(str); };
  const elm = new Elm327(transport);
  await elm.init();
  const errors = [];
  const poller = new Poller(db, elm);
  poller.onError = (job, e) => errors.push(`${job.key}: ${e.message}`);
  return { db, transport, elm, poller, sent, errors };
}

/** The UDS/KWP payloads the ELM was asked to transmit (manual ISO-TP single frames). */
function diagPayloads(sent) {
  return sent.filter(l => /^[0-9a-f]+$/.test(l)).map(l => {
    assert.equal(l[0], '0', `only single-frame requests expected, got ${l}`);
    return l.substring(2, 2 + parseInt(l[1], 16) * 2);
  });
}

test('charging profile on demo: read-only traffic, no overlap, every row labelled demo', { timeout: 30000 }, async () => {
  const { poller, sent, errors } = await demoRig();
  const initLines = sent.length;
  const session = new LoggerSession({ poller, profile: 'charging', intervals: { fast: 500, medium: 1000 } });
  session.start();
  poller.start();
  // every parameter of the profile has been acquired (or explicitly failed) at least once
  await waitFor(() => session.resolved.entries.every(en => session.latest(en.sid)), 20000);
  await poller.stop();
  session.stop();

  const traffic = sent.slice(initLines);
  const payloads = diagPayloads(traffic);
  assert.ok(payloads.length >= 15, `only ${payloads.length} diag requests`);
  for (const p of payloads) assert.match(p, /^(21[0-9a-f]{2}|22[0-9a-f]{4})$/, `non-read request ${p}`);
  // the only AT commands after init are addressing/monitoring, never resets or protocol changes beyond 11-bit
  for (const l of traffic.filter(x => x.startsWith('at'))) assert.match(l, /^at(sh|cra|fcsh|ma|ar|sp6)/, l);
  assert.equal(errors.filter(e => /overlapping/.test(e)).length, 0);

  const rows = session.samples.toArray();
  assert.ok(rows.length >= session.resolved.entries.length);
  const okShare = rows.filter(r => r.quality === 'ok').length / rows.length;
  assert.ok(okShare > 0.9, `demo should answer nearly everything, ok share ${okShare}`);
  assert.ok(rows.every(r => r.source === 'demo'));
  const m = session.manifest();
  assert.deepEqual(m.sources, ['demo']);
  assert.equal(m.containsVehicleData, false);
  assert.match(m.notices[0], /^DEMO DATA/);
  assert.match(session.fileName('jsonl'), /-DEMO-/);
  const csvRows = session.toCSV().trim().split('\r\n').slice(1);
  assert.ok(csvRows.every(l => l.split(',')[4] === 'demo'));
  // the BCB session-required warning is recorded, and no session was opened
  assert.ok(session.events.toArray().some(e => e.type === 'guard_warning' && /BCB-OBC/.test(e.message)));
  assert.ok(!payloads.some(p => p.startsWith('10') || p.startsWith('3e')));
});

test('battery profile on demo: 96 cell voltages from exactly two requests at the configured interval', { timeout: 30000 }, async () => {
  const { poller, sent } = await demoRig();
  const initLines = sent.length;
  const session = new LoggerSession({ poller, profile: 'battery', intervals: { cells: 5000 } });
  session.start();
  assert.equal(poller.jobs.get('d:7bb.2141').interval, 5000);
  assert.equal(poller.jobs.get('d:7bb.2142').interval, 5000);
  poller.start();
  const cellSet = new Set(CELL_VOLTAGE_SIDS);
  await waitFor(() => new Set(session.samples.toArray().filter(r => cellSet.has(r.sid) && r.quality === 'ok').map(r => r.sid)).size === 96, 20000);
  await sleep(300);
  await poller.stop();
  session.stop();

  const payloads = diagPayloads(sent.slice(initLines));
  assert.equal(payloads.filter(p => p === '2141').length, 1, 'one 2141 request within the 5 s cell interval');
  assert.equal(payloads.filter(p => p === '2142').length, 1, 'one 2142 request within the 5 s cell interval');
  const cells = session.samples.toArray().filter(r => cellSet.has(r.sid));
  assert.equal(cells.length, 96);
  for (const c of cells) {
    assert.equal(c.unit, 'V');
    assert.equal(c.ecu, 'LBC');
    assert.equal(c.fresh, true);
    assert.equal(c.source, 'demo');
    assert.ok(c.value > 3 && c.value < 4.5, `${c.sid} = ${c.value}`);
  }
  // all 62 cells of one response share one acquisition time
  assert.equal(new Set(cells.filter(c => c.job === 'd:7bb.2141').map(c => c.t)).size, 1);
});

test('logger and a screen subscribing the same SIDs produce one job each, sequential traffic', { timeout: 30000 }, async () => {
  const { poller, sent, errors } = await demoRig();
  poller.subscribe('7ec.623203.24', 500, 'battery');
  poller.subscribe('42e.0', 500, 'dashboard');
  const session = new LoggerSession({ poller, profile: 'driving' });
  session.start();
  const keys = [...poller.jobs.keys()];
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(keys.filter(k => k === 'd:7ec.223203').length, 1);
  poller.start();
  await sleep(2500);
  await poller.stop();
  session.stop();
  assert.equal(errors.filter(e => /overlapping/.test(e)).length, 0);
  assert.ok(session.samples.toArray().some(r => r.sid === '5d7.0' && r.quality === 'ok'));
  // after stopping, only the screens' jobs remain
  assert.deepEqual([...poller.jobs.keys()].sort(), ['d:7ec.223203', 'f:42e']);
});
