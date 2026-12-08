// Browser tests (Chromium via the preinstalled Playwright): real IndexedDB,
// the Data Logger screen, downloads, reload = crash recovery, connection loss,
// storage failure, and a smoke run of existing screens. Uses the Demo
// connection only (synthesized values). Skips when Playwright is unavailable.
//   npm run test:browser
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
let chromium = null;
try {
  const require = createRequire(import.meta.url);
  const paths = [ROOT, ...(process.env.NODE_PATH || '').split(':').filter(Boolean), '/opt/node-tools/node_modules'];
  ({ chromium } = require(require.resolve('playwright', { paths })));
} catch { /* skipped below */ }
const skip = chromium ? false : 'playwright not available';

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.csv': 'text/csv' };

let server, base, browser;
test.before(async () => {
  if (skip) return;
  server = createServer(async (req, res) => {
    const p = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
    try {
      const body = await readFile(join(ROOT, p === '/' ? 'index.html' : p));
      res.writeHead(200, { 'content-type': MIME[extname(p)] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(body);
    } catch { if (process.env.LOG404) console.error('404', req.url); res.writeHead(404); res.end(); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/`;
  browser = await chromium.launch();
});
test.after(async () => { await browser?.close(); server?.close(); });

async function openApp(hash = 'logger') {
  const ctx = await browser.newContext({ acceptDownloads: true, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  // the app probes optional per-ECU database files; their 404s are expected (pre-existing behaviour)
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource: .*404/.test(m.text())) errors.push(m.text()); });
  await page.goto(base + 'index.html#' + hash);
  await page.waitForFunction(() => /fields|Connected/.test(document.getElementById('status-text').textContent), null, { timeout: 20000 });
  return { ctx, page, errors };
}
const connect = async page => {
  await page.click('#connect-btn');
  await page.waitForFunction(() => document.getElementById('status-text').textContent.startsWith('Connected'), null, { timeout: 20000 });
};
const stat = (page, k) => page.locator(`#lg-status [data-k="${k}"]`).textContent();
const num = s => parseInt(String(s).replace(/\D.*$/, ''), 10) || 0;
const waitStat = (page, k, re, timeout = 20000) => page.waitForFunction(([k, src]) =>
  new RegExp(src).test(document.querySelector(`#lg-status [data-k="${k}"]`)?.textContent || ''), [k, re.source], { timeout });
const waitSaved = (page, min) => page.waitForFunction(m =>
  parseInt(document.querySelector('#lg-status [data-k="saved"]').textContent, 10) >= m, min, { timeout: 20000 });
async function download(page, selector) {
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click(selector)]);
  return { name: dl.suggestedFilename(), text: await readFile(await dl.path(), 'utf8') };
}

test('existing screens still work with the demo connection', { skip, timeout: 60000 }, async () => {
  const { ctx, page, errors } = await openApp('dashboard');
  await connect(page);
  for (const id of ['driving', 'battery', 'charging', 'dtc', 'backups', 'alldata', 'settings', 'logger', 'dashboard']) {
    await page.click(`.nav-btn[data-id="${id}"]`);
    await page.waitForTimeout(400);
  }
  assert.ok(await page.locator('.nav-btn[data-id="logger"]').count(), 'Data Logger in the navigation');
  assert.match(await page.locator('#status-text').textContent(), /^Connected/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('logger UI: start/pause/resume/stop, survives screen change, exports CSV and JSONL from IndexedDB', { skip, timeout: 90000 }, async () => {
  const { ctx, page, errors } = await openApp('logger');
  assert.equal(await page.isDisabled('#lg-start'), true, 'start needs a connection');
  await connect(page);
  await page.waitForFunction(() => !document.getElementById('lg-start').disabled);
  await page.selectOption('#lg-profile', 'driving');
  await page.click('#lg-start');
  await waitStat(page, 'state', /Recording/);
  assert.equal(await page.isVisible('#lg-demo'), true, 'demo banner');
  assert.equal(await stat(page, 'source'), 'demo');
  assert.equal(await page.isDisabled('#lg-profile'), true);
  await waitSaved(page, 20);

  await page.click('#lg-pause');
  await waitStat(page, 'state', /Paused/);
  const pausedSamples = num(await stat(page, 'samples'));
  await page.waitForTimeout(1500);
  assert.equal(num(await stat(page, 'samples')), pausedSamples, 'no samples while paused');
  await page.click('#lg-resume');
  await waitStat(page, 'state', /Recording/);

  // leave the screen: recording continues
  await page.click('.nav-btn[data-id="battery"]');
  await page.waitForTimeout(1500);
  await page.click('.nav-btn[data-id="logger"]');
  await waitStat(page, 'state', /Recording/);
  assert.ok(num(await stat(page, 'samples')) > pausedSamples);
  assert.ok(await page.locator('#lg-rates tbody tr').count() >= 10, 'rates table');

  await page.click('#lg-stop');
  await waitStat(page, 'state', /Idle/);
  const row = page.locator('#lg-history tr[data-id]').first();
  await page.waitForFunction(() => document.querySelector('#lg-history tr[data-id]')?.dataset.status === 'complete', null, { timeout: 10000 });
  const savedCount = num(await row.locator('td').nth(5).textContent());
  assert.ok(savedCount > 20);

  const csv = await download(page, '#lg-history tr[data-id] .lg-csv');
  assert.match(csv.name, /^zoeweb-driving-DEMO-\d{8}T\d{6}Z\.csv$/);
  const lines = csv.text.trim().split('\r\n');
  assert.match(lines[0], /^seq,host_time_iso,host_time_ms,host_mono_ms,time_basis,source,profile,ecu,sid,name,value,raw,unit,quality,fresh,job,error$/);
  assert.equal(lines.length - 1, savedCount);
  assert.ok(lines.slice(1).every(l => l.split(',')[5] === 'demo'));

  const jl = await download(page, '#lg-history tr[data-id] .lg-jsonl');
  const recs = jl.text.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(recs[0].record, 'manifest');
  assert.equal(recs[0].storage.status, 'complete');
  assert.match(recs[0].notices[0], /^DEMO DATA/);
  assert.equal(recs.filter(r => r.record === 'sample').length, savedCount);
  const types = recs.filter(r => r.record === 'event').map(r => r.type);
  for (const t of ['start', 'pause', 'resume', 'stop']) assert.ok(types.includes(t), t);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('reload during recording: committed data persists, recording is marked INTERRUPTED', { skip, timeout: 90000 }, async () => {
  const { ctx, page } = await openApp('logger');
  await connect(page);
  await page.selectOption('#lg-profile', 'charging');
  await page.click('#lg-start');
  await waitSaved(page, 30);
  await page.reload();          // = tab crash / reload: no Stop
  await page.waitForSelector('#lg-history tr[data-id]', { timeout: 20000 });
  await page.waitForFunction(() => document.querySelector('#lg-history tr[data-id]')?.dataset.status === 'interrupted', null, { timeout: 10000 });
  assert.match(await page.locator('#lg-history tr[data-id] .lg-status').textContent(), /INTERRUPTED/);
  assert.match(await page.locator('#lg-warnings').textContent(), /interrupted before Stop/);
  const saved = num(await page.locator('#lg-history tr[data-id] td').nth(5).textContent());
  assert.ok(saved >= 30);
  const csv = await download(page, '#lg-history tr[data-id] .lg-csv');
  assert.match(csv.name, /-DEMO-INCOMPLETE-/);
  assert.equal(csv.text.trim().split('\r\n').length - 1, saved);
  const jl = await download(page, '#lg-history tr[data-id] .lg-jsonl');
  const man = JSON.parse(jl.text.split('\n')[0]);
  assert.equal(man.storage.status, 'interrupted');
  assert.ok(man.notices.some(n => /^INCOMPLETE RECORDING/.test(n)));
  await ctx.close();
});

test('connection loss pauses the recording, reconnect resumes it automatically', { skip, timeout: 90000 }, async () => {
  const { ctx, page, errors } = await openApp('logger');
  await connect(page);
  await page.selectOption('#lg-profile', 'driving');
  await page.click('#lg-start');
  await waitSaved(page, 10);
  await page.click('#connect-btn');            // disconnect (same path as a USB unplug handled by the app)
  await waitStat(page, 'state', /Paused \(transport disconnected\)/);
  assert.equal(await stat(page, 'conn'), 'Disconnected');
  await connect(page);
  await waitStat(page, 'state', /Recording/);
  assert.match(await page.locator('#lg-warnings').textContent(), /resumed automatically/);
  await page.click('#lg-stop');
  await page.waitForFunction(() => ['complete', 'incomplete'].includes(document.querySelector('#lg-history tr[data-id]')?.dataset.status), null, { timeout: 10000 });
  const jl = await download(page, '#lg-history tr[data-id] .lg-jsonl');
  const types = jl.text.trim().split('\n').map(l => JSON.parse(l)).filter(r => r.record === 'event').map(r => r.type);
  for (const t of ['transport_disconnected', 'pause', 'auto_resume', 'resume']) assert.ok(types.includes(t), t);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('storage failure is shown, retried, recovered; delete selected removes recordings', { skip, timeout: 90000 }, async () => {
  const { ctx, page } = await openApp('logger');
  await connect(page);
  await page.selectOption('#lg-profile', 'driving');
  await page.click('#lg-start');
  await waitSaved(page, 10);
  // make every IndexedDB write fail like a full disk
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    window.__restorePut = () => { IDBObjectStore.prototype.put = put; };
    IDBObjectStore.prototype.put = function () { throw new DOMException('simulated full disk', 'QuotaExceededError'); };
  });
  await page.waitForFunction(() => /Storage write failing: QuotaExceededError/.test(document.getElementById('lg-loss').textContent), null, { timeout: 15000 });
  assert.match(await page.locator('#lg-warnings').textContent(), /Storage is full/);
  assert.match(await stat(page, 'saved'), /pending/);
  await page.evaluate(() => window.__restorePut());
  await page.waitForFunction(() => document.getElementById('lg-loss').style.display === 'none', null, { timeout: 40000 });
  await page.click('#lg-stop');
  await page.waitForFunction(() => document.querySelector('#lg-history tr[data-id]')?.dataset.status === 'complete', null, { timeout: 10000 });
  const jl = await download(page, '#lg-history tr[data-id] .lg-jsonl');
  const recs = jl.text.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(recs[0].storage.lost.samples, 0);
  assert.ok(recs[0].storage.lost.writeFailures >= 1);
  const types = recs.filter(r => r.record === 'event').map(r => r.type);
  assert.ok(types.includes('storage_error') && types.includes('storage_recovered'));

  // delete
  page.on('dialog', d => d.accept());
  await page.check('#lg-history tr[data-id] input[type=checkbox]');
  await page.click('#lg-delete');
  await page.waitForFunction(() => !document.querySelector('#lg-history tr[data-id]'), null, { timeout: 10000 });
  assert.match(await page.locator('#lg-history').textContent(), /No recordings/);
  await ctx.close();
});
