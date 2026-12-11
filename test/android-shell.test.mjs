// Android app shell integration (js/platform/android.js): detection and the
// export-only message protocol, against a fake shell object standing in for
// the native WebMessageListener. No Android code runs here.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ANDROID_ORIGIN, ANDROID_HIDDEN_SCREENS, detectAndroidShell, isAndroidShell,
  saveViaAndroid, splitChunks, EXPORT_CHUNK_CHARS,
} from '../js/platform/android.js';

/** Fake of the injected object; `native` decides how the "Kotlin side" answers. */
function fakeShell(native) {
  const listeners = new Set();
  const shell = {
    sent: [],
    postMessage(str) {
      const m = JSON.parse(str);
      shell.sent.push(m);
      queueMicrotask(() => native(m, reply => {
        for (const l of listeners) l({ data: JSON.stringify({ v: 1, id: m.id, ...reply }) });
      }, shell));
    },
    addEventListener(t, l) { if (t === 'message') listeners.add(l); },
    removeEventListener(t, l) { listeners.delete(l); },
    listenerCount: () => listeners.size,
  };
  return shell;
}

/** Well-behaved native side: ready → ack every chunk → done with byte count. */
const happyNative = (m, reply, shell) => {
  if (m.type === 'export.begin') reply({ type: 'export.ready' });
  else if (m.type === 'export.chunk') reply({ type: 'export.ack', seq: m.seq });
  else if (m.type === 'export.end') {
    const bytes = shell.sent.filter(x => x.type === 'export.chunk').reduce((n, x) => n + Buffer.byteLength(x.data), 0);
    reply({ type: 'export.done', bytes });
  }
};

test('not detected outside the Android app (Node, wrong origin, missing object)', () => {
  assert.equal(isAndroidShell, false);
  assert.equal(detectAndroidShell(undefined), null);
  assert.equal(detectAndroidShell({ location: { origin: 'http://127.0.0.1:8080' }, ZoeWebAndroid: { postMessage() {} } }), null);
  assert.equal(detectAndroidShell({ location: { origin: ANDROID_ORIGIN } }), null);
  assert.equal(detectAndroidShell({ location: { origin: ANDROID_ORIGIN }, ZoeWebAndroid: {} }), null);
  const shell = { postMessage() {} };
  assert.equal(detectAndroidShell({ location: { origin: ANDROID_ORIGIN }, ZoeWebAndroid: shell }), shell);
});

test('write-capable screens are the ones hidden on Android', () => {
  assert.deepEqual([...ANDROID_HIDDEN_SCREENS].sort(), ['backups', 'dtc', 'expert', 'pro', 'service']);
});

test('splitChunks keeps order and content, respects the size limit', () => {
  const big = 'x'.repeat(EXPORT_CHUNK_CHARS * 2 + 5);
  const parts = splitChunks(['ab', big, '', 'c']);
  assert.equal(parts.join(''), 'ab' + big + 'c');
  assert.ok(parts.every(p => p.length > 0 && p.length <= EXPORT_CHUNK_CHARS));
});

test('splitChunks: the JSON-encoded piece fits the native limit (JSONL is full of quotes)', () => {
  // 0.2.5 on the phone: a ~290 kB JSONL export came out as the manifest only. Its
  // 256 K-character pieces grew past the native message limit once JSON-encoded
  // (every " becomes \"), and the native side dropped them.
  const line = JSON.stringify({ record: 'sample', name: 'Traction battery voltage (EVC, 0.5 V steps)', value: 351.5, unit: '°C', note: 'a\\b' }) + '\n';
  const jsonl = line.repeat(Math.ceil((EXPORT_CHUNK_CHARS * 3) / line.length));
  const emoji = '🔋'.repeat(EXPORT_CHUNK_CHARS); // surrogate pairs
  const parts = splitChunks([jsonl, emoji]);
  assert.equal(parts.join(''), jsonl + emoji);
  const NATIVE_MAX_MESSAGE = EXPORT_CHUNK_CHARS + 4096; // ExportProtocol.MAX_MESSAGE_CHARS
  for (const p of parts) {
    const msg = JSON.stringify({ v: 1, id: 'x1', type: 'export.chunk', seq: 99999, data: p });
    assert.ok(msg.length <= NATIVE_MAX_MESSAGE, `message ${msg.length} chars`);
    const last = p.charCodeAt(p.length - 1);
    assert.ok(!(last >= 0xd800 && last <= 0xdbff), 'piece ends inside a surrogate pair');
  }
});

test('export: begin → chunks (acked one by one) → end → done', async () => {
  const shell = fakeShell(happyNative);
  const text = 'time,a\n' + 'é,1\n'.repeat(100000); // > 1 chunk, multi-byte characters
  const res = await saveViaAndroid({ chunks: [text], fileName: 'zoe.csv', mime: 'text/csv' }, shell);
  assert.equal(res.saved, true);
  assert.equal(res.bytes, Buffer.byteLength(text));
  const types = shell.sent.map(m => m.type);
  assert.equal(types[0], 'export.begin');
  assert.equal(types.at(-1), 'export.end');
  const chunks = shell.sent.filter(m => m.type === 'export.chunk');
  assert.ok(chunks.length > 1);
  assert.deepEqual(chunks.map(c => c.seq), chunks.map((_, i) => i));
  assert.equal(chunks.map(c => c.data).join(''), text);
  assert.equal(shell.sent[0].fileName, 'zoe.csv');
  assert.equal(shell.sent[0].mime, 'text/csv');
  assert.ok(shell.sent.every(m => m.v === 1 && m.id === shell.sent[0].id));
  assert.equal(shell.listenerCount(), 0, 'listener removed');
});

test('export: user cancels the picker → saved:false, no data sent', async () => {
  const shell = fakeShell((m, reply) => { if (m.type === 'export.begin') reply({ type: 'export.cancelled' }); });
  const res = await saveViaAndroid({ chunks: ['a'], fileName: 'x.jsonl', mime: 'application/x-ndjson' }, shell);
  assert.deepEqual(res, { saved: false });
  assert.deepEqual(shell.sent.map(m => m.type), ['export.begin']);
});

test('export: native error rejects and aborts', async () => {
  const shell = fakeShell((m, reply) => {
    if (m.type === 'export.begin') reply({ type: 'export.ready' });
    else if (m.type === 'export.chunk') reply({ type: 'export.error', message: 'disk full' });
  });
  await assert.rejects(saveViaAndroid({ chunks: ['a'], fileName: 'x.csv', mime: 'text/csv' }, shell), /disk full/);
  assert.equal(shell.sent.at(-1).type, 'export.abort');
});

test('export: disallowed MIME type is refused before anything is sent', async () => {
  const shell = fakeShell(happyNative);
  await assert.rejects(saveViaAndroid({ chunks: ['a'], fileName: 'x.html', mime: 'text/html' }, shell), /not allowed/);
  assert.equal(shell.sent.length, 0);
});

test('export: no shell → clear error', async () => {
  await assert.rejects(saveViaAndroid({ chunks: ['a'], fileName: 'x.csv', mime: 'text/csv' }, null), /not available/);
});

test('export: messages for other ids are ignored', async () => {
  const shell = fakeShell((m, reply) => {
    // a stray "done" for another export must not finish this one
    if (m.type === 'export.begin') reply({ type: 'export.done', bytes: 0, id: 'someone-else' });
    happyNative(m, reply, shell);
  });
  const res = await saveViaAndroid({ chunks: ['abc'], fileName: 'x.csv', mime: 'text/csv' }, shell);
  assert.equal(res.saved, true);
});
