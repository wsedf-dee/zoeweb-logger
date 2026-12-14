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
  - Each active recording holds a Web Lock, `zoeweb-logger-rec:<id>`. The lock is **granted before** the `recording` row is first written, and its mode is stored as `meta.lockMode` (`weblock` or `heartbeat`).
  - At app start, `recoverInterrupted()` checks every recording still marked `recording` or `paused`:
    - `weblock` rows: recovery takes the recording's lock with `ifAvailable`. If the lock is still held, the recording is alive and is left alone. Otherwise recovery keeps holding the lock while it re-reads and rewrites the row, so the check and the write are atomic.
    - `heartbeat` rows (no Web Locks): a heartbeat older than 10 minutes marks the row interrupted, re-checked on a fresh read just before the write. The limit is well above Chrome's roughly 1-minute throttling of hidden-tab timers.
  - Recovery changes only `status`, `endedAt` and `incompleteReasons`. Sample and event rows are never touched, and committed counts are only ever raised to what storage holds.
  - The committed data stays exportable. Only records queued since the last commit (at most about 2 s) are lost.
  - If the final status write at Stop fails after retries, the recording is reported `incomplete` (`finalWriteFailed`), never `complete`. The stored row still says `recording`, so the next start reports it `interrupted`.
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
- **Reconnect.**
  - **Real vehicle (and simulated) recordings never resume automatically by default** (`autoResumeVehicle: false`). After the reconnect, the recording stays paused, a single `reconnect_awaiting_confirmation` event and a warning are logged, and the button reads "Resume (confirm)".
    - Resuming needs a confirmation dialog ("only if the reconnected adapter is on the SAME car"), then `resume({ confirmReconnect: true })`. That resume is logged as `resume_confirmed`.
    - `resume()` without that flag throws, so the safeguard is enforced in the controller and not only in the UI.
    - A user Pause followed by Resume needs no confirmation.
  - **Demo recordings** resume automatically (`autoResumeDemo: true`, logged as `auto_resume`). Either policy can be changed with a controller option.
  - Every resume keeps the Phase 1 re-validation: the same source kind and an initialised link are required, and a new ELM327 instance is logged as `transport_reattached`.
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
| `npm test`: `test/phase2.test.mjs` | 14 | pass; also passes with a Web Locks implementation present (the lock manager is injected, so results do not depend on the runtime) |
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
  - In Node, a disconnect pauses a demo recording and the reconnect auto-resumes it.
  - In Node, with a `SerialTransport` subclass standing in for the vLinker (a test double driven by the demo simulator), the recording is classified as vehicle. The reconnect does **not** resume it, `resume()` without confirmation throws, and a confirmed resume works. Both policies can be switched in either direction.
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
  - There is no automatic reconnect. Real vehicle recordings also need a confirmed Resume after the reconnect.
  - The confirmation dialog for real vehicles is not covered by the browser tests, because they cannot open a Web Serial port. The controller-level enforcement is covered in Node.
- **Single tab.** One recording per tab. Two tabs recording from demo would work, but Web Serial allows only one tab per port.
- **Quota handling** relies on the browser's `QuotaExceededError`. Eviction without persistent storage is possible, and is reported only as "persistent: no".
- **Export memory.** Exports are built in memory as Blob chunks, read page-wise from IndexedDB. Very long recordings (millions of rows) produce large downloads, and no streaming to disk is used.
- **Acquisition timing.** Rates are measured from host decode times. ECU acquisition time is still unavailable (see Phase 1 §2.3).
- **Out of scope:** charts and advanced battery calculations (as requested), plus import and re-open into a viewer. "Reopen" means Details plus export.

## 4. Hardening review (Phase 2)

