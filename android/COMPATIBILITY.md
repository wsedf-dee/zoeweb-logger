# Android compatibility record

Status values: **PASS**, **FAIL**, **SKIP** (not applicable), **NOT TESTED**.
Every PASS must name its evidence (device or emulator, Android/HyperOS version,
WebView version, date, screenshot/log). Emulator and physical device results are
recorded separately. The cloud build container has no Android emulator (no KVM)
and no USB device; device results come from the owner.

Builds: `0.1.0-phase-a` (versionCode 1, tested 2026-12-10) `0.1.1-phase-a` (versionCode 2, tested 2026-12-10) and `0.1.2-phase-a` (versionCode 3) debug, `minSdk 26`, `targetSdk 36`,
`compileSdk 36`. Test case definitions (T01–T15): see `CLAUDE.md`, steps in
`android/README.md`.

## Build-time checks (cloud container, 2026-12-10)

| Check | Result | Evidence |
|---|---|---|
| Debug APK build (`:app:assembleDebug`) | PASS | `android/app/build/outputs/apk/debug/app-debug.apk` built; `aapt2 dump badging`: minSdk 26, targetSdk 36, permissions: only the AndroidX `DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION` (no INTERNET, no storage), `android.hardware.usb.host` not required |
| APK contents | PASS | `index.html`, `js/**`, `css/**`, `assets/**` (ECU databases), `LICENSE` bundled; `sw.js` absent; build marker injected into the bundled `index.html` |
| Android unit tests (`:app:testDebugUnitTest`) | PASS | 15/15 (UrlPolicyTest 5, ExportProtocolTest 7, UsbReportTest 3) — JVM only, no device |
| Android lint (`:app:lintDebug`) | PASS (0 errors) | remaining warnings: newer AndroidX versions available (versions are pinned on purpose), cosmetic layout/i18n warnings |
| Node unit tests (`npm test`) | PASS | incl. `test/android-shell.test.mjs` (export protocol vs. fake native side) |
| Browser tests (`npm run test:browser`) | PASS | incl. `test/browser/android.browser.mjs`: real web app on `https://appassets.androidplatform.net` in desktop Chromium with a simulated native object — not a WebView/device test |
| Standalone build (`npm run test:standalone`) | PASS | `dist/zoeweb.html` built and opened from `file://` |

## Device / emulator matrix (T01–T15)

Columns: **Xiaomi** = Xiaomi 14T Pro, Xiaomi HyperOS 3.0.307.0.WNNEUXM.C07,
Android 16 (API 36, build BP2A.250605.031.A3, security patch 2026-10-01),
physical, priority gate; WebView `com.google.android.webview` 158.0.8127.92 (from the USB report); tested builds
`0.1.0-phase-a` (`d15a630-dirty-android`), `0.1.1-phase-a` (`d1d4240-android`) and `0.1.2-phase-a` (`e0c873c-android`), owner, 2026-12-10;
**E29** = API 29 emulator (minimum supported version, priority gate); others as available. API 26/28 columns were removed when `minSdk` became 29 (owner decision, 2026-12-11).

| Case | Xiaomi (phys.) | E29 | E30 | E31/32 | E33 | E34 | E35 | E36 |
|---|---|---|---|---|---|---|---|---|
| T01 clean install + launch | PASS | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T02 update install keeps data | PASS | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T03 offline launch (airplane mode) | PASS | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T04 Demo live values, labeled demo | PASS | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T05 Logger start/pause/stop (Demo) | PASS | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T06 history survives rotation | PASS | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T07 history survives force-stop | PASS | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T08 CSV export via SAF, opens | PASS | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T09 JSONL export via SAF, opens | PASS | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T10 external links → browser | PASS | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T11 write screens hidden | PASS | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T12 USB view, nothing attached | PASS | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T13 vLinker FS attach/detach | PASS | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) |
| T14 USB permission grant/deny | PASS | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) |
| T15 redacted report, no port opened | PASS | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |

T13/T14 need a physical USB device; on plain emulators they are SKIP unless USB
passthrough is configured (then record it as such).

vLinker FS: VID/PID, interfaces and the driver candidate were read on the Xiaomi
by the app's own USB Diagnostics view (T13, 2026-12-10, below). Serial
communication through the adapter (port open, ELM327) is **UNVERIFIED** until
Phase B. Do not copy IDs into this file from anywhere but the app's own USB
Diagnostics view.

## Phase B matrix (B01–B07, `0.2.0-phase-b`)

Physical only (needs the vLinker FS and the car); emulators SKIP.

| Case | Xiaomi (phys.) |
|---|---|
| B01 bench connect, session counters | PASS (2026-12-10, 115200 Bd) |
| B02 permission denied on Connect | PASS (2026-12-10) |
| B03 unplug while connected, reconnect | PASS (0.2.1; 0.2.0 reported the unplug as an I/O error) |
| B04 car: live values, auto-detect | PASS (2026-12-11, 0.2.1) |
| B05 Data Logger with vehicle data, export | PASS (0.2.2; FAIL on 0.2.1, logger refused the USB transport) |
| B06 link loss during vehicle recording | PASS (0.2.5: pause, INCOMPLETE marking, confirmed resume; 0.2.4 failed the confirmation) |
| B07 redacted report with serial session block | PASS (during an open session; after-close not yet checked) |

Automated Phase B checks (cloud, 2026-12-10, no device):
- native filter vs. shared vectors (JVM);
- `SerialSession` never writes blocked text to the port (JVM, fake port);
- JS transport protocol (Node, fake channel);
- web app connected over a simulated `ZoeWebUsb` in desktop Chromium, where every line sent matched the filter grammar.

