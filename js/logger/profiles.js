/*
 * ZoeWeb logger — logging profiles for the Renault Zoe Ph1 database
 * (assets/ZOE: Q210/R240/Q90/R90, i.e. also the 2017 Q90 ZE40).
 *
 * Every SID below is taken from the shipped CanZE database and is already
 * used by an existing screen or Service procedure, or is named in
 * docs/logger-analysis/DIAGNOSTIC_PARAMETER_INVENTORY.md §4.1. The test
 * suite asserts that each one resolves in assets/ZOE and passes the
 * read-only guard. Resolving a definition is NOT the same as the value
 * having been verified on a car — see inventory §5.
 *
 * Tiers map to polling intervals (configurable per session):
 *   fast · medium · slow · session · cells (LBC 2141/2142, 5–60 s)
 */
import { ReadOnlyGuard, GuardError, GUARD_CODES } from './guard.js';

export const TIERS = Object.freeze(['fast', 'medium', 'slow', 'session', 'cells']);

export const DEFAULT_INTERVALS = Object.freeze({
  fast: 2000,
  medium: 10000,
  slow: 30000,
  session: 300000,
  cells: 30000,
});

export const INTERVAL_LIMITS = Object.freeze({
  fast: [250, 3600000],
  medium: [250, 3600000],
  slow: [250, 3600000],
  session: [1000, 3600000],
  cells: [5000, 60000],     // the 96 cell voltages: one 2141 + one 2142 multi-frame read
});

const e = (sid, tier, label) => Object.freeze({ sid, tier, label });

/** 96 cell voltages: cells 1–62 from LBC 2141, cells 63–96 from LBC 2142 (16 bits, 1 mV). */
export const CELL_VOLTAGE_SIDS = Object.freeze(Array.from({ length: 96 }, (_, i) =>
  i < 62 ? `7bb.6141.${16 + 16 * i}` : `7bb.6142.${16 + 16 * (i - 62)}`));

/** 12 module temperatures from LBC 2104 (8 bits, offset 40 °C). */
export const MODULE_TEMPERATURE_SIDS = Object.freeze(Array.from({ length: 12 }, (_, i) => `7bb.6104.${32 + 24 * i}`));

/** 12 balancing-switch status bytes from LBC 2107. */
export const BALANCING_SIDS = Object.freeze(Array.from({ length: 12 }, (_, i) => `7bb.6107.${16 + 8 * i}`));

/* Shared groups */
const PACK_VI = [
  e('7ec.623203.24', 'fast', 'Traction battery voltage (EVC, 0.5 V steps)'),
  e('7ec.623204.24', 'fast', 'Traction battery current (EVC, 0.25 A steps)'),
];
const LBC_2103 = (tier) => [
  e('7bb.6103.192', tier, 'Real SOC (LBC)'),
  e('7bb.6103.96', tier, 'Highest cell voltage (LBC)'),
  e('7bb.6103.112', tier, 'Lowest cell voltage (LBC)'),
];
const LIFETIME = [
  e('7ec.623206.24', 'session', 'State of health (EVC)'),
  e('7bb.6161.96', 'session', 'Battery mileage (LBC)'),
  e('7bb.6161.120', 'session', 'Energy over battery life (LBC)'),
  e('7bb.6166.48', 'session', 'Full charge counter (LBC)'),
  e('7bb.6166.64', 'session', 'Partial charge counter (LBC)'),
];

