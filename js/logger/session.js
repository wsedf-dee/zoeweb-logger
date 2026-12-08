/*
 * ZoeWeb logger — headless LoggerSession (Phase 1).
 *
 * The session never talks to the ELM327 itself. It subscribes its profile's
 * SIDs on the app's existing Poller under its own owner name, so
 *   - requests are shared with the screens (one Poller job per ECU request,
 *     never a duplicate), and
 *   - the Poller's single loop keeps every ECU request strictly sequential.
 *
 * Acquisition timing is taken from the moment the Poller decodes a response
 * (Field.lastUpdated, plus a monotonic timestamp). A sample is only marked
 * fresh when its field was decoded by the job that just ran. A job that
 * failed, or that returned too little data for a field, produces an explicit
 * `error` / `not_decoded` record with value null; an old value is never
 * repeated as if it were new.
 */
import { ReadOnlyGuard } from './guard.js';
import { resolveProfile } from './profiles.js';
import { RingBuffer } from './buffer.js';
import { samplesToCsv, eventsToCsv, toJsonl, suggestFileName } from './serialize.js';
import { DemoTransport } from '../device/demo.js';
import { SerialTransport, BleTransport, WsTransport } from '../device/transport.js';

export const SOURCES = Object.freeze(['vehicle', 'demo', 'simulated']);
export const QUALITIES = Object.freeze(['ok', 'unavailable', 'not_decoded', 'error']);

const DEMO_NOTICE = 'DEMO DATA: values were synthesized by ZoeWeb demo mode (js/device/demo.js). They are not vehicle measurements.';
const SIMULATED_NOTICE = 'SIMULATED DATA: produced by a test double, not by a vehicle.';

/** Which kind of data the Poller's current transport produces, or null if unknown. */
export function detectSource(elm) {
  const t = elm?.transport;
  if (!t) return null;
  if (t instanceof DemoTransport) return 'demo';
  if (t instanceof SerialTransport || t instanceof BleTransport || t instanceof WsTransport) return 'vehicle';
  return null;
}

const ACTIVE = new WeakMap(); // poller → running/paused session (one logger per poller)
let sessionCounter = 0;

export class LoggerSession {
  /**
   * @param {object} opts
   * @param {import('../core/poller.js').Poller} opts.poller  the app's Poller
   * @param {object} [opts.db]          VehicleDb (default: poller.db)
   * @param {string|object} opts.profile  profile id ('driving'|'charging'|'battery') or object
   * @param {object} [opts.intervals]   per-tier overrides in ms, e.g. { cells: 10000 }
   * @param {string} [opts.source]      required only when the transport is not recognised
   *                                    ('demo' or 'simulated'; never 'vehicle')
   * @param {number} [opts.maxSamples=100000]
   * @param {number} [opts.maxEvents=10000]
   * @param {string} [opts.appVersion]
   * @param {{now:()=>number, mono:()=>number}} [opts.clock]
   */
  constructor(opts = {}) {
    const { poller, profile } = opts;
    if (!poller || typeof poller.subscribe !== 'function') throw new TypeError('a Poller is required');
    this.poller = poller;
    this.db = opts.db || poller.db;
    if (!this.db?.registry) throw new TypeError('a loaded VehicleDb is required');
    this.id = `zl${Date.now().toString(36)}${(++sessionCounter).toString(36)}`;
    this.owner = `zoelog-${this.id}`;
    this.guard = new ReadOnlyGuard(this.db);
    this.resolved = resolveProfile(profile, this.db, { intervals: opts.intervals });
    this.profileId = this.resolved.profile.id;
    this.appVersion = opts.appVersion || null;
    this.clock = opts.clock || { now: () => Date.now(), mono: () => performance.now() };

    if (opts.source !== undefined && !SOURCES.includes(opts.source)) {
      throw new RangeError(`source must be one of ${SOURCES.join(', ')}`);
    }
    this.declaredSource = opts.source ?? null;

    this.samples = new RingBuffer(opts.maxSamples ?? 100000);
    this.events = new RingBuffer(opts.maxEvents ?? 10000);
    this.state = 'idle';
    this.startedAt = null;
    this.stoppedAt = null;
    this._mono0 = null;
    this._seq = 0;
    this._evSeq = 0;
    this._sources = new Set();
    this._byJob = new Map();          // jobKey → resolved entries
    for (const en of this.resolved.entries) {
      if (!this._byJob.has(en.jobKey)) this._byJob.set(en.jobKey, []);
      this._byJob.get(en.jobKey).push(en);
    }
    this._listeners = [];             // [{field, fn}]
    this._decodedThisJob = new Set(); // sids decoded since the last job completion
    this._jobStamp = null;            // acquisition time shared by one response's fields
    this._latest = new Map();         // sid → last record (any quality)
    this._counts = { ok: 0, unavailable: 0, not_decoded: 0, error: 0, jobs: 0, jobErrors: 0 };
    this._hooks = null;
    this._elmSeen = undefined;
    this._currentSourceValue = null;
  }

