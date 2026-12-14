/*
 * ZoeWeb logger — app-level controller (Phase 2).
 *
 * Owns at most one active recording: LoggerSession (Phase 1, reuses the app's
 * Poller, read-only guard) + Recorder (IndexedDB). Lives on the App, not on a
 * screen, so navigating away from the Data Logger screen does not stop a
 * recording.
 *
 * Browser realities handled here (we never assume polling continues while
 * the page is hidden or the machine sleeps):
 *  - visibilitychange → 'host_hidden' / 'host_visible' events + a flush;
 *  - timer gaps (tab throttled, device suspended) → 'host_gap' event; a warning
 *    (and an incomplete mark) only for gaps while RUNNING;
 *  - pagehide → best-effort flush; the next start marks the recording
 *    'interrupted' if it never reached Stop;
 *  - screen wake lock while recording (where supported);
 *  - navigator.storage.persist() on request / first recording.
 *
 * USB disconnect: the session pauses itself ('transport_disconnected'). After
 * the app reconnects:
 *  - vehicle (and simulated) recordings stay paused until the user confirms
 *    Resume (resume({ confirmReconnect: true })), logged as 'resume_confirmed'.
 *    Automatic resume for a real car is off by default (autoResumeVehicle);
 *  - demo recordings resume automatically (autoResumeDemo, default on),
 *    logged as 'auto_resume'.
 * The session's own re-validation (same source kind, initialised link) applies either way.
 * Database or Poller replacement: the session stops itself; the controller
 * finalizes the recording as incomplete.
 */
import { LoggerSession, LINK_PAUSE_REASONS } from './session.js';
import { Recorder, recoverInterrupted, STATUS } from './recorder.js';
import { IdbBackend, MemoryBackend } from './storage.js';

export class LoggerController {
  /**
   * @param {object} o
   * @param {object} o.app              ZoeWeb App (poller, db, connected, transport)
   * @param {object} [o.backend]        storage backend; default IndexedDB, else memory (non-persistent)
   * @param {string} [o.appVersion]
   * @param {number} [o.tickMs=1000]
   * @param {number} [o.gapMs=5000]     timer delay beyond which a host gap is logged
   * @param {object} [o.recorder]       Recorder options (flushMs, maxBatch, maxPending)
   * @param {object} [o.sessionOptions] extra LoggerSession options (tests)
   * @param {boolean} [o.autoResumeDemo=true]     resume a DEMO recording automatically after reconnect
   * @param {boolean} [o.autoResumeVehicle=false]  same for real vehicle data (off: needs user confirmation)
   * @param {boolean} [o.persistRequests=true]  call navigator.storage.persist() (button + first recording);
   *                                   false where the host never grants it (Android WebView)
   * @param {object} [o.env]            { document, window, navigator } (tests)
   */
  constructor(o = {}) {
    if (!o.app) throw new TypeError('app context is required');
    this.app = o.app;
    this.backend = o.backend || null;
    this.appVersion = o.appVersion || null;
    this.build = o.build || null;
    this.tickMs = o.tickMs ?? 1000;
    this.gapMs = o.gapMs ?? 5000;
    this.recorderOpts = o.recorder || {};
    this.sessionOptions = o.sessionOptions || {};
    this.autoResumeDemo = o.autoResumeDemo ?? true;
    this.autoResumeVehicle = o.autoResumeVehicle ?? false;
    this.persistRequests = o.persistRequests ?? true;
    this._reconnectNotified = false;
    const g = globalThis;
    this.env = { document: g.document, window: g.window, navigator: g.navigator, ...(o.env || {}) };
    this.session = null;
    this.recorder = null;
    this.lastFinished = null;   // meta of the last finalized recording
    this.storageInfo = { persistent: false, persisted: null, usage: null, quota: null, backend: null };
    this.warnings = [];         // {t, text}
    this.recovered = [];
    this._listeners = new Set();
    this._timer = null;
    this._lastTick = 0;
    this._rates = new Map();
    this._active = { ms: 0, since: null };
    this._finalizing = null;
    this._wakeLock = null;
    this._ready = null;
    this._onVisibility = () => this._visibility();
    this._onPageHide = () => this._pageHide();
  }

  /* ------------------------------------------------------------- setup */

  init() {
    if (!this._ready) this._ready = this._init();
    return this._ready;
  }

