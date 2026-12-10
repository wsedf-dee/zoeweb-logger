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

/** Pause reasons that mean the vehicle link was lost (kept in sync with session.js LINK_PAUSE_REASONS). */
const LINK_LOSS = new Set(['transport_disconnected', 'transport_replaced', 'transport_failure']);

export const LOCK_PREFIX = 'zoeweb-logger-rec:';

/** Default lock manager: the browser's Web Locks API when present. Pass `locks: null` to disable. */
export const defaultLocks = () => (typeof navigator !== 'undefined' && navigator.locks) || null;

/** Heartbeat-only staleness (used only where Web Locks are unavailable). Chrome throttles hidden
 *  tabs' timers to about once a minute, so this must be well above 60 s. */
export const HEARTBEAT_STALE_MS = 10 * 60 * 1000;

export class Recorder {
  /**
   * @param {object} o
   * @param {object} o.backend      IdbBackend | MemoryBackend (opened)
   * @param {number} [o.flushMs=2000]
   * @param {number} [o.maxBatch=500]
   * @param {number} [o.maxPending=200000]  queued-record cap while storage fails
   * @param {(err, info)=>void} [o.onError]
   * @param {()=>number} [o.now]
   * @param {object|null} [o.locks]  LockManager (default navigator.locks); null = heartbeat only
   */
  constructor({ backend, flushMs = 2000, maxBatch = 500, maxPending = 200000, onError = null, now = () => Date.now(), locks } = {}) {
    if (!backend) throw new TypeError('a storage backend is required');
    this.backend = backend;
    this.flushMs = flushMs;
    this.maxBatch = maxBatch;
    this.maxPending = maxPending;
    this.onError = onError;
    this.now = now;
    this.locks = locks === undefined ? defaultLocks() : locks;
    this.session = null;
    this.meta = null;
    this._samples = [];
    this._events = [];
    this._writing = null;
    this._timer = null;
    this._retryAt = 0;
    this._backoff = 0;
    this._releaseLock = null;
    this._released = false;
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
    // Hold the liveness lock BEFORE the 'recording' row exists, so recovery
    // (this or another tab) can never see an active recording without its lock.
    const lockMode = (await this._acquireLock(session.id)) ? 'weblock' : 'heartbeat';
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
      // periods without acquisition that are not the user's choice: the recording has gaps
      gaps: { linkLosses: 0, linkLossAt: [], hostGaps: 0, hostGapMs: 0 },
      storageErrors: [],
      manifest: null,
      lockMode,
      ...extra,
    };
    try {
      await this.backend.putSession(this.meta);
    } catch (e) {
      this._release();
      throw e;
    }
    // dispose() may have been called while begin() was waiting: start nothing then
    if (!this._released) this._timer = setInterval(() => { this.flush().catch(() => {}); }, this.flushMs);
    return this.meta;
  }

  /** Merge fields into the metadata; persisted with the next flush. */
  update(patch) { if (this.meta) Object.assign(this.meta, patch); }

  _enqueue(queue, rec, kind) {
    if (this.finished) return;
    if (kind === 'events') this._noteGap(rec);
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

  _noteGap(ev) {
    const g = this.meta.gaps;
    if (ev.type === 'pause' && LINK_LOSS.has(ev.reason)) {
      g.linkLosses++;
      if (g.linkLossAt.length < 50) g.linkLossAt.push({ t: ev.t, reason: ev.reason });
    } else if (ev.type === 'host_gap' && (ev.state === undefined || ev.state === 'running')) {
      // a gap while paused acquires nothing either way — not a data gap
      g.hostGaps++;
      g.hostGapMs += Number.isFinite(ev.gapMs) ? ev.gapMs : 0;
    }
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
    const g = this.meta.gaps;
    if (g.linkLosses) {
      const at = g.linkLossAt.map(x => `${new Date(x.t).toISOString()} (${x.reason})`).join(', ');
      this._addReason(`vehicle link lost ${g.linkLosses}× — no data from the loss until resume/stop: ${at}`);
    }
    if (g.hostGaps) this._addReason(`browser did not run the logger ${g.hostGaps}× (${Math.round(g.hostGapMs / 1000)} s in total) — no data in those gaps`);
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
    let saved = false;
    for (let i = 0; i <= retries && !saved; i++) {
      if (i) await new Promise(r => setTimeout(r, Math.min(250 * i, 1000)));
      try { await this.backend.putSession(this.meta); saved = true; } catch (err) { this._writeFailed(err); }
    }
    if (!saved) {
      // Never report a state that is not on disk: storage still says recording/paused, so the
      // next start marks it interrupted. The caller sees the same: not complete.
      this.meta.finalWriteFailed = true;
      this.meta.status = STATUS.INCOMPLETE;
      this._addReason('final status could not be saved (storage error); the stored copy will be reported as INTERRUPTED');
    }
    this._release();
    return this.meta;
  }

  /** Abandon without final write (tests / teardown). */
  dispose() { clearInterval(this._timer); this._timer = null; this._release(); }

  /** Resolves true once the exclusive lock is granted, false if unavailable (then heartbeat mode). */
  _acquireLock(id) {
    const L = this.locks;
    if (!L?.request) return Promise.resolve(false);
    return new Promise(resolve => {
      L.request(LOCK_PREFIX + id, { mode: 'exclusive', ifAvailable: true }, lock => {
        if (!lock) { resolve(false); return undefined; }
        if (this._released) { resolve(false); return undefined; } // disposed while waiting: release at once
        resolve(true);
        return new Promise(res => { this._releaseLock = res; });
      }).catch(() => resolve(false));
    });
  }

  _release() { this._released = true; this._releaseLock?.(); this._releaseLock = null; }
}

