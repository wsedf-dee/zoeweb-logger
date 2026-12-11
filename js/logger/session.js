/*
 * ZoeWeb logger — headless LoggerSession (Phase 1).
 *
 * The session never talks to the ELM327 itself. It subscribes its profile's
 * SIDs on the app's existing Poller under its own owner name, so
 *   - requests are shared with the screens (one Poller job per ECU request,
 *     never a duplicate), and
 *   - the Poller's single loop keeps every ECU request strictly sequential.
 *
 * Timing: the only time the browser can observe is when the Poller DECODED a
 * response (host clock, `timeBasis: 'decode'`), or when a job ended without
 * data for a field (`timeBasis: 'job_end'`). The ECU's own acquisition time
 * and the request start are not observable in Phase 1 and are never invented.
 *
 * A sample is only marked fresh when its field was decoded by the job that
 * just ran. A failed job, or one that returned too little data for a field,
 * produces an explicit `error` / `not_decoded` record with value null; an old
 * value is never repeated as if it were new.
 *
 * One session = one data source and one transport. If the Poller's ELM/
 * transport is replaced or disconnects, the session pauses and drops (and
 * counts) anything decoded through the new link until resume() re-validates
 * it. If the app replaces its Poller or vehicle database, the session stops.
 */
import { ReadOnlyGuard } from './guard.js';
import { resolveProfile } from './profiles.js';
import { RingBuffer } from './buffer.js';
import { samplesToCsv, eventsToCsv, toJsonl, suggestFileName } from './serialize.js';
import { DemoTransport } from '../device/demo.js';
import { SerialTransport, BleTransport, WsTransport } from '../device/transport.js';
import { AndroidUsbTransport } from '../platform/android-usb.js';

export const SOURCES = Object.freeze(['vehicle', 'demo', 'simulated']);
export const QUALITIES = Object.freeze(['ok', 'unavailable', 'not_decoded', 'error']);
export const TIME_BASES = Object.freeze(['decode', 'job_end']);

const DEMO_NOTICE = 'DEMO DATA: values were synthesized by ZoeWeb demo mode (js/device/demo.js). They are not vehicle measurements.';
const SIMULATED_NOTICE = 'SIMULATED DATA: produced by a test double, not by a vehicle.';

/** Which kind of data the Poller's current transport produces, or null if unknown. */
export function detectSource(elm) {
  const t = elm?.transport;
  if (!t) return null;
  if (t instanceof DemoTransport) return 'demo';
  if (t instanceof SerialTransport || t instanceof BleTransport || t instanceof WsTransport) return 'vehicle';
  // Android app: a real ELM327 adapter on USB OTG behind the native read-only filter
  if (t instanceof AndroidUsbTransport) return 'vehicle';
  return null;
}

/**
 * Errors thrown by the link itself, not by the dongle or an ECU. Web Serial
 * rejects writer.write() with a DOMException when the USB device is gone
 * (Windows: "UnknownError: An unknown system error has occurred.", elsewhere
 * often "NetworkError: The device has been lost."). ElmError (NO DATA, NRC,
 * timeouts…) has name 'Error' and never matches.
 */
export const TRANSPORT_ERROR_NAMES = Object.freeze(['NetworkError', 'UnknownError', 'InvalidStateError', 'NotFoundError', 'NotReadableError']);
/**
 * Android USB transport (js/platform/android-usb.js): these codes mean the
 * adapter link is gone. READ_ONLY_BLOCKED and TIMEOUT are not link failures.
 */
export const USB_LINK_FAILURE_CODES = Object.freeze(['CLOSED', 'IO_ERROR', 'NOT_CONNECTED']);
export const isTransportFailure = err => !!err && typeof err === 'object' && (
  TRANSPORT_ERROR_NAMES.includes(err.name) ||
  (err.name === 'UsbTransportError' && USB_LINK_FAILURE_CODES.includes(err.code)));

/** Pause reasons caused by the link (as opposed to the user). */
export const LINK_PAUSE_REASONS = Object.freeze(['transport_disconnected', 'transport_replaced', 'transport_failure']);

const ACTIVE = new WeakMap(); // poller → running/paused session (one logger per poller)
let sessionCounter = 0;

