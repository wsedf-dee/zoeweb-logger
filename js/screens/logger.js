/*
 * ZoeWeb — Data Logger screen (Phase 2). Thin view over app.logger
 * (LoggerController): the recording keeps running when this screen is left.
 * Read-only: the logger only sends 21xx / 22xxxx read requests (see
 * js/logger/guard.js); nothing on this screen can write to an ECU.
 */
import { Screen } from './screens.js';
import { el, section } from '../ui/widgets.js';
import { PROFILES } from '../logger/profiles.js';
import { exportStored } from '../logger/export.js';
import { STATUS } from '../logger/recorder.js';
import { isAndroidShell, saveViaAndroid } from '../platform/android.js';
import { BATTERY_STOP_CHOICES, batteryStopSetting, setBatteryStopSetting } from '../platform/android-recorder.js';

const fmtDur = ms => {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
const fmtMs = ms => ms == null ? '—' : ms >= 10000 ? (ms / 1000).toFixed(0) + ' s' : ms >= 1000 ? (ms / 1000).toFixed(1) + ' s' : Math.round(ms) + ' ms';
const fmtBytes = b => b == null ? '?' : b > 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.round(b / 1e3) + ' kB';
const when = t => t ? new Date(t).toLocaleString() : '—';

const STATUS_TEXT = {
  [STATUS.RECORDING]: '● recording',
  [STATUS.PAUSED]: '❚❚ paused',
  [STATUS.COMPLETE]: '✓ complete',
  [STATUS.INCOMPLETE]: '⚠ INCOMPLETE',
  [STATUS.INTERRUPTED]: '⚠ INTERRUPTED',
};

const BG_TEXT = '⚠ Keep this tab visible and the computer awake. Browsers throttle or suspend background tabs and sleeping ' +
  'computers stop USB: no data is acquired then. Gaps are detected and recorded as events. On Windows use Chrome or Edge ' +
  'with the vLinker FS on USB (Web Serial); disable USB selective suspend / sleep for long charging logs.';
const NATIVE_BG_TEXT = 'This recording runs in the app\'s background service (notification "ZoeWeb recording"): it continues with the ' +
  'screen off or the app closed. Live values here cover only the recorded fields. It stops by itself at the phone-battery threshold, ' +
  'at 5 % battery, when storage runs low, or with Stop here or in the notification.';

export function downloadChunks(chunks, fileName, mime) {
  const url = URL.createObjectURL(new Blob(chunks, { type: mime }));
  const a = el('a', { href: url, download: fileName, style: 'display:none' });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export class LoggerScreen extends Screen {
  constructor() { super('logger', 'Data Logger', '⏺️'); }

  render(c, ctx) {
    const ctl = ctx.logger;
    const msg = el('div', { class: 'hint', id: 'lg-msg', role: 'status' }, '');
    const say = (text, bad = false) => { msg.textContent = text; msg.style.color = bad ? 'var(--bad)' : ''; };

    /* ---------- controls */
    const profileSel = el('select', { class: 'input', id: 'lg-profile' });
    for (const p of Object.values(PROFILES)) profileSel.append(el('option', { value: p.id }, p.label));
    profileSel.value = localStorage.getItem('zoe.logger.profile') || 'charging';
    const cellsSel = el('select', { class: 'input', id: 'lg-cells' });
    for (const s of [5, 10, 15, 30, 60]) cellsSel.append(el('option', { value: s * 1000 }, `${s} s`));
    cellsSel.value = localStorage.getItem('zoe.logger.cells') || '30000';
    const profDesc = el('p', { class: 'hint', id: 'lg-profile-desc' }, '');
    const cellsRow = el('div', { class: 'toolbar' }, el('label', {}, 'Cell voltages every'), cellsSel);
    const showProfile = () => {
      const p = PROFILES[profileSel.value];
      profDesc.textContent = p.description;
      cellsRow.style.display = p.id === 'battery' ? '' : 'none';
    };
    profileSel.addEventListener('change', () => { localStorage.setItem('zoe.logger.profile', profileSel.value); showProfile(); });
    cellsSel.addEventListener('change', () => localStorage.setItem('zoe.logger.cells', cellsSel.value));
    showProfile();
    // Android app only: phone-battery stop threshold of the native recorder (default 15 %, 6–50 % or Off;
    // the mandatory stop at 5 % cannot be switched off)
    const battSel = el('select', { class: 'input', id: 'lg-battery' });
    for (const v of BATTERY_STOP_CHOICES) battSel.append(el('option', { value: String(v) }, v === 'off' ? 'Off (only the mandatory 5 % stop)' : `${v} %`));
    battSel.value = String(batteryStopSetting() ?? 'off');
    battSel.addEventListener('change', () => setBatteryStopSetting(battSel.value));
    const battRow = isAndroidShell
      ? el('div', { class: 'toolbar' }, el('label', {}, 'Stop USB recordings at phone battery'), battSel)
      : null;

    const act = fn => async () => {
      try { say(''); await fn(); } catch (e) { say(e.message || String(e), true); }
      update(); refreshHistory();
    };
    const startBtn = el('button', { class: 'btn', id: 'lg-start', onclick: act(async () => {
      const intervals = profileSel.value === 'battery' ? { cells: Number(cellsSel.value) } : undefined;
      await ctl.start(profileSel.value, { intervals });
      say('Recording started.');
    }) }, '⏺ Start');
    const pauseBtn = el('button', { class: 'btn', id: 'lg-pause', onclick: act(() => ctl.pause()) }, '❚❚ Pause');
    const resumeBtn = el('button', { class: 'btn', id: 'lg-resume', onclick: act(() => {
      const st = ctl.status();
      if (!st.resumeNeedsConfirm) return ctl.resume();
      if (!st.reconnectReady) { say('Reconnect the adapter first (Connect), then confirm Resume.', true); return undefined; }
      // real vehicle after a lost connection: never resume without an explicit yes
      if (!confirm('The vehicle connection was lost during this recording.\n\nResume recording only if the reconnected adapter is on the SAME car. Resume now?')) {
        say('Recording stays paused.');
        return undefined;
      }
      return ctl.resume({ confirmReconnect: true });
    }) }, '▶ Resume');
    const stopBtn = el('button', { class: 'btn danger', id: 'lg-stop', onclick: act(async () => {
      const meta = await ctl.stop();
      say(!meta ? 'Stopped.' : meta.acq === 'native'
        ? `Recording saved — ${meta.committed.raw} responses, ${meta.status}.`
        : `Recording saved — ${meta.committed.samples} samples, ${meta.status}.`);
    }) }, '■ Stop');

    /* ---------- live status */
    const bgWarning = el('p', { class: 'hint', id: 'lg-bg-warning' }, BG_TEXT);
    const demoBanner = el('div', { class: 'warnbox', id: 'lg-demo', style: 'display:none' },
      'DEMO DATA — the demo connection SYNTHESIZES values. This recording is labelled "demo" in every row and in the file name; it contains no vehicle measurements.');
    const lossBox = el('div', { class: 'warnbox', id: 'lg-loss', style: 'display:none' });
    const notifBox = el('div', { class: 'warnbox', id: 'lg-notif', style: 'display:none' },
      'Android notifications are OFF for ZoeWeb: no recording notification is shown, and this recording can only be stopped here in the app. ' +
      'Allow notifications in the Android app settings to get the notification with its Stop button.');
    const statusGrid = el('div', { class: 'grid', id: 'lg-status' });
    const stat = (key, label) => {
      const v = el('div', { class: 'tile-value', 'data-k': key, style: 'font-size:20px' }, '—');
      statusGrid.append(el('div', { class: 'tile' }, el('div', { class: 'tile-label' }, label), v));
      return v;
    };
    const S = {
      state: stat('state', 'State'), conn: stat('conn', 'Connection'), source: stat('source', 'Data source'),
      dur: stat('dur', 'Duration'), samples: stat('samples', 'Samples'), saved: stat('saved', 'Saved to storage'),
      errors: stat('errors', 'Errors'),
    };
    const warnList = el('ul', { class: 'hint', id: 'lg-warnings', style: 'margin:6px 0;padding-left:18px' });
    const ratesBody = el('tbody', {});
    const ratesTable = el('table', { class: 'table', id: 'lg-rates' },
      el('thead', {}, el('tr', {}, el('th', {}, 'Request'), el('th', {}, 'ECU'), el('th', {}, 'Params'),
        el('th', {}, 'Configured'), el('th', {}, 'Actual (mean)'), el('th', {}, 'Count'))), ratesBody);
    const storageLine = el('p', { class: 'hint', id: 'lg-storage' }, '');
    const persistBtn = el('button', { class: 'btn', id: 'lg-persist', onclick: act(async () => {
      const r = await ctl.requestPersistence();
      say(r ? 'Persistent storage granted.' : r === null ? 'This browser cannot grant persistent storage.' : 'Persistent storage was not granted.', !r);
    }) }, 'Request persistent storage');

    let lastRatesSig = '';
    const update = () => {
      const st = ctl.status();
      const running = st.state === 'running', paused = st.state === 'paused', active = running || paused;
      const busy = st.state === 'starting' || st.state === 'stopping';   // native recorder only
      startBtn.disabled = active || busy || !st.connected;
      pauseBtn.disabled = !running;
      // after a vehicle link loss: no confirm dialog before the link is back
      resumeBtn.disabled = !paused || (st.resumeNeedsConfirm && !st.reconnectReady);
      stopBtn.disabled = !active;
      profileSel.disabled = cellsSel.disabled = battSel.disabled = active || busy;
      startBtn.title = st.connected ? '' : 'Connect first';

      S.state.textContent = busy ? (st.state === 'starting' ? '… Starting' : '… Stopping') : active ? (running ? '● Recording' : `❚❚ Paused${st.pauseReason && st.pauseReason !== 'user' ? ` (${st.pauseReason.replace(/_/g, ' ')})` : ''}`) : 'Idle';
      S.state.style.color = running ? 'var(--good)' : paused ? 'var(--warn)' : '';
      resumeBtn.textContent = st.resumeNeedsConfirm ? '▶ Resume (confirm)' : '▶ Resume';
      resumeBtn.title = st.resumeNeedsConfirm
        ? (st.reconnectReady ? 'Connection restored — confirm to continue recording' : 'Reconnect first, then confirm')
        : '';
      S.conn.textContent = st.connected ? 'Connected' : 'Disconnected';
      S.conn.style.color = st.connected ? '' : 'var(--bad)';
      S.source.textContent = active ? (st.source || '?') : (st.transport || '—');
      S.dur.textContent = active ? fmtDur(st.durationMs) : '—';
      S.samples.textContent = active ? String(st.samples) : '—';
      S.saved.textContent = active ? `${st.saved}${st.savedUnit ? ' ' + st.savedUnit : ''}${st.pending ? ` (+${st.pending} pending)` : ''}` : '—';
      S.saved.style.color = st.storageError ? 'var(--bad)' : '';
      S.errors.textContent = active ? String(st.errors + st.jobErrors) : '—';
      demoBanner.style.display = active && st.source === 'demo' ? '' : 'none';
      notifBox.style.display = (active || busy) && st.notificationsAllowed === false ? '' : 'none';
      bgWarning.textContent = st.acq === 'native' ? NATIVE_BG_TEXT : BG_TEXT;

      const loss = [];
      if (active) {
        if (st.storageError) loss.push(`Storage write failing: ${st.storageError}. Records are queued and retried.`);
        if (st.lost.samples || st.lost.events) loss.push(`${st.lost.samples} samples / ${st.lost.events} events could NOT be saved.`);
        const sl = st.sessionLoss;
        if (sl.discardedDecodes || sl.discardedJobs) loss.push(`${sl.discardedDecodes + sl.discardedJobs} acquisitions discarded after a connection change.`);
        if (sl.hookGaps) loss.push(`${sl.hookGaps} callback gap(s): acquisitions may be missing.`);
        if (sl.sinkErrors) loss.push(`${sl.sinkErrors} records failed to reach storage.`);
      }
      lossBox.replaceChildren(...loss.map(t => el('div', {}, '⚠ ' + t)));
      lossBox.style.display = loss.length ? '' : 'none';

      warnList.replaceChildren(...st.warnings.map(w => el('li', {}, `${new Date(w.t).toLocaleTimeString()} — ${w.text}`)));

      const rates = ctl.rates();
      const sig = JSON.stringify(rates);
      if (sig !== lastRatesSig) {
        lastRatesSig = sig;
        ratesBody.replaceChildren(...rates.map(r => {
          const slow = r.actualMs != null && r.actualMs > r.configuredMs * 1.5;
          return el('tr', {},
            el('td', { class: 'mono' }, r.job), el('td', {}, r.ecu), el('td', {}, String(r.parameters)),
            el('td', {}, fmtMs(r.configuredMs)),
            el('td', { style: slow ? 'color:var(--warn)' : '' }, fmtMs(r.actualMs)),
            el('td', {}, String(r.acquisitions)));
        }));
      }

      const sinf = st.storage;
      storageLine.textContent = isAndroidShell && ctl.native
        ? 'Storage: USB-adapter recordings are kept in the app\'s own database (SQLite) and keep recording with the screen off. ' +
          'Demo recordings still use the WebView storage (IndexedDB) for now. Both are deleted when the app is uninstalled or its data is cleared — export important recordings.'
        : sinf.backend === 'memory'
        ? '⚠ IndexedDB unavailable — recordings are kept in memory only and are LOST on reload.'
        : isAndroidShell
          ? `Storage: app-private WebView storage (IndexedDB) · used ${fmtBytes(sinf.usage)} of ${fmtBytes(sinf.quota)} · ` +
            'kept across app restarts and updates; deleted when the app is uninstalled or its data is cleared. ' +
            'Android WebView cannot mark it as persistent — export important recordings.'
          : `Storage: IndexedDB · used ${fmtBytes(sinf.usage)} of ${fmtBytes(sinf.quota)} · persistent: ${sinf.persisted === true ? 'yes' : sinf.persisted === false ? 'no (may be evicted under disk pressure)' : 'unknown'}`;
      persistBtn.style.display = sinf.persisted === true || isAndroidShell ? 'none' : '';
    };

    /* ---------- history */
    const histBody = el('div', { id: 'lg-history' });
    const selected = new Set();
    const delBtn = el('button', { class: 'btn danger', id: 'lg-delete', onclick: act(async () => {
      if (!selected.size) { say('Select recordings to delete first.', true); return; }
      if (!confirm(`Delete ${selected.size} recording(s) from this device? This cannot be undone.`)) return;
      await ctl.remove([...selected]);
      say(`Deleted ${selected.size} recording(s).`);
      selected.clear();
    }) }, 'Delete selected');
    const details = el('pre', { class: 'mono hint', id: 'lg-details', style: 'display:none;white-space:pre-wrap;max-height:300px;overflow:auto' });

    const doExport = (id, kind) => act(async () => {
      say('Exporting…');
      const r = await exportStored(ctl.backend, id, kind);
      if (isAndroidShell) {
        // Android app: save through the system document picker (no downloads in a WebView)
        say('Choose where to save ' + r.fileName + '…');
        const res = await saveViaAndroid(r);
        say(res.saved ? `Saved ${r.fileName} (${r.rows} rows).` : 'Export cancelled — nothing was saved.');
        return;
      }
      downloadChunks(r.chunks, r.fileName, r.mime);
      say(`Exported ${r.fileName} (${r.rows} rows).`);
    });

    let histSig = '';
    const refreshHistory = async () => {
      let list;
      try { list = await ctl.list(); } catch (e) { say('Cannot read stored recordings: ' + e.message, true); return; }
      const activeId = ctl.session?.id;
      const sig = JSON.stringify(list.map(m => [m.id, m.status, m.committed?.samples, m.committed?.raw, m.id === activeId]));
      if (sig === histSig) return;
      histSig = sig;
      for (const id of [...selected]) if (!list.some(m => m.id === id)) selected.delete(id);
      if (!list.length) { histBody.replaceChildren(el('p', { class: 'hint' }, 'No recordings stored on this device yet.')); return; }
      const t = el('table', { class: 'table' },
        el('tr', {}, el('th', {}, ''), el('th', {}, 'Start'), el('th', {}, 'End'), el('th', {}, 'Profile'),
          el('th', {}, 'Source'), el('th', {}, 'Samples'), el('th', {}, 'Status'), el('th', {}, 'Export')));
      for (const m of list) {
        const isActive = m.id === activeId;
        const cb = el('input', { type: 'checkbox', 'data-id': m.id, onchange: e => { e.target.checked ? selected.add(m.id) : selected.delete(m.id); } });
        cb.checked = selected.has(m.id);
        if (isActive) cb.disabled = true;
        const statusTxt = isActive ? STATUS_TEXT[m.status] : (STATUS_TEXT[m.status] || m.status);
        const bad = m.status === STATUS.INCOMPLETE || m.status === STATUS.INTERRUPTED;
        const native = m.acq === 'native';
        const discarded = native && m.discardedJobs ? ` · ${m.discardedJobs} discarded` : '';
        t.append(el('tr', { 'data-id': m.id, 'data-status': m.status },
          el('td', {}, cb),
          el('td', { class: 'hint' }, when(m.startedAt)),
          el('td', { class: 'hint' }, isActive ? '(active)' : when(m.endedAt)),
          el('td', {}, m.profileLabel || m.profile),
          el('td', { style: m.source === 'vehicle' ? '' : 'color:var(--warn)' }, m.source === 'demo' ? 'DEMO' : m.source || '?'),
          el('td', {}, native ? `${m.committed?.raw ?? 0} responses` : String(m.committed?.samples ?? 0)),
          el('td', { class: 'lg-status', style: bad ? 'color:var(--bad);font-weight:600' : '', title: (m.incompleteReasons || []).join('\n') }, statusTxt + discarded),
          el('td', {},
            el('button', { class: 'btn lg-csv', style: 'padding:4px 8px', onclick: doExport(m.id, 'csv') }, 'CSV'), ' ',
            el('button', { class: 'btn lg-ev', style: 'padding:4px 8px', title: 'Events (pauses, errors, disconnects) as CSV', onclick: doExport(m.id, 'events.csv') }, 'Events'), ' ',
            el('button', { class: 'btn lg-jsonl', style: 'padding:4px 8px', onclick: doExport(m.id, 'jsonl') }, 'JSONL'), ' ',
            el('button', { class: 'btn lg-info', style: 'padding:4px 8px', onclick: act(async () => {
              const meta = (await ctl.list()).find(x => x.id === m.id);
              const { manifest, ...rest } = meta || {};
              details.textContent = JSON.stringify({ ...rest, notices: manifest?.notices, dataLoss: manifest?.dataLoss }, null, 2);
              details.style.display = '';
            }) }, 'Details'))));
      }
      histBody.replaceChildren(el('div', { class: 'scroll-x' }, t));
    };

    /* ---------- assemble */
    c.append(
      section('Data Logger',
        el('p', { class: 'hint' },
          'Records diagnostic values to this device while connected. Read-only: only data-read requests are sent, ' +
          'never writes, resets or diagnostic-session changes. Recordings are saved continuously (every ~2 s) and survive a reload or crash up to the last save.'),
        el('div', { class: 'toolbar' }, el('label', {}, 'Profile'), profileSel),
        profDesc, cellsRow, ...(battRow ? [battRow] : []),
        el('div', { class: 'toolbar' }, startBtn, pauseBtn, resumeBtn, stopBtn),
        msg),
      section('Status',
        demoBanner, notifBox, lossBox, statusGrid,
        bgWarning,
        warnList),
      section('Acquisition rates', el('p', { class: 'hint' }, 'Measured mean interval between successful responses per request; requests share one bus, so actual rates are slower than configured when many parameters are logged.'),
        el('div', { class: 'scroll-x' }, ratesTable)),
      section('Recordings on this device',
        storageLine,
        el('div', { class: 'toolbar' }, persistBtn, delBtn,
          el('button', { class: 'btn', id: 'lg-refresh', onclick: act(() => { histSig = ''; return refreshHistory(); }) }, 'Refresh')),
        histBody, details),
    );

    ctl.init().then(() => { update(); refreshHistory(); }).catch(e => say(e.message, true));
    const off = ctl.onChange(() => update());
    const timer = setInterval(() => { update(); refreshHistory(); }, 1000);
    this._bindings.push({ field: { listeners: { delete() { off(); clearInterval(timer); } } }, listener: null });
    update();
  }
}
