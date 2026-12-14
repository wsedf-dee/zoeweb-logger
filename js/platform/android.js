/*
 * ZoeWeb — Android app shell integration (Phase A, transport list from Phase B).
 *
 * The Android app (android/) shows this same web app in a WebView served from
 * the fixed local origin below. It injects exactly one JavaScript object,
 * `ZoeWebAndroid`, and only into frames of that origin
 * (WebViewCompat.addWebMessageListener). That object is an EXPORT-ONLY channel:
 * it saves a Data Logger CSV/JSONL file through the Android document picker.
 * It carries no USB, serial, ELM327 or ECU traffic. The USB serial transport
 * (Phase B) is a separate object, see ./android-usb.js.
 *
 * In every other environment (desktop Chrome/Edge, hosted page, standalone
 * file) `androidShell` is null and nothing in this module changes behaviour.
 */

export const ANDROID_ORIGIN = 'https://appassets.androidplatform.net';

/**
 * Screens that can write to an ECU or change its state (DTC clear, sessions,
 * resets, routines, IO control, DDT4All writes, backup restore). Hidden in the
 * Android app; a screen may only come back as a reviewed read-only variant.
 */
export const ANDROID_HIDDEN_SCREENS = Object.freeze(['dtc', 'service', 'backups', 'pro', 'expert']);

/** Connections offered in the Android app: the simulated Demo car and the read-only USB transport. */
export const ANDROID_TRANSPORTS = Object.freeze(['demo', 'androidusb']);

/** Protocol constants shared with android/app/.../ExportProtocol.kt. */
export const EXPORT_PROTOCOL_VERSION = 1;
export const EXPORT_CHUNK_CHARS = 256 * 1024;
export const EXPORT_MIME_TYPES = Object.freeze(['text/csv', 'application/x-ndjson', 'application/jsonl']);

/** The injected shell object, or null outside the Android app. */
export function detectAndroidShell(win = (typeof window !== 'undefined' ? window : undefined)) {
  try {
    if (!win || win.location?.origin !== ANDROID_ORIGIN) return null;
    const shell = win.ZoeWebAndroid;
    return shell && typeof shell.postMessage === 'function' ? shell : null;
  } catch { return null; }
}

export const androidShell = detectAndroidShell();
export const isAndroidShell = !!androidShell;

/**
 * Split string chunks into pieces whose JSON encoding is at most `max`
 * characters (order kept, no empty pieces). The native side limits the size of
 * the whole message, and JSON.stringify() grows text with quotes or
 * backslashes (JSONL is full of them), so the limit applies to the encoded
 * piece, not to its raw length. A piece never ends between the two halves of a
 * surrogate pair.
 */
export function splitChunks(chunks, max = EXPORT_CHUNK_CHARS) {
  const out = [];
  for (const c of chunks) {
    const s = String(c);
    let i = 0;
    while (i < s.length) {
      let n = Math.min(max, s.length - i);
      for (;;) {
        let end = i + n;
        const code = s.charCodeAt(end - 1);
        if (end < s.length && n > 1 && code >= 0xd800 && code <= 0xdbff) end--; // keep the pair together
        const piece = s.slice(i, end);
        if (JSON.stringify(piece).length <= max || end - i <= 1) { out.push(piece); i = end; break; }
        n = Math.max(1, Math.floor((end - i) / 2));
      }
    }
  }
  return out;
}

let nextId = 1;

/**
 * Save an export through the Android document picker.
 * Resolves { saved: true, bytes } or { saved: false } when the user cancelled;
 * rejects with an Error when the native side refused or failed.
 */
export function saveViaAndroid({ chunks, fileName, mime }, shell = androidShell, timeoutMs = 120000) {
  if (!shell) return Promise.reject(new Error('Android export channel not available'));
  if (!EXPORT_MIME_TYPES.includes(mime)) return Promise.reject(new Error(`export type ${mime} not allowed`));
  const id = `${Date.now().toString(36)}-${nextId++}`;
  const pieces = splitChunks(chunks);
  const send = msg => shell.postMessage(JSON.stringify({ v: EXPORT_PROTOCOL_VERSION, id, ...msg }));

  return new Promise((resolve, reject) => {
    let seq = 0;
    let timer = null;
    const arm = () => {
      clearTimeout(timer);
      // the picker itself can stay open as long as the user likes; the timer only
      // runs while data is being transferred
      if (seq > 0 || pieces.length === 0) timer = setTimeout(() => finish(new Error('export timed out')), timeoutMs);
    };
    const finish = (err, value) => {
      clearTimeout(timer);
      detach();
      if (err) { try { send({ type: 'export.abort' }); } catch {} reject(err); } else resolve(value);
    };
    const sendNext = () => {
      if (seq < pieces.length) { send({ type: 'export.chunk', seq, data: pieces[seq] }); seq++; arm(); }
      else { send({ type: 'export.end', chunks: pieces.length }); arm(); }
    };
    const onMessage = ev => {
      let m;
      try { m = JSON.parse(typeof ev === 'string' ? ev : ev?.data); } catch { return; }
      if (!m || m.id !== id) return;
      switch (m.type) {
        case 'export.ready': seq = 0; sendNext(); break;
        case 'export.ack': if (m.seq === seq - 1) sendNext(); else finish(new Error('export out of order')); break;
        case 'export.done': finish(null, { saved: true, bytes: m.bytes }); break;
        case 'export.cancelled': clearTimeout(timer); detach(); resolve({ saved: false }); break;
        case 'export.error': finish(new Error(m.message || 'export failed')); break;
        default: break;
      }
    };
    let detach;
    if (typeof shell.addEventListener === 'function') {
      shell.addEventListener('message', onMessage);
      detach = () => shell.removeEventListener('message', onMessage);
    } else {
      const prev = shell.onmessage;
      shell.onmessage = ev => { onMessage(ev); if (typeof prev === 'function') prev(ev); };
      detach = () => { shell.onmessage = prev; };
    }
    try { send({ type: 'export.begin', fileName, mime }); } catch (e) { finish(e); }
  });
}