export class LoggerSession {
  /**
   * @param {object} opts
   * @param {import('../core/poller.js').Poller} opts.poller  the app's Poller
   * @param {object} [opts.db]          VehicleDb (default: poller.db)
   * @param {object} [opts.app]         object exposing the app's current `poller` and `db`
   *                                    (e.g. the App); if either is replaced the session stops
   * @param {string|object} opts.profile  profile id ('driving'|'charging'|'battery') or object
   * @param {object} [opts.intervals]   per-tier overrides in ms, e.g. { cells: 10000 }
   * @param {string} [opts.source]      only for unrecognised transports, and then only 'simulated'
   * @param {number} [opts.maxSamples=100000]
   * @param {number} [opts.maxEvents=10000]
   * @param {number} [opts.watchdogMs=1000]  link/database check period; 0 disables the timer
   * @param {string} [opts.appVersion]
   * @param {{now:()=>number, mono:()=>number}} [opts.clock]
   * @param {{sample:(rec)=>void, event:(ev)=>void}} [opts.sink]  Phase 2: every record is
   *        also handed to the sink (e.g. the IndexedDB recorder). With a sink the
   *        in-memory buffers are only a recent window: their overflow is not data loss.
   */
  constructor(opts = {}) {
    const { poller, profile } = opts;
    if (!poller || typeof poller.subscribe !== 'function') throw new TypeError('a Poller is required');
    this.poller = poller;
    this.db = opts.db || poller.db;
    if (!this.db?.registry) throw new TypeError('a loaded VehicleDb is required');
    this.app = opts.app || null;
    this.id = `zl${Date.now().toString(36)}${(++sessionCounter).toString(36)}`;
    this.owner = `zoelog-${this.id}`;
    this.guard = new ReadOnlyGuard(this.db);
    this.resolved = resolveProfile(profile, this.db, { intervals: opts.intervals });
    this.profileId = this.resolved.profile.id;
    this.appVersion = opts.appVersion || null;
    this.build = opts.build || null;   // e.g. { version: '8f62772', date: '2026-12-09' } from the standalone build
    this.clock = opts.clock || { now: () => Date.now(), mono: () => performance.now() };
    this.watchdogMs = opts.watchdogMs ?? 1000;
    this.sink = opts.sink || null;
    this._sinkErrors = 0;

    if (opts.source !== undefined && !SOURCES.includes(opts.source)) {
      throw new RangeError(`source must be one of ${SOURCES.join(', ')}`);
    }
    this.declaredSource = opts.source ?? null;
    this.lockedSource = null;          // the one source this session records
    this._lockedElm = undefined;       // the ELM instance the session is bound to

    this.samples = new RingBuffer(opts.maxSamples ?? 100000);
    this.events = new RingBuffer(opts.maxEvents ?? 10000);
    this.state = 'idle';
    this.startedAt = null;
    this.stoppedAt = null;
    this.stopReason = null;
    this._mono0 = null;
    this._seq = 0;
    this._evSeq = 0;
    this._byJob = new Map();          // jobKey → resolved entries
    for (const en of this.resolved.entries) {
      if (!this._byJob.has(en.jobKey)) this._byJob.set(en.jobKey, []);
      this._byJob.get(en.jobKey).push(en);
    }
    this._listeners = [];             // [{field, fn}]
    this._decodedThisJob = new Set(); // sids decoded since the last job completion
    this._jobStamp = null;            // host decode time shared by one response's fields
    this._activityJob = null;         // job whose onActivity is in progress (see _installHooks)
    this._latest = new Map();         // sid → last record (any quality)
    this._counts = { ok: 0, unavailable: 0, not_decoded: 0, error: 0, jobs: 0, jobErrors: 0 };
    this._loss = { discardedDecodes: 0, discardedJobs: 0, overflowEvents: 0, nextOverflowReport: 1, hookGaps: 0 };
    this._hooks = null;
    this._watchTimer = null;
    this._pollerSeenRunning = false;
    this._failedElm = null;            // ELM instance whose link threw a transport error
  }

  /* ------------------------------------------------------------ lifecycle */

  start() {
    if (this.state !== 'idle') throw new Error(`cannot start a session in state "${this.state}"`);
    const other = ACTIVE.get(this.poller);
    if (other && other !== this && (other.state === 'running' || other.state === 'paused')) {
      throw new Error('another LoggerSession is already active on this Poller');
    }
    this._checkAppContext(true);
    this.lockedSource = this._validateSource(this.poller.elm); // throws before anything is touched
    this._lockedElm = this.poller.elm;
    ACTIVE.set(this.poller, this);
    this._mono0 = this.clock.mono();
    this.startedAt = this.clock.now();
    try {
      this._installHooks();
      this.state = 'running';
      this._event('start', {
        profile: this.profileId, car: this.db.carKey, intervals: this.resolved.intervals,
        sids: this.resolved.entries.length, jobs: this.resolved.jobs.size,
      });
      for (const w of this.resolved.warnings) this._event('guard_warning', { message: w });
      this._subscribe();
      this._startWatchdog();
    } catch (e) {
      if (this.state !== 'stopped') this.stop('start_failed');
      throw e;
    }
    return this;
  }

