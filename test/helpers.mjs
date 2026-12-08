// Test helpers: load the shipped CanZE databases from disk with the app's own
// VehicleDb loader (fetch is shimmed onto the filesystem; nothing is modified).
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { VehicleDb } from '../js/core/ecus.js';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

if (!globalThis.__zoeFetchShim) {
  globalThis.__zoeFetchShim = true;
  globalThis.fetch = async url => {
    try {
      const text = await readFile(join(ROOT, String(url)), 'utf8');
      return { ok: true, status: 200, text: async () => text };
    } catch {
      return { ok: false, status: 404, text: async () => '' };
    }
  };
}

const cache = new Map();
/** A fresh VehicleDb per call unless shared=true (fields carry live state). */
export async function loadDb(car = 'ZOE', { shared = false } = {}) {
  if (shared && cache.has(car)) return cache.get(car);
  const db = await new VehicleDb(car).load('assets');
  if (shared) cache.set(car, db);
  return db;
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function waitFor(pred, timeoutMs = 5000, stepMs = 10) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (pred()) return true;
    await sleep(stepMs);
  }
  throw new Error('waitFor: condition not met within ' + timeoutMs + ' ms');
}

/**
 * A scripted stand-in for Elm327 (no transport → source must be "simulated").
 * respond(kind, idOrReq, ecu) returns a hex payload, or throws.
 * Records every call and the maximum number of overlapping requests.
 */
export class FakeElm {
  constructor(respond, { latencyMs = 2 } = {}) {
    this.respond = respond;
    this.latencyMs = latencyMs;
    this.calls = [];
    this.inFlight = 0;
    this.maxInFlight = 0;
  }
  async _run(kind, id, ecu) {
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    this.calls.push({ kind, id, to: ecu?.toIdHex ?? null, t: Date.now() });
    try {
      await sleep(this.latencyMs);
      return await this.respond(kind, id, ecu);
    } finally {
      this.inFlight--;
    }
  }
  requestIsoTp(ecu, requestId) { return this._run('diag', requestId, ecu); }
  requestFreeFrame(idHex) { return this._run('free', idHex, null); }
}

/** Build a hex payload: positive response id + 16-bit big-endian words. */
export const hex16 = n => (n & 0xffff).toString(16).padStart(4, '0');

/**
 * Deterministic, spec-like Web Locks LockManager (exclusive mode only):
 * grants asynchronously like browsers do, supports ifAvailable and query().
 * Injected explicitly so tests never depend on whether the runtime has navigator.locks.
 */
export class FakeLocks {
  constructor({ grantDelayMs = 0 } = {}) { this.held = new Set(); this.waiting = new Map(); this.grantDelayMs = grantDelayMs; }
  request(name, opts, cb) {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    return new Promise((resolve, reject) => {
      const run = () => {
        this.held.add(name);
        Promise.resolve().then(() => cb({ name, mode: 'exclusive' }))
          .then(v => { this._free(name); resolve(v); }, e => { this._free(name); reject(e); });
      };
      setTimeout(() => {
        if (!this.held.has(name)) run();
        else if (opts.ifAvailable) Promise.resolve().then(() => cb(null)).then(resolve, reject);
        else (this.waiting.get(name) || this.waiting.set(name, []).get(name)).push(run);
      }, this.grantDelayMs);
    });
  }
  _free(name) { this.held.delete(name); const q = this.waiting.get(name); if (q?.length) q.shift()(); }
  async query() { return { held: [...this.held].map(name => ({ name, mode: 'exclusive' })), pending: [] }; }
}
