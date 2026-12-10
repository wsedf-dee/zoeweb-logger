// Standalone build check: opens dist/zoeweb.html via file:// in Chromium with
// a real on-disk profile (real IndexedDB, real Web Locks), every non-file://
// request blocked and logged (= offline), and exercises the Data Logger end to
// end, including a page reload and a full browser restart on the same profile.
// Demo connection only (synthesized values). Run `npm run build` first; skips
// when dist/zoeweb.html or Playwright is missing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const HTML = process.env.ZOEWEB_HTML || join(ROOT, 'dist', 'zoeweb.html');
let chromium = null;
try {
  const require = createRequire(import.meta.url);
  const paths = [ROOT, ...(process.env.NODE_PATH || '').split(':').filter(Boolean), '/opt/node-tools/node_modules'];
  ({ chromium } = require(require.resolve('playwright', { paths })));
} catch { /* skipped */ }
let built = false;
try { built = (await stat(HTML)).isFile(); } catch { /* skipped */ }
const skip = !chromium ? 'playwright not available' : !built ? `${HTML} not built (npm run build)` : false;
const URL0 = pathToFileURL(HTML).href;

let profileDir;
const network = [];        // every request that was not file:// or data:/blob:
const fileRequests = [];   // file:// requests other than the HTML itself

const open = new Set();
async function launch() {
  const ctx = await chromium.launchPersistentContext(profileDir, { acceptDownloads: true, offline: true });
  open.add(ctx);
  ctx.on('close', () => open.delete(ctx));
  await ctx.route('**/*', route => {
    const u = route.request().url();
    if (u.startsWith('file:') || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    network.push(u);
    return route.abort('internetdisconnected');
  });
  ctx.on('request', r => { const u = r.url(); if (u.startsWith('file:') && u !== URL0 && !u.startsWith(URL0 + '#')) fileRequests.push(u); });
  const page = ctx.pages()[0] || await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  return { ctx, page, errors };
}

const ready = page => page.waitForFunction(() => /fields|Connected/.test(document.getElementById('status-text').textContent), null, { timeout: 30000 });
const connect = async page => {
  await page.click('#connect-btn');
  await page.waitForFunction(() => document.getElementById('status-text').textContent.startsWith('Connected'), null, { timeout: 20000 });
};
const stat_ = (page, k) => page.locator(`#lg-status [data-k="${k}"]`).textContent();
const waitStat = (page, k, re) => page.waitForFunction(([k, s]) => new RegExp(s).test(document.querySelector(`#lg-status [data-k="${k}"]`)?.textContent || ''), [k, re.source], { timeout: 20000 });
const step = t => console.log(`# step: ${t}`);
const waitSaved = (page, min) => page.waitForFunction(m => parseInt(document.querySelector('#lg-status [data-k="saved"]').textContent, 10) >= m, min, { timeout: 30000 });
const rowStatus = (page, id) => page.locator(`#lg-history tr[data-id="${id}"]`).getAttribute('data-status');
const rows = page => page.$$eval('#lg-history tr[data-id]', trs => trs.map(t => ({ id: t.dataset.id, status: t.dataset.status, samples: parseInt(t.children[5].textContent, 10), source: t.children[4].textContent })));
async function download(page, sel) {
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click(sel)]);
  return { name: dl.suggestedFilename(), text: await readFile(await dl.path(), 'utf8') };
}
const SAMPLE_HEADER = 'seq,host_time_iso,host_time_ms,host_mono_ms,time_basis,source,profile,ecu,sid,name,value,raw,unit,quality,fresh,job,error';

test.before(async () => { if (!skip) profileDir = await mkdtemp(join(tmpdir(), 'zoeweb-standalone-')); });
test.after(async () => { for (const c of open) await c.close().catch(() => {}); if (profileDir) await rm(profileDir, { recursive: true, force: true }); });