| # | Confirmed bug | Fix | Regression test |
|---|---|---|---|
| 1 | **Crash-recovery test depended on the runtime.** Where `navigator.locks` exists (browsers, some Node builds), recovery took the lock path, and the test's "fresh heartbeat means untouched" step failed. Reproduced with a spec-like LockManager. | The lock manager is passed in explicitly (`Recorder({locks})`, `recoverInterrupted({locks})`, taken from the controller `env`). There are separate deterministic tests for the heartbeat and Web Locks paths, plus a `FakeLocks` helper. | `crash recovery (heartbeat mode…)`, `crash recovery (Web Locks)…` |
| 2 | **Lock granted after `begin()` returned.** The `recording` row existed without a held lock, so recovery in that window (for example from another tab) marked an **active** recording `interrupted` and overwrote its row. Reproduced. | `begin()` waits for the lock grant **before** writing the row. Recovery takes the lock with `ifAvailable` and holds it while it re-reads and writes. | `recorder lock timing…` |
| 3 | **Lock leaked.** `dispose()` or `finish()` before the grant left the lock held until page unload, and a `begin()` whose first write failed never released it. Reproduced. | A release flag makes a late grant return at once. `begin()` releases the lock on write failure. | `recorder lock timing…` |
| 4 | **Flush timer leaked.** A `dispose()` while `begin()` was pending left the flush interval running, which kept the Node process alive. Found while testing #3. | No timer is started once disposed. | `recorder lock timing…` (the suite would hang without the fix) |
| 5 | **Final status write failure was reported as `complete`** while storage still said `recording`. Reproduced. | The write is retried. On failure the recording is reported `incomplete`, with `finalWriteFailed` and a reason. | `final status write failure…` |
| 6 | **Real vehicle recordings resumed automatically** after a USB reconnect, as designed in the first Phase 2 version. This is now treated as a safety issue. | Off by default for vehicle and simulated sources; an explicit confirmation is enforced in the controller. Auto-resume stays on for Demo. | `vehicle source: reconnect does NOT auto-resume…`, `auto-resume policy…` |

**Also verified, no change needed:**
- An IndexedDB batch and its metadata commit in one transaction, so committed counts equal the stored rows (tested).
- Recovery never alters sample or event rows (the tests deep-compare them before and after).
- Write and quota errors are retried, logged as events and shown in the UI. An overflowing queue gives counted losses and `incomplete`. Incomplete and interrupted recordings are tagged in the file name and the JSONL manifest.
- `recoverInterrupted` now also recounts events and never lowers a committed count.

## 5. Standalone build (`dist/zoeweb.html`)

`npm run build` (existing esbuild script, unchanged) produces one self-contained HTML file:
- the app and logger JS are inlined;
- the CSS is inlined;
- the favicon is a `data:` URI;
- all 169 CanZE database files for ZOE, ZOE_Ph2, Twizy and Twingo_3_Ph2 are embedded (gzip + base64) and read from memory, without `fetch()`.

`npm run test:standalone` builds the file and runs `test/browser/standalone.browser.mjs`. That test:
- opens the file via `file://` in Chromium with an on-disk profile (real IndexedDB, real Web Locks), the browser set offline, and every non-`file:` request aborted and logged;
- connects the demo, records with each profile (Start, Pause, Resume, Stop) and downloads CSV and JSONL;
- surfaces a storage failure (a real IndexedDB write is rejected), reloads mid-recording (the recording becomes interrupted) and fully restarts the browser on the same profile (all recordings and counts survive, and the CSV is byte-identical after the restart);
- checks that Web Serial is still offered.

Results:
- **Network requests:** 0.
- **Other `file://` loads:** 0.
- **External references left in the HTML:**
  - the CanZE credit link in the footer (only followed if clicked);
  - `<link rel="manifest" href="manifest.webmanifest">`, which has no effect from `file://` and was not requested in the test;
  - the service-worker registration, which is skipped on `file://`.

Not verified here: the vLinker FS and the car (no hardware attached); and Windows Chrome/Edge. The `file://` tests ran on Linux Chromium; Windows-specific behaviour, such as profile storage location and USB power management, is untested.

## 6. Field review of the first vehicle logs (ZE40 2017, vLinker FS, Windows Chrome)

Five JSONL exports were checked: two driving, one charging and two battery logs (2026-12-09).
- **What was confirmed:**
  - format, ordering, counts, timing and source labelling;
  - read-only job keys;
  - all 96 cells decode correctly: their sum matches the LBC sum field within 0.8 V, and the EVC pack voltage and the LBC min/max agree.
