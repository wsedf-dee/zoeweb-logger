// Android app shell, simulated in desktop Chromium: the real web app is served
// on the Android app's fixed origin (https://appassets.androidplatform.net, via
// Playwright request routing, with sw.js absent as in the APK) and a fake
// `ZoeWebAndroid` object stands in for the native export channel.
//
// This checks the WEB side of Phase A (hidden write screens, Demo-only
// transport, no service worker, SAF export protocol, IndexedDB persistence at
// that origin). It is NOT a test of the Android WebView or of any device.
//   npm run test:browser
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const ORIGIN = 'https://appassets.androidplatform.net';
let chromium = null;
try {
  const require = createRequire(import.meta.url);
  const paths = [ROOT, ...(process.env.NODE_PATH || '').split(':').filter(Boolean), '/opt/node-tools/node_modules'];
  ({ chromium } = require(require.resolve('playwright', { paths })));
} catch { /* skipped below */ }
const skip = chromium ? false : 'playwright not available';

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.csv': 'text/csv' };

/** Fake native side of the export channel (mirrors ExportChannel.kt's replies). */
function installFakeShell() {
  const listeners = new Set();
  window.__exports = [];
  window.__exportMode = 'save';
  let cur = null;
  const reply = (id, m) => setTimeout(() => {
    for (const l of listeners) l({ data: JSON.stringify({ v: 1, id, ...m }) });
  }, 0);
  window.ZoeWebAndroid = {
    postMessage(str) {
      const m = JSON.parse(str);
      if (m.type === 'export.begin') {
        if (window.__exportMode === 'cancel') { reply(m.id, { type: 'export.cancelled' }); return; }
        cur = { id: m.id, fileName: m.fileName, mime: m.mime, parts: [] };
        reply(m.id, { type: 'export.ready' });
      } else if (m.type === 'export.chunk' && cur?.id === m.id) {
        cur.parts.push(m.data); reply(m.id, { type: 'export.ack', seq: m.seq });
      } else if (m.type === 'export.end' && cur?.id === m.id) {
        const text = cur.parts.join('');
        window.__exports.push({ fileName: cur.fileName, mime: cur.mime, text, chunks: m.chunks });
        reply(m.id, { type: 'export.done', bytes: new TextEncoder().encode(text).length });
        cur = null;
      }
    },
    addEventListener(t, l) { if (t === 'message') listeners.add(l); },
    removeEventListener(t, l) { listeners.delete(l); },
  };
}

/**
 * Fake native side of the USB transport (mirrors SerialBridge.kt's replies):
 * an adapter with no car attached. It does NOT implement the read-only filter
 * (native code, JVM tests); it records every line so the test can check them.
 */
function installFakeUsb() {
  const listeners = new Set();
  window.__usbLines = [];
  const emit = m => setTimeout(() => { for (const l of listeners) l({ data: JSON.stringify({ v: 1, ...m }) }); }, 0);
  window.__usbEmit = emit;
  window.ZoeWebUsb = {
    postMessage(str) {
      const m = JSON.parse(str);
      if (m.type === 'usb.connect') emit({ type: 'usb.connected', info: `USB vLinker FS (FtdiSerialDriver) @ ${m.baud} Bd`, device: '0x0403:0x6015' });
      else if (m.type === 'usb.disconnect') emit({ type: 'usb.closed', reason: 'user' });
      else if (m.type === 'usb.write') {
        const lines = m.data.split('\r'); lines.pop();
        window.__usbLines.push(...lines);
        emit({ type: 'usb.writeResult', id: m.id, ok: true });
        const l = lines[lines.length - 1] ?? '';
        emit({ type: 'usb.data', data: /^at/i.test(l) || l === '' ? 'OK\r\r>' : 'NO DATA\r\r>' });
      }
    },
    addEventListener(t, l) { if (t === 'message') listeners.add(l); },
    removeEventListener(t, l) { listeners.delete(l); },
  };
}

