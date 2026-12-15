/*
 * ZoeWeb — the Android app's native recorder in the web UI (Phase C, B2 step 6).
 *
 * The Android app injects `ZoeWebRec` only into main frames of its fixed local
 * origin (WebViewCompat.addWebMessageListener). It carries a structured job
 * plan to start a recording, pause / resume(confirm) / stop, and reads and
 * deletes of stored recordings. It carries no ELM327 or ECU text: the native
 * side validates the plan (JobPlan.kt) and its read-only filter checks every
 * line the plan can produce.
 *
 * While a native recording runs, the recording service owns the USB adapter:
 * the web Poller is disconnected, and the screens get live values only for the
 * fields of the recording plan, decoded here from the raw rows the service
 * posts (js/logger/raw-decode.js, i.e. js/core/fields.js).
 *
 * AndroidLoggerController has the surface of LoggerController that
 * js/screens/logger.js uses. Vehicle recordings (USB adapter) go to the native
 * recorder and its SQLite store; Demo recordings still use the web logger and
 * IndexedDB until the migration step moves them too.
 *
 * Outside the Android app `androidRec` is null and nothing here is used.
 */
import { ANDROID_ORIGIN } from './android.js';
import { AndroidUsbTransport } from './android-usb.js';
import { PROFILES, resolveProfile } from '../logger/profiles.js';
import { buildJobPlan, RawDecoder, nativeEvent, hexToBin, NATIVE_FORMAT_VERSION, NATIVE_TIMING } from '../logger/raw-decode.js';
import { STATUS } from '../logger/recorder.js';
import { LINK_PAUSE_REASONS } from '../logger/session.js';

export const REC_PROTOCOL_VERSION = 1;
export const PAGE = 2000;

/** Phone-battery stop threshold choices (design §4.5): Off or 6–50 %. Default 15 %. */
export const BATTERY_STOP_CHOICES = Object.freeze(['off', 6, 8, 10, 15, 20, 25, 30, 40, 50]);
export const BATTERY_STOP_DEFAULT = 15;
const BATTERY_KEY = 'zoe.logger.batteryStop';

export function batteryStopSetting(storage = globalThis.localStorage) {
  const v = storage?.getItem?.(BATTERY_KEY);
  if (v === 'off') return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 6 && n <= 50 ? n : BATTERY_STOP_DEFAULT;
}

export function setBatteryStopSetting(v, storage = globalThis.localStorage) {
  storage?.setItem?.(BATTERY_KEY, v === null || v === 'off' ? 'off' : String(Number(v)));
}

/** The injected recorder object, or null outside the Android app (needs the origin AND the object). */
export function detectAndroidRec(win = (typeof window !== 'undefined' ? window : undefined)) {
  try {
    if (!win || win.location?.origin !== ANDROID_ORIGIN) return null;
    const ch = win.ZoeWebRec;
    return ch && typeof ch.postMessage === 'function' ? ch : null;
  } catch { return null; }
}

export const androidRec = detectAndroidRec();

/** Native session ids are UUIDs; web logger ids start with "zl". */
export const isNativeId = id => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(String(id));

export class RecError extends Error {
  constructor(message, code = null) { super(message); this.name = 'RecError'; this.code = code; }
}

let nextId = 1;

/** Request/reply client over the injected object; pushes state/warning/refused/raw to `on*` handlers. */
export class RecChannel {
  constructor(channel = androidRec, { timeoutMs = 30000 } = {}) {
    if (!channel) throw new RecError('the native recorder is not available', 'UNAVAILABLE');
    this.channel = channel;
    this.timeoutMs = timeoutMs;
    this.pending = new Map();
    this.onState = null;
    this.onWarning = null;
    this.onRefused = null;
    this.onRaw = null;
    const onMessage = ev => this._onMessage(ev);
    if (typeof channel.addEventListener === 'function') channel.addEventListener('message', onMessage);
    else {
      const prev = channel.onmessage;
      channel.onmessage = ev => { onMessage(ev); if (typeof prev === 'function') prev(ev); };
    }
  }

