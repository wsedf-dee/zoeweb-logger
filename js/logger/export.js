/*
 * ZoeWeb logger — export a stored recording (Phase 2).
 *
 * Reads from the storage backend in pages (never the whole recording at once
 * for samples) and returns string chunks suitable for `new Blob(chunks)`.
 * Columns and JSONL records are identical to Phase 1 (serialize.js).
 * Incomplete / interrupted recordings are marked in the file name
 * (-INCOMPLETE) and, for JSONL, in the manifest notices; for CSV a leading
 * comment line would break CSV readers, so CSV relies on the file name plus a
 * separate events file / the JSONL manifest.
 */
import { SAMPLE_COLUMNS, NATIVE_SAMPLE_COLUMNS, EVENT_COLUMNS, sampleRow, eventRow, csvField, suggestFileName } from './serialize.js';
import { STATUS } from './recorder.js';

const PAGE = 2000;
const jsonLine = o => JSON.stringify(o, (k, v) => (typeof v === 'number' && !Number.isFinite(v) ? null : v));

async function* pages(read, id) {
  let after = 0;
  for (;;) {
    const rows = await read(id, { afterSeq: after, limit: PAGE });
    if (!rows.length) return;
    yield rows;
    after = rows[rows.length - 1].seq;
    if (rows.length < PAGE) return;
  }
}

const strip = r => { const { sessionId, ...rest } = r; return rest; };

export function exportFileName(meta, ext) {
  return suggestFileName({
    profile: meta.profile, sources: meta.source ? [meta.source] : [], startedAt: meta.startedAt,
    incomplete: meta.status !== STATUS.COMPLETE,
  }, ext);
}

/** The manifest written at the top of a JSONL export, built from the stored metadata. */
export function storedManifest(meta) {
  const base = meta.manifest ? { ...meta.manifest } : {
    format: 'zoeweb-log', formatVersion: 2, sessionId: meta.id, appVersion: meta.appVersion, build: meta.build ?? null,
    profile: { id: meta.profile, label: meta.profileLabel }, car: meta.car,
    startedAt: meta.startedAt ? new Date(meta.startedAt).toISOString() : null,
    stoppedAt: null, sources: meta.source ? [meta.source] : [],
    containsVehicleData: meta.source === 'vehicle', intervals: meta.intervals,
    notices: meta.source === 'demo'
      ? ['DEMO DATA: values were synthesized by the built-in DemoTransport. They are NOT measurements from a vehicle.']
      : meta.source === 'simulated' ? ['SIMULATED DATA: values did not come from a vehicle.'] : [],
  };
  const notices = [...(base.notices || [])];
  if (meta.status !== STATUS.COMPLETE) {
    notices.push(`INCOMPLETE RECORDING (status: ${meta.status}): ${(meta.incompleteReasons || []).join('; ') || 'not stopped normally'}`);
  }
  return {
    ...base,
    notices,
    storage: {
      status: meta.status,
      complete: meta.status === STATUS.COMPLETE,
      incompleteReasons: meta.incompleteReasons || [],
      committed: meta.committed,
      lost: meta.lost,
      gaps: meta.gaps ?? null,
      storageErrors: meta.storageErrors || [],
      endedAt: meta.endedAt ? new Date(meta.endedAt).toISOString() : null,
      lastHeartbeat: meta.lastHeartbeat ? new Date(meta.lastHeartbeat).toISOString() : null,
    },
  };
}

/** columns: SAMPLE_COLUMNS, or NATIVE_SAMPLE_COLUMNS for an Android native recording (formatVersion 3). */
export async function exportSamplesCsv(backend, id, columns = SAMPLE_COLUMNS) {
  const chunks = [columns.join(',') + '\r\n'];
  let rows = 0;
  for await (const page of pages((i, o) => backend.readSamples(i, o), id)) {
    chunks.push(page.map(s => { const r = sampleRow(s); return columns.map(c => csvField(r[c])).join(','); }).join('\r\n') + '\r\n');
    rows += page.length;
  }
  return { chunks, rows };
}

export async function exportEventsCsv(backend, id) {
  const chunks = [EVENT_COLUMNS.join(',') + '\r\n'];
  let rows = 0;
  for await (const page of pages((i, o) => backend.readEvents(i, o), id)) {
    chunks.push(page.map(ev => { const r = eventRow(strip(ev)); return EVENT_COLUMNS.map(c => csvField(r[c])).join(','); }).join('\r\n') + '\r\n');
    rows += page.length;
  }
  return { chunks, rows };
}

/** Manifest, then samples and events merged by host_mono_ms (events are far fewer and loaded whole). */
export async function exportJsonl(backend, id) {
  const meta = await backend.getSession(id);
  if (!meta) throw new Error(`no stored recording ${id}`);
  const events = [];
  for await (const page of pages((i, o) => backend.readEvents(i, o), id)) events.push(...page.map(strip));
  events.sort((a, b) => a.tMono - b.tMono);
  const chunks = [jsonLine({ record: 'manifest', ...storedManifest(meta) }) + '\n'];
  let ei = 0, rows = 0;
  for await (const page of pages((i, o) => backend.readSamples(i, o), id)) {
    const lines = [];
    for (const s of page) {
      while (ei < events.length && events[ei].tMono <= s.tMono) lines.push(jsonLine({ record: 'event', ...eventRow(events[ei++]) }));
      lines.push(jsonLine({ record: 'sample', ...sampleRow(strip(s)) }));
    }
    rows += page.length;
    chunks.push(lines.join('\n') + '\n');
  }
  const rest = events.slice(ei).map(ev => jsonLine({ record: 'event', ...eventRow(ev) }));
  if (rest.length) chunks.push(rest.join('\n') + '\n');
  return { chunks, rows, events: events.length };
}

/** One call for the UI: { chunks, fileName, mime, rows }. kind: 'csv' | 'events.csv' | 'jsonl'. */
export async function exportStored(backend, id, kind) {
  const meta = await backend.getSession(id);
  if (!meta) throw new Error(`no stored recording ${id}`);
  const columns = meta.acq === 'native' ? NATIVE_SAMPLE_COLUMNS : SAMPLE_COLUMNS;
  if (kind === 'csv') return { ...(await exportSamplesCsv(backend, id, columns)), fileName: exportFileName(meta, 'csv'), mime: 'text/csv' };
  if (kind === 'events.csv') return { ...(await exportEventsCsv(backend, id)), fileName: exportFileName(meta, 'events.csv'), mime: 'text/csv' };
  if (kind === 'jsonl') return { ...(await exportJsonl(backend, id)), fileName: exportFileName(meta, 'jsonl'), mime: 'application/x-ndjson' };
  throw new RangeError(`unknown export kind ${kind}`);
}