None of these are hardware tests.

### Owner bench run 2026-12-10 — Xiaomi 14T Pro + vLinker FS (physical, no car)

App `0.2.0-phase-b-debug`, Android 16 (API 36), WebView
`com.google.android.webview` 158.0.8127.92. Evidence: 3 screenshots and a
redacted USB report (generated 2026-12-10T20:15:45Z), sent in the session chat.

- **B01 PASS.** Connection "USB adapter via OTG", 115200 Bd. The status line
  read "Connected — USB vLinker FS (FtdiSerialDriver) @ 115200 Bd". The app
  shows this only after `Elm327.init` received `OK` for every init command,
  so the adapter answered over the serial link at 115200 Bd. USB diagnostics
  showed "Serial session: OPEN, device 0x0403:0x6015 @ 115200 Bd" and
  "Lines sent: 46; lines blocked by the read-only filter: 0" (label of build 0.2.0).
- **B07 PASS** for a report taken during an open session. The report has the
  serial session block (state, device, baud, lines sent/blocked). It contains
  no USB serial number ("not read (privacy)") and no phone identifiers. A
  report after the session closes has not been checked yet.
- Earlier round, same day (19:19–19:22 UTC): the owner changed the baud
  setting (9600 and others) without pressing Connect. The four reports from
  that round correctly say no serial port was opened. Grant, deny and detach
  in USB diagnostics behaved as in T13/T14. That round is not a B01–B03 result.
- Same evening, 21:19–21:21 local time, 8 screenshots in time order:
  - unplug during the 21:15 session;
  - **B02 PASS:** Connect with permission refused gave "Connection failed: USB
    permission denied for the adapter", nothing was opened, and Demo then
    connected ("Connected — Demo (simulated Zoe)");
  - reconnect at 115200 Bd: "Connected — USB vLinker FS (FtdiSerialDriver)";
  - unplug again, diagnostics, plug in, connect once more: "Connected" again.
- **B03 PASS, with a finding.** Every unplug closed the session, the app
  returned to Connect, and Connect worked again after plugging back in.
  The finding: status and diagnostics said "closed (error: USB get_status
  request failed)" instead of "detached". The cause is that the read loop
  fails a moment before Android delivers the DETACHED broadcast. 0.2.1 waits
  600 ms after an I/O error; if the adapter is gone by then, the session closes
  as "detached".
- **B03 re-test on 0.2.1: PASS** (21:29–21:30 local time, 4 screenshots).
  Connected at 115200 Bd; diagnostics showed "OPEN", "Since the app started:
  lines sent 46; lines blocked by the read-only filter 0". After the unplug
  the status read "USB adapter disconnected (detached) — plug it in and press
  Connect." and diagnostics showed "closed (detached)" and "No USB devices
  attached". This also covers B07 after a session closed (the on-screen view;
  no exported report from 0.2.1 yet).
- The line counters are totals since the app started, not per session. The
  diagnostics showed 92 after three sessions. 0.2.1 labels them that way.
- Still NOT TESTED: other baud rates on a real connection.

### Owner car run 2026-12-11 — Renault Zoe Q90 (ZE40, 2017), ignition on, parked

App `0.2.1-phase-b-debug`. Evidence: 9 screenshots (07:40–07:43 local time) and
a redacted USB report (2026-12-11T06:41:18Z).

- **B04 PASS.** Connected at 115200 Bd, car model Zoe Ph1. Live vehicle values
  were shown, not demo:
  - Dashboard: SOC 46 %, battery 2 °C, odometer, outside 3 °C, 0.4 kW;
  - Battery: real SOC 53.16 %, user SOC 46.36 %, SOH 91 %, pack 352.5 V,
    -1.0 A, 96 cell voltages 3.673–3.680 V;
  - Driving: accelerator pedal, torques, trip B.
  The report showed "lines sent 930; lines blocked by the read-only filter 0".
  Cabin temperature showed "—"; the status line showed
  `d:764.2121: empty/invalid answer: "NO DATA"`. That ECU (0x764) did not answer
  with the car parked in this state. This is not a transport fault.
- **B05 FAIL on 0.2.1.** Start under both Driving and Battery analysis was
  refused with "unrecognised transport: declare source "simulated" explicitly".
  The cause: the logger's source check (`detectSource` in
  `js/logger/session.js`) knew only the Web Serial, BLE, WebSocket and Demo
  transports. It refused to label the new Android USB transport as vehicle data,
  which is the intended safe behaviour for an unknown source. Nothing was
  recorded or mislabelled.
  - Fixed in 0.2.2: `AndroidUsbTransport` is recognised as source `vehicle`.
  - Also fixed in 0.2.2: its link-loss error codes (CLOSED, IO_ERROR,
    NOT_CONNECTED) now count as transport failures, so a recording pauses on
    link loss. READ_ONLY_BLOCKED and TIMEOUT do not count.
  - Node test added; the re-test on the car is pending.
- B06 not reached on 0.2.1 (needs a working recording).

### Owner car run 2026-12-11, second round — app 0.2.2 (`31ecc58-android`)

Evidence: 7 JSONL exports (07:15–07:22 UTC), 2 screenshots, and a redacted USB
report (07:18:45Z: "lines sent 1531; lines blocked by the read-only filter 0").
The values in the exports are not copied here.

- **B05 PASS.** 7 recordings: 4 Driving and 3 Battery analysis, some recorded
  while driving.
  - Every manifest has `sources: ["vehicle"]` and `containsVehicleData: true`.
  - 1638 samples in total, all quality `ok`, source `vehicle`.
  - 0 job errors, 0 samples lost, 0 write failures.
  - Pause and resume by the user are in the event log.