  async _init() {
    if (!this.backend) {
      this.backend = IdbBackend.available ? new IdbBackend() : new MemoryBackend();
    }
    try {
      await this.backend.open();
    } catch (e) {
      this._warn(`Persistent storage unavailable (${e.message}) — recordings are kept in memory only and are lost on reload.`);
      this.backend = new MemoryBackend();
    }
    this.storageInfo.backend = this.backend.kind;
    this.storageInfo.persistent = !!this.backend.persistent;
    try {
      this.recovered = await recoverInterrupted(this.backend, {
        activeIds: this.session ? [this.session.id] : [], locks: this._locks(),
      });
      for (const m of this.recovered) this._warn(`Recording from ${new Date(m.startedAt).toLocaleString()} was interrupted before Stop — kept and marked INTERRUPTED.`);
    } catch (e) {
      this._warn(`Could not check for interrupted recordings: ${e.message}`);
    }
    await this.refreshStorageInfo();
    const d = this.env.document, w = this.env.window;
    d?.addEventListener?.('visibilitychange', this._onVisibility);
    w?.addEventListener?.('pagehide', this._onPageHide);
    return this;
  }

  async refreshStorageInfo() {
    const st = this.env.navigator?.storage;
    try { if (st?.persisted) this.storageInfo.persisted = await st.persisted(); } catch { /* ignore */ }
    try {
      if (st?.estimate) { const e = await st.estimate(); this.storageInfo.usage = e.usage ?? null; this.storageInfo.quota = e.quota ?? null; }
    } catch { /* ignore */ }
    this._emit();
    return this.storageInfo;
  }

  /** Ask the browser not to evict our data under storage pressure. */
  async requestPersistence() {
    const st = this.env.navigator?.storage;
    if (!this.persistRequests) return this.storageInfo.persisted;
    if (!st?.persist) { this.storageInfo.persisted = null; return null; }
    try { this.storageInfo.persisted = await st.persist(); } catch { this.storageInfo.persisted = false; }
    if (this.storageInfo.persisted === false) {
      this._warn('The browser did not grant persistent storage: stored recordings may be evicted if the disk runs low. Export important logs.');
    }
    this._emit();
    return this.storageInfo.persisted;
  }

  /* ---------------------------------------------------------- listeners */

  onChange(fn) { this._listeners.add(fn); return () => this._listeners.delete(fn); }
  _emit() { for (const fn of this._listeners) { try { fn(this); } catch (e) { console.error(e); } } }
  _warn(text) {
    this.warnings.push({ t: Date.now(), text });
    if (this.warnings.length > 50) this.warnings.shift();
    this._emit();
  }

  /* ---------------------------------------------------------- lifecycle */

  get active() { return !!this.session && (this.session.state === 'running' || this.session.state === 'paused'); }

  async start(profile, { intervals } = {}) {
    await this.init();
    if (this.active || this._finalizing) throw new Error('a recording is already active');
    const app = this.app;
    if (!app.connected) throw new Error('connect to the car (or the demo) before starting a recording');
    if (!app.poller || !app.db) throw new Error('no vehicle database loaded');

    const recorder = new Recorder({
      backend: this.backend, locks: this._locks(), ...this.recorderOpts,
      onError: (err, info) => {
        this._warn(info.quota
          ? `Storage is full — ${info.pending} records waiting. Export and delete old recordings; retrying in ${Math.round(info.retryInMs / 1000)} s.`
          : `Saving failed (${info.name}: ${info.message}) — ${info.pending} records waiting, retrying.`);
      },
    });
    this._rates = new Map();
    const sink = this._rateSink(recorder.sink);
    const session = new LoggerSession({
      poller: app.poller, db: app.db, app, profile, intervals, appVersion: this.appVersion, build: this.build, sink, ...this.sessionOptions,
    });
    // persistent record first: if storage cannot be written, do not log at all
    await recorder.begin(session);
    try {
      session.start();
    } catch (e) {
      recorder.dispose();
      await this.backend.deleteSession(session.id).catch(() => {});
      throw e;
    }
    recorder.update({ source: session.lockedSource, transport: app.transport?.info || null, build: this.build });
    await recorder.flush({ force: true });
    this.session = session;
    this.recorder = recorder;
    this._active = { ms: 0, since: Date.now() };
    this._lastTick = Date.now();
    this._timer = setInterval(() => this._tick(), this.tickMs);
    if (this.persistRequests && (this.storageInfo.persisted === null || this.storageInfo.persisted === false)) this.requestPersistence().catch(() => {});
    this._acquireWakeLock();
    this._emit();
    return session;
  }

  pause() {
    this._requireActive();
    this.session.pause('user');
    this._afterStateChange();
  }

  /**
   * Resume a paused recording. After a lost connection to a real vehicle the
   * caller must pass { confirmReconnect: true } — the UI does so only after
   * the user confirmed — otherwise this throws and the recording stays paused.
   */
  resume({ confirmReconnect = false } = {}) {
    this._requireActive();
    const s = this.session;
    const needs = this._needsReconnectConfirm();
    if (needs && !confirmReconnect) {
      throw new Error('The vehicle connection was lost. Confirm that the reconnected adapter is on the same car before resuming.');
    }
    const after = this._pauseReason();
    s.resume();
    if (needs) s.logEvent('resume_confirmed', { after });
    this._afterStateChange();
  }

