# ZoeWeb Logger — Android app (Phase A + Phase B in progress)

The Android app shows the existing ZoeWeb web app (repository root) in a
locked-down WebView, plus a native USB Diagnostics view. Rules and scope:
`../CLAUDE.md`. Later phases: `../docs/ANDROID_PHASES_BCD.md`.

**Phase A is read-only and offline.** It records only the simulated Demo car.
It has no vehicle connection: no serial port is ever opened and no AT/ELM327/ECU
command exists in the app. Physical vLinker FS support is **UNVERIFIED**.

## What is in Phase A

| Part | Where |
|---|---|
| WebView, fixed origin `https://appassets.androidplatform.net`, bundled assets | `MainActivity.kt`, `web/LocalWebViewClient.kt`, `web/LocalOrigin.kt` |
| Navigation policy: local origin in-app, web links → external browser, other schemes blocked, no external sub-resources | `web/LocalOrigin.kt` (`UrlPolicy`) |
| No `INTERNET` permission, no storage permission, no cloud backup of recordings | `AndroidManifest.xml`, `res/xml/data_extraction_rules.xml` |
| Export-only JS→Kotlin channel (`ZoeWebAndroid`, origin-restricted `addWebMessageListener`) → SAF `ACTION_CREATE_DOCUMENT` | `export/ExportChannel.kt`, `export/ExportProtocol.kt`, web side `../js/platform/android.js` |
| Web side on Android: write screens hidden (DTC, Service, Backups, Pro, Expert), Demo-only connection, no service worker | `../js/platform/android.js`, `../js/main.js` |
| USB Diagnostics: real VID/PID, interfaces/endpoints, permission state, candidate `usb-serial-for-android` driver (probe only), attach/detach, opt-in redacted report | `usb/*` |
| GPL-3.0 notice, source link, licences | `AboutActivity.kt`, `res/raw/third_party_notices.txt`, bundled `LICENSE` |

If the device's Android System WebView is too old for `WEB_MESSAGE_LISTENER`
(WebView < ~83), the app shows an "update WebView" message instead of loading:
both the export channel and the hidden-write-screens rule depend on it.

## Build

Requirements: JDK 17+ (21 works), Android SDK with platform 36, internet access
to Google Maven, Maven Central and JitPack.

```bash
cd android
echo "sdk.dir=$ANDROID_HOME" > local.properties
./gradlew :app:assembleDebug :app:testDebugUnitTest :app:lintDebug
```

APK: `android/app/build/outputs/apk/debug/app-debug.apk`
(application id `io.github.wsedfdee.zoeweblogger.debug`; debug-signed only, no production signing).

The web app is copied into the APK by the `copyWebAssets` Gradle task from the
repository root at build time (`index.html`, `manifest.webmanifest`, `LICENSE`,
`css/`, `js/`, `assets/`, `icons/`; `sw.js` excluded). Do not commit copies.

Web tests (from the repository root): `npm test`, `npm run test:browser`,
`npm run test:standalone`.

## Install on the phone

1. Enable Developer options → USB debugging (on HyperOS also "Install via USB").
2. `adb install -r android/app/build/outputs/apk/debug/app-debug.apk`
   (or copy the APK to the phone and open it; allow "install unknown apps").

## Emulator gate (API 29)

Emulators have no USB host and no vLinker, so they test the WebView app only.

1. In Android Studio open the Device Manager → Create Virtual Device.
   - Pick a phone, e.g. Pixel 4.
   - System image: API 29 (Android 10), x86_64. This is the minimum supported
     version (`minSdk 29`). A second emulator with API 35 or 36 is optional.
   - Prefer images marked "Google Play": their WebView can be updated from the
     Play Store. Images without Play keep the WebView they shipped with.
2. Start the emulator, then install the APK: drag and drop it onto the window,
   or run `adb install -r app-debug.apk`.
3. Note the WebView version: Settings → Apps → "Android System WebView"
   (on some images "Chrome") → version.
   - If the app shows its "WebView not supported" message, record that as the
     result for this WebView version.
   - Then update WebView from the Play Store and run the tests again.
4. Run T01–T12 as on the phone. For T03 turn on airplane mode in the emulator.
   T12 shows "no USB host support" or "No USB devices attached".
5. SKIP on emulators: T13–T15 and B01–B07 (they need the adapter).
6. Record each result in `COMPATIBILITY.md` (E29 column, or the optional newer one). Mark
   the result as emulator and give the system image name, the WebView version
   and the date. A screenshot per failure is enough evidence.

## Phase B device test steps (B01–B07)

Phase B adds the read-only USB transport. Test on the bench (adapter only, no car)
first; take it to the car only after B01–B03 pass. Every line the app sends to the
adapter passes the native read-only filter; USB diagnostics (⋮ menu) shows the
session state, the number of lines sent and the number of lines blocked.