/**
 * Crash / reload detection. A session still 'recording' or 'paused' is marked
 * 'interrupted' only when it is provably not active:
 *  - lockMode 'weblock' (and a LockManager is available): its lock can be
 *    taken with ifAvailable. The lock is then HELD while the row is re-read
 *    and rewritten, so the check and the write are atomic with respect to
 *    the recorder (which takes the lock before it ever writes the row).
 *  - otherwise (no Web Locks): its heartbeat is older than staleMs, re-checked
 *    on a fresh read immediately before the write.
 * Only status/endedAt/incompleteReasons are changed; records are never
 * touched, and committed counts are only raised to what storage holds.
 */
export async function recoverInterrupted(backend, {
  staleMs = HEARTBEAT_STALE_MS, now = Date.now(), activeIds = [], locks = defaultLocks(),
} = {}) {
  const sessions = await backend.listSessions();
  const recovered = [];
  const isOpen = m => m && (m.status === STATUS.RECORDING || m.status === STATUS.PAUSED);

  const mark = async id => {
    const m = await backend.getSession(id);          // fresh read, never a stale copy
    if (!isOpen(m)) return null;
    const stored = await backend.countSamples(id).catch(() => null);
    const storedEv = backend.countEvents ? await backend.countEvents(id).catch(() => null) : null;
    m.status = STATUS.INTERRUPTED;
    m.endedAt = m.lastHeartbeat || m.startedAt;
    m.incompleteReasons = [...(m.incompleteReasons || []),
      'recording interrupted (tab closed, reloaded, crashed or suspended before Stop); data after the last committed batch is missing'];
    const c = m.committed || {};
    m.committed = {
      ...c,
      samples: Math.max(c.samples || 0, stored ?? 0),
      events: Math.max(c.events || 0, storedEv ?? 0),
    };
    await backend.putSession(m);
    return m;
  };

  for (const m of sessions) {
    if (!isOpen(m) || activeIds.includes(m.id)) continue;
    let done = null;
    if (m.lockMode === 'weblock' && locks?.request) {
      done = await locks.request(LOCK_PREFIX + m.id, { mode: 'exclusive', ifAvailable: true },
        lock => (lock ? mark(m.id) : null));                    // null lock = still recording somewhere
    } else {
      if (now - (m.lastHeartbeat || 0) < staleMs) continue;
      const fresh = await backend.getSession(m.id);
      if (!fresh || fresh.lastHeartbeat !== m.lastHeartbeat) continue; // heartbeat moved: alive
      done = await mark(m.id);
    }
    if (done) recovered.push(done);
  }
  return recovered;
}

export const isIncomplete = meta => meta.status !== STATUS.COMPLETE;
