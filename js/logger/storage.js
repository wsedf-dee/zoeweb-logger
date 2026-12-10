/*
 * ZoeWeb logger — persistent storage backends (Phase 2).
 *
 * Two interchangeable backends with the same async API:
 *   IdbBackend     IndexedDB (browser). One database, three object stores:
 *                    sessions  keyPath 'id'                 — session metadata
 *                    samples   keyPath ['sessionId','seq']  — sample records
 *                    events    keyPath ['sessionId','seq']  — event records
 *   MemoryBackend  in-memory (tests, and fallback when IndexedDB is missing —
 *                  then the UI says recordings are NOT persistent). Supports
 *                  failure injection for tests.
 *
 * appendBatch() writes records AND the session metadata in ONE transaction,
 * so the committed counts in the metadata always match what is on disk.
 */

export const DB_NAME = 'zoeweb-logger';
export const DB_VERSION = 1;

/** Normalised storage error: name keeps the DOMException name (e.g. QuotaExceededError). */
export class StorageError extends Error {
  constructor(message, name = 'StorageError', cause = null) {
    super(message);
    this.name = name;
    this.cause = cause;
  }
  get isQuota() { return this.name === 'QuotaExceededError'; }
}

const toStorageError = (e, what) => e instanceof StorageError ? e
  : new StorageError(`${what}: ${e?.message || e?.name || e}`, e?.name || 'StorageError', e);

/* ======================================================= IndexedDB backend */

const req = r => new Promise((resolve, reject) => {
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});

const txDone = tx => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onabort = () => reject(tx.error || new DOMException('transaction aborted', 'AbortError'));
  tx.onerror = () => {}; // abort follows; handled there
});

export class IdbBackend {
  constructor({ indexedDB = globalThis.indexedDB, name = DB_NAME } = {}) {
    this.idb = indexedDB;
    this.name = name;
    this.db = null;
    this.persistent = true;
    this.kind = 'indexeddb';
  }

  static get available() { return typeof globalThis.indexedDB !== 'undefined' && globalThis.indexedDB !== null; }

  async open() {
    if (this.db) return this;
    if (!this.idb) throw new StorageError('IndexedDB is not available in this browser', 'NotSupportedError');
    try {
      const r = this.idb.open(this.name, DB_VERSION);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains('sessions')) db.createObjectStore('sessions', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('samples')) db.createObjectStore('samples', { keyPath: ['sessionId', 'seq'] });
        if (!db.objectStoreNames.contains('events')) db.createObjectStore('events', { keyPath: ['sessionId', 'seq'] });
      };
      this.db = await req(r);
      this.db.onversionchange = () => { this.db?.close(); this.db = null; };
    } catch (e) {
      throw toStorageError(e, 'cannot open IndexedDB');
    }
    return this;
  }

  _tx(stores, mode) {
    if (!this.db) throw new StorageError('storage is not open', 'InvalidStateError');
    return this.db.transaction(stores, mode);
  }

  async putSession(meta) {
    try {
      const tx = this._tx(['sessions'], 'readwrite');
      tx.objectStore('sessions').put(meta);
      await txDone(tx);
    } catch (e) { throw toStorageError(e, 'cannot save session'); }
  }

  async getSession(id) {
    try {
      return (await req(this._tx(['sessions'], 'readonly').objectStore('sessions').get(id))) ?? null;
    } catch (e) { throw toStorageError(e, 'cannot read session'); }
  }

  async listSessions() {
    try {
      const all = await req(this._tx(['sessions'], 'readonly').objectStore('sessions').getAll());
      return all.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    } catch (e) { throw toStorageError(e, 'cannot list sessions'); }
  }

  async appendBatch({ sessionId, samples = [], events = [], meta }) {
    try {
      const tx = this._tx(['samples', 'events', 'sessions'], 'readwrite');
      const s = tx.objectStore('samples'), ev = tx.objectStore('events');
      for (const r of samples) s.put({ ...r, sessionId });
      for (const r of events) ev.put({ ...r, sessionId });
      if (meta) tx.objectStore('sessions').put(meta);
      await txDone(tx);
    } catch (e) { throw toStorageError(e, 'write failed'); }
  }

  async _read(store, sessionId, afterSeq, limit) {
    try {
      const range = IDBKeyRange.bound([sessionId, afterSeq + 1], [sessionId, Infinity]);
      return await req(this._tx([store], 'readonly').objectStore(store).getAll(range, limit));
    } catch (e) { throw toStorageError(e, `cannot read ${store}`); }
  }

  readSamples(sessionId, { afterSeq = 0, limit = 2000 } = {}) { return this._read('samples', sessionId, afterSeq, limit); }
  readEvents(sessionId, { afterSeq = 0, limit = 2000 } = {}) { return this._read('events', sessionId, afterSeq, limit); }

  async countSamples(sessionId) {
    try {
      const range = IDBKeyRange.bound([sessionId, 0], [sessionId, Infinity]);
      return await req(this._tx(['samples'], 'readonly').objectStore('samples').count(range));
    } catch (e) { throw toStorageError(e, 'cannot count samples'); }
  }

  async countEvents(sessionId) {
    try {
      const range = IDBKeyRange.bound([sessionId, 0], [sessionId, Infinity]);
      return await req(this._tx(['events'], 'readonly').objectStore('events').count(range));
    } catch (e) { throw toStorageError(e, 'cannot count events'); }
  }

  async deleteSession(sessionId) {
    try {
      const tx = this._tx(['samples', 'events', 'sessions'], 'readwrite');
      const range = IDBKeyRange.bound([sessionId, -Infinity], [sessionId, Infinity]);
      tx.objectStore('samples').delete(range);
      tx.objectStore('events').delete(range);
      tx.objectStore('sessions').delete(sessionId);
      await txDone(tx);
    } catch (e) { throw toStorageError(e, 'cannot delete session'); }
  }

  close() { this.db?.close(); this.db = null; }
}