- **B01** Plug the vLinker FS in via USB-C OTG. Settings → Connection → "USB adapter via OTG (ELM327, read-only)", baud 115200. Press Connect; the first time Android asks for USB access → OK. Expected: "Connected — USB vLinker FS (FtdiSerialDriver) @ 115200 Bd". Then ⋮ → USB diagnostics: "Serial session: OPEN …", lines sent > 0, lines blocked 0. (If Connect fails with no answer, try another baud rate and note which works.)
- **B02** Unplug/replug, press Connect and choose "Mégse/Cancel" in the dialog: a clear permission error, nothing opened; switching to Demo still works.
- **B03** While connected, unplug the adapter: status "USB adapter disconnected (detached)"; USB diagnostics shows "closed (detached)" (from 0.2.1; 0.2.0 showed "error: USB get_status request failed"). Plug in, Connect again: works.
- **B04** In the car, ignition on (not driving): Connect; auto-detect should report the Zoe Ph1 database; dashboard values come from the car. Note SOC/12 V against the car's own display.
- **B05** Data Logger, profile Driving or Battery, Start → Pause → Resume → Stop. Export JSONL/CSV: `sources` = vehicle, `containsVehicleData: true`. USB diagnostics: lines blocked still 0 (if not, note the "Last blocked" line).
- **B06** During a vehicle recording, unplug the adapter: recording PAUSED; Resume asks to reconnect and confirm; the recording ends INCOMPLETE with the loss time.
- **B07** Export the redacted USB report after B05: it shows the serial session block and still no USB serial number.

## Device test steps (T01–T15)

Record every result with evidence in `COMPATIBILITY.md`. The app version and
WebView version are shown in the USB report (step T15).

- **T01** Uninstall any previous build. Install the APK, open "ZoeWeb Logger". The dashboard appears; the status line shows the ZOE database loaded.
- **T02** Record something (T05), then install the same or a newer debug APK over it with `adb install -r`. Open the app: the recording is still in Data Logger → history.
- **T03** Turn on airplane mode, force-stop and open the app. UI, car database and Demo work (the app has no network permission at all).
- **T04** Press Connect (Settings → Connection is "Demo (simulated car)"). Dashboard values move; the Data Logger shows the DEMO banner and source `demo`.
- **T05** Data Logger: choose a profile, Start, Pause, Resume, Stop. The recording appears in history as complete.
- **T06** While the history is shown, rotate the phone and toggle the system dark/light mode. The history is unchanged. (The app itself is always dark, like the browser ZoeWeb: there is no light theme, so it does not follow the system setting. The toggle only checks that a configuration change loses nothing.)
- **T07** Force-stop the app (Settings → Apps → ZoeWeb Logger → Force stop), open it again: history unchanged. A recording running at force-stop must show as INTERRUPTED with its committed samples.
- **T08** History → CSV. The system "save" picker opens with a `zoeweb-…-DEMO-….csv` name. Save to Downloads; open the file in a file manager / spreadsheet app. Also try Cancel: the app says "Export cancelled — nothing was saved".
- **T09** Same with JSONL; the first line is the `manifest` record with a DEMO notice.
- **T10** Menu (☰) → sidebar footer → "CanZE" link: opens in the browser, the app stays on its own page. The Android back button inside the app navigates screens, then leaves the app.
- **T11** The sidebar has no DTC, Service, Backups, Pro or Expert entries; typing those as `#dtc` etc. is not possible in the app, and Settings → Connection offers only Demo. Settings → About says "Android app: read-only".
- **T12** Toolbar overflow (⋮) → USB diagnostics with nothing attached: "No USB devices attached" (or "USB host not available").
- **T13** Plug the vLinker FS via USB-C OTG while the USB view is open: status "Attached: 0x….:0x….", the device block shows VID:PID, interfaces/endpoints and the driver line ("candidate … — UNVERIFIED, not opened" or "no … driver matches"). Unplug: "Detached", the block disappears. Copy the real values into `COMPATIBILITY.md` (they are the first verified vLinker IDs).
- **T14** Press "Request USB permission": deny once (status "Permission denied"), then grant (status "Permission granted", button disabled). Granting must not make the adapter's LEDs show traffic: nothing is opened or sent.
- **T15** "Export redacted report…": the preview shows the exact text; it contains "Serial number: not read (privacy)" and "Serial session: no serial port has been opened since the app started" (before any USB Connect). Save it and attach it to the COMPATIBILITY evidence.

Useful logs: `adb logcat -s ExportChannel chromium` while testing exports.

## Phase C device test steps (C01–C12), from 0.3.1-phase-c (use 0.3.4 or later)