  /* ------------------------------------------------------------ lifecycle */

  start() {
    if (this.state !== 'idle') throw new Error(`cannot start a session in state "${this.state}"`);
    const other = ACTIVE.get(this.poller);
    if (other && other !== this && (other.state === 'running' || other.state === 'paused')) {
      throw new Error('another LoggerSession is already active on this Poller');
    }
    this._currentSource(true); // validates source before anything is subscribed
    ACTIVE.set(this.poller, this);
    this._mono0 = this.clock.mono();
    this.startedAt = this.clock.now();
    this._installHooks();
    this.state = 'running';
    this._event('start', {
      profile: this.profileId, car: this.db.carKey, intervals: this.resolved.intervals,
      sids: this.resolved.entries.length, jobs: this.resolved.jobs.size,
    });
    for (const w of this.resolved.warnings) this._event('guard_warning', { message: w });
    this._subscribe();
    return this;
  }

  pause(reason = 'user') {
    if (this.state !== 'running') throw new Error(`cannot pause a session in state "${this.state}"`);
    this._unsubscribe();
    this.state = 'paused';
    this._decodedThisJob.clear(); this._jobStamp = null;
    this._event('pause', { reason });
    return this;
  }

  resume() {
    if (this.state !== 'paused') throw new Error(`cannot resume a session in state "${this.state}"`);
    this.state = 'running';
    this._event('resume', {});
    this._subscribe();
    return this;
  }

  stop(reason = 'user') {
    if (this.state === 'stopped') return this;
    if (this.state === 'idle') { this.state = 'stopped'; return this; }
    this._unsubscribe();
    this._removeHooks();
    this.state = 'stopped';
    this.stoppedAt = this.clock.now();
    this._event('stop', { reason, counts: { ...this._counts }, dropped: this.samples.dropped });
    if (ACTIVE.get(this.poller) === this) ACTIVE.delete(this.poller);
    return this;
  }

  /* --------------------------------------------------------- poller glue */

  _subscribe() {
    for (const en of this.resolved.entries) {
      this.poller.subscribe(en.sid, en.intervalMs, this.owner);
      const field = en.field;
      const fn = f => this._onDecode(en, f);
      field.listeners.add(fn);
      this._listeners.push({ field, fn });
    }
    // runtime cross-check: every job our subscriptions created must be read-only
    for (const key of this._byJob.keys()) {
      const job = this.poller.jobs?.get(key);
      if (!job) continue;
      const chk = this.guard.checkJob(job);
      if (!chk.ok) {
        this._event('guard_violation', { job: key, reason: chk.reason });
        this.stop('guard_violation');
        throw new Error(`logger refused job ${key}: ${chk.reason}`);
      }
    }
  }

  _unsubscribe() {
    this.poller.clearOwner(this.owner);
    for (const { field, fn } of this._listeners) field.listeners.delete(fn);
    this._listeners.length = 0;
  }