/* ========================================================== memory backend */

export class MemoryBackend {
  constructor({ quotaRecords = Infinity } = {}) {
    this.sessions = new Map();
    this.samples = new Map(); // sessionId → Map(seq → rec)
    this.events = new Map();
    this.quotaRecords = quotaRecords;
    this.persistent = false;
    this.kind = 'memory';
    this._failures = [];     // queued error names for the next N write calls
    this.writes = 0;
  }

  async open() { return this; }

  /** Test hook: make the next `n` writes fail with `name` (e.g. 'QuotaExceededError'). */
  failNextWrites(n, name = 'QuotaExceededError') { for (let i = 0; i < n; i++) this._failures.push(name); }

  _maybeFail(what) {
    const name = this._failures.shift();
    if (name) throw new StorageError(`${what}: injected ${name}`, name);
  }

  _total() {
    let n = 0;
    for (const m of this.samples.values()) n += m.size;
    for (const m of this.events.values()) n += m.size;
    return n;
  }

  async putSession(meta) {
    this._maybeFail('cannot save session');
    this.sessions.set(meta.id, structuredClone(meta));
  }

  async getSession(id) { return this.sessions.has(id) ? structuredClone(this.sessions.get(id)) : null; }

  async listSessions() {
    return [...this.sessions.values()].map(m => structuredClone(m)).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  }

  async appendBatch({ sessionId, samples = [], events = [], meta }) {
    this._maybeFail('write failed');
    if (this._total() + samples.length + events.length > this.quotaRecords) {
      throw new StorageError('write failed: quota exceeded', 'QuotaExceededError');
    }
    this.writes++;
    // all-or-nothing, like one IndexedDB transaction
    const s = this.samples.get(sessionId) || new Map();
    const e = this.events.get(sessionId) || new Map();
    for (const r of samples) s.set(r.seq, structuredClone({ ...r, sessionId }));
    for (const r of events) e.set(r.seq, structuredClone({ ...r, sessionId }));
    this.samples.set(sessionId, s);
    this.events.set(sessionId, e);
    if (meta) this.sessions.set(meta.id, structuredClone(meta));
  }

  _read(map, sessionId, afterSeq, limit) {
    const m = map.get(sessionId);
    if (!m) return [];
    return [...m.values()].filter(r => r.seq > afterSeq).sort((a, b) => a.seq - b.seq).slice(0, limit).map(r => structuredClone(r));
  }

  async readSamples(sessionId, { afterSeq = 0, limit = 2000 } = {}) { return this._read(this.samples, sessionId, afterSeq, limit); }
  async readEvents(sessionId, { afterSeq = 0, limit = 2000 } = {}) { return this._read(this.events, sessionId, afterSeq, limit); }
  async countSamples(sessionId) { return this.samples.get(sessionId)?.size ?? 0; }
  async countEvents(sessionId) { return this.events.get(sessionId)?.size ?? 0; }

  async deleteSession(sessionId) {
    this._maybeFail('cannot delete session');
    this.sessions.delete(sessionId);
    this.samples.delete(sessionId);
    this.events.delete(sessionId);
  }

  close() {}
}
