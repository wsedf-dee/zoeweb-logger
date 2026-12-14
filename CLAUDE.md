# ZoeWeb Logger Android - Claude Code rules (Phase B)

## Scope and source
- Repository: `wsedf-dee/zoeweb-logger` (fork of `pjpetrov/zoeweb`, GPL-3.0). Target: Xiaomi 14T Pro / HyperOS 3, Vgate vLinker FS USB via USB-C OTG, Renault Zoe Q90 ZE40 (2017).
- Preserve the existing Windows Chrome/Edge Web Serial app, standalone HTML build, Phase 1 read-only guard and Phase 2 Data Logger. Do not rewrite or fork the JS diagnostic engine.
- Android code lives in `android/`; shared web source stays in place. Phase A is build-complete (PR #3). **Phase B is the current phase** (section below). The Phase C/D requirements in `docs/ANDROID_PHASES_BCD.md` are **out of scope now**; do not implement speculative scaffolding for them.

## Branch and baseline
- Baseline: `main` at commit `cf167b0` (2026-12-10). PR #1 (Phase 1, merge `cda37fb`) and PR #2 (Phase 2 incl. later field-review fixes up to `943d28b`, merge `cf167b0`) are merged into `main`. The earlier baseline `8f62772` is superseded; do not base work on it.
- Working branch: the branch the session is allowed to push to (for example `claude/<session-name>` in a cloud session), or `feature/android-phase-a` when working locally with push rights. Either is acceptable; the requirement is that it starts from, or merges, `cf167b0` (or a later reviewed `main`) and contains only Phase A changes on top.
- At the start of work, write a short baseline note (in the PR description or `android/BASELINE.md`): `main` commit, PR #1/#2 heads and state (open/merged), and the commit Phase A started from.
- Do not merge, rebase, close, approve or push to `main` or other people's/phase branches. Review and merging stay with the owner. Do not deploy or publish automatically.

- Phase B: branch `claude/android-phase-b`, started from the Phase A head `26e1efc` (PR #3, open, not yet merged). Its baseline note is in `android/BASELINE.md`. If PR #3 changes during review, bring those changes into the Phase B branch by merging, never by rebasing or force-pushing.

## Code map (web app, as of `cf167b0`)
Read the relevant files directly; this map only says where things are. Keep it updated when files move.
- Entry and wiring: `index.html`, `js/main.js` (App, screen list, transport selection, `sw.js` registration at the end of the file), `sw.js`, `manifest.webmanifest`.
- Device layer: `js/device/transport.js` (Web Serial, WebSocket/SPP bridge, BLE transports: the contract a Phase B native transport must match), `js/device/elm327.js` (ELM327 driver), `js/device/demo.js` (simulated Demo device).
- Core engine: `js/core/poller.js` (request scheduler), `js/core/fields.js`, `js/core/sid.js`, `js/core/virtual.js` (field decoding), `js/core/ecus.js` (ECU registry, CanZE databases from `assets/`), `js/core/embedded.js` (inlined assets for the standalone build), `js/core/detect.js` (car detection), `js/core/uds.js` (DTC read/clear, sessions, raw requests), `js/core/ddt.js` + `js/core/unzip.js` (DDT4All engine, user-supplied files), `js/core/journal.js` (journaled ECU writes).
- Logger (Phase 1/2): `js/logger/guard.js` (read-only guard), `session.js`, `profiles.js` (Zoe Ph1 / Q90 profiles), `controller.js` (one active recording per App), `recorder.js` + `storage.js` (IndexedDB persistence), `buffer.js`, `serialize.js`, `export.js` (CSV/JSONL chunks; the Android SAF export hooks in here), `index.js`. Screen: `js/screens/logger.js`.
- Screens: `js/screens/screens.js` (dashboard/driving/battery/charging/... and base `Screen`), `alldata.js`. Write/intervention screens to hide or disable on Android: `dtc.js` (DTC clear), `service.js` (sessions, resets, IO control, routines), `pro.js` (raw console, sessions, routines, DTC-setting control), `expert.js` (DDT4All writes), `backups.js` (restore = write). UI toolkit: `js/ui/widgets.js`, styles in `css/`.
- Build and CI: `build/build.mjs` → `dist/zoeweb.html` (standalone single file); `.github/workflows/release.yml` (build artifact), `pages.yml` (GitHub Pages).
- Tests: `test/*.test.mjs` (Node, `npm test`), `test/browser/*.browser.mjs` (Playwright, `npm run test:browser`, `npm run test:standalone`), helpers in `test/helpers.mjs`.
- Docs: `docs/logger-analysis/` (parameter inventory, polling and logger architecture, Phase 1/2 implementation notes), `docs/ANDROID_PHASES_BCD.md` (later phases, reference only).
- Not part of the app: `tools/` (DDT finder, SPP bridge helper), `screenshots/`.
- Android integration in the web app: `js/platform/android.js` (shell detection, hidden write screens, Demo-only transport, export protocol); hooks in `js/main.js` and `js/screens/logger.js`. Tests: `test/android-shell.test.mjs`, `test/browser/android.browser.mjs` (simulated shell, not a device test).
- Android app: `android/` (`README.md` build + T01-T15 steps, `COMPATIBILITY.md`, `BASELINE.md`). Kotlin in `android/app/src/main/java/io/github/wsedfdee/zoeweblogger/`: `MainActivity.kt`, `web/` (origin + URL policy), `export/` (SAF export channel), `usb/` (USB Diagnostics), `serial/` (Phase B: native read-only filter `ReadOnlyFilter.kt`, `SerialSession.kt` (the only path to the port), `SerialBridge.kt` (`ZoeWebUsb` channel, USB open/close), `SerialProtocol.kt`). JS side of the USB transport: `js/platform/android-usb.js` (tests `test/android-usb.test.mjs`). Shared read-only vectors: `test/fixtures/readonly-filter-vectors.json` (Node: `test/readonly-filter-vectors.test.mjs`, JVM: `ReadOnlyFilterTest.kt`). Web source is copied in at build time by the `copyWebAssets` Gradle task, never duplicated.

## Android support
- `minSdk 29` (Android 10), decided by the owner on 2026-12-11; Android 8-9 (API 26-28) support was dropped. Below Android 10 is unsupported and the APK does not install there. Do not add code paths or tests for API < 29.
- Select current supported `compileSdk`/`targetSdk` independently of `minSdk`; use API-level guards and correct permission rules. Pin dependencies (including `usb-serial-for-android`) and check their minimum SDKs.
- `targetSdk 35+` enforces edge-to-edge: apply system bar / display cutout insets to the WebView container so no UI is hidden behind status or navigation bars.
- Maintain `android/COMPATIBILITY.md`: API 29, 30, 31/32, 33, 34, 35, 36 as available; mark each check PASS/FAIL/SKIP/NOT TESTED, distinguishing emulator from physical device. Priority gates: Xiaomi physical device (API 36) and the API 29 emulator (minimum supported version). A recent-API emulator (35 or 36) is optional. Do not claim unsupported devices tested.

## Phase A (done, PR #3): implement only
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

## Phase B: native USB serial transport (current)
Source requirements: `docs/ANDROID_PHASES_BCD.md`, Phase B. Device facts come only from the owner's T13 report: vLinker FS, VID:PID `0x0403:0x6015`, driver candidate `FtdiSerialDriver`. Serial communication is UNVERIFIED until the Phase B device tests pass.
1. **Native read-only filter first.** It lives in Kotlin and checks every line before it reaches the USB port. JS cannot configure or bypass it, and it has its own JVM tests. A shared test-vector file is checked by both the JVM tests and the Node tests against `js/logger/guard.js`, so the two rule sets stay the same. The filter sees ELM327 text lines, so it decides by line:
   - AT commands: only an explicit allow-list of the commands `js/device/elm327.js` uses for init, addressing and passive monitoring, plus harmless identification (`ati`, `at@1`, `atdp`, `atrv`). Rejected: baud change, programmable parameters, anything that stores settings, and every AT command not on the list.
   - CAN data lines (CAF0 framing): only an ISO-TP single frame whose payload `classifyRequest()` allows (`21 xx`, `22 xxxx`). First/consecutive/flow-control frames and every other service are rejected. The `10 C0` ECU probe of the Service screen is rejected too: ECU scanning is not available on Android.
   - Empty line (stops `atma` monitoring): allowed.
   - On rejection nothing is written and JS gets an error. Rejections are counted and visible in USB Diagnostics.
2. **Native USB serial session.** Opening a port requires the user's USB permission and uses the driver the probe reports (no guessed VID/PID filters). Baud rate comes from the existing ZoeWeb setting (default 115200). The port is closed on detach, Stop/Disconnect, Activity destroy and error. One port, one writer, no concurrent writes.
3. **Transport bridge.** A second origin-restricted `addWebMessageListener` object, separate from the export channel, carries only: connect / disconnect / write text line(s) / data / state / error. It exposes no other USB API and no device selection beyond the probed serial devices. The JS side is a new transport class that implements the existing contract in `js/device/transport.js` (`connect`, `disconnect`, `write`, `onData`, `info`). On Android it is offered next to Demo. The web/standalone app is unchanged.
4. **Behaviour to keep:** the existing Poller scheduling and guard, no concurrent/duplicate ECU requests, link-loss pause, and explicit user confirmation before a vehicle recording resumes. Detach, timeout and reconnection are handled and logged.
5. Still out of scope in Phase B: foreground service, screen-off recording, native storage, battery cutoff (Phase C), and any network or Google Drive integration (Phase D).
6. **Order of physical testing** (owner, Xiaomi + vLinker FS):
   - bench first: identification (`ati`, `atrv`) without the car;
   - then the car, ignition on, with read-only Demo-equivalent profiles;
   - mocks and unit tests never establish hardware compatibility.

## Permanent safety and quality rules
- Android logger must remain read-only. Preserve the existing read-only request guard; never add ECU writes, resets, session changes, fault clearing, security access or actuator control. Do not alter existing ECU definitions, ELM327 or web transport without a demonstrated need and tests.
- **Two-layer read-only protection on Android:**
  1. UI layer: in the Android build, hide or disable every write/intervention view and action: DTC clear, Service (session/reset/routines/IO control), Pro (session control, routines, DTC-setting control), Expert/DDT4All writes, and Backups restore. A view may be re-enabled later only as an explicitly reviewed, read-only variant. The web/standalone app keeps its current behavior.
  2. Transport layer (from Phase B): the native transport enforces a hard read-only filter that JS cannot bypass or configure: it forwards only requests the guard allows (passive monitoring, service `21 xx` / `22 xxxx` reads) and rejects writes, clears, resets, session/communication changes, security access, IO control, routines, up/download, tester present and DTC-setting control. The rule set lives in native code with its own tests and matches `js/logger/guard.js`.
- Never fabricate data, compatibility, device IDs or test outcomes. Label demo/simulated data; preserve timestamps, source, freshness and quality. Never silently lose recorded samples.
- Do not commit signing keys, tokens, VIN, battery serials, personal logs, Nextcloud/Tailscale configuration or secrets.
- Preserve GPL-3.0: ship `LICENSE` and the source link in the APK (e.g. an About/licenses view) and keep existing notices. Do not bundle DDT/DDT4All databases; they remain user-supplied.
- Use small reviewable changes; run existing Node tests (`npm test`, `npm run test:browser`, `npm run test:standalone`), Android unit tests and the debug APK build. Distinguish mocks from physical USB validation.
- Do not change the laptop app's behavior. No production signing, automatic merges or unrelated features.

## Test environments and evidence
- Cloud/CI containers are expected to run: Node tests, standalone build, Android unit tests, lint and the debug APK build. Emulator and physical-device cases (T01-T15) are expected to stay **NOT TESTED** there; this is the natural hardware gate, not an omission or failure.
- The owner runs T01-T15 on the Xiaomi 14T Pro and on the API 29 emulator at least and records results with evidence (device, Android/HyperOS version, WebView version, date, screenshots/logs) in `android/COMPATIBILITY.md`.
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

## Phase B test cases (owner, Xiaomi + vLinker FS; bench before car)
  - B01 Bench (adapter on OTG, no car): Settings → Connection "USB adapter via OTG"; Connect asks for USB permission (first time) and ends "Connected — USB vLinker FS (FtdiSerialDriver) @ <baud> Bd"; USB Diagnostics shows the session OPEN, lines sent > 0, lines blocked 0
  - B02 Permission denied on Connect: clear error, nothing opened, Demo still works
  - B03 Unplug while connected: status "USB adapter disconnected (detached)"; USB Diagnostics shows the session closed (detached); plugging in and Connect works again
  - B04 Car, ignition on: live dashboard values from the vehicle (source not demo), auto-detect picks the Zoe Ph1 database
  - B05 Data Logger in the car (driving/battery profile): start/pause/stop, export CSV/JSONL with `source` vehicle, `containsVehicleData: true`, no read-only rejections in USB Diagnostics
  - B06 Link loss during a vehicle recording (unplug): recording PAUSED, Resume needs reconnect and explicit confirmation, recording marked INCOMPLETE with the loss time
  - B07 Redacted USB report during/after a session: serial session block (state, lines sent, lines blocked), still no USB serial number

## Phase A completion gate
- APK builds and installs; offline bundled ZoeWeb and Demo mode work.
- Real IndexedDB session history survives app restart; CSV/JSONL can be saved and opened via Android document picker. These are **required**, not optional. Until T01-T15 have been run by the owner, Phase A is reported as "build-complete, device validation pending", with reproducible test steps.
- USB discovery/permission/driver-match UI works in testable form; physical vLinker support is explicitly UNVERIFIED until tested on the Xiaomi. Zero serial/ECU commands sent.
- Web standalone build and existing tests still pass; `android/COMPATIBILITY.md` records evidence and untested cases honestly.
- Final concise report: changed files, actual APK artifact/path, test pass/fail/skip, limitations, physical-device test steps and PR link. Do not auto-merge.
