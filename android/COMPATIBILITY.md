# Android compatibility record

Status values: **PASS**, **FAIL**, **SKIP** (not applicable), **NOT TESTED**.
Every PASS must name its evidence (device or emulator, Android/HyperOS version,
WebView version, date, screenshot/log). Emulator and physical device results are
recorded separately. Nothing below was run on an emulator or a phone yet: the
cloud build container has no Android emulator (no KVM) and no USB device. This
is the expected hardware gate, not a failure.

Build under test: `0.1.0-phase-a` debug, `minSdk 26`, `targetSdk 36`,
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

Columns: **Xiaomi** = Xiaomi 14T Pro, HyperOS 3 (physical, priority gate);
**E29** / **E26** = API 29 / API 26 emulators (priority gates); others as available.

| Case | Xiaomi (phys.) | E26 | E28 | E29 | E30 | E31/32 | E33 | E34 | E35 | E36 |
|---|---|---|---|---|---|---|---|---|---|---|
| T01 clean install + launch | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T02 update install keeps data | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T03 offline launch (airplane mode) | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T04 Demo live values, labeled demo | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T05 Logger start/pause/stop (Demo) | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T06 history survives rotation | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T07 history survives force-stop | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T08 CSV export via SAF, opens | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T09 JSONL export via SAF, opens | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T10 external links → browser | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T11 write screens hidden | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T12 USB view, nothing attached | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |
| T13 vLinker FS attach/detach | NOT TESTED | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) |
| T14 USB permission grant/deny | NOT TESTED | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) | SKIP (no USB) |
| T15 redacted report, no port opened | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED | NOT TESTED |

T13/T14 need a physical USB device; on plain emulators they are SKIP unless USB
passthrough is configured (then record it as such).

vLinker FS: VID/PID, interfaces and driver match are **UNVERIFIED** until T13 is
run on the Xiaomi. Do not copy IDs into this file from anywhere but the app's
own USB Diagnostics view.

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