  _installHooks() {
    const prevActivity = this.poller.onActivity;
    const prevError = this.poller.onError;
    const onActivity = job => {
      try { this._onJobDone(job, null); } catch (e) { console.error('logger', e); }
      return prevActivity?.(job);
    };
    const onError = (job, err) => {
      try { this._onJobDone(job, err); } catch (e) { console.error('logger', e); }
      return prevError?.(job, err);
    };
    this.poller.onActivity = onActivity;
    this.poller.onError = onError;
    this._hooks = { prevActivity, prevError, onActivity, onError };
  }

  _removeHooks() {
    const h = this._hooks;
    if (!h) return;
    // only unwind if nobody wrapped the handlers after us
    if (this.poller.onActivity === h.onActivity) this.poller.onActivity = h.prevActivity;
    if (this.poller.onError === h.onError) this.poller.onError = h.prevError;
    this._hooks = null;
  }

  _onDecode(entry, field) {
    if (this.state !== 'running') return;
    // All fields of one response are decoded synchronously in a row, before the
    // job completes; stamp them all with the time of the first decode so one
    // response = one acquisition time (Field.lastUpdated can tick between fields).
    if (!this._jobStamp) this._jobStamp = { t: field.lastUpdated || this.clock.now(), mono: this.clock.mono() };
    this._decodedThisJob.add(entry.sid);
    const v = field.value;
    const isNum = typeof v === 'number';
    this._record(entry, {
      t: this._jobStamp.t,
      mono: this._jobStamp.mono,
      value: isNum && Number.isNaN(v) ? null : v,
      raw: Number.isFinite(field.rawValue) ? field.rawValue : null,
      quality: isNum && Number.isNaN(v) ? 'unavailable' : 'ok',
      fresh: true,
    });
  }

  _onJobDone(job, err) {
    if (this.state !== 'running') { this._decodedThisJob.clear(); this._jobStamp = null; return; }
    const entries = this._byJob.get(job?.key);
    if (!entries) { this._decodedThisJob.clear(); this._jobStamp = null; return; }
    this._counts.jobs++;
    if (err) {
      this._counts.jobErrors++;
      const msg = err?.message || String(err);
      this._event('job_error', { job: job.key, error: msg, nrc: err?.nrc ?? null, consecutive: job.errors ?? null });
      for (const en of entries) {
        this._record(en, { t: this.clock.now(), value: null, raw: null, quality: 'error', fresh: false, error: msg });
      }
    } else {
      for (const en of entries) {
        if (this._decodedThisJob.has(en.sid)) continue;
        this._record(en, {
          t: this.clock.now(), value: null, raw: null, quality: 'not_decoded', fresh: false,
          error: 'response did not contain this field',
        });
      }
    }
    this._decodedThisJob.clear(); this._jobStamp = null;
  }

  /* ------------------------------------------------------------- records */

  _currentSource(validate = false) {
    const elm = this.poller.elm;
    if (elm !== this._elmSeen || validate) {
      const detected = detectSource(elm);
      if (validate) {
        if (detected && this.declaredSource && detected !== this.declaredSource) {
          throw new Error(`declared source "${this.declaredSource}" contradicts the connected transport ("${detected}")`);
        }
        if (!detected && !this.declaredSource) {
          throw new Error('unrecognised transport: pass source "demo" or "simulated" explicitly');
        }
        if (!detected && this.declaredSource === 'vehicle') {
          throw new Error('source "vehicle" requires a real ELM327 transport (Serial, BLE or WebSocket bridge)');
        }
      }
      const next = detected || this.declaredSource;
      if (this._elmSeen !== undefined && next !== this._currentSourceValue) {
        this._event('source_changed', { from: this._currentSourceValue, to: next }, next);
      } else if (this._elmSeen !== undefined && elm !== this._elmSeen) {
        this._event('transport_changed', { source: next }, next);
      }
      this._elmSeen = elm;
      this._currentSourceValue = next;
    }
    return this._currentSourceValue;
  }

