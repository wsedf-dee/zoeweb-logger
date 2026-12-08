/*
 * ZoeWeb logger — persistent recorder (Phase 2).
 *
 * Receives every sample/event of one LoggerSession through the session's sink
 * and writes them to a storage backend in batches (default every 2 s or 500
 * records). Each batch is written together with the session metadata in one
 * transaction, so `meta.committed` always equals what is on disk.
 *
 * Data-loss rules (nothing is lost silently):
 *  - a failed write keeps the batch queued and retries with backoff; each
 *    failure is counted in meta.lost.writeFailures and reported via onError;
 *  - when the queue exceeds maxPending (storage full / broken for a long
 *    time) the NEWEST records are refused and counted in meta.lost.*, and the
 *    session gets a 'storage_overflow' event;
 *  - records still queued when the page dies are lost; the metadata then
 *    stays 'recording'/'paused' and recoverInterrupted() marks it
 *    'interrupted' at the next start (crash/reload detection).
 *
 * Status values: recording | paused | complete | incomplete | interrupted.
 */

export const STATUS = Object.freeze({
  RECORDING: 'recording', PAUSED: 'paused', COMPLETE: 'complete', INCOMPLETE: 'incomplete', INTERRUPTED: 'interrupted',
});

export const LOCK_PREFIX = 'zoeweb-logger-rec:';

const locks = () => (typeof navigator !== 'undefined' && navigator.locks) || null;

export class Recorder {
  /**
   * @param {object} o
   * @param {object} o.backend      IdbBackend | MemoryBackend (opened)
   * @param {number} [o.flushMs=2000]
   * @param {number} [o.maxBatch=500]
   * @param {number} [o.maxPending=200000]  queued-record cap while storage fails
   * @param {(err, info)=>void} [o.onError]
   * @param {()=>number} [o.now]
   */
  constructor({ backend, flushMs = 2000, maxBatch = 500, maxPending = 200000, onError = null, now = () => Date.now() } = {}) {
    if (!backend) throw new TypeError('a storage backend is required');
    this.backend = backend;
    this.flushMs = flushMs;
    this.maxBatch = maxBatch;
    this.maxPending = maxPending;
    this.onError = onError;
    this.now = now;
    this.session = null;
    this.meta = null;
    this._samples = [];
    this._events = [];
    this._writing = null;
    this._timer = null;
    this._retryAt = 0;
    this._backoff = 0;
    this._releaseLock = null;
    this._overflowReported = false;
    this.lastError = null;
    this.finished = false;
  }

  /** The object to pass as LoggerSession's `sink`. */
  get sink() {
    return {
      sample: rec => this._enqueue(this._samples, rec, 'samples'),
      event: ev => this._enqueue(this._events, ev, 'events'),
    };
  }

  get pending() { return this._samples.length + this._events.length; }

  /**
   * Create the persistent session record BEFORE acquisition starts. Throws if
   * storage cannot be written — the caller must not start logging then.
   */
  async begin(session, extra = {}) {
    if (this.meta) throw new Error('recorder already started');
    this.session = session;
    const res = session.resolved;
    this.meta = {
      id: session.id,
      formatVersion: 1,
      profile: session.profileId,
      profileLabel: res.profile.label,
      car: session.db.carKey,
      source: extra.source ?? null,          // filled in by update() once the session locked it
      appVersion: session.appVersion,
      startedAt: this.now(),
      endedAt: null,
      lastHeartbeat: this.now(),
      status: STATUS.RECORDING,
      stopReason: null,
      intervals: res.intervals,
      parameters: res.entries.length,
      committed: { samples: 0, events: 0, lastSampleSeq: 0, lastEventSeq: 0, bytesEstimate: 0 },
      lost: { samples: 0, events: 0, writeFailures: 0 },
      incompleteReasons: [],
      storageErrors: [],
      manifest: null,
      ...extra,
    };
    await this.backend.putSession(this.meta);
    this._holdLock();
    this._timer = setInterval(() => { this.flush().catch(() => {}); }, this.flushMs);
    return this.meta;
  }