  pause(reason = 'user') {
    if (this.state !== 'running') throw new Error(`cannot pause a session in state "${this.state}"`);
    this._unsubscribe();
    this.state = 'paused';
    this._clearJobState();
    this._event('pause', { reason });
    return this;
  }

  /**
   * Resume after pause. Re-validates the link: the transport must produce the
   * same source as at start; a replaced ELM instance is accepted (and logged)
   * only then. Throws and stays paused otherwise.
   */
  resume() {
    if (this.state !== 'paused') throw new Error(`cannot resume a session in state "${this.state}"`);
    if (!this._checkAppContext()) throw new Error(`session stopped: ${this.stopReason}`);
    const elm = this.poller.elm;
    const src = this._validateSource(elm);
    if (src !== this.lockedSource) {
      this._event('resume_refused', { reason: 'source_mismatch', locked: this.lockedSource, current: src });
      throw new Error(`cannot resume: transport now produces "${src}" data, this session records "${this.lockedSource}" only`);
    }
    if (this._failedElm && elm === this._failedElm) {
      this._event('resume_refused', { reason: 'transport_failed' });
      throw new Error('cannot resume: the USB/serial link failed — reconnect first');
    }
    if (elm?.initialized === false) {
      this._event('resume_refused', { reason: 'transport_not_initialized' });
      throw new Error('cannot resume: the ELM327 link is not initialised (reconnect first)');
    }
    if (elm !== this._lockedElm) {
      this._event('transport_reattached', { source: src });
      this._lockedElm = elm;
    }
    this._pollerSeenRunning = !!this.poller.running;
    this._failedElm = null;
    if (!this._hooksIntact()) this._reinstallHooks();
    this.state = 'running';
    this._event('resume', {});
    this._subscribe();
    return this;
  }

  stop(reason = 'user') {
    if (this.state === 'stopped') return this;
    if (this.state === 'idle') { this.state = 'stopped'; this.stopReason = reason; return this; }
    this._stopWatchdog();
    this._unsubscribe();
    this._removeHooks();
    this._clearJobState();
    this.state = 'stopped';
    this.stopReason = reason;
    this.stoppedAt = this.clock.now();
    this._event('stop', { reason, counts: { ...this._counts }, dataLoss: this.dataLoss() });
    if (ACTIVE.get(this.poller) === this) ACTIVE.delete(this.poller);
    return this;
  }

  /* ------------------------------------------------- link / context checks */

  /** Source the given ELM produces, validated against the declaration. Throws if inadmissible. */
  _validateSource(elm) {
    const detected = detectSource(elm);
    if (detected) {
      if (this.declaredSource && this.declaredSource !== detected) {
        throw new Error(`declared source "${this.declaredSource}" contradicts the connected transport ("${detected}")`);
      }
      return detected;
    }
    // Unrecognised transport (e.g. a test double). It is neither the demo car nor
    // a real dongle, so it may only be recorded as "simulated".
    if (this.declaredSource === 'simulated') return 'simulated';
    if (!this.declaredSource) throw new Error('unrecognised transport: declare source "simulated" explicitly');
    throw new Error(`source "${this.declaredSource}" requires its real transport ` +
      `(${this.declaredSource === 'demo' ? 'DemoTransport' : 'Serial, BLE or WebSocket bridge'}); ` +
      'an unrecognised transport can only be "simulated"');
  }

  /** false (and stops the session) if the app replaced its Poller or database. */
  _checkAppContext(throwOnStart = false) {
    let reason = null;
    if (this.poller.db && this.poller.db !== this.db) reason = 'database_changed';
    else if (this.app && this.app.db && this.app.db !== this.db) reason = 'database_changed';
    else if (this.app && this.app.poller !== this.poller) reason = 'poller_replaced';
    if (!reason) return true;
    if (throwOnStart) throw new Error(`cannot start: ${reason.replace('_', ' ')}`);
    if (this.state === 'running' || this.state === 'paused') {
      this._event(reason, { car: this.app?.db?.carKey ?? this.poller.db?.carKey ?? null });
      this.stop(reason);
    }
    return false;
  }