  async stop() {
    if (!this.session) return this.lastFinished;
    if (this.session.state !== 'stopped') this.session.stop('user');
    return this._finalize();
  }

  _requireActive() { if (!this.active) throw new Error('no active recording'); }

  _afterStateChange() {
    const s = this.session;
    if (s.state === 'running') {
      if (this._active.since === null) this._active.since = Date.now();
      this._reconnectNotified = false;
      for (const r of this._rates.values()) r.lastMono = null;
      this.recorder.setStatus(STATUS.RECORDING);
      this._acquireWakeLock();
    } else if (s.state === 'paused') {
      if (this._active.since !== null) { this._active.ms += Date.now() - this._active.since; this._active.since = null; }
      if (this._pausedByTransport() && this._linkWarnedFor !== s.events.total) {
        this._linkWarnedFor = s.events.total;
        this._warn(`Vehicle connection lost (${this._pauseReason().replace(/_/g, ' ')}) — recording PAUSED, no data is being acquired. ` +
          'Reconnect the adapter, then confirm Resume. The recording will be marked incomplete.');
      }
      this.recorder.setStatus(STATUS.PAUSED);
    }
    this._emit();
  }

  async _finalize() {
    if (this._finalizing) return this._finalizing;
    this._finalizing = (async () => {
      clearInterval(this._timer); this._timer = null;
      if (this._active.since !== null) { this._active.ms += Date.now() - this._active.since; this._active.since = null; }
      this._releaseWakeLock();
      const meta = await this.recorder.finish();
      this.lastFinished = meta;
      this._finalRates = this.rates();
      this.session = null;
      this.recorder = null;
      await this.refreshStorageInfo();
      this._emit();
      return meta;
    })().finally(() => { this._finalizing = null; });
    return this._finalizing;
  }

  /* --------------------------------------------------------- monitoring */

  _tick() {
    const now = Date.now();
    const s = this.session;
    if (!s) return;
    const late = now - this._lastTick - this.tickMs;
    this._lastTick = now;
    if (late > this.gapMs && s.state !== 'stopped') {
      // Only a gap while RUNNING loses data. While paused nothing is polled anyway
      // (e.g. a blocking confirm() dialog stalls timers) — log it for information,
      // flagged with the state, but do not warn and do not mark the recording incomplete.
      const running = s.state === 'running';
      s.logEvent('host_gap', { gapMs: late + this.tickMs, hidden: this.env.document?.visibilityState === 'hidden', state: s.state });
      if (running) this._warn(`The browser did not run the logger for ${Math.round((late + this.tickMs) / 1000)} s (tab in background, throttled or computer asleep) — no data was acquired in that gap.`);
    }
    if (s.state === 'stopped') { this._finalize(); return; }
    if (s.state === 'paused' && this._reconnectReady()) {
      const auto = s.lockedSource === 'demo' ? this.autoResumeDemo : this.autoResumeVehicle;
      if (auto) {
        try {
          s.logEvent('auto_resume', { after: this._pauseReason() });
          s.resume();
          this._warn('Connection restored — recording resumed automatically.');
          this._afterStateChange();
        } catch (e) {
          /* stays paused; resume() logged why */
        }
      } else if (!this._reconnectNotified) {
        this._reconnectNotified = true;
        s.logEvent('reconnect_awaiting_confirmation', { after: this._pauseReason() });
        this._warn('Connection restored — the recording stays PAUSED until you confirm Resume.');
      }
    }
    // keep the recorder status in sync when the session paused itself
    const want = s.state === 'running' ? STATUS.RECORDING : STATUS.PAUSED;
    if (this.recorder.meta.status !== want) this._afterStateChange();
    this._emit();
  }

  _pauseReason() {
    const evs = this.session.events.toArray();
    for (let i = evs.length - 1; i >= 0; i--) if (evs[i].type === 'pause') return evs[i].reason;
    return null;
  }

  _locks() { return this.env.navigator?.locks ?? null; }

  _pausedByTransport() {
    const s = this.session;
    if (!s || s.state !== 'paused') return false;
    const reason = this._pauseReason();
    return LINK_PAUSE_REASONS.includes(reason);
  }

  /** Paused because the link was lost, and source is not demo (or auto-resume for vehicles is on). */
  _needsReconnectConfirm() {
    return this._pausedByTransport() && this.session.lockedSource !== 'demo' && !this.autoResumeVehicle;
  }

  /** The link that paused the recording is back (the session re-validates the source on resume). */
  _reconnectReady() {
    if (!this._pausedByTransport()) return false;
    const app = this.app;
    return app.connected && app.poller === this.session.poller && app.poller.running && this.session.linkReady();
  }

