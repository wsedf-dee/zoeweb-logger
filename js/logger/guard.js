/*
 * ZoeWeb logger — read-only diagnostic guard.
 *
 * Every parameter the logger asks the Poller for is checked here against the
 * loaded VehicleDb first. Only two kinds of acquisition are allowed:
 *
 *   - passive CAN free-frame capture (ATCRA + ATMA; nothing is transmitted)
 *     for frames declared in the car's _Frames.csv, and
 *   - diagnostic reads to a known, addressable ECU with service
 *       21 xx     KWP2000 ReadDataByLocalIdentifier   (exactly 2 bytes)
 *       22 xxxx   UDS ReadDataByIdentifier            (exactly 3 bytes)
 *
 * Everything else is rejected: unknown SIDs, virtual/computed fields, CanZE
 * "999999" placeholders, malformed requests and every other service — in
 * particular session control (10), ECU reset (11), DTC clear (14/04),
 * security access (27), communication control (28), writes (2E/3B),
 * I/O control (2F/30), routines (31), up/download (34–37), tester present
 * (3E) and DTC-setting control (85). DTC reads (19/17) are rejected too:
 * they are not measurements and the logger has no use for them.
 */

export const ALLOWED_SERVICES = Object.freeze({
  '21': { name: 'ReadDataByLocalIdentifier (KWP2000)', hexLength: 4 },
  '22': { name: 'ReadDataByIdentifier (UDS)', hexLength: 6 },
});

/** Services that are explicitly forbidden, with the reason shown to the user. */
export const FORBIDDEN_SERVICES = Object.freeze({
  '04': 'ClearDiagnosticInformation (KWP) — erases fault memory',
  '10': 'DiagnosticSessionControl — changes the ECU session',
  '11': 'ECUReset — resets the ECU',
  '14': 'ClearDiagnosticInformation — erases fault memory',
  '17': 'ReadStatusOfDTC (KWP) — not a measurement',
  '18': 'ReadDTCByStatus (KWP) — not a measurement',
  '19': 'ReadDTCInformation — not a measurement',
  '27': 'SecurityAccess',
  '28': 'CommunicationControl — can silence ECUs',
  '2e': 'WriteDataByIdentifier — writes ECU data',
  '2f': 'InputOutputControlByIdentifier — drives actuators',
  '30': 'InputOutputControlByLocalIdentifier (KWP) — drives actuators',
  '31': 'RoutineControl — runs ECU routines',
  '34': 'RequestDownload',
  '35': 'RequestUpload',
  '36': 'TransferData',
  '37': 'RequestTransferExit',
  '3b': 'WriteDataByLocalIdentifier (KWP) — writes ECU data',
  '3d': 'WriteMemoryByAddress — writes ECU memory',
  '3e': 'TesterPresent — keeps a non-default session alive',
  '85': 'ControlDTCSetting',
});

/** ECUs of the CanZE database that are not real bus nodes. */
const PSEUDO_ECUS = new Set(['VFC', 'FFC']);

export const GUARD_CODES = Object.freeze({
  UNKNOWN_SID: 'UNKNOWN_SID',
  VIRTUAL_FIELD: 'VIRTUAL_FIELD',
  PLACEHOLDER_REQUEST: 'PLACEHOLDER_REQUEST',
  MALFORMED_REQUEST: 'MALFORMED_REQUEST',
  FORBIDDEN_SERVICE: 'FORBIDDEN_SERVICE',
  UNKNOWN_SERVICE: 'UNKNOWN_SERVICE',
  UNKNOWN_ECU: 'UNKNOWN_ECU',
  ECU_MISMATCH: 'ECU_MISMATCH',
  UNKNOWN_FREE_FRAME: 'UNKNOWN_FREE_FRAME',
  NO_DATABASE: 'NO_DATABASE',
});

export class GuardError extends Error {
  constructor(code, message, subject = null) {
    super(message);
    this.name = 'GuardError';
    this.code = code;
    this.subject = subject;
  }
}

/**
 * Classify a raw request hex string (e.g. "2101", "223203").
 * Pure function: needs no database. Returns { allowed, service, code?, reason? }.
 */
export function classifyRequest(requestHex) {
  const req = String(requestHex ?? '').trim().toLowerCase();
  if (req === '999999') {
    return { allowed: false, service: null, code: GUARD_CODES.PLACEHOLDER_REQUEST, reason: 'CanZE placeholder request (999999) — no ECU answers it' };
  }
  if (!/^[0-9a-f]+$/.test(req) || req.length % 2 !== 0 || req.length < 2) {
    return { allowed: false, service: null, code: GUARD_CODES.MALFORMED_REQUEST, reason: `malformed request "${requestHex}"` };
  }
  const service = req.substring(0, 2);
  if (FORBIDDEN_SERVICES[service]) {
    return { allowed: false, service, code: GUARD_CODES.FORBIDDEN_SERVICE, reason: `service 0x${service.toUpperCase()} forbidden: ${FORBIDDEN_SERVICES[service]}` };
  }
  const allowed = ALLOWED_SERVICES[service];
  if (!allowed) {
    return { allowed: false, service, code: GUARD_CODES.UNKNOWN_SERVICE, reason: `service 0x${service.toUpperCase()} is not on the read-only allow-list` };
  }
  if (req.length !== allowed.hexLength) {
    return { allowed: false, service, code: GUARD_CODES.MALFORMED_REQUEST, reason: `service 0x${service.toUpperCase()} request must be ${allowed.hexLength / 2} bytes, got "${req}"` };
  }
  return { allowed: true, service, serviceName: allowed.name };
}