  /**
   * Checks that the data about to be recorded comes from the link the session
   * is bound to. On a change it pauses the session and returns false.
   */
  _checkLink() {
    if (!this._checkAppContext()) return false;
    const elm = this.poller.elm;
    if (elm !== this._lockedElm) {
      const to = detectSource(elm) ?? 'unknown';
      if (this.state === 'running') {
        this._event('transport_replaced', { from: this.lockedSource, to });
        this.pause('transport_replaced');
      }
      return false;
    }
    if (this.poller.running) this._pollerSeenRunning = true;
    const disconnected = elm?.initialized === false || (this._pollerSeenRunning && !this.poller.running);
    if (disconnected) {
      if (this.state === 'running') {
        this._event('transport_disconnected', { initialized: elm?.initialized ?? null, pollerRunning: !!this.poller.running });
        this.pause('transport_disconnected');
      }
      return false;
    }
    return true;
  }

  _startWatchdog() {
    if (!(this.watchdogMs > 0)) return;
    this._watchTimer = setInterval(() => this.checkHealth(), this.watchdogMs);
    this._watchTimer.unref?.();
  }

  _stopWatchdog() {
    if (this._watchTimer) clearInterval(this._watchTimer);
    this._watchTimer = null;
  }

  /**
   * Periodic (watchdog) or manual check: app context, link state and Poller
   * hooks. Returns the session state afterwards.
   */
  checkHealth() {
    if (this.state === 'running') {
      if (this._checkLink() && !this._hooksIntact()) this._reinstallHooks();
    } else if (this.state === 'paused') {
      this._checkAppContext();
    }
    return this.state;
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
    try { this.poller.clearOwner(this.owner); } catch (e) { console.error('logger clearOwner', e); }
    for (const { field, fn } of this._listeners) field.listeners.delete(fn);
    this._listeners.length = 0;
  }

  _clearJobState() {
    this._decodedThisJob.clear();
    this._jobStamp = null;
    this._activityJob = null;
  }

  _installHooks() {
    const prevActivity = this.poller.onActivity;
    const prevError = this.poller.onError;
    const onActivity = job => {
      try { this._onJobDone(job, null); } catch (e) { console.error('logger', e); }
      // The Poller treats an exception thrown by onActivity as a job failure and
      // calls onError next. Mark the job so that error is not logged as a data error.
      this._activityJob = job;
      const r = prevActivity?.(job);
      this._activityJob = null;
      return r;
    };
    const onError = (job, err) => {
      if (this._activityJob && this._activityJob === job) {
        this._activityJob = null;
        if (this.state === 'running') this._event('callback_error', { job: job.key, error: err?.message || String(err) });
      } else {
        try { this._onJobDone(job, err); } catch (e) { console.error('logger', e); }
      }
      return prevError?.(job, err);
    };
    this.poller.onActivity = onActivity;
    this.poller.onError = onError;
    this._hooks = { prevActivity, prevError, onActivity, onError };
  }

  _hooksIntact() {
    return !!this._hooks && this.poller.onActivity === this._hooks.onActivity && this.poller.onError === this._hooks.onError;
  }

  /** Someone overwrote the Poller callbacks: wrap the current ones again and say so. */
  _reinstallHooks() {
    this._loss.hookGaps++;
    this._event('hooks_reinstalled', {
      note: 'Poller callbacks were replaced by other code; job errors/not_decoded between the replacement and this event were not recorded',
    });
    this._installHooks();
  }

  _removeHooks() {
    const h = this._hooks;
    if (!h) return;
    // only unwind if nobody wrapped the handlers after us; otherwise our wrapper
    // stays in their chain but is inert (state !== running) and just forwards
    if (this.poller.onActivity === h.onActivity) this.poller.onActivity = h.prevActivity;
    if (this.poller.onError === h.onError) this.poller.onError = h.prevError;
    this._hooks = null;
  }

  _onDecode(entry, field) {
    if (this.state !== 'running') return;
    if (!this._checkLink()) { this._loss.discardedDecodes++; return; }
    // All fields of one response are decoded synchronously in a row, before the
    // job completes; they share the host time of the first decode.
    if (!this._jobStamp) this._jobStamp = { t: this.clock.now(), mono: this.clock.mono() };
    this._decodedThisJob.add(entry.sid);
    const v = field.value;
    const isNum = typeof v === 'number';
    this._record(entry, {
      t: this._jobStamp.t,
      mono: this._jobStamp.mono,
      timeBasis: 'decode',
      value: isNum && Number.isNaN(v) ? null : v,
      raw: Number.isFinite(field.rawValue) ? field.rawValue : null,
      quality: isNum && Number.isNaN(v) ? 'unavailable' : 'ok',
      fresh: true,
    });
  }