- **Two recordings are INCOMPLETE because of host gaps, not the USB link.**
  The app was in the background for 7 s and 10 s (`host_hidden` → `host_gap` →
  `host_visible`). The logger marked these gaps honestly. Recording with the app
  hidden or the screen off is Phase C scope.
- **B06 PASS.** In the 07:19:34Z Driving recording the adapter was unplugged
  during a vehicle recording.
  - The log has `transport_disconnected` at 07:19:42.084Z, then a pause with
    the same reason.
  - The file is named INCOMPLETE. The manifest records the loss time and says
    "no data from the loss until resume/stop". The 54 samples before the loss
    are kept.
  - After reconnect the log has `reconnect_awaiting_confirmation`. The UI
    offered "Resume (confirm)", and the screenshots show State "Paused
    (transport disconnected)".
  - The owner stopped the recording instead of resuming, so a confirmed resume
    over USB has not been exercised on the car.
- The Battery analysis exports contain the battery serial number, a session
  parameter of that profile since Phase 2. The files stay with the owner and
  are not committed. No vehicle data
  has been read yet: the bench run had no car attached.

## Owner report 2026-12-10 — Xiaomi 14T Pro (physical)

Reported by the owner in the session chat, each item as "works as planned".
Device confirmed by an "About phone" screenshot: Xiaomi 14T Pro, HyperOS
3.0.307.0.WNNEUXM.C07, Android 16 BP2A.250605.031.A3, security patch 2026-10-01.
WebView version not recorded yet (shown in the USB report, T15).

| Case | Result | What was reported |
|---|---|---|
| APK SHA-256 check | PASS | hash checked against `916e897a50f2ce85b239a239eef2e3389a79882302a42b91aa71144ac95c41ab` |
| T01 clean install + launch | PASS | installed; no unexpected storage or internet permission requested |
| T03 offline launch | PASS | airplane mode / network off, app started from the local origin |
| T04 Demo live values | PASS | short Demo logging run |
| T05 Logger start/pause/stop (Demo) | PASS | exports below: charging and battery sessions contain start, pause, resume, stop events |
| T07 history survives force-stop | PASS | short Demo session, app killed and restarted, history kept |
| T08 CSV export via SAF, opens | PASS | saved via system picker, opened in another app |
| T09 JSONL export via SAF, opens | PASS | saved via system picker, opened in another app |
| T08/T09 cancelled/failed save | PASS | no half-written file left behind |
| T10 external links → browser | PASS | CanZE link opened in the external browser |
| T11 write screens hidden | PASS | DTC, Service, Backups, Pro, Expert hidden; only Demo connection selectable |
| About / GPL-3.0 / source link | PASS | GPL-3.0 licence and source link shown |
| T02 update install keeps data | NOT TESTED | not in the first report; PASS in the second run below |
| T06 history survives rotation | PASS (partial) | landscape screenshot shows the same 4 recordings as portrait; an explicit before/after rotation and dark-mode toggle were not reported |
| T12–T15 USB diagnostics / vLinker | NOT TESTED | not in the first report (T12 PASS in the second run below); vLinker FS remains UNVERIFIED |

### Evidence received 2026-12-10 (exports + screenshots)

Files were shared in the session chat; they are not committed (no personal
logs in git). Device: Xiaomi 14T Pro (see owner report above).

All four exports: `build.version` = `d15a630-dirty-android`, `platform` = `android`,
source `demo` only, `containsVehicleData: false`, DEMO notice present, sample
`seq` contiguous, committed count = exported sample count, all samples `quality: ok`.

| Export | Status | Samples | Events | Shows |
|---|---|---|---|---|
| `zoeweb-charging-DEMO-20261210T072505Z.jsonl` | complete | 86 | start, guard_warning, pause, resume, stop | T05 incl. pause/resume; guard warning for BCB-OBC "session required" (no session opened) |
| `zoeweb-driving-DEMO-20261210T072519Z.jsonl` | complete | 77 | start, stop | T05, T09 |
| `zoeweb-battery-DEMO-20261210T072543Z.jsonl` | complete | 282 | start, pause, resume, stop | T05 incl. pause/resume |
| `zoeweb-driving-DEMO-INCOMPLETE-20261210T072626Z.jsonl` | interrupted | 28 | start, host_hidden | T07: recording killed while running → marked INTERRUPTED with its 28 committed samples, nothing invented after the last batch |

Screenshots: Settings → Connection offers only Demo, the other three marked
"not available in the Android app yet" (T11); Data Logger history in portrait
and landscape with the same recordings and the INTERRUPTED row (T06 partial, T07).

Findings to follow up (not Phase A failures):
- Storage line shows `persistent: no (may be evicted under disk pressure)`. Whether
  Android WebView can evict this app's IndexedDB under disk pressure, and whether
  "Request persistent storage" is granted in the WebView, is not verified. Relevant
  to "never silently lose recorded samples"; Phase C moves the authoritative store
  to native storage, until then exports are the backup.
- The tested APK was built from a working tree with uncommitted changes
  (`-dirty`). Future test APKs should be built from a clean commit so the
  `build.version` in exports identifies the exact code.
- Cosmetic: Settings still shows Web Serial / PC-bridge controls and hints that do
  nothing on Android; the native toolbar is an otherwise empty bar holding only ⋮.

## Owner report 2026-12-10 (second run) — `0.1.1-phase-a`, Xiaomi 14T Pro

