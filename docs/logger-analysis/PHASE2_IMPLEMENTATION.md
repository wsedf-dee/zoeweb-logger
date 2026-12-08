# ZoeWeb Data Logger — Phase 2 (UI, IndexedDB persistence, export, history)

Based on the unmerged Phase 1 branch `claude/diagnostic-parameter-analysis-oa8h2t`
(PR #1). Phase 1 behaviour is unchanged; the only Phase 1 code change is an
optional `sink` plus a public `logEvent()` on `LoggerSession`.

Target: Renault Zoe Q90 ZE40 (2017), Vgate vLinker FS USB, Windows Chrome/Edge (Web Serial).
**Not yet run against the vehicle.** Every test uses the bundled DemoTransport, which synthesizes values, or scripted fakes.

## 1. What was added

| File | Role |
|---|---|
| `js/logger/storage.js` | `IdbBackend` (IndexedDB: `sessions`, `samples [sessionId,seq]`, `events [sessionId,seq]`) and `MemoryBackend` (tests and fallback; failure and quota injection) |
| `js/logger/recorder.js` | Batched persistent writer, crash recovery (`recoverInterrupted`) and status model |
| `js/logger/export.js` | CSV / events CSV / JSONL export **read from storage** in pages of 2,000 |
| `js/logger/controller.js` | App-level `LoggerController`: one recording at a time, app context, auto-resume, host-gap detection, wake lock, persistent-storage request, acquisition rates |
| `js/screens/logger.js` | "Data Logger" screen: controls, status, rates and history |
| `js/main.js` | +8 lines: registers the screen, creates `app.logger` and calls `init()` at start |
| `js/logger/session.js` | Adds the optional `sink` and `logEvent(type, detail)` |
| `css/app.css` | +1 rule: `.btn:disabled` |

There are no ECU database, ELM327, transport, Poller or guard changes, and no new dependencies.

### 1.1 Persistence

- **Write pattern.** The session hands every sample and event to the recorder's sink. The recorder writes them in batches every 2 s, or as soon as 500 records are queued.
- **Atomic commits.** Each batch is one IndexedDB transaction together with the session metadata. Therefore `meta.committed.{samples,events,lastSampleSeq}` always matches what is on disk, and the heartbeat is refreshed with every write.
- **Start-up check.** The session record is written *before* acquisition starts. If that write fails, nothing is polled and the UI shows the error.
- **Failed writes.** The batch stays queued and is retried with backoff (2 s doubling to a 30 s cap). Each failure is:
  - counted in `meta.lost.writeFailures`;
  - stored in `meta.storageErrors` (up to 20 kept);
  - shown in the UI;
  - logged as a `storage_error` event (and `storage_recovered` once writes work again).
- **Storage full for a long time.** When the queue reaches 200,000 records, newer records are refused. The loss is counted in `meta.lost.samples` and `meta.lost.events`, a `storage_overflow` event is logged, and the recording finishes as `incomplete`.
- **Crash or reload detection.**
  - Each active recording holds a Web Lock, `zoeweb-logger-rec:<id>`.
  - At app start, `recoverInterrupted()` checks every recording still marked `recording` or `paused`. If no lock is held for it, the recording is marked `interrupted`; without Web Locks, a heartbeat older than 60 s triggers the same.
  - The committed data stays exportable. Only records queued since the last commit (at most about 2 s) are lost.
- **Status values.**

  | Status | Meaning |
  |---|---|
  | `recording`, `paused` | Recording is active |
  | `complete` | Nothing at all was lost |
  | `incomplete` | Stopped, but `incompleteReasons` lists what was missing or why the recording stopped |
  | `interrupted` | The page died before Stop |

- **Memory.** With a sink, the in-memory ring buffers only hold a display window. Their overflow is therefore not reported as data loss. Sink exceptions are counted in `dataLoss().sinkErrors` and never thrown.

### 1.2 UI ("Data Logger" in the sidebar)

- **Controls.**
  - Choose a profile: Driving, Charging or Battery analysis.
  - For the Battery profile, choose the cell-voltage interval (5, 10, 15, 30 or 60 s).
  - Start, Pause, Resume and Stop. Start is disabled until the app is connected.
- **Status.**
  - Tiles: state (including the pause reason), connection, data source, duration, sample count, records saved plus pending, and errors.
  - A red **DEMO DATA** banner for demo recordings.
  - A data-loss box covering storage failures, unsaved records, discarded acquisitions and callback gaps.
  - A timestamped list of warnings.
  - A permanent warning that background tabs and sleep stop acquisition.
- **Acquisition rates.** For each request: ECU, number of parameters, configured interval, measured mean interval between successful responses (highlighted if more than 1.5× the configured interval), and count.
- **History.** Each row shows start, end, profile, source (DEMO highlighted), samples saved and status. INCOMPLETE and INTERRUPTED are shown in red, with the reasons as a tooltip. Each row has buttons for CSV, Events (CSV), JSONL and Details. Below the table:
  - storage usage and quota, plus the persistence state;
  - a "Request persistent storage" button;
  - "Delete selected", which asks for confirmation first.
- **Recording survives navigation.** The recording belongs to `app.logger`, so it keeps running when you navigate to other screens.

### 1.3 Export (from IndexedDB)

- **Columns.** The columns and JSONL records are identical to Phase 1:
  - `host_time_*`, `time_basis`, `source`, `ecu`, `sid`, `unit`, `quality`, `fresh`, `job` and `error`;
  - one `record` key per JSONL line.
- **Same bytes.** A CSV exported from storage is byte-identical to the Phase 1 in-memory CSV (this is tested).
- **JSONL manifest.**
  - It is the stored Phase 1 manifest plus a `storage` block: status, `incompleteReasons`, committed counts, losses, storage errors, `endedAt` and the last heartbeat.
  - For incomplete or interrupted recordings it adds an `INCOMPLETE RECORDING (status: …)` notice.
  - Interrupted recordings have no final manifest, so one is rebuilt from the metadata.
- **File names** carry `-DEMO`, `-SIMULATED` and `-INCOMPLETE` tags, for example `zoeweb-charging-DEMO-INCOMPLETE-20261208T101500Z.jsonl`. CSV has no comment line (it would break CSV readers), so for CSV the file name and the Events/JSONL files carry the incomplete marking.

### 1.4 Integration and safety

- **App context.** `LoggerSession` receives the live `app`, `app.poller` and `app.db`.
  - The app's single Poller is reused: one job per request, shared with screens, sequential.
  - The Phase 1 guard is unchanged: only `21xx` and `22xxxx` reads plus free frames are allowed; writes, resets and session changes are refused.
  - The Node lifecycle tests check that every diagnostic request actually sent to the (demo) ELM327 is a `21xx`/`22xxxx` read.
- **Disconnect** (USB unplug or the Disconnect button): the session pauses with `transport_disconnected`, and nothing is recorded as fresh.
- **Reconnect.** When the app reconnects with the **same** source kind, the controller resumes automatically. The new ELM327 instance is logged as `auto_resume` and `transport_reattached`, with the same Phase 1 re-validation. A different source kind (demo vs vehicle) is refused and the recording stays paused.
- **Database or car change** (Settings, or auto-detect): the session stops itself with `database_changed` or `poller_replaced`, and the recording is finalized as `incomplete`.
- **Demo vs vehicle.** The source is locked per recording and appears:
  - in every row;
  - in the history and the banner;
  - in the manifest notices;
  - in the file name.

### 1.5 Browser and PWA reliability

- **Hidden tab.** `visibilitychange` logs `host_hidden` or `host_visible` events and flushes on hide.
- **Timer gaps.** A gap above 5 s (throttled tab or sleeping computer) logs a `host_gap` event with its length and shows a warning saying that no data was acquired in that gap. We never assume polling continued.
- **Page close.** `pagehide` logs `page_hide` and attempts a best-effort flush. The app itself closes the port on `pagehide`, as before.
- **Screen wake lock.** Requested while recording and re-acquired when the tab becomes visible.
- **Persistent storage.** `navigator.storage.persist()` is requested at the first recording and from the button. A refusal is reported, with advice to export important logs.
- **Windows advice** in the UI: use Chrome or Edge with the vLinker FS on USB, keep the tab visible, and disable sleep and USB selective suspend for long charging logs.

## 2. Tests

| Suite | Tests | Result |
|---|---:|---|
| `npm test`: Phase 1 suites (guard, profiles, buffer/serialize, session, demo integration, hardening) | 52 | pass |
| `npm test`: `test/phase2.test.mjs` | 9 | pass |
| `npm run test:browser`: `test/browser/logger.browser.mjs` (Chromium, real IndexedDB, local HTTP server) | 5 | pass |
| `npm run build` (single-file `dist/zoeweb.html`) | — | pass; also checked manually under `file://` (battery profile at a 5 s cell interval, IndexedDB, no page errors) |

Phase 2 tests cover:

- **Persistence.** Batched writes, committed counts equal stored rows, CSV from storage is byte-identical to the in-memory CSV, and the JSONL manifest/order/columns.
- **Storage failures.**
  - Injected `QuotaExceededError`s are retried, reported and recovered with no loss.
  - A permanently full store gives `incomplete` status, counted losses, a `-INCOMPLETE` file name and a notice.
  - In the browser, `IDBObjectStore.put` is patched to throw `QuotaExceededError`; the UI warning appears and the recording recovers.
- **Crash recovery.**
  - In Node, the tab death is simulated: the recording becomes `interrupted` and its committed data is exportable.
  - In the browser, a real `page.reload()` mid-recording gives an INTERRUPTED row, a warning, and CSV/JSONL with `-INCOMPLETE`.
- **Lifecycle and UI.**
  - Start is refused while disconnected, and when the first storage write fails no job is subscribed.
  - Pause, Resume and Stop work; paused means zero new samples.
  - The recording survives screen navigation; the rates table and the demo banner appear.
  - Delete selected removes the recording.
- **Connection loss.**
  - In Node, a USB-style disconnect pauses the recording and the reconnect auto-resumes it.
  - In the browser, the Disconnect button gives "Paused (transport disconnected)" and Connect resumes it.
  - A database switch finalizes the recording as incomplete.
- **Existing functionality.** The browser visits Dashboard, Driving, Battery, Charging, Fault codes, Backups, All data, Settings and Logger with the demo connection, with no page errors. The 404s that the database loader causes when probing optional per-ECU CSVs are pre-existing and filtered out.

To run the browser tests, use `npm run test:browser`. It needs Playwright and Chromium, resolved from `NODE_PATH` or `/opt/node-tools`; the tests skip when Playwright is missing. It is not added as a dependency.

## 3. Known limitations

- **No vehicle validation yet.** Real Web Serial disconnects, vLinker FS behaviour, Windows sleep and USB suspend, and real response rates have not been observed. Demo latency is not representative of the vehicle.
- **Background tabs and sleep stop acquisition.** This is detected and logged, not prevented. A long charge log needs a visible tab and an awake PC.
- **Loss at a crash.** Up to about 2 s of records (one flush interval) can be lost when the tab is killed. `pagehide` flushes on a best-effort basis only.
- **Cause of a disconnect.**
  - A USB unplug is detected via the app's existing handling (`elm.initialized` or the Poller stopping).
  - If the transport fails silently without the app noticing, the session only sees job errors (which are logged).
  - Auto-resume requires the user to reconnect; there is no automatic reconnect.
- **Single tab.** One recording per tab. Two tabs recording from demo would work, but Web Serial allows only one tab per port.
- **Quota handling** relies on the browser's `QuotaExceededError`. Eviction without persistent storage is possible, and is reported only as "persistent: no".
- **Export memory.** Exports are built in memory as Blob chunks, read page-wise from IndexedDB. Very long recordings (millions of rows) produce large downloads, and no streaming to disk is used.
- **Acquisition timing.** Rates are measured from host decode times. ECU acquisition time is still unavailable (see Phase 1 §2.3).
- **Out of scope:** charts and advanced battery calculations (as requested), plus import and re-open into a viewer. "Reopen" means Details plus export.
