// Shared ELM327 transcripts: the same file is checked here against
// js/device/elm327.js and in the Android JVM tests against the native ElmDriver
// (android/app/src/test/.../acq/ElmTranscriptTest.kt): both drivers must write
// the same lines, in the same order, and reach the same result. The transcripts
// are synthetic (no vehicle data).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './helpers.mjs';
import { Elm327 } from '../js/device/elm327.js';

const { cases } = JSON.parse(readFileSync(join(ROOT, 'test/fixtures/elm-transcripts.json'), 'utf8'));

/** Replays a transcript: checks every written line, answers with the scripted chunks. */
class ScriptTransport {
  constructor(steps) { this.steps = steps; this.i = 0; this.written = []; this.mismatch = null; this.gen = 0; this.onData = null; }
  async write(text) {
    assert.ok(text.endsWith('\r'), 'every write ends with CR');
    for (const line of text.slice(0, -1).split('\r')) {
      this.written.push(line);
      const step = this.steps[this.i++];
      if (!step || step.tx !== line) { this.mismatch ??= { at: this.i - 1, expected: step?.tx, got: line }; continue; }
      // a new command drops what was still on its way for the previous one (as the native fake does)
      const gen = ++this.gen;
      const chunks = [...step.rx];
      const next = () => {
        if (gen !== this.gen || !chunks.length) return;
        this.onData?.(chunks.shift());
        setTimeout(next, 1);
      };
      setTimeout(next, 1);
    }
  }
}

for (const c of cases) {
  test(`ELM transcript: ${c.name}`, async () => {
    const t = new ScriptTransport(c.steps);
    const elm = new Elm327(t);
    if (c.initialized !== false) elm.initialized = true;
    for (const op of c.ops) {
      let run;
      if (op.op === 'init') run = elm.init();
      else if (op.op === 'free') run = elm.requestFreeFrame(op.id, op.timeoutMs);
      else run = elm.requestIsoTp({ fromIdHex: op.from, toIdHex: op.to, isExtended: op.ext }, op.req, { timeout: op.timeoutMs });
      const e = op.expect;
      if (e.outcome === 'ok') {
        const r = await run;
        if (e.payload !== undefined) assert.equal(r, e.payload);
      } else {
        await assert.rejects(run, err => (e.nrc === undefined || err.nrc === e.nrc));
      }
    }
    assert.equal(t.mismatch, null, `line mismatch: ${JSON.stringify(t.mismatch)}`);
    assert.deepEqual(t.written, c.steps.map(s => s.tx), 'every scripted line was written, in order');
  });
}