export const PROFILES = Object.freeze({
  driving: Object.freeze({
    id: 'driving',
    label: 'Driving',
    car: 'ZOE',
    description: 'Speed, pedal, torque and pack power while driving, with SOC and 12 V context.',
    intervals: { fast: 1000, medium: 10000, slow: 30000, session: 300000 },
    entries: Object.freeze([
      e('5d7.0', 'fast', 'Vehicle speed (ESC free frame)'),
      e('186.40', 'fast', 'Accelerator pedal (EVC free frame)'),
      e('186.16', 'fast', 'Mean effective torque (EVC free frame)'),
      e('1f8.40', 'fast', 'Electric motor RPM (EVC free frame)'),
      e('1f8.28', 'fast', 'Electric brake wheel torque applied (EVC free frame)'),
      ...PACK_VI,
      e('42e.0', 'medium', 'State of charge (user)'),
      e('42e.44', 'medium', 'HV battery temperature'),
      e('654.42', 'medium', 'Range estimate'),
      e('654.52', 'medium', 'Average consumption'),
      e('7ec.622005.24', 'medium', '12 V battery voltage'),
      ...LBC_2103('medium'),
      e('7ec.622006.24', 'slow', 'Odometer (EVC)'),
      e('7ec.6233de.24', 'slow', 'Trip meter B'),
      e('7ec.6233dd.24', 'slow', 'Trip energy B'),
      e('656.48', 'slow', 'Outside temperature'),
      e('7bb.6104.600', 'slow', 'Average battery temperature (LBC)'),
      e('7ec.623206.24', 'session', 'State of health (EVC)'),
    ]),
  }),

  charging: Object.freeze({
    id: 'charging',
    label: 'Charging',
    car: 'ZOE',
    description: 'AC charge session: pack power, SOC progression, charger (BCB) mains side, 12 V/DC-DC.',
    intervals: { fast: 2000, medium: 10000, slow: 30000, session: 300000 },
    entries: Object.freeze([
      ...PACK_VI,
      e('42e.0', 'fast', 'State of charge (user)'),
      e('42e.56', 'fast', 'Charging power'),
      e('42e.38', 'fast', 'Charging pilot current'),
      e('42e.44', 'fast', 'HV battery temperature'),
      ...LBC_2103('medium'),
      e('7bb.6101.336', 'medium', 'Maximum charge power (LBC)'),
      e('427.40', 'medium', 'Available charging power'),
      e('427.49', 'medium', 'Available energy'),
      e('654.2', 'medium', 'Charging plug connected'),
      e('654.32', 'medium', 'Time to full'),
      e('654.42', 'medium', 'Range estimate'),
      e('65b.41', 'medium', 'Charging status display'),
      e('793.625063.24', 'medium', 'Charger supervisor state (BCB)'),
      e('793.625017.29', 'medium', 'Mains current type (BCB)'),
      e('793.625026.24', 'medium', 'J1772 pilot duty cycle (BCB)'),
      e('793.622001.24', 'medium', 'Mains phase 1 current RMS (BCB)'),
      e('793.62503a.24', 'medium', 'Mains phase 2 current RMS (BCB)'),
      e('793.62503b.24', 'medium', 'Mains phase 3 current RMS (BCB)'),
      // Mains phase voltages (793 22502C/D/E) removed: on the ZE40 (2017) test car the BCB
      // answered raw 32000 (= offset, 0 V) in all 84 reads during 3-phase charging at ~12 A/phase,
      // i.e. not measured. Three extra requests per cycle for a constant.
      e('793.62504a.24', 'medium', 'Mains active power (BCB)'),
      e('7ec.622005.24', 'medium', '12 V battery voltage'),
      e('7ec.623024.24', 'medium', 'DC-DC output voltage'),
      e('7ec.623025.24', 'medium', 'DC-DC output current'),
      e('7bb.6104.600', 'slow', 'Average battery temperature (LBC)'),
      ...LIFETIME,
      e('793.625062.24', 'session', 'Mains ground resistance (BCB)'),
      e('7ec.622006.24', 'session', 'Odometer (EVC)'),
    ]),
  }),

  battery: Object.freeze({
    id: 'battery',
    label: 'Battery analysis',
    car: 'ZOE',
    description: '96 cell voltages, module temperatures, balancing and lifetime counters.',
    intervals: { fast: 5000, medium: 10000, slow: 30000, session: 300000, cells: 30000 },
    entries: Object.freeze([
      ...PACK_VI.map(x => e(x.sid, 'medium', x.label)),
      ...LBC_2103('medium'),
      e('7bb.6101.336', 'medium', 'Maximum charge power (LBC)'),
      ...CELL_VOLTAGE_SIDS.map((sid, i) => e(sid, 'cells', `Cell ${i + 1} voltage`)),
      e('7bb.6142.560', 'cells', 'Sum of cell voltages (LBC, 2142)'),
      e('7bb.6142.576', 'cells', 'Pack voltage (LBC, 2142)'),
      ...MODULE_TEMPERATURE_SIDS.map((sid, i) => e(sid, 'slow', `Module ${i + 1} temperature`)),
      e('7bb.6104.600', 'slow', 'Average battery temperature (LBC)'),
      ...BALANCING_SIDS.map((sid, i) => e(sid, 'slow', `Balancing switch ${i + 1} status`)),
      ...LIFETIME,
      // Battery serial number (LBC 2162) deliberately not recorded: identifying, not needed for analysis.
    ]),
  }),
});