Build `0.1.1-phase-a` (versionCode 2), built from clean commit `d1d4240`,
APK SHA-256 `3468f88fda1260a2659585f038f78ba016fd35c7205892eef883c496d7a86a66`.
Evidence: 9 screenshots and one JSONL export shared in the session chat (not committed).

| Case | Result | Evidence |
|---|---|---|
| T02 update install keeps data | PASS | 0.1.1 installed over 0.1.0 (Play Protect and Xiaomi security scan passed); the 4 earlier recordings are still in the history, portrait and landscape |
| T12 USB view, nothing attached | PASS | USB diagnostics shows "No USB devices attached." |
| T11 write screens hidden | PASS | sidebar without DTC/Service/Backups/Pro/Expert; footer `v2026-09-08.1 (d1d4240-android)` |
| Fixes from the first run | PASS | toolbar shows "ZoeWeb Logger · read-only · Demo only"; Settings shows only the Demo connection plus the Android hint |
| Export from clean build | PASS | `zoeweb-driving-DEMO-20261210T074748Z.jsonl`: `build.version` `d1d4240-android`, `platform` `android`, status complete, 170 committed = 170 exported, `seq` contiguous, all `quality: ok`, source `demo`, events start/stop, no warnings, no storage errors |
| "Request persistent storage" | FAIL (known limitation) | after the button the storage line stays `persistent: no (may be evicted under disk pressure)`; each tap appends one more identical warning line (4 lines within 4 s) |

Persistent storage finding: Android WebView answers `navigator.storage.persist()`
with `false`, so the button cannot succeed in the app. The data still lives in
the app's private WebView storage (not shared with other apps); it is deleted
by uninstall or "Clear data". Whether WebView evicts this app's IndexedDB under
disk pressure is **not verified**. Until Phase C (native authoritative store),
exports are the backup.

Fixed in `0.1.2-phase-a` (not yet device-tested): in the Android app the logger
no longer calls `persist()` (neither from the button nor on recording start), the
"Request persistent storage" button is hidden, the storage line explains the
app-private storage and recommends exports, and the repeated warning is gone.
Browser/standalone behaviour is unchanged (`persistRequests` defaults to true).
Covered by `test/phase2.test.mjs` and `test/browser/android.browser.mjs`.

## Owner report 2026-12-10 (third run) — `0.1.2-phase-a`, Xiaomi 14T Pro

Build `0.1.2-phase-a` (versionCode 3), clean commit `e0c873c`, APK SHA-256
`8836fd890224c25a970af62292a9571f3c4fd452336f8d2c1ce463aec8658c67`.
Evidence: 5 screenshots and 4 JSONL exports shared in the session chat (not committed).
All exports: `build.version` `e0c873c-android`, source `demo`, `seq` contiguous,
committed = exported, all samples `quality: ok`, no warnings, no storage errors.

| Case | Result | Evidence |
|---|---|---|
| Persistent-storage fix | PASS | Data Logger shows the Android storage note ("… export important recordings."), no "Request persistent storage" button; exports contain no persistent-storage warning |
| T06 history survives rotation / uiMode change | PASS | portrait and landscape screenshots at 11:46 show the same recordings; system dark/light toggle done. The app stays dark in light mode: expected, the web app has no light theme (browser build is the same); not a defect |
| T05 pause/resume | PASS | `…T104054Z` (239 samples): pause, resume events |
| T07 kill while recording | PASS | `…T103953Z`: status interrupted, 104 committed samples, last event `host_hidden`, nothing after the last batch |
| Link loss during recording (Demo) | PASS | `…T104054Z` and `…T104153Z` (84 samples): `transport_disconnected` → pause; Resume while disconnected refused ("cannot resume: the ELM327 link is not initialised (reconnect first)", event `resume_refused`); after reconnect `auto_resume` (Demo only); status INCOMPLETE with the link-loss time in the notice |
| Normal recording | PASS | `…T104521Z`: complete, 63 samples, start/stop |

## Owner report 2026-12-10 (fourth run) — USB with vLinker FS, `0.1.2-phase-a`

Xiaomi 14T Pro, physical, vLinker FS on USB-C OTG (not connected to the car).
Evidence: 7 screenshots and two redacted reports (`zoeweb-usb-report.txt`, 15:26:03Z,
permission not granted; `zoeweb-usb-report_1.txt`, 15:26:15Z, granted), shared in
the session chat. The reports contain no personal data; the device data below is
copied from them.

Observed device (as reported by Android `UsbManager`, nothing opened):

| Field | Value |
|---|---|
| VID:PID | `0x0403:0x6015` |
| Manufacturer / product strings | `www.vgatemall.com` / `vLinker FS` |
| Device release (bcdDevice) | `10.00` (shown as "USB version" in 0.1.2, label corrected afterwards: `UsbDevice.getVersion()` is the device release, not the USB spec version) |
| Device class | per-interface |
| Interfaces | 1: #0 alt 0, vendor specific (sub 0xFF, proto 0xFF) |
| Endpoints | `0x81` IN bulk 64 B, `0x02` OUT bulk 64 B |
| Driver candidate (usb-serial-for-android 3.12.0 probe) | `FtdiSerialDriver`, 1 port — probe table match only, port not opened |

| Case | Result | Evidence |
|---|---|---|
| T13 attach/detach | PASS | attached: device data above shown; unplugged: status "Detached: 0x0403:0x6015", list "No USB devices attached." |
| T14 permission deny | PASS | system dialog "A(z) ZoeWeb Logger hozzáférhet ehhez: vLinker FS?" → Mégse: "Permission denied: 0x0403:0x6015", Permission: not granted, button "Request USB permission" stays enabled |
| T14 permission grant | PASS | → OK: "Permission granted: 0x0403:0x6015", Permission: granted, button "Permission granted" disabled |
| T15 redacted report | PASS | preview dialog then SAF save; "Serial number: not read (privacy)"; no phone identifiers beyond the model number; WebView version recorded |
| T15 no port opened / zero bytes sent | PASS (by design + code) | the report states no port was opened; the app code contains no `UsbManager.openDevice`, no serial port `open` and no USB write: the only write is the report file through SAF. Not measured with a USB analyser. |

