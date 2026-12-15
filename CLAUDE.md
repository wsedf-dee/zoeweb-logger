# ZoeWeb Logger Android - Claude Code rules (Phase C)

## Scope and source
- Repository: `wsedf-dee/zoeweb-logger` (fork of `pjpetrov/zoeweb`, GPL-3.0). Target: Xiaomi 14T Pro / HyperOS 3, Vgate vLinker FS USB via USB-C OTG, Renault Zoe Q90 ZE40 (2017).
- Preserve the existing Windows Chrome/Edge Web Serial app, standalone HTML build, Phase 1 read-only guard and Phase 2 Data Logger. Do not rewrite or fork the JS diagnostic engine.
- Android code lives in `android/`; shared web source stays in place. Phase A (PR #3) and Phase B (PR #4) are merged into `main`. **Phase C is the current phase** (section below). The Phase D requirements in `docs/ANDROID_PHASES_BCD.md` are **out of scope now**; do not implement speculative scaffolding for them.

## Branch and baseline
- Baseline: `main` at commit `b1b929d` (2026-12-14). Merged into `main`:
  - PR #1 (Phase 1, merge `cda37fb`)
  - PR #2 (Phase 2, merge `cf167b0`)
  - PR #3 (Android Phase A, head `26e1efc`, merge `14aa2b1`)
  - PR #4 (Android Phase B, head `855242b`, merge `b1b929d`)

  Earlier baselines (`8f62772`, `cf167b0`) are superseded; do not base work on them.
- Working branch: the branch the session is allowed to push to (for example `claude/<session-name>` in a cloud session), or `claude/android-phase-c` / `feature/android-phase-c` with push rights. It starts from `b1b929d` (or a later reviewed `main`) and contains only Phase C changes on top.
- At the start of Phase C, add a baseline note to `android/BASELINE.md`: `main` commit, PR #3/#4 merged, and the commit Phase C started from.
- Do not merge, rebase, close, approve or push to `main` or other people's/phase branches unless the owner explicitly asks in the conversation. Review and merging stay with the owner. Do not deploy or publish automatically.

## Code map (as of `b1b929d`)
Read the relevant files directly; this map only says where things are. Keep it updated when files move.
- Entry and wiring: `index.html`, `js/main.js` (App, screen list, transport selection, `sw.js` registration at the end of the file), `sw.js`, `manifest.webmanifest`.
- Device layer: `js/device/transport.js` (Web Serial, WebSocket/SPP bridge, BLE transports: the contract a Phase B native transport must match), `js/device/elm327.js` (ELM327 driver), `js/device/demo.js` (simulated Demo device).
- Core engine: `js/core/poller.js` (request scheduler), `js/core/fields.js`, `js/core/sid.js`, `js/core/virtual.js` (field decoding), `js/core/ecus.js` (ECU registry, CanZE databases from `assets/`), `js/core/embedded.js` (inlined assets for the standalone build), `js/core/detect.js` (car detection), `js/core/uds.js` (DTC read/clear, sessions, raw requests), `js/core/ddt.js` + `js/core/unzip.js` (DDT4All engine, user-supplied files), `js/core/journal.js` (journaled ECU writes).
- Logger (Phase 1/2): `js/logger/guard.js` (read-only guard), `session.js`, `profiles.js` (Zoe Ph1 / Q90 profiles), `controller.js` (one active recording per App), `recorder.js` + `storage.js` (IndexedDB persistence), `buffer.js`, `serialize.js`, `export.js` (CSV/JSONL chunks; the Android SAF export hooks in here), `index.js`. Screen: `js/screens/logger.js`.
- Screens: `js/screens/screens.js` (dashboard/driving/battery/charging/... and base `Screen`), `alldata.js`. Write/intervention screens to hide or disable on Android: `dtc.js` (DTC clear), `service.js` (sessions, resets, IO control, routines), `pro.js` (raw console, sessions, routines, DTC-setting control), `expert.js` (DDT4All writes), `backups.js` (restore = write). UI toolkit: `js/ui/widgets.js`, styles in `css/`.
- Build and CI: `build/build.mjs` → `dist/zoeweb.html` (standalone single file); `.github/workflows/release.yml` (build artifact), `pages.yml` (GitHub Pages).
- Tests: `test/*.test.mjs` (Node, `npm test`), `test/browser/*.browser.mjs` (Playwright, `npm run test:browser`, `npm run test:standalone`), helpers in `test/helpers.mjs`.
- Docs: `docs/logger-analysis/` (parameter inventory, polling and logger architecture, Phase 1/2 implementation notes), `docs/ANDROID_PHASES_BCD.md` (source requirements for phases B-D), `docs/ANDROID_PHASE_C_DESIGN.md` (Phase C design note, approved 2026-12-14: B2 after an A/B spike).
- Not part of the app: `tools/` (DDT finder, SPP bridge helper), `screenshots/`.
- Android integration in the web app: `js/platform/android.js` (shell detection, hidden write screens, transport choice (Demo or USB), export protocol); hooks in `js/main.js` and `js/screens/logger.js`. Tests: `test/android-shell.test.mjs`, `test/browser/android.browser.mjs` (simulated shell, not a device test).
- Android app: `android/` (`README.md` build + T01-T15 steps, `COMPATIBILITY.md`, `BASELINE.md`). Kotlin in `android/app/src/main/java/io/github/wsedfdee/zoeweblogger/`: `MainActivity.kt`, `web/` (origin + URL policy, `LocalWebChromeClient.kt`: JS dialogs for the local origin only), `export/` (SAF export channel), `usb/` (USB Diagnostics), `serial/` (native read-only filter `ReadOnlyFilter.kt`, `SerialSession.kt` (the only path to the port), `PortOwner.kt` (Phase C: the one process-wide port holder and I/O thread), `SerialBridge.kt` (`ZoeWebUsb` channel; holds a `PortOwner` lease), `UsbPorts.kt` (finding/opening the adapter, shared with the recording service), `SerialProtocol.kt`), `recording/` (Phase C: `RecordingService.kt` (connectedDevice FGS, notification, wake lock, battery/storage monitoring), `RecordingEngine.kt` (runs the state machine's commands, writer), `RecordingRuntime.kt` (process-wide store + engine, recovery from `ZoeWebApp.kt` at process start), `RecordingStateMachine.kt`, `BatteryPolicy.kt`; `store/` = `RecordingStore.kt` interface + `SqliteRecordingStore.kt` (one transaction per batch, recovery of interrupted sessions); `RecorderProtocol.kt` + `RecorderChannel.kt` (Phase C step 6: third origin-restricted channel `ZoeWebRec`: job plan + control + history reads only, no ELM/ECU text; started from `MainActivity`, which also asks for POST_NOTIFICATIONS); store, engine and channel tests run on Robolectric), `acq/` (Phase C B2 native acquisition, used by the recording service: `JobPlan.kt` (validated read-only plan), `Scheduler.kt` (Poller timing), `ElmDriver.kt` (the logger subset of `elm327.js`, raw results), `Acquisition.kt` (the loop), `ElmLink.kt` + `PortElmLink.kt` (link over a `PortOwner` lease, I/O-thread time stamps)). Spike build type only: `android/app/src/spike/` (throw-away, removed before the Phase C PR). JS side of the USB transport: `js/platform/android-usb.js` (tests `test/android-usb.test.mjs`). JS side of the native recorder: `js/platform/android-recorder.js` (`ZoeWebRec` client, `NativeBackend` read access, `AndroidLoggerController` facade with the `LoggerController` surface; tests `test/android-recorder.test.mjs`) and `js/logger/raw-decode.js` (job plan + raw rows → logger records through `fields.js`, formatVersion 3; tests `test/raw-decode.test.mjs`, equivalence with the live `LoggerSession`). Shared plan fixture `test/fixtures/job-plans.json` (Node builds it, JVM `JobPlanTest.kt` parses it). Shared read-only vectors: `test/fixtures/readonly-filter-vectors.json` (Node: `test/readonly-filter-vectors.test.mjs`, JVM: `ReadOnlyFilterTest.kt`). Shared scheduling vectors `test/fixtures/scheduler-vectors.json` (Node: `test/scheduler-vectors.test.mjs` against the real Poller, JVM: `SchedulerTest.kt`) and synthetic ELM transcripts `test/fixtures/elm-transcripts.json` (Node: `test/elm-transcripts.test.mjs` against `elm327.js`, JVM: `ElmTranscriptTest.kt`). Web source is copied in at build time by the `copyWebAssets` Gradle task, never duplicated.

## Android support
- `minSdk 29` (Android 10), decided by the owner on 2026-12-11; Android 8-9 (API 26-28) support was dropped. Below Android 10 is unsupported and the APK does not install there. Do not add code paths or tests for API < 29.
- Select current supported `compileSdk`/`targetSdk` independently of `minSdk`; use API-level guards and correct permission rules. Pin dependencies (including `usb-serial-for-android`) and check their minimum SDKs.
- `targetSdk 35+` enforces edge-to-edge: apply system bar / display cutout insets to the WebView container so no UI is hidden behind status or navigation bars.
- Maintain `android/COMPATIBILITY.md`: API 29, 30, 31/32, 33, 34, 35, 36 as available; mark each check PASS/FAIL/SKIP/NOT TESTED, distinguishing emulator from physical device. Priority gates: Xiaomi physical device (API 36) and the API 29 emulator (minimum supported version). A recent-API emulator (35 or 36) is optional. Do not claim unsupported devices tested.

## Phase A (done, PR #3, merged)
1. Create a Kotlin Android Studio/Gradle project under `android/` producing an installable debug APK; keep the web/standalone build working. Copy web assets into the APK with a Gradle task from the existing source tree; do not commit a duplicated copy of the web source.
2. Bundle ZoeWeb UI, JS, CSS and ECU databases offline. Use `WebViewAssetLoader` with the **fixed origin `https://appassets.androidplatform.net`**; no permissive `file://` access (also needed for ES modules and `isSecureContext`). Enable JavaScript/DOM storage only as needed.
   - The origin is permanent: IndexedDB data is bound to it, and the Phase C migration depends on it. Changing it requires an explicit migration plan.
   - Do not register `sw.js` inside the Android WebView (assets are already local; a service worker cache can serve stale code after an app update). Achieve this without changing behavior of the browser/standalone app.
   - Navigation: only the local origin loads inside the WebView. Every other `http(s)` link (e.g. CanZE/GitHub credits) opens in the external browser via an explicit intent; all other schemes are blocked.
3. Verify Demo mode, Data Logger controls, real IndexedDB persistence across Activity/app restart, session history and CSV/JSONL export via Android Storage Access Framework (`ACTION_CREATE_DOCUMENT`). No broad storage permission.
4. Implement Android USB Host enumeration, attach/detach and permission grant/deny, with version-safe `PendingIntent` (explicit intent with `setPackage`; `FLAG_MUTABLE` where the system must add extras, API 31+), receivers registered not-exported (API 33+ `RECEIVER_NOT_EXPORTED`) and correct `android:exported`. Declare USB Host feature as optional so Demo works without OTG. Do not put guessed VID/PID values in `device_filter.xml`.
5. Show actual VID/PID, USB interfaces/endpoints, permission state, candidate `usb-serial-for-android` driver/ports (probe only, never open) and errors in a native USB Diagnostics view. Do not guess vLinker chipset or device identifiers. Offer opt-in redacted diagnostic export; redaction removes at least the USB serial number and any other device-unique identifier.
6. **Do not open serial ports, transmit AT/ELM327/ECU commands, implement a JS/native transport bridge, foreground service, battery cutoff or Google Drive integration in Phase A.** (Phase B lifts the first three under the rules below; the rest stay out of scope.) The export-only channel below is the single permitted exception and is not a transport.

### Permitted export-only JS-to-Kotlin channel
- Purpose: save CSV/JSONL produced by the Data Logger via SAF `ACTION_CREATE_DOCUMENT`. Nothing else.
- Origin-restricted: use `WebViewCompat.addWebMessageListener` with allowed origin rule `https://appassets.androidplatform.net` only (no `addJavascriptInterface`, which cannot be origin-restricted). If the WebView lacks this feature, export reports a clear error; never fall back to an unrestricted interface.
- Validated payload: allowed MIME types `text/csv` and JSONL (`application/x-ndjson`/`application/jsonl`) only; sanitized suggested file name; maximum payload size enforced; text only.
- The channel carries no USB, serial, ELM327 or ECU commands and exposes no other native API. The user chooses the destination in the system document picker; the app writes only to the returned content URI.

## Phase B (done, PR #4, merged): native USB serial transport
These rules stay in force in later phases. Source requirements: `docs/ANDROID_PHASES_BCD.md`, Phase B. Device facts come only from the owner's T13 report: vLinker FS, VID:PID `0x0403:0x6015`, driver `FtdiSerialDriver`. Serial communication was verified on the Xiaomi + vLinker FS (B01-B07 PASS, `android/COMPATIBILITY.md`); other adapters remain UNVERIFIED.
1. **Native read-only filter first.** It lives in Kotlin and checks every line before it reaches the USB port. JS cannot configure or bypass it, and it has its own JVM tests. A shared test-vector file is checked by both the JVM tests and the Node tests against `js/logger/guard.js`, so the two rule sets stay the same. The filter sees ELM327 text lines, so it decides by line:
   - AT commands: only an explicit allow-list of the commands `js/device/elm327.js` uses for init, addressing and passive monitoring, plus harmless identification (`ati`, `at@1`, `atdp`, `atrv`). Rejected: baud change, programmable parameters, anything that stores settings, and every AT command not on the list.
   - CAN data lines (CAF0 framing): only an ISO-TP single frame whose payload `classifyRequest()` allows (`21 xx`, `22 xxxx`). First/consecutive/flow-control frames and every other service are rejected. The `10 C0` ECU probe of the Service screen is rejected too: ECU scanning is not available on Android.
   - Empty line (stops `atma` monitoring): allowed.
   - On rejection nothing is written and JS gets an error. Rejections are counted and visible in USB Diagnostics.
2. **Native USB serial session.** Opening a port requires the user's USB permission and uses the driver the probe reports (no guessed VID/PID filters). Baud rate comes from the existing ZoeWeb setting (default 115200). The port is closed on detach, Stop/Disconnect, Activity destroy and error. One port, one writer, no concurrent writes.
3. **Transport bridge.** A second origin-restricted `addWebMessageListener` object, separate from the export channel, carries only: connect / disconnect / write text line(s) / data / state / error. It exposes no other USB API and no device selection beyond the probed serial devices. The JS side is a new transport class that implements the existing contract in `js/device/transport.js` (`connect`, `disconnect`, `write`, `onData`, `info`). On Android it is offered next to Demo. The web/standalone app is unchanged.
4. **Behaviour to keep:** the existing Poller scheduling and guard, no concurrent/duplicate ECU requests, link-loss pause, and explicit user confirmation before a vehicle recording resumes. Detach, timeout and reconnection are handled and logged.
5. Phase B left out the foreground service, screen-off recording, native storage and battery cutoff (now Phase C) and any network or Google Drive integration (Phase D).
6. **Order of physical testing** (owner, Xiaomi + vLinker FS):
   - bench first: identification (`ati`, `atrv`) without the car;
   - then the car, ignition on, with read-only Demo-equivalent profiles;
   - mocks and unit tests never establish hardware compatibility.

## Phase C: screen-off recording, one durable store, phone battery protection (current)
Source requirements: `docs/ANDROID_PHASES_BCD.md`, Phase C. Field evidence behind it is in `android/COMPATIBILITY.md`:
- the WebView logger stops while the app is hidden: the charging run had 632 s of gaps, and the 2026-12-14 driving run had a 9.9 s gap;
- each such recording is correctly marked INCOMPLETE.

1. **Design first, owner review before native storage.** Before any native storage or acquisition code, write `docs/ANDROID_PHASE_C_DESIGN.md` and get the owner's approval in the conversation. It defines:
   - **Single-store ownership:** which store is authoritative for each recording, and when. Never write the same recording into two diverging stores.
   - **IndexedDB migration contract:** existing sessions live under the fixed origin `https://appassets.androidplatform.net`, so the migration must read them from that origin. The contract covers:
     - the mapping to the new store, idempotency and verification;
     - what happens to the IndexedDB copy afterwards;
     - rollback if the migration fails.
   - **Where acquisition runs while the screen is off.** The options and their trade-offs must be listed, e.g.:
     - the existing JS engine (Poller/ECU definitions/decoding) driven from a service-owned context;
     - a native acquisition path.

     Rules for either option:
     - There is one authoritative set of ECU definitions and decode semantics. Do not fork or rewrite the JS diagnostic engine without the owner's explicit decision.
     - The native read-only filter stays the only path to the port in every option.
   - Record format compatibility: existing CSV/JSONL export, manifest fields, `source`, timestamps, freshness, quality and the `dataLoss` accounting stay equivalent.
   - Battery-stop and crash/recovery state machines, and which component owns each transition.
2. **Foreground service.**
   - A native Kotlin foreground service with type `connectedDevice`. On API 34+ that needs the `FOREGROUND_SERVICE_CONNECTED_DEVICE` permission and its runtime prerequisite: USB permission for the open device.
   - It shows a persistent notification with recording state and a Stop action. On API 33+ the notification permission (`POST_NOTIFICATIONS`) is requested and a denial is handled clearly.
   - It is started only from a user action while the app is in the foreground, following each API level's FGS start rules.
   - It owns the USB session while recording. The port is closed on stop, detach, error, cutoff and service destroy.
   - No `keepScreenOn` or WebView-timer workaround counts as screen-off recording. A wake lock is used only if needed, scoped and released on stop/error.
3. **Durable recording.**
   - Atomic, durable writes of samples, events and session status (e.g. Room/SQLite).
   - Gaps, source, freshness, request/response timing, service restarts and incomplete sessions are tracked and exported honestly.
   - Never silently lose samples; a full storage or write error stops the recording with an explicit reason.
4. **Phone battery protection** (the phone's battery, not vehicle SOC):
   - User stop threshold: default 15%, configurable 6%-50% or Off.
   - Mandatory stop at <= 5% that cannot be disabled, even while charging.
   - Warnings at threshold +3 percentage points, and at 8% for the critical cutoff.
   - Starting a recording at or below the active cutoff is refused.
   - At cutoff, in order:
     1. stop new ECU requests;
     2. atomically flush pending samples/events and session status;
     3. close USB;
     4. keep local export/recovery possible;
     5. mark the data partial/incomplete.
   - Nothing (no network operation) may delay this. Android can shut down before 5%, so zero loss is never claimed.
   - Stop, disconnect, crash and low-battery triggers are idempotent and safe when they happen at the same time; unit tests cover the combinations.
5. **WebView becomes a UI/history client** of the native recorder for Android recordings. The web/standalone app keeps its IndexedDB logger unchanged.
6. Still out of scope in Phase C: any network, cloud or Google Drive integration (Phase D), and any ECU write or new request type.

## Phase C test cases (owner, Xiaomi + vLinker FS unless noted)
Simulated battery levels (`adb shell dumpsys battery set level N` / `unplug`, then `dumpsys battery reset`) are a valid Android test method, but must be recorded as simulated, not as real drain.
  - C01 FGS start: Start recording shows the persistent notification (POST_NOTIFICATIONS granted); with the notification permission denied the app explains it and behaves as designed
  - C02 Screen-off 30 min, car, ignition on: no host gaps, samples continuous, session complete
  - C03 Screen-off 120 min (car or charging): same as C02; record HyperOS battery-saver/autostart settings used
  - C04 Unplug while screen off: recording paused/incomplete with loss time, USB closed, notification updated
  - C05 App swiped away / Activity destroyed while recording: recording continues in the service; UI reattaches and shows it
  - C06 Service or process killed (`adb shell am kill` / force-stop): on next launch the session is recovered and marked incomplete with the restart, no silent loss
  - C07 Battery user threshold (simulated): warning at threshold +3, stop at threshold, flushed and marked; start refused at/below cutoff
  - C08 Critical cutoff at 5% (simulated, also while charging): warning at 8%, mandatory stop, flush, USB closed
  - C09 Concurrent Stop + unplug + low battery: one consistent final state, no duplicate or lost records
  - C10 IndexedDB migration: sessions recorded with 0.2.x appear after update, counts and exports equal to before, migration not repeated
  - C11 Full storage: recording stops with an explicit reason, data written so far preserved
  - C12 API 29 emulator: FGS start/stop and notification in Demo; USB cases SKIP

## Permanent safety and quality rules
- Android logger must remain read-only. Preserve the existing read-only request guard; never add ECU writes, resets, session changes, fault clearing, security access or actuator control. Do not alter existing ECU definitions, ELM327 or web transport without a demonstrated need and tests.
- **Two-layer read-only protection on Android:**
  1. UI layer: in the Android build, hide or disable every write/intervention view and action: DTC clear, Service (session/reset/routines/IO control), Pro (session control, routines, DTC-setting control), Expert/DDT4All writes, and Backups restore. A view may be re-enabled later only as an explicitly reviewed, read-only variant. The web/standalone app keeps its current behavior.
  2. Transport layer (from Phase B): the native transport enforces a hard read-only filter that JS cannot bypass or configure: it forwards only requests the guard allows (passive monitoring, service `21 xx` / `22 xxxx` reads) and rejects writes, clears, resets, session/communication changes, security access, IO control, routines, up/download, tester present and DTC-setting control. The rule set lives in native code with its own tests and matches `js/logger/guard.js`.
- Never fabricate data, compatibility, device IDs or test outcomes. Label demo/simulated data; preserve timestamps, source, freshness and quality. Never silently lose recorded samples.
- Do not commit signing keys, tokens, VIN, battery serials, personal logs, Nextcloud/Tailscale configuration or secrets.
- Preserve GPL-3.0: ship `LICENSE` and the source link in the APK (e.g. an About/licenses view) and keep existing notices. Do not bundle DDT/DDT4All databases; they remain user-supplied.
- Use small reviewable changes; run existing Node tests (`npm test`, `npm run test:browser`, `npm run test:standalone`), Android unit tests and the debug APK build. Distinguish mocks from physical USB validation.
- Do not change the laptop app's behavior unless the owner asks (e.g. the battery serial number is never recorded, at the owner's request). No production signing, automatic merges or unrelated features.

## Test environments and evidence
- Cloud/CI containers are expected to run: Node tests, standalone build, Android unit tests, lint and the debug APK build. Emulator and physical-device cases (T01-T15, B01-B07, C01-C12) are expected to stay **NOT TESTED** there; this is the natural hardware gate, not an omission or failure.
- The owner runs the device cases on the Xiaomi 14T Pro and the emulator cases on the API 29 emulator at least (T01-T12 on the API 29 emulator are still pending from Phase A), and records results with evidence (device, Android/HyperOS version, WebView version, date, screenshots/logs) in `android/COMPATIBILITY.md`.
- Phase A test cases:
  - T01 Install debug APK (clean install) and launch
  - T02 Update install over a previous debug build keeps data
  - T03 Offline launch (airplane mode): UI, ECU databases, Demo load from bundled assets
  - T04 Demo mode: live values shown and labeled as demo
  - T05 Data Logger start/stop/pause in Demo
  - T06 IndexedDB session history survives Activity recreation (rotation)
  - T07 IndexedDB session history survives app force-stop and restart
  - T08 CSV export via SAF picker; file opens in another app
  - T09 JSONL export via SAF picker; file opens in another app
  - T10 External links open in the external browser; WebView stays on the local origin
  - T11 Write/intervention views are hidden or disabled in the Android build
  - T12 USB Diagnostics with nothing attached / no USB host support
  - T13 vLinker FS attach: VID/PID, interfaces/endpoints and driver candidate shown; detach updates the view
  - T14 USB permission grant and deny paths
  - T15 Redacted diagnostic export contains no USB serial number; zero serial/ECU bytes sent (confirm no port was opened)

## Phase B test cases (all PASS on the Xiaomi, 2026-12-11..14)
  - B01 Bench (adapter on OTG, no car): Settings → Connection "USB adapter via OTG"; Connect asks for USB permission (first time) and ends "Connected — USB vLinker FS (FtdiSerialDriver) @ <baud> Bd"; USB Diagnostics shows the session OPEN, lines sent > 0, lines blocked 0
  - B02 Permission denied on Connect: clear error, nothing opened, Demo still works
  - B03 Unplug while connected: status "USB adapter disconnected (detached)"; USB Diagnostics shows the session closed (detached); plugging in and Connect works again
  - B04 Car, ignition on: live dashboard values from the vehicle (source not demo), auto-detect picks the Zoe Ph1 database
  - B05 Data Logger in the car (driving/battery profile): start/pause/stop, export CSV/JSONL with `source` vehicle, `containsVehicleData: true`, no read-only rejections in USB Diagnostics
  - B06 Link loss during a vehicle recording (unplug): recording PAUSED, Resume needs reconnect and explicit confirmation, recording marked INCOMPLETE with the loss time
  - B07 Redacted USB report during/after a session: serial session block (state, lines sent, lines blocked), still no USB serial number

## Phase C completion gate
- The design note is approved by the owner before native storage or acquisition code is merged.
- Debug APK builds; Node, browser, standalone, Android unit tests and lint pass; the web/standalone app behaves as before.
- C01-C12 recorded honestly in `android/COMPATIBILITY.md`. Screen-off recording is reported as verified only with the owner's physical 30- and 120-minute runs; until then it is "build-complete, device validation pending".
- Final concise report: changed files, APK path and SHA-256, test pass/fail/skip, limitations, device test steps and PR link. Do not auto-merge.