/**
 * Identifying data the logger never records, in any profile (built-in or
 * custom): the LBC 2162 response carries the battery serial number. Matched by
 * job (ECU + request), so every field of that response is excluded.
 */
export const IDENTIFYING_JOBS = Object.freeze(['d:7bb.2162']);
export const IDENTIFYING_DATA = 'IDENTIFYING_DATA';

/** Merge and validate interval overrides. Throws RangeError on bad values. */
export function resolveIntervals(profile, overrides = {}) {
  const out = { ...DEFAULT_INTERVALS, ...(profile?.intervals || {}) };
  for (const [tier, value] of Object.entries(overrides || {})) {
    if (!TIERS.includes(tier)) throw new RangeError(`unknown tier "${tier}"`);
    out[tier] = value;
  }
  for (const tier of TIERS) {
    const v = out[tier];
    const [min, max] = INTERVAL_LIMITS[tier];
    if (!Number.isFinite(v) || v < min || v > max) {
      throw new RangeError(`${tier} interval must be ${min}–${max} ms, got ${v}`);
    }
  }
  return out;
}

/**
 * Resolve a profile against a loaded VehicleDb through the read-only guard.
 * Returns { profile, intervals, entries[], jobs: Map(jobKey → {...}), rejected[], warnings[] }.
 * With strict (default), any rejected entry or a car mismatch throws.
 */
export function resolveProfile(profile, db, { intervals: overrides, strict = true } = {}) {
  if (typeof profile === 'string') {
    const p = PROFILES[profile];
    if (!p) throw new RangeError(`unknown profile "${profile}"`);
    profile = p;
  }
  if (profile.car && db.carKey !== profile.car && strict) {
    throw new GuardError(GUARD_CODES.UNKNOWN_SID,
      `profile "${profile.id}" is defined for ${profile.car}, but the loaded database is ${db.carKey}`);
  }
  const intervals = resolveIntervals(profile, overrides);
  const guard = new ReadOnlyGuard(db);
  const entries = [];
  const rejected = [];
  const warnings = new Set();
  const seen = new Map();
  for (const entry of profile.entries) {
    if (!TIERS.includes(entry.tier)) throw new RangeError(`unknown tier "${entry.tier}" for ${entry.sid}`);
    const check = guard.checkSid(entry.sid);
    if (!check.ok) { rejected.push({ ...entry, code: check.code, reason: check.reason }); continue; }
    if (IDENTIFYING_JOBS.includes(check.jobKey)) {
      rejected.push({ ...entry, code: IDENTIFYING_DATA, reason: `${entry.sid} is identifying data (battery serial number) and is never recorded` });
      continue;
    }
    check.warnings.forEach(w => warnings.add(w));
    const intervalMs = intervals[entry.tier];
    const prev = seen.get(check.sid);
    if (prev) { prev.intervalMs = Math.min(prev.intervalMs, intervalMs); continue; } // same SID twice: fastest wins
    const resolved = {
      sid: check.sid, tier: entry.tier, label: entry.label || check.field.name, intervalMs,
      field: check.field, kind: check.kind, ecuName: check.ecuName, request: check.request, jobKey: check.jobKey,
    };
    seen.set(check.sid, resolved);
    entries.push(resolved);
  }
  if (strict && rejected.length) {
    const r = rejected[0];
    throw new GuardError(r.code, `profile "${profile.id}" rejected ${rejected.length} entr${rejected.length === 1 ? 'y' : 'ies'}: ${r.reason}`, r.sid);
  }
  const jobs = new Map();
  for (const en of entries) {
    const j = jobs.get(en.jobKey) || { jobKey: en.jobKey, kind: en.kind, ecuName: en.ecuName, request: en.request, intervalMs: Infinity, sids: [] };
    j.intervalMs = Math.min(j.intervalMs, en.intervalMs);
    j.sids.push(en.sid);
    jobs.set(en.jobKey, j);
  }
  return { profile, intervals, entries, jobs, rejected, warnings: [...warnings] };
}
