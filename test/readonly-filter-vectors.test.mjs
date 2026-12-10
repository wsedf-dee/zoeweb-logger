// Shared read-only vectors: the same file is checked here against
// js/logger/guard.js and in the Android JVM tests against the native
// ReadOnlyFilter (android/app/src/test/.../serial/ReadOnlyFilterTest.kt).
// driverLines are the exact lines js/device/elm327.js sends for every logger
// profile (plus a 29-bit ECU read); the native filter must allow all of them.
// After an intended driver change: UPDATE_VECTORS=1 npm test, then review the diff.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, loadDb } from './helpers.mjs';
import { classifyRequest, ReadOnlyGuard } from '../js/logger/guard.js';
import { Elm327 } from '../js/device/elm327.js';
import { PROFILES, resolveProfile } from '../js/logger/profiles.js';

const FILE = join(ROOT, 'test/fixtures/readonly-filter-vectors.json');
const vectors = JSON.parse(readFileSync(FILE, 'utf8'));

/** Records every line written; answers like an adapter with no car attached. */
class RecordingTransport {
  constructor() { this.lines = []; this.onData = null; }
  get info() { return 'recording'; }
  async connect() {}
  async disconnect() {}
  async write(str) {
    const parts = str.split('\r'); parts.pop();
    for (const l of parts) {
      this.lines.push(l);
      const reply = l.toLowerCase() === 'atma' ? '1122334455667788\r' : /^at/i.test(l) || l === '' ? 'OK\r\r>' : '037F' + l.slice(2, 4) + '31\r\r>';
      setTimeout(() => this.onData?.(reply), 0);
    }
  }
}

async function driverLines() {
  const t = new RecordingTransport();
  const elm = new Elm327(t);
  await elm.init();
  const zoe = await loadDb('ZOE', { shared: true });
  for (const p of Object.values(PROFILES)) {
    const r = resolveProfile(p, zoe);
    for (const job of r.jobs.values()) {
      const en = r.entries.find(e => e.jobKey === job.jobKey);
      if (job.kind === 'free') await elm.requestFreeFrame(en.field.frameIdHex).catch(() => {});
      else await elm.requestIsoTp(zoe.ecuByFromId(en.field.frameIdHex), job.request).catch(() => {});
    }
  }
  // 29-bit addressing path (ZOE_Ph2 LBC)
  const ph2 = await loadDb('ZOE_Ph2', { shared: true });
  const v = new ReadOnlyGuard(ph2).checkSid('18daf1db.629005.24');
  if (v.ok) await elm.requestIsoTp(v.ecu, v.request).catch(() => {});
  return [...new Set(t.lines)].sort();
}

test('shared vectors: requests classify the same in guard.js', () => {
  assert.ok(vectors.requests.length >= 30);
  for (const v of vectors.requests) {
    const r = classifyRequest(v.request);
    assert.equal(r.allowed, v.allowed, v.request);
    assert.equal(r.code ?? null, v.code, v.request);
  }
});

test('shared vectors: every forbidden service in guard.js has a vector', () => {
  const services = new Set(vectors.requests.filter(v => v.code === 'FORBIDDEN_SERVICE').map(v => v.request.slice(0, 2)));
  for (const s of ['04', '10', '11', '14', '17', '18', '19', '27', '28', '2e', '2f', '30', '31', '34', '35', '36', '37', '3b', '3d', '3e', '85']) {
    assert.ok(services.has(s), `no vector for service ${s}`);
  }
});

test('shared vectors: driverLines are exactly what the ELM327 driver sends for the logger profiles', async () => {
  const lines = await driverLines();
  if (process.env.UPDATE_VECTORS) {
    vectors.driverLines = lines;
    writeFileSync(FILE, JSON.stringify(vectors, null, 2) + '\n');
  }
  assert.deepEqual(lines, vectors.driverLines, 'driver output changed: run UPDATE_VECTORS=1 npm test and review the diff');
  // data lines are single frames carrying requests the guard allows
  for (const l of lines.filter(l => /^[0-9a-f]+$/i.test(l))) {
    assert.equal(l[0], '0', l);
    assert.equal(classifyRequest(l.slice(2)).allowed, true, l);
  }
});