  request(type, fields = {}) {
    const id = `r${Date.now().toString(36)}-${nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new RecError(`${type} timed out`, 'TIMEOUT')); }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.channel.postMessage(JSON.stringify({ v: REC_PROTOCOL_VERSION, type, id, ...fields }));
      } catch (e) {
        clearTimeout(timer); this.pending.delete(id); reject(e);
      }
    });
  }

  _onMessage(ev) {
    let m;
    try { m = JSON.parse(typeof ev === 'string' ? ev : ev?.data); } catch { return; }
    if (!m || m.v !== REC_PROTOCOL_VERSION) return;
    switch (m.type) {
      case 'rec.reply': {
        const p = this.pending.get(m.id);
        if (!p) { if (!m.ok && m.id === null) this.onWarning?.('protocol', m.message); return; }
        this.pending.delete(m.id); clearTimeout(p.timer);
        if (m.ok) p.resolve(m.result); else p.reject(new RecError(m.message || 'recorder error', m.code || null));
        break;
      }
      case 'rec.state': this.onState?.(m.state); break;
      case 'rec.warning': this.onWarning?.(m.kind, m.text); break;
      case 'rec.refused': this.onRefused?.(m.code, m.message); break;
      case 'rec.raw': this.onRaw?.(m.sessionId, m.rows || []); break;
      default: break;
    }
  }
}

/* ===================================================== stored native sessions */

const iso = t => (Number.isFinite(t) ? new Date(t).toISOString() : null);

/** Resolve the profile a native recording was made with, against the loaded DB (null if another car is loaded). */
export function resolveNative(row, db) {
  if (!db || db.carKey !== row.car || !PROFILES[row.profile]) return null;
  return resolveProfile(row.profile, db, { intervals: row.meta?.intervals || undefined });
}

/**
 * A native session row → the stored-recording metadata the web logger uses
 * (recorder.js meta), with a formatVersion 3 manifest. `resolved` may be null
 * (car database not loaded): then the manifest has no parameter list.
 */
export function nativeStoredMeta(row, resolved) {
  const m = row.manifest || {};
  const meta = row.meta || {};
  const late = m.schedulerLate || { count: 0, totalMs: 0, maxMs: 0 };
  const finished = row.status !== STATUS.RECORDING && row.status !== STATUS.PAUSED;
  const discardedJobs = Number(m.discardedJobs) || 0;
  const serviceRestarts = row.status === STATUS.INTERRUPTED ? 1 : 0;
  const dataLoss = {
    complete: discardedJobs === 0,
    samplesDropped: 0, eventsDropped: 0, oldestRetainedSampleSeq: null,
    discardedDecodes: 0, discardedJobs, hookGaps: 0, overflowEvents: 0, sinkErrors: 0,
  };
  const notices = [];
  if (!dataLoss.complete) notices.push(`INCOMPLETE LOG: ${discardedJobs} acquisition(s) discarded at a stop or link loss.`);
  if (!resolved) notices.push(`Parameter list not available: load the ${row.car} vehicle database to decode this recording.`);
  const profileLabel = PROFILES[row.profile]?.label || row.profile;
  const manifest = {
    format: 'zoeweb-log',
    formatVersion: NATIVE_FORMAT_VERSION,
    acq: 'native',
    sessionId: row.id,
    appVersion: row.appVersion,
    build: null,
    profile: { id: row.profile, label: profileLabel },
    car: row.car,
    startedAt: iso(row.startedAtMs),
    stoppedAt: finished ? iso(row.endedAtMs) : null,
    state: finished ? 'stopped' : row.status,
    stopReason: row.stopReason ?? null,
    sources: [row.source],
    containsVehicleData: row.source === 'vehicle',
    notices,
    timing: NATIVE_TIMING,
    dataLoss,
    intervals: meta.intervals || null,
    parameters: resolved ? resolved.entries.map(en => ({
      sid: en.sid, label: en.label, name: en.field.name, tier: en.tier, intervalMs: en.intervalMs,
      ecu: en.ecuName, request: en.request, job: en.jobKey, unit: en.field.unit,
      resolution: en.field.resolution, offset: en.field.offset, decimals: en.field.decimals,
      bits: [en.field.from, en.field.to], enum: en.field.list || null,
    })) : null,
    warnings: resolved ? resolved.warnings : [],
    native: {
      adapter: m.adapter ?? meta.adapter ?? null,
      baud: meta.baud ?? null,
      batteryStopPct: meta.userThreshold ?? null,
      jobs: meta.jobs || [],
      responses: row.committed?.raw ?? 0,
      linkLosses: m.linkLosses ?? null,
      schedulerLate: late,
      // longest wait of a request for the busy adapter (more requests than the link can serve); not a gap
      scheduleOverrunMaxMs: m.scheduleOverrunMaxMs ?? null,
      serviceRestarts,
    },
  };
  return {
    id: row.id,
    formatVersion: NATIVE_FORMAT_VERSION,
    acq: 'native',
    store: 'native',
    profile: row.profile,
    profileLabel,
    car: row.car,
    source: row.source,
    appVersion: row.appVersion,
    startedAt: row.startedAtMs,
    endedAt: row.endedAtMs ?? null,
    lastHeartbeat: row.lastHeartbeatMs,
    status: row.status,
    stopReason: row.stopReason ?? null,
    intervals: meta.intervals || null,
    parameters: resolved ? resolved.entries.length : null,
    // samples are decoded from the raw responses when needed; the store counts responses
    committed: { samples: null, raw: row.committed?.raw ?? 0, events: row.committed?.events ?? 0 },
    lost: { samples: row.lost?.samples ?? 0, events: row.lost?.events ?? 0, raw: row.lost?.raw ?? 0 },
    incompleteReasons: row.incompleteReasons || [],
    gaps: {
      linkLosses: m.linkLosses ?? 0, linkLossAt: [], hostGaps: 0, hostGapMs: 0,
      schedulerLate: late, serviceRestarts,
    },
    discardedJobs,
    storageErrors: [],
    manifest,
    lockMode: 'native',
  };
}

/**
 * Read access to the native store with the backend API export.js uses
 * (getSession, listSessions, readSamples, readEvents, deleteSession).
 * Samples are decoded from the raw rows on the fly, in pages.
 */
export class NativeBackend {
  constructor(rec, { getDb }) {
    this.rec = rec;
    this.getDb = getDb;
    this.kind = 'native';
    this.persistent = true;
    this._rows = new Map();     // id → last session row seen
    this._cursor = new Map();   // id → { decoder, rawAfter, sampleSeq }
  }

  async open() { return this; }

  async _row(id) {
    const row = await this.rec.request('rec.get', { sessionId: id });
    if (!row) throw new RecError(`no stored recording ${id}`, 'NOT_FOUND');
    this._rows.set(id, row);
    return row;
  }

  async listRows() {
    const rows = await this.rec.request('rec.list');
    for (const r of rows) this._rows.set(r.id, r);
    return rows;
  }

  async listSessions() {
    const db = this.getDb();
    return (await this.listRows()).map(r => nativeStoredMeta(r, resolveNative(r, db)));
  }

  async getSession(id) {
    let row;
    try { row = await this._row(id); } catch (e) { if (e.code === 'NOT_FOUND') return null; throw e; }
    return nativeStoredMeta(row, resolveNative(row, this.getDb()));
  }

  _mono0(row) {
    const m = row.meta?.startedAtMono;
    return Number.isFinite(m) ? m : null;
  }

  async readEvents(id, { afterSeq = 0, limit = PAGE } = {}) {
    const row = this._rows.get(id) || await this._row(id);
    const rows = await this.rec.request('rec.readEvents', { sessionId: id, afterSeq, limit: Math.min(limit, PAGE) });
    const mono0 = this._mono0(row) ?? (rows[0]?.mono ?? 0);
    return rows.map(ev => nativeEvent(ev, mono0, row.source));
  }

  /**
   * Decoded samples with seq > afterSeq. Whole raw rows are decoded, so a page
   * can hold a few more than `limit` records; it holds fewer only at the end.
   * Reading on from the last returned seq continues where the previous page
   * stopped; any other afterSeq decodes again from the first row.
   */
  async readSamples(id, { afterSeq = 0, limit = PAGE } = {}) {
    const row = this._rows.get(id) || await this._row(id);
    const db = this.getDb();
    const resolved = resolveNative(row, db);
    if (!resolved) throw new RecError(`load the ${row.car} vehicle database (Settings) to decode this recording`, 'NO_DB');
    let cur = this._cursor.get(id);
    if (!cur || afterSeq < cur.sampleSeq || cur.db !== db) {
      cur = { decoder: null, rawAfter: 0, queue: [], done: false, sampleSeq: 0, db, mono0: this._mono0(row) };
      this._cursor.set(id, cur);
    }
    const out = [];
    while (out.length < limit) {
      if (!cur.queue.length) {
        if (cur.done) break;
        const raw = await this.rec.request('rec.readRaw', { sessionId: id, afterSeq: cur.rawAfter, limit: PAGE });
        if (raw.length < PAGE) cur.done = true;
        if (!raw.length) break;
        cur.rawAfter = raw[raw.length - 1].seq;
        cur.queue = raw;
      }
      if (!cur.decoder) cur.decoder = new RawDecoder(resolved, { db, mono0: cur.mono0 ?? cur.queue[0].requestSentMono });
      const r = cur.queue.shift();
      for (const rec of cur.decoder.decode(r)) if (rec.seq > afterSeq) out.push(rec);
      cur.sampleSeq = cur.decoder.seq;
    }
    // a later call may come after the recording grew: look again then
    if (!out.length) cur.done = false;
    return out;
  }

  async deleteSession(id) {
    await this.rec.request('rec.delete', { sessionId: id });
    this._rows.delete(id); this._cursor.delete(id);
  }

  close() {}
}

/* ===================================================== controller facade */

const NATIVE_ACTIVE = new Set(['STARTING', 'RUNNING', 'PAUSED', 'STOPPING']);
const STATE_NAME = { STARTING: 'starting', RUNNING: 'running', PAUSED: 'paused', STOPPING: 'stopping' };

/** Routes the Data Logger screen to the native recorder (vehicle) or the web logger (Demo). */
export class AndroidLoggerController {
  /**
   * @param {object} o
   * @param {object} o.app      ZoeWeb App
   * @param {object} o.inner    the web LoggerController (Demo recordings)
   * @param {RecChannel} o.rec
   * @param {string} [o.appVersion]
   * @param {object} [o.storage]  localStorage (tests)
   */
  constructor({ app, inner, rec, appVersion = null, storage = globalThis.localStorage }) {
    this.app = app;
    this.inner = inner;
    this.rec = rec;
    this.appVersion = appVersion;
    this.storage = storage;
    this.native = new NativeBackend(rec, { getDb: () => this.app.db });
    this.state = { state: 'IDLE' };
    this.warnings = [];
    this.recovered = [];
    this.lastFinished = null;
    this._listeners = new Set();
    this._live = null;          // live view of the native recording in progress
    this._waiters = [];
    this._ready = null;
    this.backend = {
      kind: 'android',
      getSession: id => (isNativeId(id) ? this.native.getSession(id) : this.inner.backend.getSession(id)),
      readSamples: (id, o) => (isNativeId(id) ? this.native.readSamples(id, o) : this.inner.backend.readSamples(id, o)),
      readEvents: (id, o) => (isNativeId(id) ? this.native.readEvents(id, o) : this.inner.backend.readEvents(id, o)),
    };
    rec.onState = s => this._onState(s);
    rec.onWarning = (kind, text) => this._warn(text);
    rec.onRefused = (code, message) => {
      this._warn(`Recording refused: ${message}`);
      this._settle(new RecError(message, code));
    };
    rec.onRaw = (sessionId, rows) => this._onRaw(sessionId, rows);
    inner.onChange(() => this._emit());
  }

  /* ------------------------------------------------------------- setup */

  init() {
    if (!this._ready) this._ready = this._init();
    return this._ready;
  }

  async _init() {
    await this.inner.init();
    try {
      const st = await this.rec.request('rec.status');
      if (st.recovered?.length) {
        this.recovered = st.recovered;
        this._warn(`${st.recovered.length} recording(s) were cut off when the app process ended — kept and marked INTERRUPTED.`);
      }
      this._onState(st);
    } catch (e) {
      this._warn(`Native recorder unavailable: ${e.message}`);
    }
    return this;
  }

  get storageInfo() { return { ...this.inner.storageInfo, backend: 'native' }; }
  refreshStorageInfo() { return this.inner.refreshStorageInfo(); }
  requestPersistence() { return this.inner.requestPersistence(); }

  onChange(fn) { this._listeners.add(fn); return () => this._listeners.delete(fn); }
  _emit() {
    this.app.setRecorderHoldsAdapter?.(this.nativeActive);
    for (const fn of this._listeners) { try { fn(this); } catch (e) { console.error(e); } }
  }
  _warn(text) {
    this.warnings.push({ t: Date.now(), text });
    if (this.warnings.length > 50) this.warnings.shift();
    this._emit();
  }

  get nativeActive() { return NATIVE_ACTIVE.has(this.state.state); }
  get active() { return this.nativeActive || this.inner.active; }
  get session() {
    if (this.nativeActive) return this.state.sessionId ? { id: this.state.sessionId } : null;
    return this.inner.session;
  }

  /** A vehicle recording goes to the native recorder: the app is connected through the USB adapter. */
  _wantsNative() { return this.app.connected && this.app.transport instanceof AndroidUsbTransport; }

  /* ---------------------------------------------------------- lifecycle */

  async start(profile, { intervals } = {}) {
    await this.init();
    if (this.active) throw new Error('a recording is already active');
    if (!this._wantsNative()) return this.inner.start(profile, { intervals });
    const app = this.app;
    if (!app.db) throw new Error('no vehicle database loaded');
    const resolved = resolveProfile(profile, app.db, { intervals });
    const plan = buildJobPlan(resolved, app.db, { appVersion: this.appVersion });
    const baud = Number(app.transport.baud) || 115200;
    // the recording service needs the adapter: end the live web connection first;
    // it comes back after a user stop (_mayReconnect)
    await app.disconnect();
    this._reconnectAfter = true;
    app.setStatus?.('Starting the recording service…');
    this._live = this._newLive(resolved, plan);
    const started = this._waitFor(s => s.state === 'RUNNING' || s.state === 'PAUSED');
    started.catch(() => {});   // awaited below; this only keeps an early rejection from being "unhandled"
    try {
      const r = await this.rec.request('rec.start', {
        plan, userThreshold: batteryStopSetting(this.storage), baud, intervals: resolved.intervals,
      });
      if (r && r.notificationsAllowed === false) {
        this._warn('Notifications are off for this app: no recording notification is shown, and the recording can only be stopped here in the app.');
      }
      await started;
    } catch (e) {
      this._live = null;
      this._settle(e);
      const msg = `Recording not started: ${e.message}`;
      if (this._reconnectAfter && !this.nativeActive && globalThis.document?.visibilityState !== 'hidden') {
        this._reconnectAfter = false;
        app.setStatus?.(`${msg} — reconnecting for live values…`, 'warn');
        this._emit();
        this._reconnect(msg);    // the web link was ended for nothing: bring it back
      } else {
        this._reconnectAfter = false;
        app.setStatus?.(`${msg} — press Connect for live values.`, 'warn');
      }
      throw e;
    }
    app.setStatus?.('Recording in the background service — live values for the recorded fields only.');
    this._emit();
    return { id: this.state.sessionId };
  }

  pause() {
    if (!this.nativeActive) return this.inner.pause();
    return this.rec.request('rec.pause');
  }

  resume({ confirmReconnect = false } = {}) {
    if (!this.nativeActive) return this.inner.resume({ confirmReconnect });
    if (this._needsConfirm() && !confirmReconnect) {
      throw new Error('The vehicle connection was lost. Confirm that the reconnected adapter is on the same car before resuming.');
    }
    return this.rec.request('rec.resume', { confirmed: !!confirmReconnect });
  }

  async stop() {
    if (!this.nativeActive) return this.inner.stop();
    const id = this.state.sessionId;
    const done = this._waitFor(s => s.state === 'FINAL' || s.state === 'IDLE', 60000);
    await this.rec.request('rec.stop');
    await done.catch(() => {});
    return this._finished(id);
  }

  async _finished(id) {
    if (!id) return null;
    try { this.lastFinished = await this.native.getSession(id); } catch { /* keep the old one */ }
    this._emit();
    return this.lastFinished;
  }

  _needsConfirm() {
    return this.state.state === 'PAUSED' && LINK_PAUSE_REASONS.includes(this.state.pauseReason);
  }

  /* -------------------------------------------------------- native state */

  _onState(s) {
    if (!s || typeof s.state !== 'string') return;
    const prev = this.state;
    this.state = s;
    if (s.state === 'RUNNING' && prev.state !== 'RUNNING' && this._live) {
      for (const r of this._live.rates.values()) r.lastMono = null;   // a pause is not an interval
    }
    if (s.state === 'FINAL' && NATIVE_ACTIVE.has(prev.state)) {
      this._live = null;
      this._finished(s.sessionId);
      const ended = `Recording ended (${(s.stopReason || '').replace(/_/g, ' ')}).`;
      const level = s.storedStatus === STATUS.COMPLETE ? '' : 'warn';
      if (this._mayReconnect(s)) {
        this.app.setStatus?.(`${ended} Reconnecting for live values…`, level);
        this._settle(null, s);
        this._emit();             // frees the Connect button before connecting
        this._reconnect(ended);
        return;
      }
      this.app.setStatus?.(`${ended} Press Connect for live values.`, level);
    }
    this._settle(null, s);
    this._emit();
  }

  /**
   * After a user stop the live USB connection that the recording took over comes back
   * on its own, if the app is on screen and the adapter is still attached and permitted.
   * Not after a battery, storage or system stop: the phone or the adapter needs attention.
   */
  _mayReconnect(s) {
    if (!this._reconnectAfter) return false;
    this._reconnectAfter = false;
    if (s.stopReason !== 'user') return false;
    if (s.adapterAttached === false || s.adapterPermitted === false) return false;
    return globalThis.document?.visibilityState !== 'hidden';
  }

  async _reconnect(ended) {
    const app = this.app;
    if (app.connected) return;
    if (typeof app.connect !== 'function') { app.setStatus?.(`${ended} Press Connect for live values.`, 'warn'); return; }
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await app.connect();
        if (app.connected) return;
      } catch { /* connect() reports its own errors */ }
      if (this.nativeActive) return;
      await new Promise(r => setTimeout(r, 1000));   // the service may still be releasing the port
    }
    if (!app.connected) app.setStatus?.(`${ended} Press Connect for live values.`, 'warn');
  }

  _waitFor(pred, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const w = { pred, resolve, reject, timer: null };
      w.timer = setTimeout(() => { this._waiters = this._waiters.filter(x => x !== w); reject(new RecError('the recording service did not answer', 'TIMEOUT')); }, timeoutMs);
      this._waiters.push(w);
    });
  }

  /** Resolve waiters whose condition holds; reject all on an error; FINAL ends a pending start. */
  _settle(err, s = null) {
    for (const w of [...this._waiters]) {
      let done = false;
      if (err) { w.reject(err); done = true; }
      else if (s && w.pred(s)) { w.resolve(s); done = true; }
      else if (s && s.state === 'FINAL') {
        w.reject(new RecError(`the recording ended (${s.stopReason || 'not started'})`, 'ENDED'));
        done = true;
      }
      if (done) { clearTimeout(w.timer); this._waiters = this._waiters.filter(x => x !== w); }
    }
  }

  /* ----------------------------------------------------------- live view */

  _newLive(resolved, plan) {
    const rates = new Map();
    for (const j of plan.jobs) rates.set(j.key, { n: 0, lastMono: null, sumDt: 0, nDt: 0, configuredMs: j.intervalMs });
    return { resolved, plan, decoder: new RawDecoder(resolved, { db: this.app.db, mono0: 0 }), rates, samples: 0, discarded: 0 };
  }

  _onRaw(sessionId, rows) {
    const live = this._live;
    if (!live || (this.state.sessionId && sessionId !== this.state.sessionId)) return;
    const reg = this.app.db?.registry;
    for (const row of rows) {
      const recs = live.decoder.decode(row);
      live.samples += recs.length;
      if (row.outcome === 'discarded') live.discarded++;
      if (row.outcome === 'ok') {
        const r = live.rates.get(row.jobKey);
        if (r) {
          r.n++;
          if (r.lastMono !== null) { r.sumDt += row.responseEndMono - r.lastMono; r.nDt++; }
          r.lastMono = row.responseEndMono;
        }
        // live screens: decode the response into the registry fields, as Poller._decode does
        if (reg && this.app.db.carKey === live.plan.car) {
          const f0 = live.resolved.entries.find(en => en.jobKey === row.jobKey)?.field;
          if (f0) {
            const fields = f0.isIsoTp ? reg.fieldsForResponse(f0.frameIdHex, f0.responseId) : reg.fieldsForFreeFrame(f0.frameIdHex);
            const bin = hexToBin(row.payloadHex || '');
            for (const f of fields) f.decodeFromBinaryString(bin);
          }
        }
      }
    }
    this.app.blink?.();
  }

  rates() {
    if (!this.nativeActive || !this._live) return this.nativeActive ? [] : this.inner.rates();
    const out = [];
    for (const [key, j] of this._live.resolved.jobs) {
      const r = this._live.rates.get(key);
      out.push({
        job: key, ecu: j.ecuName, request: j.request, parameters: j.sids.length,
        configuredMs: r?.configuredMs ?? j.intervalMs,
        acquisitions: r?.n ?? 0,
        actualMs: r && r.nDt ? r.sumDt / r.nDt : null,
      });
    }
    return out;
  }

  status() {
    if (!this.nativeActive) {
      const st = this.inner.status();
      return { ...st, warnings: [...this.warnings, ...st.warnings].sort((a, b) => a.t - b.t).slice(-8), batteryStopPct: batteryStopSetting(this.storage) };
    }
    const s = this.state;
    const live = this._live;
    const c = live?.decoder.counts || { ok: 0, unavailable: 0, not_decoded: 0, error: 0, jobErrors: 0 };
    const reconnectReady = !!(s.adapterAttached && s.adapterPermitted);
    return {
      acq: 'native',
      connected: true,
      transport: s.adapter || 'USB adapter (recording service)',
      storage: this.storageInfo,
      warnings: [...this.warnings, ...this.inner.warnings].sort((a, b) => a.t - b.t).slice(-8),
      state: STATE_NAME[s.state] || s.state.toLowerCase(),
      id: s.sessionId,
      profile: live?.plan.profileId ?? null,
      profileLabel: live?.resolved.profile.label ?? null,
      source: 'vehicle',
      startedAt: s.startedAtMs,
      durationMs: s.startedAtMs ? Date.now() - s.startedAtMs : null,
      activeMs: null,
      samples: live?.samples ?? 0,
      ok: c.ok, unavailable: c.unavailable, notDecoded: c.not_decoded, errors: c.error, jobErrors: c.jobErrors,
      responses: s.responses,
      saved: s.committedRaw,
      savedUnit: 'responses',
      pending: Math.max(0, (s.responses || 0) - (s.committedRaw || 0)),
      storageError: null,
      lost: { samples: 0, events: 0 },
      sessionLoss: { discardedDecodes: 0, discardedJobs: live?.discarded ?? 0, hookGaps: 0, sinkErrors: 0 },
      incompleteReasons: [],
      pauseReason: s.state === 'PAUSED' ? s.pauseReason : null,
      reconnectReady,
      resumeNeedsConfirm: this._needsConfirm(),
      notificationsAllowed: s.notificationsAllowed !== false,
      batteryStopPct: batteryStopSetting(this.storage),
      linkLosses: s.linkLosses ?? 0,
      lateGaps: s.lateGaps ?? 0,
    };
  }

  /* ------------------------------------------------------------ history */

  async list() {
    await this.init();
    let nat = [];
    try { nat = await this.native.listSessions(); } catch (e) { this._warn(`Cannot read native recordings: ${e.message}`); }
    const web = (await this.inner.list()).map(m => ({ ...m, store: 'indexeddb' }));
    return [...nat, ...web].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  }

  async remove(ids) {
    await this.init();
    for (const id of ids) {
      if (this.session?.id === id) throw new Error('cannot delete the active recording — stop it first');
      if (isNativeId(id)) await this.native.deleteSession(id);
      else await this.inner.remove([id]);
    }
    this._emit();
  }

  dispose() { this.inner.dispose(); }
}