  /** Merge fields into the metadata; persisted with the next flush. */
  update(patch) { if (this.meta) Object.assign(this.meta, patch); }

  _enqueue(queue, rec, kind) {
    if (this.finished) return;
    if (this.pending >= this.maxPending) {
      this.meta.lost[kind]++;
      if (!this._overflowReported) {
        this._overflowReported = true;
        this._addReason(`storage queue full (${this.maxPending} records): newer records were not saved`);
        // goes into the in-memory event buffer; written if storage recovers
        try { this.session?.logEvent('storage_overflow', { maxPending: this.maxPending }); } catch { /* ignore */ }
      }
      return;
    }
    queue.push(rec);
    if (this.pending >= this.maxBatch && !this._writing && this.now() >= this._retryAt) this.flush().catch(() => {});
  }

  _addReason(r) { if (!this.meta.incompleteReasons.includes(r)) this.meta.incompleteReasons.push(r); }

  /**
   * Write everything queued (in chunks of maxBatch). Resolves when the queue is
   * empty or a write failed (then the batch stays queued). Concurrent calls
   * share the in-flight write.
   */
  flush({ force = false } = {}) {
    if (this._writing) return this._writing;
    if (!this.meta) return Promise.resolve(true);
    if (!force && this.now() < this._retryAt) return Promise.resolve(false);
    this._writing = this._flushLoop().finally(() => { this._writing = null; });
    return this._writing;
  }

  async _flushLoop() {
    do {
      const samples = this._samples.slice(0, this.maxBatch);
      const events = this._events.slice(0, Math.max(0, this.maxBatch - samples.length) || 1);
      const c = this.meta.committed;
      const meta = {
        ...this.meta,
        lastHeartbeat: this.now(),
        committed: {
          samples: c.samples + samples.length,
          events: c.events + events.length,
          lastSampleSeq: samples.length ? samples[samples.length - 1].seq : c.lastSampleSeq,
          lastEventSeq: events.length ? events[events.length - 1].seq : c.lastEventSeq,
          bytesEstimate: c.bytesEstimate + (samples.length * 260) + (events.length * 200),
        },
      };
      try {
        await this.backend.appendBatch({ sessionId: this.meta.id, samples, events, meta });
      } catch (err) {
        this._writeFailed(err);
        return false;
      }
      this._samples.splice(0, samples.length);
      this._events.splice(0, events.length);
      // keep fields changed while the write was in flight (status, lost, errors)
      this.meta.committed = meta.committed;
      this.meta.lastHeartbeat = meta.lastHeartbeat;
      this._backoff = 0;
      this._retryAt = 0;
      if (this.lastError) {
        this.lastError = null;
        try { this.session?.logEvent('storage_recovered', {}); } catch { /* ignore */ }
      }
    } while (this.pending > 0);
    return true;
  }

  _writeFailed(err) {
    this.meta.lost.writeFailures++;
    const first = !this.lastError;
    this.lastError = err;
    this._backoff = Math.min(this._backoff ? this._backoff * 2 : this.flushMs, 30000);
    this._retryAt = this.now() + this._backoff;
    const info = { name: err?.name || 'Error', message: err?.message || String(err), at: this.now(), quota: err?.name === 'QuotaExceededError' };
    if (this.meta.storageErrors.length < 20) this.meta.storageErrors.push(info);
    if (first) {
      try { this.session?.logEvent('storage_error', { error: info.name, message: info.message, pending: this.pending }); } catch { /* ignore */ }
    }
    this.onError?.(err, { ...info, pending: this.pending, retryInMs: this._backoff });
  }

  /** Persist paused/recording status immediately (best effort). */
  async setStatus(status) {
    if (!this.meta || this.finished) return;
    this.meta.status = status;
    // a flush always writes the metadata, even with nothing queued
    if (this._writing) await this._writing.catch(() => {});
    await this.flush({ force: true }).catch(() => {});
  }

