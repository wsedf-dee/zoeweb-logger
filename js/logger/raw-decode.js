/*
 * ZoeWeb logger — raw rows of the Android native recorder → logger records
 * (Phase C, variant B2).
 *
 * The Android recording service stores one RAW row per completed request: job
 * key, request-sent and response-end times (wall clock + monotonic, stamped on
 * the serial I/O thread), outcome (ok / no_data / nrc / timeout / error /
 * discarded) and the payload hex. It decodes nothing. This module turns those
 * rows into exactly the sample records LoggerSession produces (session.js
 * _onDecode / _onJobDone / _record), with the decoding of js/core/fields.js
 * itself (Field.decodeFromBinaryString), so there is ONE set of ECU
 * definitions and decode semantics.
 *
 * Differences from a JS LoggerSession record, all additive (formatVersion 3):
 *  - timeBasis 'response' instead of 'decode': t is the native response_end
 *    (the '>' prompt), not the time JS decoded it. Records with value null
 *    (error / not_decoded) keep timeBasis 'job_end', with t = response_end too;
 *  - requestSentMs / responseEndMs / acq: 'native' on every record (CSV
 *    columns request_sent_ms, response_end_ms appended at the end);
 *  - an 'unavailable' record has raw null: decoding works on a private copy of
 *    the field, so no raw value of an earlier response can leak in.
 * A 'discarded' row (stop or link loss while a request was in flight)
 * produces no record and is counted in dataLoss.discardedJobs, like
 * LoggerSession._onJobDone after a transport change.
 *
 * Nothing here touches the Poller, the registry fields or the adapter.
 */
import { IDENTIFYING_JOBS } from './profiles.js';

export const PLAN_VERSION = 1;
export const NATIVE_FORMAT_VERSION = 3;
export const OUTCOMES = Object.freeze(['ok', 'no_data', 'nrc', 'timeout', 'error', 'discarded']);
const NOT_IN_RESPONSE = 'response did not contain this field';

/** Hex payload → the binary string Poller._decode builds. */
export function hexToBin(hex) {
  let bin = '';
  for (const c of hex) bin += parseInt(c, 16).toString(2).padStart(4, '0');
  return bin;
}

/** The ECU target a diag job talks to: the same choice as Poller._runJob. */
export function jobTarget(db, frameIdHex) {
  const ecu = db.ecuByFromId(frameIdHex);
  if (ecu) return { toIdHex: ecu.toIdHex.toLowerCase(), isExtended: !!ecu.isExtended };
  return { toIdHex: (parseInt(frameIdHex, 16) - 0x20).toString(16), isExtended: frameIdHex.length > 3 };
}

/**
 * The job plan for the native recorder: what Poller.subscribe() would build for
 * the resolved profile, as structured data. The native side validates it again
 * (JobPlan.kt) and checks every line it produces with the read-only filter.
 */
export function buildJobPlan(resolved, db, { appVersion }) {
  const jobs = [];
  for (const [key, j] of resolved.jobs) {
    if (IDENTIFYING_JOBS.includes(key)) throw new Error(`${key} is identifying data and is never requested`);
    const f = resolved.entries.find(en => en.jobKey === key).field;
    const intervalMs = Math.max(80, Math.round(j.intervalMs));
    if (f.isIsoTp) {
      const t = jobTarget(db, f.frameIdHex);
      jobs.push({ key, type: 'diag', frameIdHex: f.frameIdHex, requestId: f.requestId, responseId: f.responseId,
        toIdHex: t.toIdHex, isExtended: t.isExtended, intervalMs });
    } else {
      jobs.push({ key, type: 'free', frameIdHex: f.frameIdHex, intervalMs });
    }
  }
  return { planVersion: PLAN_VERSION, profileId: resolved.profile.id, car: db.carKey, appVersion: String(appVersion || 'unknown'), jobs };
}

/**
 * Stateful decoder for one recording: numbers the records (seq) like
 * LoggerSession and counts what it saw. Feed the raw rows in seq order.
 */
export class RawDecoder {
  /**
   * @param {object} resolved   resolveProfile() result for the recording's profile and intervals
   * @param {object} o
   * @param {object} o.db       the loaded VehicleDb of the recording's car (field order of a response)
   * @param {number} o.mono0    the recording's start on the native monotonic clock (ms)
   * @param {string} [o.source='vehicle']
   */
  constructor(resolved, { db, mono0, source = 'vehicle' } = {}) {
    if (!Number.isFinite(mono0)) throw new TypeError('mono0 is required');
    if (!db?.registry) throw new TypeError('a loaded VehicleDb is required');
    this.resolved = resolved;
    this.registry = db.registry;
    this.mono0 = mono0;
    this.source = source;
    this.profileId = resolved.profile.id;
    this.seq = 0;
    this.counts = { ok: 0, unavailable: 0, not_decoded: 0, error: 0, jobs: 0, jobErrors: 0 };
    this.discardedJobs = 0;
    this.unknownJobs = 0;
    this._byJob = new Map();
    for (const en of resolved.entries) {
      if (!this._byJob.has(en.jobKey)) this._byJob.set(en.jobKey, []);
      this._byJob.get(en.jobKey).push(en);
    }
    this._order = new Map(); // jobKey → registry fields of the response, in Poller._decode order
  }