/**
 * Fake native side of the recorder channel (mirrors RecorderChannel.kt): an engine that
 * goes STARTING → RUNNING on rec.start and FINAL on rec.stop, and a one-row store.
 * Not the real service: no USB, no SQLite.
 */
function installFakeRec() {
  const listeners = new Set();
  const emit = m => setTimeout(() => { for (const l of listeners) l({ data: JSON.stringify({ v: 1, ...m }) }); }, 0);
  const SID = '0f8fad5b-d9cb-469f-a165-70867728950e';
  window.__recSent = [];
  let state = { state: 'IDLE', sessionId: null, adapterAttached: true, adapterPermitted: true, notificationsAllowed: false, recovered: [] };
  const sessions = [];
  const setState = s => { state = { ...state, ...s }; emit({ type: 'rec.state', state }); };
  window.ZoeWebRec = {
    postMessage(str) {
      const m = JSON.parse(str);
      window.__recSent.push(m);
      const reply = result => emit({ type: 'rec.reply', id: m.id, ok: true, result });
      switch (m.type) {
        case 'rec.status': return reply(state);
        case 'rec.list': return reply(sessions);
        case 'rec.get': return reply(sessions.find(x => x.id === m.sessionId) || null);
        case 'rec.readRaw': case 'rec.readEvents': return reply([]);
        case 'rec.start':
          reply({ notificationsAllowed: false });
          setTimeout(() => setState({ state: 'STARTING' }), 20);
          setTimeout(() => setState({ state: 'RUNNING', sessionId: SID, startedAtMs: Date.now(), responses: 0, committedRaw: 0, adapter: 'USB vLinker FS' }), 60);
          return undefined;
        case 'rec.stop':
          reply(null);
          sessions.push({ id: SID, acq: 'native', source: 'vehicle', profile: m.profile || 'driving', car: 'ZOE', appVersion: 't', status: 'incomplete',
            stopReason: 'user', startedAtMs: Date.now() - 5000, endedAtMs: Date.now(), lastHeartbeatMs: Date.now(),
            committed: { raw: 42, samples: 0, events: 3 }, lost: { raw: 0, samples: 0, events: 0 },
            incompleteReasons: ['1 request(s) discarded at a stop or link loss'], meta: { startedAtMono: 0 },
            manifest: { discardedJobs: 1, schedulerLate: { count: 0, totalMs: 0, maxMs: 0 }, linkLosses: 0 } });
          setTimeout(() => setState({ state: 'FINAL', stopReason: 'user', storedStatus: 'incomplete' }), 30);
          return undefined;
        default: return reply(null);
      }
    },
    addEventListener(t, l) { if (t === 'message') listeners.add(l); },
    removeEventListener(t, l) { listeners.delete(l); },
  };
}

let browser;
test.before(async () => { if (!skip) browser = await chromium.launch(); });
test.after(async () => { await browser?.close(); });

async function newAndroidContext({ shell = true, usb = false, rec = false } = {}) {
  const ctx = await browser.newContext();
  const requested = [];
  await ctx.route(`${ORIGIN}/**`, async route => {
    const path = normalize(decodeURIComponent(new URL(route.request().url()).pathname)).replace(/^(\.\.[/\\])+/, '');
    requested.push(path);
    if (path === '/sw.js') return route.fulfill({ status: 404, body: '' }); // not bundled in the APK
    try {
      const body = await readFile(join(ROOT, path === '/' ? 'index.html' : path));
      await route.fulfill({ status: 200, contentType: MIME[extname(path)] || 'application/octet-stream', body });
    } catch { await route.fulfill({ status: 404, body: '' }); }
  });
  if (shell) await ctx.addInitScript(installFakeShell);
  if (usb) await ctx.addInitScript(installFakeUsb);
  if (rec) await ctx.addInitScript(installFakeRec);
  return { ctx, requested };
}

async function open(ctx, hash = 'dashboard') {
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource: .*404/.test(m.text())) errors.push(m.text()); });
  await page.goto(`${ORIGIN}/index.html#${hash}`);
  await page.waitForFunction(() => /fields|Connected/.test(document.getElementById('status-text').textContent), null, { timeout: 20000 });
  return { page, errors };
}