test('standalone file://, offline: UI, logger lifecycle, exports, reload and restart persistence', { skip, timeout: 240000 }, async () => {
  const ids = {};
  /* ---------------- run 1 */
  let { ctx, page, errors } = await launch();
  await page.goto(URL0 + '#dashboard');
  await ready(page);
  assert.equal(await page.evaluate(() => location.protocol), 'file:');
  assert.equal(await page.evaluate(() => navigator.onLine), false, 'browser is offline');
  // complete interface: every screen present
  const nav = await page.$$eval('.nav-btn', bs => bs.map(b => b.dataset.id));
  for (const id of ['dashboard', 'driving', 'battery', 'charging', 'logger', 'dtc', 'settings']) assert.ok(nav.includes(id), id);
  // databases come from the embedded copy
  assert.match(await page.locator('#status-text').textContent(), /\d+ fields, \d+ ECUs/);

  step('connect'); await connect(page);                    // 2. demo connection
  for (const id of ['driving', 'charging', 'battery']) {  // existing screens render live data offline
    await page.click(`.nav-btn[data-id="${id}"]`);
    await page.waitForTimeout(1200);
  }
  await page.click('.nav-btn[data-id="logger"]');         // 3. logger init
  await page.waitForSelector('#lg-start');
  const profiles = await page.$$eval('#lg-profile option', os => os.map(o => o.value));
  assert.deepEqual(profiles.sort(), ['battery', 'charging', 'driving']);
  assert.match(await page.locator('#lg-storage').textContent(), /IndexedDB/);

  step('logger lifecycle');
  // 4–6. start, pause/resume, stop (charging profile)
  await page.selectOption('#lg-profile', 'charging');
  await page.click('#lg-start');
  await waitStat(page, 'state', /Recording/);
  assert.equal(await stat_(page, 'source'), 'demo');
  assert.ok(await page.isVisible('#lg-demo'));
  await waitSaved(page, 30);
  await page.click('#lg-pause');
  await waitStat(page, 'state', /Paused/);
  await page.click('#lg-resume');
  await waitStat(page, 'state', /Recording/);
  await waitSaved(page, 60);
  await page.click('#lg-stop');
  await waitStat(page, 'state', /Idle/);
  await page.waitForFunction(() => document.querySelector('#lg-history tr[data-id]')?.dataset.status === 'complete', null, { timeout: 10000 });
  ids.complete = (await rows(page))[0].id;
  const completeSamples = (await rows(page))[0].samples;

  step('exports');
  // 7–8. CSV + JSONL downloads (from IndexedDB)
  const csv = await download(page, `#lg-history tr[data-id="${ids.complete}"] .lg-csv`);
  assert.match(csv.name, /^zoeweb-charging-DEMO-\d{8}T\d{6}Z\.csv$/);
  const lines = csv.text.trim().split('\r\n');
  assert.equal(lines[0], SAMPLE_HEADER);
  assert.equal(lines.length - 1, completeSamples);
  const jl = await download(page, `#lg-history tr[data-id="${ids.complete}"] .lg-jsonl`);
  const recs = jl.text.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(recs[0].record, 'manifest');
  assert.equal(recs[0].storage.status, 'complete');
  assert.deepEqual(recs[0].sources, ['demo']);
  assert.equal(recs[0].build?.standalone, true, 'manifest identifies the standalone build');
  assert.match(recs[0].build.version, /^[0-9a-f]{7}/);
  assert.equal(recs[0].containsVehicleData, false);
  const samples = recs.filter(r => r.record === 'sample');
  assert.equal(samples.length, completeSamples);
  for (const s of samples) {
    assert.equal(s.source, 'demo');
    assert.ok(Number.isFinite(s.host_time_ms) && Number.isFinite(s.host_mono_ms) && s.host_time_iso);
    assert.ok(['decode', 'job_end'].includes(s.time_basis));
    assert.ok(['ok', 'unavailable', 'not_decoded', 'error'].includes(s.quality));
    assert.equal(typeof s.fresh, 'boolean');
  }
  assert.ok(samples.some(s => s.quality === 'ok' && s.unit));

  step('storage failure');
  // storage failure is surfaced (real IndexedDB write rejected), then recovers
  await page.selectOption('#lg-profile', 'driving');
  await page.click('#lg-start');
  await waitSaved(page, 10);
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    window.__restorePut = () => { IDBObjectStore.prototype.put = put; };
    IDBObjectStore.prototype.put = function () { throw new DOMException('simulated full disk', 'QuotaExceededError'); };
  });
  await page.waitForFunction(() => /Storage write failing: QuotaExceededError/.test(document.getElementById('lg-loss').textContent), null, { timeout: 15000 });
  await page.evaluate(() => window.__restorePut());
  await page.waitForFunction(() => document.getElementById('lg-loss').style.display === 'none', null, { timeout: 40000 });
  await page.click('#lg-stop');
  await waitStat(page, 'state', /Idle/);

  step('reload');
  // 10. reload mid-recording → interrupted
  await page.selectOption('#lg-profile', 'battery');
  await page.selectOption('#lg-cells', '5000');            // 96 cells every 5 s (one cycle ≈ 135 samples)
  await page.click('#lg-start');
  await waitSaved(page, 150);
  const savedBeforeReload = parseInt(await stat_(page, 'saved'), 10);
  ids.interrupted = (await rows(page)).find(r => r.status === 'recording').id;
  await page.reload();
  await ready(page);
  await page.waitForSelector(`#lg-history tr[data-id="${ids.interrupted}"]`, { timeout: 20000 });
  await page.waitForFunction(id => document.querySelector(`#lg-history tr[data-id="${id}"]`)?.dataset.status === 'interrupted', ids.interrupted, { timeout: 15000 });
  const afterReload = await rows(page);
  const ir = afterReload.find(r => r.id === ids.interrupted);
  assert.ok(ir.samples >= savedBeforeReload, `${ir.samples} >= ${savedBeforeReload} committed before reload`);
  assert.equal(afterReload.find(r => r.id === ids.complete).status, 'complete');
  const irCsv = await download(page, `#lg-history tr[data-id="${ids.interrupted}"] .lg-csv`);
  assert.match(irCsv.name, /^zoeweb-battery-DEMO-INCOMPLETE-/);
  assert.equal(irCsv.text.trim().split('\r\n').length - 1, ir.samples);
  ids.counts = Object.fromEntries(afterReload.map(r => [r.id, r.samples]));
  assert.deepEqual(errors, [], 'no errors in run 1');
  await ctx.close();

  step('restart');
  /* ---------------- run 2: full browser restart, same profile */
  ({ ctx, page, errors } = await launch());
  await page.goto(URL0 + '#logger');
  await ready(page);
  await page.waitForSelector(`#lg-history tr[data-id="${ids.complete}"]`, { timeout: 20000 });
  const after = await rows(page);
  assert.deepEqual(Object.fromEntries(after.map(r => [r.id, r.samples])), ids.counts, 'all recordings and sample counts survive a browser restart');
  assert.equal(await rowStatus(page, ids.complete), 'complete');
  assert.equal(await rowStatus(page, ids.interrupted), 'interrupted');
  // 12. export of a previously saved recording, identical to the export before restart
  const again = await download(page, `#lg-history tr[data-id="${ids.complete}"] .lg-csv`);
  assert.equal(again.text, csv.text, 'CSV after restart is byte-identical');
  const jl2 = await download(page, `#lg-history tr[data-id="${ids.interrupted}"] .lg-jsonl`);
  const man = JSON.parse(jl2.text.split('\n')[0]);
  assert.equal(man.storage.status, 'interrupted');
  assert.ok(man.notices.some(n => /^DEMO DATA/.test(n)) && man.notices.some(n => /^INCOMPLETE RECORDING/.test(n)));
  // Web Serial still offered (no hardware attached here)
  await page.click('.nav-btn[data-id="settings"]');
  await page.waitForSelector('option[value="serial"]', { state: 'attached' });
  const serialOpt = await page.$eval('option[value="serial"]', o => ({ disabled: o.disabled, text: o.textContent }));
  const hasSerial = await page.evaluate(() => 'serial' in navigator && typeof navigator.serial.requestPort === 'function');
  console.log(`# web serial in this Chromium: ${hasSerial}; option: ${JSON.stringify(serialOpt)}`);
  if (hasSerial) assert.equal(serialOpt.disabled, false);
  assert.deepEqual(errors, [], 'no errors in run 2');
  await ctx.close();

  /* ---------------- offline / self-containment */
  assert.deepEqual(network, [], 'no network request of any kind');
  console.log(`# other file:// requests: ${JSON.stringify([...new Set(fileRequests)])}`);
  assert.deepEqual([...new Set(fileRequests)], [], 'no sibling files loaded');
});