/** The Poller's job key for a field — must match Poller.subscribe(). */
export function jobKeyOf(field) {
  return field.isIsoTp ? `d:${field.frameIdHex}.${field.requestId}` : `f:${field.frameIdHex}`;
}

export class ReadOnlyGuard {
  /** @param {import('../core/ecus.js').VehicleDb} db */
  constructor(db) {
    if (!db?.registry) throw new GuardError(GUARD_CODES.NO_DATABASE, 'a loaded VehicleDb is required');
    this.db = db;
  }

  /**
   * Validate a SID. Returns
   *   { ok: true, sid, field, kind: 'free'|'diag', ecu, ecuName, request, jobKey, warnings[] }
   *   { ok: false, sid, code, reason }
   */
  checkSid(sid) {
    const key = String(sid ?? '').toLowerCase();
    const fail = (code, reason) => ({ ok: false, sid: key, code, reason });
    const field = this.db.registry.getBySid(key);
    if (!field) {
      if (key.startsWith('800.')) return fail(GUARD_CODES.VIRTUAL_FIELD, `${key} is a computed (virtual) field, not a measurement`);
      return fail(GUARD_CODES.UNKNOWN_SID, `${key} is not defined in the ${this.db.carKey} database`);
    }
    if (field.isVirtual) return fail(GUARD_CODES.VIRTUAL_FIELD, `${key} is a computed (virtual) field`);

    if (!field.isIsoTp) {
      const frame = this.db.registry.freeFrames.get(field.frameIdHex);
      if (!frame) return fail(GUARD_CODES.UNKNOWN_FREE_FRAME, `free frame ${field.frameIdHex} is not declared in _Frames.csv`);
      return {
        ok: true, sid: field.sid, field, kind: 'free', ecu: null,
        ecuName: frame.ecu || '?', request: null, jobKey: jobKeyOf(field), warnings: [],
      };
    }

    const cls = classifyRequest(field.requestId);
    if (!cls.allowed) return fail(cls.code, `${key}: ${cls.reason}`);

    const ecu = this.db.ecuByFromId(field.frameIdHex);
    if (!ecu) return fail(GUARD_CODES.UNKNOWN_ECU, `${key}: no ECU in _Ecus.csv answers on ${field.frameIdHex}`);
    if (PSEUDO_ECUS.has((ecu.mnemonic || '').toUpperCase())) {
      return fail(GUARD_CODES.VIRTUAL_FIELD, `${key}: ${ecu.mnemonic} is not a real ECU`);
    }
    if (!(ecu.toId > 0)) {
      return fail(GUARD_CODES.UNKNOWN_ECU, `${key}: ECU ${ecu.mnemonic} has no usable request address`);
    }

    const warnings = [];
    if (ecu.sessionRequired) {
      warnings.push(`${ecu.mnemonic} is marked "session required" in _Ecus.csv; the logger never opens a ` +
        'diagnostic session, so the ECU may refuse this read (it will be logged as an error)');
    }
    return {
      ok: true, sid: field.sid, field, kind: 'diag', ecu,
      ecuName: ecu.mnemonic, request: field.requestId, service: cls.service,
      jobKey: jobKeyOf(field), warnings,
    };
  }

  /** Like checkSid() but throws a GuardError on rejection. */
  assertSid(sid) {
    const r = this.checkSid(sid);
    if (!r.ok) throw new GuardError(r.code, r.reason, r.sid);
    return r;
  }

  /**
   * Validate a raw request to an ECU handle ({toIdHex, fromIdHex}). The ECU
   * must exist in the database with exactly that address pair.
   */
  checkRequest(ecu, requestHex) {
    const cls = classifyRequest(requestHex);
    if (!cls.allowed) return { ok: false, code: cls.code, reason: cls.reason };
    const known = ecu && this.db.ecuByFromId(String(ecu.fromIdHex || ''));
    if (!known) return { ok: false, code: GUARD_CODES.UNKNOWN_ECU, reason: `no ECU answers on ${ecu?.fromIdHex}` };
    if (String(ecu.toIdHex || '').toLowerCase() !== known.toIdHex) {
      return { ok: false, code: GUARD_CODES.ECU_MISMATCH, reason: `request id ${ecu.toIdHex} does not match ${known.mnemonic} (${known.toIdHex})` };
    }
    if (PSEUDO_ECUS.has((known.mnemonic || '').toUpperCase())) {
      return { ok: false, code: GUARD_CODES.VIRTUAL_FIELD, reason: `${known.mnemonic} is not a real ECU` };
    }
    return { ok: true, ecu: known, service: cls.service };
  }

  /**
   * Validate a Poller job object ({type, frameIdHex, requestId}) — used as a
   * runtime cross-check on every job the logger's subscriptions created.
   */
  checkJob(job) {
    if (job?.type === 'free') {
      return this.db.registry.freeFrames.has(job.frameIdHex)
        ? { ok: true }
        : { ok: false, code: GUARD_CODES.UNKNOWN_FREE_FRAME, reason: `free frame ${job.frameIdHex} not declared` };
    }
    if (job?.type === 'diag') {
      const ecu = this.db.ecuByFromId(job.frameIdHex);
      if (!ecu) return { ok: false, code: GUARD_CODES.UNKNOWN_ECU, reason: `no ECU answers on ${job.frameIdHex}` };
      return this.checkRequest(ecu, job.requestId);
    }
    return { ok: false, code: GUARD_CODES.MALFORMED_REQUEST, reason: 'unknown job type' };
  }
}