const WRITE_SCREENS = ['dtc', 'service', 'backups', 'pro', 'expert'];
const navIds = page => page.$$eval('.nav-btn', bs => bs.map(b => b.dataset.id));

test('android: write screens hidden, deep links fall back, only the Android connections are offered', { skip, timeout: 60000 }, async () => {
  const { ctx } = await newAndroidContext();
  const { page, errors } = await open(ctx);
  const ids = await navIds(page);
  for (const id of WRITE_SCREENS) assert.ok(!ids.includes(id), `${id} hidden`);
  for (const id of ['dashboard', 'battery', 'charging', 'logger', 'alldata', 'settings']) assert.ok(ids.includes(id), `${id} kept`);

  for (const id of WRITE_SCREENS) {
    await page.evaluate(h => { location.hash = h; }, id);
    await page.waitForFunction(h => location.hash === '#' + h && document.querySelector('.nav-btn.active'), id);
    await page.waitForTimeout(150);
    assert.equal(await page.$eval('.nav-btn.active', b => b.dataset.id), 'dashboard', `#${id} → dashboard`);
  }

  // a stored non-demo transport from an earlier install is ignored
  await page.evaluate(() => localStorage.setItem('zoe.transport', 'serial'));
  await page.click('.nav-btn[data-id="settings"]');
  await page.waitForSelector('#content select option[value="demo"]', { state: 'attached' }); // route() runs on hashchange
  const opts = await page.$$eval('#content select option', os => os.map(o => ({ v: o.value, d: o.disabled, s: o.selected, t: o.textContent })));
  const transports = opts.filter(o => ['demo', 'androidusb', 'serial', 'ble', 'ws'].includes(o.v));
  // this simulated shell has no ZoeWebUsb object: only Demo is usable
  assert.deepEqual(transports.filter(o => !o.d).map(o => o.v), ['demo']);
  assert.ok(transports.find(o => o.v === 'demo').s, 'demo selected');
  assert.match(transports.find(o => o.v === 'androidusb').t, /no USB transport/);
  assert.ok(transports.filter(o => o.d && o.v !== 'androidusb').every(o => /not available in the Android app/.test(o.t)));
  assert.match(await page.textContent('#content'), /Android app: read-only/);
  // controls that do nothing on Android are not shown
  assert.doesNotMatch(await page.textContent('#content'), /Saved serial port|Bridge URL|spp-bridge/);
  assert.match(await page.textContent('#content'), /Serial baud rate/);
  assert.match(await page.textContent('#content'), /USB diagnostics/);

  await page.click('#connect-btn');
  await page.waitForFunction(() => document.getElementById('status-text').textContent.startsWith('Connected'), null, { timeout: 20000 });
  assert.match(await page.textContent('#status-text'), /Demo|demo|simulated/i);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('android: USB transport connects through ZoeWebUsb, sends only read-only lines, handles unplug', { skip, timeout: 90000 }, async () => {
  const { ctx } = await newAndroidContext({ usb: true });
  const { page, errors } = await open(ctx);
  await page.evaluate(() => { localStorage.setItem('zoe.transport', 'androidusb'); localStorage.setItem('zoe.autodetect', '0'); });
  await page.reload();
  await page.waitForFunction(() => /fields/.test(document.getElementById('status-text').textContent), null, { timeout: 20000 });
  await page.click('#connect-btn');
  await page.waitForFunction(() => document.getElementById('status-text').textContent.startsWith('Connected'), null, { timeout: 30000 });
  assert.match(await page.textContent('#status-text'), /USB vLinker FS .* @ 115200 Bd/);
  await page.waitForTimeout(3000); // let the dashboard poll a few times
  const lines = await page.evaluate(() => window.__usbLines);
  assert.ok(lines.includes('atsp6') && lines.some(l => /^0[0-9a-f]2[12]/i.test(l)), 'init and reads were sent');
  // every line the web app sent would pass the native filter's grammar (AT, empty, 21xx/22xxxx single frame)
  for (const l of lines) assert.match(l, /^(|at[0-9a-z@]+|02(21)[0-9a-f]{2}|03(22)[0-9a-f]{4})$/i, l);

  await page.evaluate(() => window.__usbEmit({ type: 'usb.closed', reason: 'detached' }));
  await page.waitForFunction(() => /USB adapter disconnected \(detached\)/.test(document.getElementById('status-text').textContent), null, { timeout: 10000 });
  assert.equal(await page.textContent('#connect-btn'), 'Connect');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('android: a USB recording starts in the native recorder with a job plan only; history shows it from the native store', { skip, timeout: 90000 }, async () => {
  const { ctx } = await newAndroidContext({ usb: true, rec: true });
  const { page, errors } = await open(ctx, 'logger');
  await page.evaluate(() => { localStorage.setItem('zoe.transport', 'androidusb'); localStorage.setItem('zoe.autodetect', '0'); });
  await page.reload();
  await page.waitForFunction(() => /fields/.test(document.getElementById('status-text').textContent), null, { timeout: 20000 });
  assert.ok(await page.isVisible('#lg-battery'), 'phone-battery threshold offered');
  assert.equal(await page.inputValue('#lg-battery'), '15');
  await page.selectOption('#lg-battery', '20');
  await page.click('#connect-btn');
  await page.waitForFunction(() => !document.getElementById('lg-start').disabled, null, { timeout: 30000 });
  await page.selectOption('#lg-profile', 'driving');
  await page.click('#lg-start');
  await page.waitForFunction(() => /Recording/.test(document.querySelector('[data-k=state]').textContent), null, { timeout: 10000 });
  const start = (await page.evaluate(() => window.__recSent)).find(m => m.type === 'rec.start');
  assert.equal(start.userThreshold, 20);
  assert.equal(start.plan.profileId, 'driving');
  assert.deepEqual(Object.keys(start).sort(), ['baud', 'id', 'intervals', 'plan', 'type', 'userThreshold', 'v']);
  for (const j of start.plan.jobs) assert.ok(j.type === 'free' || /^(21[0-9a-f]{2}|22[0-9a-f]{4})$/.test(j.requestId), j.key);
  // the web link was released for the service, and Connect stays blocked while it holds the adapter
  assert.equal(await page.textContent('#connect-btn'), 'Recording…');
  assert.ok(await page.isDisabled('#connect-btn'));
  assert.ok(await page.isVisible('#lg-notif'), 'notification-permission warning shown');
  assert.match(await page.textContent('#lg-bg-warning'), /background service/);
  await page.click('#lg-stop');
  await page.waitForFunction(() => /Recording saved — 42 responses/.test(document.getElementById('lg-msg').textContent), null, { timeout: 10000 });
  await page.waitForFunction(() => document.querySelector('#lg-history tr[data-status=incomplete]'), null, { timeout: 10000 });
  const row = await page.textContent('#lg-history tr[data-status=incomplete]');
  assert.match(row, /42 responses/);
  assert.match(row, /INCOMPLETE · 1 discarded/);
  // after a user stop the live USB connection comes back by itself
  await page.waitForFunction(() => document.getElementById('connect-btn').textContent === 'Disconnect', null, { timeout: 10000 });
  assert.ok(!(await page.isDisabled('#connect-btn')));
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('android: no service worker is registered', { skip, timeout: 60000 }, async () => {
  const { ctx, requested } = await newAndroidContext();
  const { page } = await open(ctx);
  await page.waitForTimeout(500);
  assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length), 0);
  assert.ok(!requested.includes('/sw.js'), 'sw.js never requested');
  await ctx.close();
});

test('android: record in Demo, export CSV + JSONL through the export channel, history survives reload', { skip, timeout: 90000 }, async () => {
  const { ctx } = await newAndroidContext();
  // count persist() calls: Android WebView never grants them, so the app must not ask
  await ctx.addInitScript(() => {
    window.__persistCalls = 0;
    if (navigator.storage?.persist) navigator.storage.persist = async () => { window.__persistCalls++; return false; };
  });
  const { page, errors } = await open(ctx, 'logger');
  await page.click('#connect-btn');
  await page.waitForFunction(() => !document.getElementById('lg-start').disabled, null, { timeout: 20000 });
  await page.selectOption('#lg-profile', 'driving');
  await page.click('#lg-start');
  await page.waitForFunction(() => parseInt(document.querySelector('#lg-status [data-k="saved"]').textContent, 10) >= 20, null, { timeout: 20000 });
  await page.click('#lg-stop');
  await page.waitForFunction(() => document.querySelector('#lg-history tr[data-id]')?.dataset.status === 'complete', null, { timeout: 10000 });
  const saved = parseInt(await page.locator('#lg-history tr[data-id]').first().locator('td').nth(5).textContent(), 10);

  // persistent storage: no request, no button, Android storage note, no repeated warning
  assert.equal(await page.evaluate(() => window.__persistCalls), 0);
  assert.equal(await page.isVisible('#lg-persist'), false);
  assert.match(await page.textContent('#lg-storage'), /app-private WebView storage .* deleted when the app is uninstalled .* export important recordings/);
  assert.doesNotMatch(await page.textContent('#lg-warnings'), /persistent storage/);

  await page.click('#lg-history tr[data-id] .lg-csv');
  await page.waitForFunction(() => window.__exports.length === 1, null, { timeout: 10000 });
  await page.click('#lg-history tr[data-id] .lg-jsonl');
  await page.waitForFunction(() => window.__exports.length === 2, null, { timeout: 10000 });
  const [csv, jl] = await page.evaluate(() => window.__exports);
  assert.equal(csv.mime, 'text/csv');
  assert.match(csv.fileName, /^zoeweb-driving-DEMO-\d{8}T\d{6}Z\.csv$/);
  const lines = csv.text.trim().split('\r\n');
  assert.match(lines[0], /^seq,host_time_iso,/);
  assert.equal(lines.length - 1, saved);
  assert.equal(jl.mime, 'application/x-ndjson');
  const recs = jl.text.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(recs[0].record, 'manifest');
  assert.match(recs[0].notices[0], /^DEMO DATA/);
  assert.equal(recs[0].build?.platform, undefined, 'no APK build marker in this simulation');
  assert.equal(recs.filter(r => r.record === 'sample').length, saved);
  assert.match(await page.textContent('#content'), /Saved zoeweb-driving-DEMO-.*\.jsonl/);

  // user cancels the picker: nothing saved, clear message
  await page.evaluate(() => { window.__exportMode = 'cancel'; });
  await page.click('#lg-history tr[data-id] .lg-csv');
  await page.waitForFunction(() => /Export cancelled/.test(document.getElementById('content').textContent), null, { timeout: 10000 });
  assert.equal(await page.evaluate(() => window.__exports.length), 2);

  // IndexedDB at the Android origin survives a full reload (app restart equivalent in the browser)
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#lg-history tr[data-id]'), null, { timeout: 20000 });
  assert.equal(await page.locator('#lg-history tr[data-id]').first().getAttribute('data-status'), 'complete');
  assert.equal(parseInt(await page.locator('#lg-history tr[data-id]').first().locator('td').nth(5).textContent(), 10), saved);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('android origin WITHOUT the injected object: treated as a normal browser (detection needs both)', { skip, timeout: 60000 }, async () => {
  const { ctx } = await newAndroidContext({ shell: false });
  const { page } = await open(ctx);
  const ids = await navIds(page);
  assert.ok(ids.includes('dtc') && ids.includes('pro'), 'not hidden without the native object');
  await page.click('.nav-btn[data-id="settings"]');
  await page.waitForSelector('#content select option[value="demo"]', { state: 'attached' });
  assert.match(await page.textContent('#content'), /Serial baud rate/);
  assert.match(await page.textContent('#content'), /Bridge URL/);
  await ctx.close();
});
