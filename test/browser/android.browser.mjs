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

let browser;
test.before(async () => { if (!skip) browser = await chromium.launch(); });
test.after(async () => { await browser?.close(); });

async function newAndroidContext({ shell = true } = {}) {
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

test('android: write screens hidden, deep links fall back, Demo is the only connection', { skip, timeout: 60000 }, async () => {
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
  const transports = opts.filter(o => ['demo', 'serial', 'ble', 'ws'].includes(o.v));
  assert.deepEqual(transports.filter(o => !o.d).map(o => o.v), ['demo']);
  assert.ok(transports.find(o => o.v === 'demo').s, 'demo selected');
  assert.ok(transports.filter(o => o.d).every(o => /not available in the Android app/.test(o.t)));
  assert.match(await page.textContent('#content'), /Android app: read-only/);
  // controls that do nothing on Android are not shown
  assert.doesNotMatch(await page.textContent('#content'), /Serial baud rate|Saved serial port|Bridge URL|spp-bridge/);
  assert.match(await page.textContent('#content'), /USB diagnostics/);

  await page.click('#connect-btn');
  await page.waitForFunction(() => document.getElementById('status-text').textContent.startsWith('Connected'), null, { timeout: 20000 });
  assert.match(await page.textContent('#status-text'), /Demo|demo|simulated/i);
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