  _record(entry, data) {
    const source = this._currentSource();
    this._sources.add(source);
    const f = entry.field;
    const rec = {
      seq: ++this._seq,
      t: data.t,
      tMono: (data.mono ?? this.clock.mono()) - this._mono0,
      source,
      profile: this.profileId,
      ecu: entry.ecuName,
      sid: entry.sid,
      name: entry.label,
      value: data.value,
      raw: data.raw,
      unit: f.unit,
      quality: data.quality,
      fresh: data.fresh,
      job: entry.jobKey,
      error: data.error ?? null,
    };
    this._counts[data.quality]++;
    this.samples.push(rec);
    this._latest.set(entry.sid, rec);
    return rec;
  }

  _event(type, detail = {}, source = this._currentSourceValue) {
    const ev = {
      seq: ++this._evSeq,
      t: this.clock.now(),
      tMono: this._mono0 === null ? 0 : this.clock.mono() - this._mono0,
      source: source ?? this.declaredSource ?? null,
      type,
      ...detail,
    };
    this.events.push(ev);
    return ev;
  }

  /* ------------------------------------------------------------- queries */

  /**
   * Latest state of one SID. `fresh` is true only if the newest record is a
   * successful decode (ok/unavailable) and it is not older than the SID's
   * stale limit (2 × interval, at least interval + 5 s).
   */
  latest(sid, now = this.clock.now()) {
    const en = this.resolved.entries.find(x => x.sid === String(sid).toLowerCase());
    const rec = this._latest.get(String(sid).toLowerCase());
    if (!en || !rec) return null;
    const staleAfterMs = Math.max(2 * en.intervalMs, en.intervalMs + 5000);
    const ageMs = now - rec.t;
    const decoded = rec.quality === 'ok' || rec.quality === 'unavailable';
    return { ...rec, ageMs, staleAfterMs, fresh: decoded && ageMs <= staleAfterMs };
  }

  snapshot(now = this.clock.now()) {
    return this.resolved.entries.map(en => this.latest(en.sid, now) ||
      { sid: en.sid, name: en.label, unit: en.field.unit, value: null, quality: null, fresh: false, ageMs: null });
  }

  stats() {
    return {
      state: this.state, ...this._counts,
      samples: this.samples.size, samplesTotal: this.samples.total, samplesDropped: this.samples.dropped,
      events: this.events.size, eventsDropped: this.events.dropped,
      sources: [...this._sources],
    };
  }

  get sources() { return [...this._sources]; }

  manifest() {
    const sources = [...this._sources];
    const notices = [];
    if (sources.includes('demo')) notices.push(DEMO_NOTICE);
    if (sources.includes('simulated')) notices.push(SIMULATED_NOTICE);
    return {
      format: 'zoeweb-log',
      formatVersion: 1,
      sessionId: this.id,
      appVersion: this.appVersion,
      profile: { id: this.profileId, label: this.resolved.profile.label },
      car: this.db.carKey,
      startedAt: this.startedAt ? new Date(this.startedAt).toISOString() : null,
      stoppedAt: this.stoppedAt ? new Date(this.stoppedAt).toISOString() : null,
      state: this.state,
      sources,
      containsVehicleData: sources.includes('vehicle'),
      notices,
      timing: 't = wall-clock time when the Poller decoded the response (request start is not observable in Phase 1); ' +
        't_mono_ms = monotonic ms since session start. fresh=true only for values decoded by the job that just ran.',
      intervals: this.resolved.intervals,
      parameters: this.resolved.entries.map(en => ({
        sid: en.sid, label: en.label, name: en.field.name, tier: en.tier, intervalMs: en.intervalMs,
        ecu: en.ecuName, request: en.request, job: en.jobKey, unit: en.field.unit,
        resolution: en.field.resolution, offset: en.field.offset, decimals: en.field.decimals,
        bits: [en.field.from, en.field.to], enum: en.field.list || null,
      })),
      warnings: this.resolved.warnings,
      stats: this.stats(),
    };
  }

  toCSV() { return samplesToCsv(this.samples.toArray()); }
  eventsToCSV() { return eventsToCsv(this.events.toArray()); }
  toJSONL() { return toJsonl(this.manifest(), this.samples.toArray(), this.events.toArray()); }
  fileName(ext) { return suggestFileName({ profile: this.profileId, sources: this.sources, startedAt: this.startedAt }, ext); }
}
