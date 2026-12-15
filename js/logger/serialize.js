/*
 * ZoeWeb logger — CSV and JSON Lines serialization.
 *
 * Every sample row carries its own `source` column (vehicle / demo /
 * simulated) so a demo row can never pass as a measurement once copied out
 * of its file. The JSONL stream starts with the session manifest; every line
 * has a `record` key: "manifest" | "sample" | "event" (an event's own kind is
 * in its `type` key).
 */

/*
 * Time columns: host_time_* is the browser clock when the record was made and
 * time_basis says which moment that was ('decode' or 'job_end'). There is no
 * ECU-side acquisition time column because that time is not observable; see
 * the manifest's `timing` section.
 */
export const SAMPLE_COLUMNS = Object.freeze([
  'seq', 'host_time_iso', 'host_time_ms', 'host_mono_ms', 'time_basis', 'source', 'profile', 'ecu', 'sid', 'name',
  'value', 'raw', 'unit', 'quality', 'fresh', 'job', 'error',
]);

/**
 * Android native recordings (formatVersion 3, js/logger/raw-decode.js): the same
 * columns plus the native request/response times, appended so readers of the
 * older layout keep working.
 */
export const NATIVE_SAMPLE_COLUMNS = Object.freeze([...SAMPLE_COLUMNS, 'request_sent_ms', 'response_end_ms']);

export const EVENT_COLUMNS = Object.freeze(['seq', 'host_time_iso', 'host_time_ms', 'host_mono_ms', 'source', 'type', 'detail']);

/** RFC 4180 field escaping; also neutralises spreadsheet formula injection. */
export function csvField(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

export function sampleRow(s) {
  const row = {
    seq: s.seq,
    host_time_iso: new Date(s.t).toISOString(),
    host_time_ms: s.t,
    host_mono_ms: round3(s.tMono),
    time_basis: s.timeBasis,
    source: s.source,
    profile: s.profile,
    ecu: s.ecu,
    sid: s.sid,
    name: s.name,
    value: s.value,
    raw: s.raw,
    unit: s.unit,
    quality: s.quality,
    fresh: s.fresh,
    job: s.job,
    error: s.error ?? null,
  };
  // native (Android B2) records only: web/standalone rows keep exactly the keys above
  if (s.acq === 'native') { row.request_sent_ms = s.requestSentMs ?? null; row.response_end_ms = s.responseEndMs ?? null; }
  return row;
}

export function eventRow(ev) {
  const { seq, t, tMono, source, type, ...detail } = ev;
  return {
    seq, host_time_iso: new Date(t).toISOString(), host_time_ms: t, host_mono_ms: round3(tMono),
    source, type, detail: Object.keys(detail).length ? detail : null,
  };
}

function round3(x) { return Number.isFinite(x) ? Math.round(x * 1000) / 1000 : null; }

export function samplesToCsv(samples) {
  const lines = [SAMPLE_COLUMNS.join(',')];
  for (const s of samples) {
    const r = sampleRow(s);
    lines.push(SAMPLE_COLUMNS.map(c => csvField(r[c])).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

export function eventsToCsv(events) {
  const lines = [EVENT_COLUMNS.join(',')];
  for (const ev of events) {
    const r = eventRow(ev);
    lines.push(EVENT_COLUMNS.map(c => csvField(r[c])).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

/** Manifest line, then samples and events merged in acquisition order. */
export function toJsonl(manifest, samples, events) {
  const out = [JSON.stringify({ record: 'manifest', ...manifest })];
  const merged = [
    ...samples.map(s => ({ k: s.tMono, line: { record: 'sample', ...sampleRow(s) } })),
    ...events.map(ev => ({ k: ev.tMono, line: { record: 'event', ...eventRow(ev) } })),
  ].sort((a, b) => a.k - b.k);
  for (const m of merged) out.push(JSON.stringify(m.line, (k, v) => (typeof v === 'number' && !Number.isFinite(v) ? null : v)));
  return out.join('\n') + '\n';
}

/** e.g. zoeweb-charging-DEMO-20261208T101500Z.csv; -INCOMPLETE when data was lost. */
export function suggestFileName({ profile, sources = [], startedAt, incomplete = false }, ext) {
  const stamp = new Date(startedAt || Date.now()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const tag = sources.includes('demo') ? '-DEMO' : sources.includes('simulated') ? '-SIMULATED' : '';
  return `zoeweb-${profile || 'log'}${tag}${incomplete ? '-INCOMPLETE' : ''}-${stamp}.${ext}`;
}