  _fieldsInDecodeOrder(jobKey, entries) {
    let fields = this._order.get(jobKey);
    if (!fields) {
      const f = entries[0].field;
      const reg = this.registry;
      fields = f.isIsoTp ? reg.fieldsForResponse(f.frameIdHex, f.responseId) : reg.fieldsForFreeFrame(f.frameIdHex);
      this._order.set(jobKey, fields);
    }
    return fields;
  }

  /** One raw row → its sample records (possibly none). */
  decode(row) {
    const entries = this._byJob.get(row.jobKey);
    if (!entries) { this.unknownJobs++; return []; }
    if (row.outcome === 'discarded') { this.discardedJobs++; return []; }
    if (!OUTCOMES.includes(row.outcome)) throw new RangeError(`unknown outcome ${row.outcome}`);
    this.counts.jobs++;
    const base = {
      t: row.responseEndMs,
      tMono: row.responseEndMono - this.mono0,
      requestSentMs: row.requestSentMs,
      responseEndMs: row.responseEndMs,
    };
    const out = [];
    const decoded = new Set();
    if (row.outcome === 'ok') {
      const bin = hexToBin(row.payloadHex || '');
      const bySid = new Map(entries.map(en => [en.sid, en]));
      // Poller._decode order: the registry's fields of this response; only the profile's are recorded
      for (const f of this._fieldsInDecodeOrder(row.jobKey, entries)) {
        const en = bySid.get(f.sid);
        if (!en || decoded.has(en.sid)) continue;
        const copy = privateCopy(en.field);
        if (!copy.decodeFromBinaryString(bin)) continue;
        decoded.add(en.sid);
        const v = copy.value;
        const nan = typeof v === 'number' && Number.isNaN(v);
        out.push(this._record(en, base, {
          timeBasis: 'response', value: nan ? null : v,
          raw: Number.isFinite(copy.rawValue) ? copy.rawValue : null,
          quality: nan ? 'unavailable' : 'ok', fresh: true,
        }));
      }
      for (const en of entries) {
        if (decoded.has(en.sid)) continue;
        out.push(this._record(en, base, { timeBasis: 'job_end', value: null, raw: null, quality: 'not_decoded', fresh: false, error: NOT_IN_RESPONSE }));
      }
    } else {
      this.counts.jobErrors++;
      const msg = row.errorText || row.outcome.replace('_', ' ').toUpperCase();
      for (const en of entries) {
        out.push(this._record(en, base, { timeBasis: 'job_end', value: null, raw: null, quality: 'error', fresh: false, error: msg }));
      }
    }
    return out;
  }

  _record(en, base, d) {
    this.counts[d.quality]++;
    return {
      seq: ++this.seq,
      t: base.t,
      tMono: base.tMono,
      timeBasis: d.timeBasis,
      source: this.source,
      profile: this.profileId,
      ecu: en.ecuName,
      sid: en.sid,
      name: en.label,
      value: d.value,
      raw: d.raw,
      unit: en.field.unit,
      quality: d.quality,
      fresh: d.fresh,
      job: en.jobKey,
      error: d.error ?? null,
      acq: 'native',
      requestSentMs: base.requestSentMs,
      responseEndMs: base.responseEndMs,
    };
  }
}

/**
 * A throw-away copy of a registry field: same definition and the same
 * decodeFromBinaryString code, but its own value/rawValue and no listeners,
 * so decoding a stored row never changes what the screens show.
 */
function privateCopy(field) {
  const c = Object.create(field);
  c.value = NaN;
  c.rawValue = NaN;
  c.lastUpdated = 0;
  c.listeners = new Set();
  return c;
}

/** A native event row ({seq, t, mono, type, detail}) → a logger event record. */
export function nativeEvent(ev, mono0, source = 'vehicle') {
  const detail = ev.detail && typeof ev.detail === 'object' ? ev.detail : {};
  return { ...detail, seq: ev.seq, t: ev.t, tMono: ev.mono - mono0, source, type: ev.type };
}

/** Timing notes of a native (formatVersion 3) manifest. */
export const NATIVE_TIMING = Object.freeze({
  host_time: 'Phone wall clock (ms since epoch). Not synchronised with the vehicle.',
  host_mono_ms: 'Monotonic ms (Android elapsedRealtime, counts through deep sleep) since the recording started; use it for intervals.',
  time_basis: {
    response: 'Time the adapter finished the response (the ELM327 ">" prompt), stamped on the phone\'s serial I/O thread. It is AFTER the ECU sampled the value.',
    job_end: 'Time a request failed or ended without data for this field (value is null); also the response end.',
  },
  request_sent_ms: 'Wall-clock time the request line was written to the adapter (serial I/O thread). response_end_ms - request_sent_ms is the round trip.',
  response_end_ms: 'Same as host_time for these records.',
  ecu_acquisition_time: 'Not available. ECUs do not timestamp these responses.',
  free_frames: 'A free-frame value was broadcast by the ECU at some point between the capture request and the response end.',
  fresh: 'true only for values decoded from the response of that row.',
});