## Evidence log

Add one entry per test run:

```
Date:
Tester:
Device / emulator: (model, Android + HyperOS/build, physical|emulator)
WebView: (package + version, from the USB report)
APK: (versionName, git describe from the logger export "build" field)
Cases: T..: PASS/FAIL/SKIP — note / screenshot / log file
```

## Licence notice update 2026-12-11

`res/raw/third_party_notices.txt` now carries the exact copyright lines of
usb-serial-for-android. They come from LICENSE.txt at tag 3.12.0, which is
identical to master: "Copyright (c) 2011-2013 Google Inc." and "Copyright (c)
2013 Mike Wakerly". The old note "no port is opened in this version" is
replaced by the Phase B use.

## Battery serial number removed from the logger 2026-12-11 (0.2.3)

At the owner's request the Battery analysis profile no longer reads the battery
serial number (LBC `2162`), so it is in no recording or export made from
0.2.3 on. `resolveProfile()` also rejects any profile entry on that response
(`IDENTIFYING_DATA`). The profiles are shared, so this applies to the
laptop/standalone Data Logger too.

Recordings made earlier still contain the serial. The Battery screen still
shows it live on screen; that view saves nothing.

## Minimum Android version raised to 10 (API 29), 2026-12-11

Owner decision: Android 10 / API 29 is enough. From `0.2.4-phase-b` the APK has
`minSdk 29` and does not install on Android 8-9. The app had no code path
specific to API 26-28; the remaining API guards are for API 31+
(`PendingIntent.FLAG_MUTABLE`) and API 33+ (not-exported receivers, through
`ContextCompat`). The emulator gate is now API 29 only. Earlier build notes
saying `minSdk 26` describe those builds and are left unchanged. The Xiaomi
results (API 36) are unaffected.

## Owner car run 2026-12-11 15:00 UTC — app 0.2.4 (`c0391a6-android`)

Evidence: Battery CSV and events CSV, Driving JSONL/CSV/events CSV, a
redacted USB report (15:03:06Z: lines sent 659, blocked 0) and 1 screenshot.

- **Battery serial number removed: PASS.** Battery analysis recording
  14:59:40Z: 865 samples, all `ok`, source `vehicle`, 134 SIDs in 11 jobs.
  No "serial" field and no 2162 job in the CSV.
- **CSV export with vehicle data: PASS.** Samples and events CSV exported and
  readable.
- **Confirmed resume after link loss: FAIL.** Driving recording 15:00:59Z:
  - The log has `transport_disconnected` at 15:01:49Z, then a pause and,
    after reconnect, `reconnect_awaiting_confirmation`. "Resume (confirm)"
    was offered.
  - Pressing it showed "Recording stays paused." and no dialog. Only Stop
    worked. All 183 samples are from before the loss.
  - Cause: the Android WebView had no `WebChromeClient`. Without one, the
    WebView shows no JavaScript dialog and `confirm()` returns false at once.
    So the web app read every confirmation as "no". This also hit the Data
    Logger history "Delete" confirmation, which therefore did nothing on
    Android.
  - Fix in 0.2.5: `web/LocalWebChromeClient.kt` shows `alert()`/`confirm()` as
    native dialogs, only for pages of the local origin. Anything else is
    answered "no", and `prompt()` is always cancelled. JVM test added. The
    re-test on the car is pending.
- Host gaps (`host_hidden`/`host_visible`) appear again while the app was in
  the background. Expected until Phase C.
- **0.2.5, Data Logger history "Delete": PASS** (owner report, 2026-12-11).
  The confirmation dialog appeared and the selected recording was deleted.
  This also confirms that `confirm()` now reaches a native dialog. The
  confirmed resume after link loss (B06) on 0.2.5 is still to be re-tested.

## Owner car run 2026-12-11 15:46 UTC — app 0.2.5 (`5be18bf-android`)

Evidence: 3 screenshots, the Driving samples CSV and the JSONL export of
recording 15:46:47Z.

- **B06 confirmed resume: PASS.**
  - The native dialog "The vehicle connection was lost during this
    recording … Resume now?" appeared with Cancel/OK buttons.
  - The CSV has 1098 samples, all `vehicle`/`ok`. 281 of them follow the link
    loss at 15:49:51.156Z, from 15:50:41.880Z to 15:51:24.395Z, so recording
    continued after OK.
  - The manifest marks the recording INCOMPLETE. It names the loss time and
    one 33 s host gap (app in background).
- **New finding: JSONL export of a larger recording: FAIL.**
  - The JSONL file held only the manifest line (7.7 kB). The manifest itself
    reports 1098 samples and 17 events committed (~289 kB).
  - Cause: the web side cut exports into 256 K-character pieces by raw length.
    The native channel limits the JSON-encoded message, and JSONL is full of
    quotes, which JSON encoding doubles. The first sample piece therefore went
    over the limit. The native side dropped it with only a log line, so the
    export stalled after the manifest. The partial document was left behind.
    Earlier JSONL exports (≤ 158 kB) were small enough to pass.
  - Fix in 0.2.6, two parts:
    - `splitChunks()` sizes each piece by its JSON-encoded length and never
      splits a surrogate pair.
    - Any rejected message during an active export now fails that export at
      once, with an error shown in the app and the partial file deleted where
      the storage provider allows it.
  - Node test with quote-heavy JSONL and emoji added. Confirmed on the phone
    with a larger export on 0.2.6 (see the run of 2026-12-14 below).

