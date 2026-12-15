// Shared scheduling vectors: the same file is checked here against the real JS
// Poller (js/core/poller.js) and in the Android JVM tests against the native
// Scheduler (android/app/src/test/.../acq/SchedulerTest.kt), so both pick jobs
// and compute due times the same way.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './helpers.mjs';
import { Poller } from '../js/core/poller.js';

const vectors = JSON.parse(readFileSync(join(ROOT, 'test/fixtures/scheduler-vectors.json'), 'utf8'));

const fakeDb = { ecuByFromId: () => null, registry: { fieldsForFreeFrame: () => [], fieldsForResponse: () => [] } };

function makeJob({ key, interval, dueAt = 0, errors = 0 }) {
  const [kind, rest] = key.split(':');
  const base = kind === 'f'
    ? { type: 'free', key, frameIdHex: rest }
    : { type: 'diag', key, frameIdHex: rest.split('.')[0], requestId: rest.split('.')[1], responseId: null };
  return { ...base, owners: new Map(), interval, dueAt, errors };
}

function withNow(now, fn) {
  const real = Date.now;
  Date.now = () => now;
  return Promise.resolve().then(fn).finally(() => { Date.now = real; });
}

test('vectors: floor and backoff constants match the Poller formula', () => {
  assert.equal(vectors.floorMs, 80);
  assert.equal(vectors.backoffStepMs, 2000);
  assert.equal(vectors.backoffMaxMs, 20000);
});

for (const v of vectors.pick) {
  test(`scheduler pick: ${v.name}`, async () => {
    const ran = [];
    let poller;
    const stopAfter = () => { poller.running = false; return '00'; };
    const elm = {
      requestFreeFrame: async id => { ran.push(`f:${id}`); return stopAfter(); },
      requestIsoTp: async (ecu, req) => { ran.push(`d:${ecu.fromIdHex}.${req}`); return stopAfter(); },
    };
    poller = new Poller(fakeDb, elm);
    for (const j of v.jobs) { const job = makeJob(j); poller.jobs.set(job.key, job); }
    await withNow(v.now, async () => {
      poller.start();
      // a due job runs at once; with none due the loop sleeps 30 ms at a time
      setTimeout(() => { poller.running = false; }, 100);
      await poller._loopPromise;
    });
    assert.deepEqual(ran.slice(0, 1), v.expect === null ? [] : [v.expect]);
  });
}

for (const v of vectors.complete) {
  test(`scheduler completion: ${v.name}`, async () => {
    const elm = {
      requestFreeFrame: async () => { if (!v.ok) throw new Error('synthetic failure'); return '00'; },
      requestIsoTp: async () => { if (!v.ok) throw new Error('synthetic failure'); return '6101'; },
    };
    const poller = new Poller(fakeDb, elm);
    const job = makeJob(v.job);
    await withNow(v.doneAt, () => poller._runJob(job));
    assert.equal(job.errors, v.expect.errors);
    assert.equal(job.dueAt, v.expect.dueAt);
  });
}