  _onJobDone(job, err) {
    if (this.state !== 'running') { this._clearJobState(); return; }
    const entries = this._byJob.get(job?.key);
    if (!entries) { this._clearJobState(); return; }
    if (!this._checkLink()) { this._loss.discardedJobs++; this._clearJobState(); return; }
    this._counts.jobs++;
    const t = this.clock.now();
    const mono = this.clock.mono();
    if (err) {
      this._counts.jobErrors++;
      const msg = err?.message || String(err);
      const name = err?.name || null;
      this._event('job_error', { job: job.key, error: msg, name, nrc: err?.nrc ?? null, consecutive: job.errors ?? null });
      for (const en of entries) {
        if (this._decodedThisJob.has(en.sid)) continue; // decoded before the failure: keep as is
        this._record(en, { t, mono, timeBasis: 'job_end', value: null, raw: null, quality: 'error', fresh: false, error: msg });
      }
      if (isTransportFailure(err)) {
        // the port itself is gone (e.g. USB unplugged): stop polling into a dead link
        // instead of recording a stream of errors as if the ECUs were not answering
        this._failedElm = this.poller.elm;
        this._decodedThisJob.clear();
        this._jobStamp = null;
        this._event('transport_failure', { job: job.key, error: msg, name });
        this.pause('transport_failure');
        return;
      }
    } else {
      for (const en of entries) {
        if (this._decodedThisJob.has(en.sid)) continue;
        this._record(en, {
          t, mono, timeBasis: 'job_end', value: null, raw: null, quality: 'not_decoded', fresh: false,
          error: 'response did not contain this field',
        });
      }
    }
    this._decodedThisJob.clear();
    this._jobStamp = null;
  }

  /* ------------------------------------------------------------- records */