  /**
   * Final flush after session.stop(). Retries a few times, then writes the
   * final status: 'complete' only if nothing at all was lost.
   */
  async finish({ retries = 3 } = {}) {
    if (!this.meta || this.finished) return this.meta;
    clearInterval(this._timer); this._timer = null;
    for (let i = 0; i <= retries && this.pending > 0; i++) {
      if (i) await new Promise(r => setTimeout(r, Math.min(250 * i, 1000)));
      await this.flush({ force: true });
    }
    this.finished = true;
    const s = this.session;
    const loss = s?.dataLoss?.() ?? { complete: true };
    if (this.pending > 0) {
      this.meta.lost.samples += this._samples.length;
      this.meta.lost.events += this._events.length;
      this._addReason(`${this.pending} records could not be written (storage error)`);
    }
    if (this.meta.lost.samples || this.meta.lost.events) this._addReason(`${this.meta.lost.samples} samples and ${this.meta.lost.events} events not saved`);
    if (!loss.complete) this._addReason('acquisition data loss reported by the logger session (see manifest.dataLoss)');
    const stopReason = s?.stopReason ?? null;
    if (stopReason && !['user', 'controller_user'].includes(stopReason)) this._addReason(`stopped by: ${stopReason}`);
    this.meta.stopReason = stopReason;
    this.meta.endedAt = s?.stoppedAt ?? this.now();
    this.meta.status = this.meta.incompleteReasons.length ? STATUS.INCOMPLETE : STATUS.COMPLETE;
    if (s) {
      const m = s.manifest();
      delete m.stats; // in-memory window stats would be misleading for a stored log
      this.meta.manifest = m;
    }
    this._samples.length = 0; this._events.length = 0;
    try {
      await this.backend.putSession(this.meta);
    } catch (err) {
      this._writeFailed(err);
      // the session row still says recording/paused → reported as interrupted on next start
    }
    this._release();
    return this.meta;
  }

  /** Abandon without final write (tests / teardown). */
  dispose() { clearInterval(this._timer); this._timer = null; this._release(); }

  _holdLock() {
    const L = locks();
    if (!L) return;
    L.request(LOCK_PREFIX + this.meta.id, { mode: 'exclusive' }, () => new Promise(res => { this._releaseLock = res; })).catch(() => {});
  }

  _release() { this._releaseLock?.(); this._releaseLock = null; }
}

/**
 * Crash / reload detection. Any session still 'recording' or 'paused' that is
 * not held by a live Recorder (Web Lock in this or another tab; without Web
 * Locks, a heartbeat older than staleMs) is marked 'interrupted'. Its
 * committed records stay exportable.
 */
export async function recoverInterrupted(backend, { staleMs = 60000, now = Date.now(), activeIds = [] } = {}) {
  const sessions = await backend.listSessions();
  let held = null;
  const L = locks();
  if (L?.query) {
    try { held = new Set((await L.query()).held.map(l => l.name)); } catch { held = null; }
  }
  const recovered = [];
  for (const m of sessions) {
    if (m.status !== STATUS.RECORDING && m.status !== STATUS.PAUSED) continue;
    if (activeIds.includes(m.id)) continue;
    const alive = held ? held.has(LOCK_PREFIX + m.id) : (now - (m.lastHeartbeat || 0)) < staleMs;
    if (alive) continue;
    const stored = await backend.countSamples(m.id).catch(() => null);
    m.status = STATUS.INTERRUPTED;
    m.endedAt = m.lastHeartbeat || m.startedAt;
    m.incompleteReasons = [...(m.incompleteReasons || []),
      'recording interrupted (tab closed, reloaded, crashed or suspended before Stop); data after the last committed batch is missing'];
    if (stored !== null) m.committed = { ...m.committed, samples: stored };
    await backend.putSession(m);
    recovered.push(m);
  }
  return recovered;
}

export const isIncomplete = meta => meta.status !== STATUS.COMPLETE;