From 0.3.1 a recording started while connected through the USB adapter runs in the
app's recording service (notification "ZoeWeb recording"), keeps going with the screen
off, and is stored in the app's own database. While it runs the Connect button reads
"Recording…" and is disabled; after a user Stop the live USB connection comes back by itself. Demo recordings still use the web logger
until step 7. Record the HyperOS battery-saver / autostart settings you used.
The adapter occupies the USB-C port, so use adb over Wi-Fi (Developer options → Wireless debugging, `adb pair` / `adb connect`). Simulated battery levels: `adb shell dumpsys battery unplug`, `adb shell dumpsys battery set level N`,
afterwards `adb shell dumpsys battery reset`; write them down as simulated.

- **C01** Connect over USB (car or bench), Data Logger → Start. First start on Android 13+: the notification permission dialog. Allow → the "ZoeWeb recording" notification with Stop appears. Repeat with the permission denied (Settings → Apps → ZoeWeb → Notifications off): the recording still starts, and the screen shows the red "notifications are OFF" box while it runs.
- **C02 / C03** Car, ignition on: Start (Driving or Charging profile), screen off for 30 / 120 min, then Stop. Expected: status COMPLETE, export CSV/JSONL: no gaps beyond the configured intervals (`host_mono_ms` steps), `formatVersion` 3, `acq` native.
- **C04** While recording with the screen off, unplug the adapter. Expected: notification "Paused — adapter disconnected", in the app PAUSED (transport disconnected); plug in, Resume asks for confirmation; the recording ends INCOMPLETE with the loss time.
- **C05** While recording, swipe the app away from recents. Expected: the notification stays and the recording continues; reopening the app shows it running in Data Logger.
- **C06** While recording: `adb shell am force-stop io.github.wsedfdee.zoeweblogger.debug` (debug build id), or Settings → Apps → ZoeWeb → Force stop. (`am kill` only kills a process Android considers safe to kill, so with a running foreground service it may do nothing: note what happened.) Expected: on the next launch a warning that a recording was cut off; the history shows it INTERRUPTED with the data up to the end.
- **C07** Threshold 20 % (simulated battery): level 23 → warning; level 20 → stop, INCOMPLETE "stopped by: battery_threshold"; Start at 20 → refused.
- **C08** Simulated level 8 → warning; level 5 → mandatory stop, also with the threshold Off and while charging (`dumpsys battery set ac 1`).
- **C09** Stop in the notification, unplug and set level 5 at nearly the same time: one final state, no duplicate rows (export seq strictly increasing).
- **C10** Migration (step 7, not in this build).
- **C11** Fill the phone storage below 50 MB free while recording: stop "storage_low", data so far exportable.
- **C12** API 29 emulator: the app installs and Demo works; USB cases SKIP.

## Phase C A/B spike (throw-away measurement build)

Design: `docs/ANDROID_PHASE_C_DESIGN.md`, section 11. The spike is a separate build type. Its code lives only in `app/src/spike/`, and it is removed before the Phase C PR. The `debug` APK does not contain it.

Build:

```bash
cd android && gradle assembleSpike
```

The APK is `app/build/outputs/apk/spike/app-spike.apk`. Its application id is `io.github.wsedfdee.zoeweblogger.spike`, so it installs next to the normal app and cannot see or change its recordings. It adds a second launcher icon, **ZoeWeb spike**. Use that icon only; the normal ZoeWeb screen inside this APK is not part of the measurement.

What it does:
- It runs a foreground service (`connectedDevice`) with a notification and a Stop action. The service runs two probes for 30 or 120 minutes:
  - **A:** a WebView detached from any window runs a 30 ms timer chain and answers a native ping every second.
  - **B:** a native loop sends `atrv` once per second through `SerialSession`, so `ReadOnlyFilter` checks every line, and waits for the ELM327 `>` prompt.
- Every 10 s it writes one CSV row with:
  - the screen and Doze state, the wake lock and the phone battery %;
  - for A, the timer ticks and their worst lateness, and the ping round trips;
  - for B, the requests, prompts, timeouts and round trips, and its scheduling lateness.

  The file holds no response contents.

Owner runs (bench: adapter on OTG, no car needed):
1. Install `app-spike.apk` and open **ZoeWeb spike**.
2. Allow notifications. Plug in the vLinker FS.
3. Choose 30 min, leave **wake lock off**, and press Start. Allow USB access when asked.
4. Turn the screen off at once and leave the phone untouched for the whole run. The phone may lie on the desk; do not charge it, if possible.
5. After the notification disappears, open **ZoeWeb spike** and press "Export last result".
6. Repeat with **wake lock on**.
7. Send both CSV files.

A 5-minute quick check is available to try the flow first. Record HyperOS battery settings for the spike app (battery saver, autostart) together with the results.