  _record(entry, data) {
    const f = entry.field;
    const rec = {
      seq: ++this._seq,
      t: data.t,                 // host wall-clock ms, see timeBasis
      tMono: data.mono - this._mono0,
      timeBasis: data.timeBasis, // 'decode' | 'job_end' — never an ECU acquisition time
      source: this.lockedSource,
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
    const droppedBefore = this.samples.dropped;
    this.samples.push(rec);
    this._latest.set(entry.sid, rec);
    if (this.samples.dropped > droppedBefore && !this.sink) this._reportOverflow();
    this._toSink('sample', rec);
    return rec;
  }

  /** Overflow is reported on the first drop, then each time another `capacity` records were dropped. */
  _reportOverflow() {
    const dropped = this.samples.dropped;
    if (dropped < this._loss.nextOverflowReport) return;
    this._loss.overflowEvents++;
    this._loss.nextOverflowReport = dropped + this.samples.capacity;
    this._event('buffer_overflow', {
      buffer: 'samples', capacity: this.samples.capacity, dropped,
      oldestRetainedSeq: this.samples.toArray()[0]?.seq ?? null,
    });
  }

  _event(type, detail = {}) {
    const ev = {
      seq: ++this._evSeq,
      t: this.clock.now(),
      tMono: this._mono0 === null ? 0 : this.clock.mono() - this._mono0,
      source: this.lockedSource,
      type,
      ...detail,
    };
    this.events.push(ev);
    this._toSink('event', ev);
    return ev;
  }

  /** A sink failure must never break acquisition; the sink reports its own losses. */
  _toSink(kind, rec) {
    if (!this.sink) return;
    try { this.sink[kind]?.(rec); } catch { this._sinkErrors++; }
  }

  /**
   * Public annotation, e.g. 'host_hidden', 'storage_error' from the Phase 2
   * controller. Recorded in the session's event stream with the usual timing.
   */
  logEvent(type, detail = {}) {
    if (typeof type !== 'string' || !/^[a-z][a-z0-9_]*$/.test(type)) throw new TypeError('event type must be snake_case');
    return this._event(type, detail);
  }

  /** The link this session would resume on is usable (initialised and not the one that failed). */
  linkReady() {
    const elm = this.poller.elm;
    return !!elm && elm.initialized !== false && elm !== this._failedElm;
  }

  /* ------------------------------------------------------------- queries */

  /**
   * Latest state of one SID. `fresh` is true only if the newest record is a
   * successful decode (ok/unavailable) and it is not older than the SID's
   * stale limit (2 × interval, at least interval + 5 s), measured on the host clock.
   */
  latest(sid, now = this.clock.now()) {
    const en = this.resolved.entries.find(x => x.sid === String(sid).toLowerCase());
    const rec = this._latest.get(String(sid).toLowerCase());
    if (!en || !rec) return null;
    const staleAfterMs = Math.max(2 * en.intervalMs, en.intervalMs + 5000);
    const ageMs = now - rec.t;
    const decoded = rec.quality === 'ok' || rec.quality === 'unavailable';
    return { ...rec, ageMs, staleAfterMs, fresh: this.state === 'running' && decoded && ageMs <= staleAfterMs };
  }

  snapshot(now = this.clock.now()) {
    return this.resolved.entries.map(en => this.latest(en.sid, now) ||
      { sid: en.sid, name: en.label, unit: en.field.unit, value: null, quality: null, fresh: false, ageMs: null });
  }

  /** Everything recorded-then-lost or deliberately discarded. */
  dataLoss() {
    // with a sink the buffers are only a display window; the sink accounts for persistence
    const samplesDropped = this.sink ? 0 : this.samples.dropped;
    const eventsDropped = this.sink ? 0 : this.events.dropped;
    const { discardedDecodes, discardedJobs, overflowEvents, hookGaps } = this._loss;
    return {
      complete: samplesDropped === 0 && eventsDropped === 0 && discardedDecodes === 0 && discardedJobs === 0 && hookGaps === 0 && this._sinkErrors === 0,
      samplesDropped,
      eventsDropped,
      oldestRetainedSampleSeq: this.samples.size ? this.samples.toArray()[0].seq : null,
      discardedDecodes,
      discardedJobs,
      hookGaps,
      overflowEvents,
      sinkErrors: this._sinkErrors,
    };
  }

  stats() {
    return {
      state: this.state, ...this._counts,
      samples: this.samples.size, samplesTotal: this.samples.total, samplesDropped: this.samples.dropped,
      events: this.events.size, eventsDropped: this.events.dropped,
      sources: this.sources,
    };
  }

  get sources() { return this.lockedSource ? [this.lockedSource] : []; }

  manifest() {
    const sources = this.sources;
    const notices = [];
    if (sources.includes('demo')) notices.push(DEMO_NOTICE);
    if (sources.includes('simulated')) notices.push(SIMULATED_NOTICE);
    const loss = this.dataLoss();
    if (!loss.complete) {
      notices.push(`INCOMPLETE LOG: ${loss.samplesDropped} samples and ${loss.eventsDropped} events dropped by the in-memory buffer; ` +
        `${loss.discardedDecodes + loss.discardedJobs} acquisitions discarded after a transport change/disconnect; ` +
        `${loss.hookGaps} callback gap(s).`);
    }
    return {
      format: 'zoeweb-log',
      formatVersion: 2,
      sessionId: this.id,
      appVersion: this.appVersion,
      build: this.build,
      profile: { id: this.profileId, label: this.resolved.profile.label },
      car: this.db.carKey,
      startedAt: this.startedAt ? new Date(this.startedAt).toISOString() : null,
      stoppedAt: this.stoppedAt ? new Date(this.stoppedAt).toISOString() : null,
      state: this.state,
      stopReason: this.stopReason,
      sources,
      containsVehicleData: sources.includes('vehicle'),
      notices,
      timing: {
        host_time: 'Browser wall clock (ms since epoch) when the record was made. Not synchronised with the vehicle.',
        host_mono_ms: 'Monotonic ms since session start on the same host; use it for intervals.',
        time_basis: {
          decode: 'Host time when the Poller decoded the response; shared by all fields of that response. It is AFTER the ECU sampled the value, by the request round trip plus queueing (not measured).',
          job_end: 'Host time when a job failed or ended without data for this field (value is null).',
        },
        ecu_acquisition_time: 'Not available. ECUs do not timestamp these responses and the request start is not observable by the logger.',
        free_frames: 'A free-frame value was broadcast by the ECU at some point between the capture request and its decode; the exact broadcast time is not observable.',
        fresh: 'true only for values decoded by the job that just ran.',
      },
      dataLoss: loss,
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
  fileName(ext) {
    return suggestFileName({ profile: this.profileId, sources: this.sources, startedAt: this.startedAt, incomplete: !this.dataLoss().complete }, ext);
  }
}