  _rateSink(inner) {
    return {
      sample: rec => {
        if (rec.timeBasis === 'decode') {
          let r = this._rates.get(rec.job);
          if (!r) { r = { n: 0, lastT: null, lastMono: null, sumDt: 0, nDt: 0 }; this._rates.set(rec.job, r); }
          if (rec.t !== r.lastT) {  // one acquisition = one response (all its fields share t)
            r.n++;
            if (r.lastMono !== null) { r.sumDt += rec.tMono - r.lastMono; r.nDt++; }
            r.lastT = rec.t; r.lastMono = rec.tMono;
          }
        }
        inner.sample(rec);
      },
      event: ev => inner.event(ev),
    };
  }

  /** Active (non-paused) recording time in ms. */
  activeMs() { return this._active.ms + (this._active.since !== null ? Date.now() - this._active.since : 0); }

  /** Configured vs measured acquisition interval per request. */
  rates() {
    const s = this.session;
    if (!s) return this._finalRates || [];
    const out = [];
    for (const [key, j] of s.resolved.jobs) {
      const r = this._rates.get(key);
      out.push({
        job: key, ecu: j.ecuName, request: j.request, parameters: j.sids.length,
        configuredMs: j.intervalMs,
        acquisitions: r?.n ?? 0,
        actualMs: r && r.nDt ? r.sumDt / r.nDt : null,
      });
    }
    return out;
  }

  status() {
    const s = this.session, rec = this.recorder;
    const app = this.app;
    const base = {
      connected: !!app.connected,
      transport: app.transport?.info || null,
      storage: { ...this.storageInfo },
      warnings: this.warnings.slice(-8),
    };
    if (!s) return { ...base, state: 'idle', last: this.lastFinished };
    const st = s.stats();
    const loss = s.dataLoss();
    return {
      ...base,
      state: s.state,
      id: s.id,
      profile: s.profileId,
      profileLabel: s.resolved.profile.label,
      source: s.lockedSource,
      startedAt: s.startedAt,
      durationMs: Date.now() - s.startedAt,
      activeMs: this.activeMs(),
      samples: st.samplesTotal,
      ok: st.ok, unavailable: st.unavailable, notDecoded: st.not_decoded, errors: st.error, jobErrors: st.jobErrors,
      saved: rec.meta.committed.samples,
      pending: rec.pending,
      storageError: rec.lastError ? (rec.lastError.name + ': ' + rec.lastError.message) : null,
      lost: { ...rec.meta.lost },
      sessionLoss: loss,
      incompleteReasons: [...rec.meta.incompleteReasons],
      pauseReason: s.state === 'paused' ? this._pauseReason() : null,
      reconnectReady: this._reconnectReady(),
      resumeNeedsConfirm: this._needsReconnectConfirm(),
    };
  }

  /* -------------------------------------------------- page / visibility */

  _visibility() {
    const s = this.session;
    if (!s || s.state === 'stopped') return;
    const hidden = this.env.document?.visibilityState === 'hidden';
    s.logEvent(hidden ? 'host_hidden' : 'host_visible', {});
    if (hidden) {
      this.recorder.flush({ force: true }).catch(() => {});
    } else {
      this._acquireWakeLock();
    }
    this._emit();
  }

  _pageHide() {
    const s = this.session;
    if (!s || s.state === 'stopped') return;
    s.logEvent('page_hide', {});
    // best effort: the transaction may or may not commit before the page dies
    this.recorder.flush({ force: true }).catch(() => {});
  }

  async _acquireWakeLock() {
    const wl = this.env.navigator?.wakeLock;
    if (!wl || this._wakeLock || this.env.document?.visibilityState === 'hidden') return;
    try {
      this._wakeLock = await wl.request('screen');
      this._wakeLock.addEventListener?.('release', () => { this._wakeLock = null; });
    } catch { this._wakeLock = null; }
  }

  _releaseWakeLock() { try { this._wakeLock?.release(); } catch { /* ignore */ } this._wakeLock = null; }

  /* ------------------------------------------------------------ history */

  async list() { await this.init(); return this.backend.listSessions(); }

  async remove(ids) {
    await this.init();
    for (const id of ids) {
      if (this.session?.id === id) throw new Error('cannot delete the active recording — stop it first');
      await this.backend.deleteSession(id);
    }
    await this.refreshStorageInfo();
    this._emit();
  }

  dispose() {
    clearInterval(this._timer); this._timer = null;
    this.env.document?.removeEventListener?.('visibilitychange', this._onVisibility);
    this.env.window?.removeEventListener?.('pagehide', this._onPageHide);
    this.recorder?.dispose();
    this._releaseWakeLock();
  }
}