## Owner charging run 2026-12-11 16:03 UTC — recording made with 0.2.5 (`5be18bf-android`)

Evidence: the JSONL export of Charging recording 16:03:59Z, with 243 lines:
the manifest, 221 samples and 21 events. This matches the manifest's
committed counts, so the export is complete.

- **Charging profile with vehicle data: PASS.**
  - 221 samples, source `vehicle`. 219 are `ok`; 2 are `unavailable` ("Time to
    full", the car gave no value).
  - No read errors. The guard warning that BCB-OBC is "session required" was
    logged; the reads still answered without a diagnostic session.
  - No battery serial number.
- **Link loss while the app was in the background: PASS.**
  - The unplug was detected at 16:15:11.304Z as `transport_disconnected`,
    then a pause.
  - The recording was stopped without resume, marked INCOMPLETE with the loss
    time. 1 acquisition in flight at the loss was discarded and reported
    (`dataLoss.complete: false`, "1 acquisitions discarded after a transport
    change/disconnect"). This is the honest marking the logger is meant to give.
- **Background limit (Phase C scope):** the app was in the background for 632 s
  of about 11.5 min (5 host gaps, the longest from 16:06:47Z to 16:14:10Z), and
  nothing was recorded in those gaps. Charging sessions are where this matters
  most. Recording in the background or with the screen off needs the Phase C
  foreground service. Until then the app has to stay on screen.

## Owner driving run 2026-12-14 05:29 UTC — 0.2.6 (`3327862-android`)

Evidence: the JSONL export (2.55 MB, 7161 lines), the samples CSV (7156 lines)
and the events CSV of Driving recording 05:29:02Z, shared in the session chat
(not committed).

- **JSONL export of a large recording (0.2.6 fix): PASS.**
  - 7161 lines: the manifest, 7155 samples and 5 events. This matches the
    manifest's committed counts. Every line parses as JSON.
  - The file is about 9× the size that failed on 0.2.5, so the chunking fix
    holds well beyond the original failure.
  - The CSV has the same 7155 samples.
- **Driving recording with vehicle data, about 18.5 min: PASS.**
  - 7155 samples, all `vehicle`/`ok`; 4982 jobs, 0 job errors.
  - `dataLoss.complete: true`, nothing dropped. No battery serial number.
- **Why it is marked INCOMPLETE:** the app went to the background 3.7 s after
  Start (05:29:06Z) and came back at 05:29:21Z. The logger recorded one 9.9 s
  host gap with no data and marks the whole recording INCOMPLETE, as designed.
  There was no link loss and no read error. Same Phase C background limit as
  the charging run.

## Phase C A/B spike 2026-12-14 — Xiaomi 14T Pro (API 36), WebView 158.0.8127.92, spike build `6228179`

Evidence: two spike CSV files (timing and counts only), shared in the session chat (not committed). Bench setup: vLinker FS on OTG, no car, screen off for the whole run. Probe B sent `atrv` once per second through `SerialSession` / `ReadOnlyFilter`.

HyperOS settings (owner screenshots, 17:35–17:37 local time, after the runs):
- **Phone battery mode:** "Kiegyensúlyozott" (Balanced).
- **App battery saver:** the HyperOS default, "Akkumulátorkímélő (ajánlott)" (battery saver, recommended), not "Nincs korlátozás" (no restrictions).

  The screen shows the app label "ZoeWeb Logger", which the spike build shares with the normal app. The usage it reports matches the wake-lock run: awake time 28 min 28 s, CPU 1 min 11 s, 0.57 % of energy. It is therefore taken to be the spike app.
- So run 2 passed **without** any special battery exemption. Whether longer runs (C03, 120 min) need "no restrictions" is still open.

| Run | Duration | Probe B prompts | Rate | Timeouts / rejected | Worst scheduling delay | Request round trip | Doze active |
|---|---|---|---|---|---|---|---|
| 1: no wake lock | 34.8 min (stopped by the user) | 530 | 0.25 per second | 0 / 0 | 80.4 s; over 1 s in 37 of 44 rows | normal, except 1 request at 5.2 s (spanned a suspend) | from about 7 min |
| 2: partial wake lock | 30 min | 1799 of 1800 slots | 1.00 per second | 0 / 0 | 4 ms | avg 9–22 ms, max 50 ms | 168 of 180 rows |

- **Native acquisition with the screen off (B), with a wake lock: PASS.**
  - The cadence held for the full 30 min. Doze was active for most of the run, and there were no timeouts.
  - Phone battery went from 80 % to 78 %, on the bench, with the adapter powered by the phone.
- **Without a wake lock: FAIL as a recording method.** The foreground service alone did not keep the CPU awake. The loop and the 10 s row writer stalled for up to 2 min at a time. This matches the gaps the WebView logger showed in Phase B.
  - Conclusion for the design: the `PARTIAL_WAKE_LOCK` held in RUNNING (design §7) is required, not optional.
- **Probe A (detached WebView): NOT TESTED.** A spike bug was found: the asset handler mapped `/spike/a.html` to a missing file. The page never loaded, so there are no results; this is not a WebView result.
  - The bug is fixed in the spike source.
  - Probe A was reference only. The owner already chose B2, so a re-run is optional.

## Phase C matrix (C01–C12) — 0.3.1-phase-c, step 6 build

Screen-off recording is "build-complete, device validation pending" until the owner's 30 and 120 min runs (C02, C03).

| Case | Xiaomi 14T Pro (physical) | API 29 emulator | Notes |
|---|---|---|---|
| C01 FGS start, notification permission | PASS with one gap (0.3.1–0.3.4; see below) | NOT TESTED | prompt, notification, Stop, notification tap, in-app warning with notifications off PASS; a start with notifications already off is not in the exported evidence |
| C02 Screen-off 30 min, car | NOT TESTED | SKIP | |
| C03 Screen-off 120 min | NOT TESTED | SKIP | record the HyperOS settings used |
| C04 Unplug while screen off | NOT TESTED | SKIP | |
| C05 App swiped away | NOT TESTED | SKIP | |
| C06 Process killed, recovery | NOT TESTED | NOT TESTED | |
| C07 Battery user threshold (simulated) | NOT TESTED | SKIP | |
| C08 Critical 5 % cutoff (simulated) | NOT TESTED | SKIP | |
| C09 Concurrent Stop + unplug + low battery | NOT TESTED | SKIP | |
| C10 IndexedDB migration | NOT TESTED | NOT TESTED | not in this build (step 7) |
| C11 Full storage | NOT TESTED | NOT TESTED | |
| C12 API 29: FGS + notification in Demo | SKIP | NOT TESTED | Demo recordings do not use the service yet (step 7) |

Cloud build checks for the step 6 build (2026-12-15): Node 142/142, browser 14/14 (simulated shell, not a WebView test), standalone 1/1, Android unit tests 154/154 (JVM/Robolectric, no device), debug APK build and lint PASS (no new warnings).

## Owner report 2026-12-25 — Motorola moto g14, 0.3.4-phase-c-debug: USB open intermittent

Second phone, **not a target device, UNVERIFIED**: Motorola moto g14 (physical), Android 14 (API 34), WebView 159.0.8154.107, app 0.3.4-phase-c-debug, the same vLinker FS (VID:PID `0x0403:0x6015`, `FtdiSerialDriver`). Evidence: 7 screenshots and 2 redacted USB reports, shared in the session chat (not committed; the phone's network/Bluetooth identifiers on one screenshot are not recorded here).

| Check | Result | Evidence |
|---|---|---|
| USB permission prompt on Connect | PASS | the system dialog appeared and was granted |
| Port open / first write | FAIL | Connect errors: "cannot open the adapter: Reset failed: result=-1", "cannot open the adapter: Init RTS,DTR failed: result=-1", "Error writing 5 bytes at offset 0 of total 5 after 1msec, rc=-1" |
| Baud setting | no effect | 9600, 38400, 230400 and 115200 tried; the errors come before or below the baud setting |
| Redacted USB report 1 (2026-12-25 13:21 UTC) | partial | session "closed (user)" @ 115200, lines sent 3, lines blocked 0: one open did succeed and sent 3 lines |
| Redacted USB report 2 | FAIL | no port opened; USB product string not readable ("—") |
| Read-only filter | PASS | lines blocked 0, no rejection involved |

Reading (not verified): the FTDI control transfers (reset, modem lines) and the bulk write return -1 from the Android USB host stack, and in one report even the product string could not be read. That points to the USB link itself (OTG adapter/cable, OTG power on this phone, an intermittent contact) rather than to the app or the baud rate. The Xiaomi 14T Pro with the same adapter stays PASS (B01–B07). No code change was made for this report.

Retry by the owner 2026-12-26 ~19:52 UTC (bench, no car; 2 screenshots and redacted USB report 3 generated 19:52:58 UTC, not committed): Connect **PASS** — "Connected — USB vLinker FS (FtdiSerialDriver) @ 115200 Bd", USB Diagnostics "Serial session: OPEN", lines sent 46, lines blocked 0, Data Logger ready (Battery analysis profile). No recording or car data in this evidence. Result for the moto g14: the open works sometimes and fails sometimes; the cause is not established. Still UNVERIFIED as a device; no Phase B/C case is claimed on it.

## Owner bench run 2026-12-15 19:58–20:01 UTC — 0.3.4-phase-c-debug (no car)

Xiaomi 14T Pro (API 36), vLinker FS on OTG, car not on the bus. Evidence: 3 screenshots and 2 JSONL exports, shared in the session chat (not committed).

| Check | Result | Evidence |
|---|---|---|
| Live connection back after a user Stop (0.3.4) | PASS | "Recording saved — 23 responses, complete." with "Disconnect" button and Connection "Connected" |
| Recordings | PASS | 23 and 34 responses, both `complete`, `schedulerLate.count` 0 |
| Notifications off while recording (C01, denied path) | PASS | red box "Android notifications are OFF for ZoeWeb: … can only be stopped here in the app", button "Recording…"; the recording went on. Both exports have `start_requested.notifications: true`, so notifications were turned off after the start; a start with notifications already off is not in this evidence |
| Tap on the recording notification | PASS (by design) | opens the app, also when another app was in the foreground: the notification's tap action brings the recorder UI forward |

## Owner bench run 2026-12-15 19:47–19:49 UTC — 0.3.3-phase-c-debug (no car)

Xiaomi 14T Pro (API 36), vLinker FS on OTG, car not on the bus. Evidence: 2 screenshots and 1 JSONL export, shared in the session chat (not committed).

| Check | Result | Evidence |
|---|---|---|
| Connect button while the service holds the adapter (0.3.2 fix) | PASS | button "Recording…", disabled; history row "recording", 20 responses |
| 2 min recording with user pause/resume | PASS | 94 responses, `complete`, `schedulerLate.count` 0, `scheduleOverrunMaxMs` 8317; "Recording saved — 94 responses, complete." |
| After Stop | owner request | the app was left "Disconnected"; the owner prefers to stay connected. 0.3.4: after a **user** stop (and after a refused start) the live USB connection is opened again by itself, if the app is on screen and the adapter is attached and permitted. Not after a battery, storage or system stop |

## Owner bench run 2026-12-15 19:30–19:34 UTC — 0.3.2-phase-c-debug (no car)

Xiaomi 14T Pro (API 36), vLinker FS on OTG, car not on the bus. Evidence: 3 screenshots and 4 JSONL exports, shared in the session chat (not committed).

| Check | Result | Evidence |
|---|---|---|
| Bench recordings no longer falsely INCOMPLETE (0.3.1 fix) | PASS | charging 48 responses and driving 27 responses: `complete`, `schedulerLate.count` 0, `scheduleOverrunMaxMs` 6844 / 8342 (adapter busy with timing-out free frames, recorded as overrun only) |
| User pause / resume | PASS | driving 26 responses: two `pause`/`resume` (user) event pairs, no requests while paused, `complete` |
| Unplug during a recording (screen on; part of C04) | PASS | `pause` `transport_disconnected` "adapter detached", UI "Paused (transport disconnected)", "Resume (confirm)"; stopped by the user: INCOMPLETE "vehicle link lost at 19:32:28Z" |
| Connect button during a native recording | **FAIL (0.3.2)** | After Start the web link is closed, so the button showed "Connect" while the service recorded. While the recording was PAUSED, Connect opened the adapter for the web app (screenshot: "Disconnect" + "Paused (transport disconnected)"); a confirmed resume could then not get the port. Fixed in 0.3.3: while the service holds the adapter (starting, running, paused, stopping) the button reads "Recording…" and is disabled |

## Owner C01 run 2026-12-15 17:25–17:29 UTC — 0.3.1-phase-c-debug, bench (no car)

Xiaomi 14T Pro (API 36), vLinker FS on OTG, car not on the bus (free frames: "no frame captured", ISO-TP: `CAN ERROR`). Evidence: 6 screenshots and 3 JSONL exports, shared in the session chat (not committed).

| Check | Result | Evidence |
|---|---|---|
| Notification permission prompt at the first Start (API 33+) | PASS | system dialog "Engedélyezi a(z) ZoeWeb Logger számára…" |
| Persistent notification while recording | PASS | "ZoeWeb recording (read-only)" / "Recording · 0 min · 0 responses" |
| UI while recording / after stop | PASS | "Recording in the background service…", then "Recording ended (user). Press Connect for live values." and "Recording saved — 23 responses, incomplete." |
| Export of a native recording | PASS | 3 JSONL files: `formatVersion` 3, `acq` native, `source` vehicle, `request_sent_ms`/`response_end_ms`, events in order |
| Final notification text | **FAIL (0.3.1)** | "Recording stopped — saved" for a session stored INCOMPLETE. Fixed in 0.3.2: a user stop of an incomplete recording ends with "Recording stopped — saved, incomplete" |
| Status of short bench recordings | **FAIL (0.3.1)** | 2 of 3 sessions INCOMPLETE "acquisition held up 9× (62 s)" / "11× (72 s)" in 10–18 s recordings. Cause: lateness was counted while the adapter was busy (each free-frame capture timed out after 1.2 s on the bench, so 15 jobs could not keep their 1 s intervals). That is an overrun, not a gap. Fixed in 0.3.2: only time in which the loop did not run counts as a gap; the overrun is kept as `scheduleOverrunMaxMs` in the manifest |
| Start after the notification prompt | **FAIL (0.3.1), cause under review** | "the app left the foreground before the recording started" at 17:29. In 0.3.1 the check needed a resumed Activity, but the permission result is delivered at ON_START, before ON_RESUME. 0.3.2 checks for a visible Activity (the FGS start rule) |
| Permission denied: in-app warning | NOT TESTED | |

## Owner regression run 2026-12-15 05:03–05:08 UTC — 0.3.0-phase-c (`a84bdf5-android`), PortOwner

Xiaomi 14T Pro (API 36), WebView 158.0.8127.92, vLinker FS on OTG, bench (no car). Evidence: 9 screenshots and 2 redacted USB reports, shared in the session chat (not committed).

| Check | Result | Evidence |
|---|---|---|
| B01 Connect on the bench | PASS | "Connected — USB vLinker FS (FtdiSerialDriver) @ 115200 Bd"; report 11: session OPEN, lines sent 46, blocked 0 |
| B02 USB permission denied | PASS | "Connection failed: USB permission denied for the adapter"; Demo connects afterwards |
| B03 Unplug, then plug in and Connect | PASS | "USB adapter disconnected (detached) — plug it in and press Connect", then Connected again |
| Connect after the app was killed and reopened | PASS | Connected again, no "in use" error. Report 12: session OPEN, lines sent 275, blocked 0 |
| Redacted report (B07 part) | PASS | session block present, serial number not read |

**Messages after the kill/reopen run, explained: expected on the bench, not a defect.**
- The reopened app showed the dashboard, so polling started at once. The adapter answered `CAN ERROR`, shown as "d:764.2121: CAN ERROR (car asleep or wrong car type?)" (`js/device/elm327.js`).
- The adapter sends this reply when there is no CAN bus, which is the case on the bench.
- Auto-detect then reported "Could not identify the car automatically — using Zoe Ph1…" for the same reason.
- The replies reaching the app show that the USB path worked in both directions. The filter blocked nothing (0).
- In the car (B04) these messages are not expected.