- **Confirmed problems, now fixed:**

| # | Field evidence | Fix |
|---|---|---|
| 1 | **Unplugged USB not detected.** The user pulled the plug at 18:42:56. All later requests failed (one "empty/invalid answer", then 48× `UnknownError: An unknown system error has occurred.`). The recording stayed "running" for 17 s and wrote error rows; Stop then reported it `complete`. | (a) `main.js` listens to the Web Serial `disconnect` event for the open port and calls `app.disconnect()`, so the session pauses with `transport_disconnected`. (b) Independently, the session classifies DOMException link errors (`NetworkError`, `UnknownError`, `InvalidStateError`, `NotFoundError`, `NotReadableError`; never an `ElmError` such as NO DATA) as `transport_failure`: it logs an event and pauses at once. Resume is refused until a new link exists (reconnect), then needs the vehicle confirmation. |
| 2 | **A recording with a lost link was reported `complete`.** | The recorder counts link-loss pauses and `host_gap` events (`meta.gaps`). Any such gap makes the recording `incomplete`, with times and reasons, `-INCOMPLETE` in the file name and `storage.gaps` in the manifest. |
| 3 | **Exports did not identify the build** (`appVersion` was a static constant). | The build writes `window.__ZOEWEB_BUILD__` (`git describe --always --dirty` plus date), and the manifest carries `build`. Unbundled runs report `version: "dev"`. |
| 4 | **BCB mains phase voltages (793 `22502C/D/E`) were constant 0 V.** The raw value was 32000 (the offset) in all 84 reads, during 3-phase charging at about 12 A per phase. | Removed from the charging profile, which is now 34 SIDs / 24 jobs. |
| 5 | **The manifest timing text referred to "Phase 1".** | Reworded. |

- **Not changed:**
  - ~~The battery serial number is still exported~~ — removed 2026-12-11 at the owner's request: the Battery analysis profile no longer reads LBC `2162`, and `resolveProfile()` rejects any `d:7bb.2162` entry in any profile (`IDENTIFYING_DATA`). Recordings made before that change still contain it.
  - The BCB answered without a diagnostic session; the `guard_warning` is kept, as it is harmless.
- **Tests:**
  - Node: an unplug test double whose writes reject with `UnknownError` (the field case); it fails on the old `session.js`. Also NO DATA keeps a recording running, host gaps make it incomplete, and the profile change is covered.
  - Browser: a fake Web Serial port driven through the real `SerialTransport` and `Elm327`, both **with** the Chrome `disconnect` event and with write failures only. Each test covers pause, reconnect, dismissing and then accepting the confirmation, and an `INCOMPLETE` export.
  - Real hardware re-test: pending (repeat the unplug on the laptop).

### 6.1 Second field review (unplug re-test, build `b49039a`)

Both unplugs were detected through the Chrome `disconnect` event. The recordings paused with no rows while unplugged, resumed only after confirmation, and were exported as `INCOMPLETE`. Two minor issues were fixed:

| # | Field evidence | Fix |
|---|---|---|
| 1 | A `host_gap` of 12.2 s (`hidden: false`) was counted while the recording was **paused**. The blocking Resume `confirm()` dialog stalled the timers; no data was lost, but the gap appeared in `incompleteReasons` and as a warning. | `host_gap` now carries `state`. Only a gap while `running` warns and counts in `meta.gaps` (marks incomplete). A gap while paused is logged for information only. |
| 2 | 3× `resume_refused transport_not_initialized`: "Resume (confirm)" was pressed before Connect, so the dialog was shown and then the resume failed. | Resume is disabled while a vehicle resume needs confirmation and the link is not back (tooltip "Reconnect first, then confirm"). The click handler checks this too, without the dialog. |

- **Tests:** a Node test for a paused vs a running timer gap through the controller, a recorder test for a paused `host_gap`, and a browser test asserting Resume is disabled until reconnect and that no `resume_refused` is exported.
- **Real hardware re-test of these two:** pending.
