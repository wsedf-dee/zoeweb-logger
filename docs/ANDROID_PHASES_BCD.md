# ZoeWeb Logger Android - later phases B, C and D

**Reference only until Phase A is accepted.** Store in repository at `docs/ANDROID_PHASES_BCD.md`. Do not implement these features during Phase A. Android minimum API 29 (Android 10; raised from API 26 by the owner on 2026-12-11). Maintain one shared diagnostic definition source and read-only safeguards.

## Phase B - native USB serial and ZoeWeb transport
- After physically identifying the vLinker FS VID/PID, interfaces and compatible driver, open the USB serial port with user permission and test harmless ELM327 identification/read-only commands.
- Implement a narrow asynchronous, origin-restricted JavaScript-to-Kotlin transport adapter matching ZoeWeb's existing transport contract. Do not expose arbitrary native USB APIs to web content.
- The native transport enforces the hard read-only filter defined in `CLAUDE.md` (two-layer protection): rules live in native code, are not configurable from JS and are tested against the same allow/deny cases as `js/logger/guard.js`. Write/intervention views stay hidden in the Android build.
- Keep the existing request scheduler and read-only guard: no concurrent/duplicate ECU requests; no writes, resets, security access, DTC clears or session changes. Handle detach, timeout, reconnection and explicit user confirmation before resuming vehicle recording.
- Verify with the actual Xiaomi 14T Pro, USB-C OTG, vLinker FS and Zoe Q90. Mocked USB tests never establish hardware compatibility.

## Phase C - screen-off recording, one durable store, phone battery protection
- **Mandatory:** USB acquisition and durable logging continue when the phone display turns off. WebView timers/keepScreenOn are insufficient. Use an appropriately declared native Kotlin foreground service (`connectedDevice` where required), a persistent notification and lifecycle-safe USB management. Test OEM/HyperOS restrictions and Android version-specific FGS start rules.
- Native service owns request scheduling, timestamps, data acquisition and atomic durable writes (e.g. Room/SQLite). WebView becomes a UI/history client. **One authoritative recording store**: define a migration/adapter for existing IndexedDB sessions (stored under the fixed origin `https://appassets.androidplatform.net`; the migration must read them from that origin); never silently write divergent logs into two stores. Keep one authoritative set of ECU definitions and decode semantics.
- Track gaps, source, freshness, request/response timing, service restarts and incomplete sessions. Use a scoped wake lock only if necessary, releasing it on stop/error. Verify 30- and 120-minute screen-off recordings with real USB hardware; no claim of guaranteed uninterrupted operation without physical evidence.
- Phone battery, **not vehicle SOC**: user stop threshold default 15%, configurable 6%-50% or Off. Mandatory non-disableable stop at **<=5%** even if charging. Warn at threshold +3 percentage points and at 8% for the critical cutoff. Refuse starting at/below active cutoff.
- At cutoff: stop new ECU requests, atomically flush pending samples/events and session status, close USB, preserve local export/recovery, mark partial/incomplete data honestly. No network operation may delay this. Android can shut down before 5%, so zero loss cannot be guaranteed. Test concurrent Stop, disconnect, crash and low-battery triggers idempotently.

## Phase D - optional Google Drive live status and final backup
Three selectable modes, default **Mode 1**:
1. **Offline Logger**: full local recording/history/export; no Google account or network needed.
2. **Logger + Live Drive**: local recording plus private Google Drive status updates; no automatic full-log upload.
3. **Logger + Live Drive + Backup**: Mode 2 plus full finalized CSV/JSONL (optional ZIP) upload.

### Live status
- User opt-in, least-privilege Google OAuth (e.g. `drive.file`), private files by default. No custom server, public link or Google services requirement for offline mode.
- Default **5-minute** best-effort updates; configurable 1/2/5/10/15/30 min. During active recording, a bounded coalescing uploader updates the **same Drive file ID**, not a new file per interval. Do not use periodic WorkManager for 1-5 minute scheduling; use WorkManager for deferred retry/final backup.
- Network calls happen only in native code; the WebView stays restricted to its local origin and gets no network or OAuth access.
- Suggested user-visible files in `ZoeWeb/Live/`: `status-<device>-<session>.json` and optional `.txt`. Do not use Drive `appDataFolder` for files the user must view. Distinguish `logger_profile` (driving/charging/battery), `vehicle_charging_state` and `upload_state`.
- Include schema version, session ID, source (demo/vehicle), measurement UTC and upload UTC, age/staleness/quality, SOC, SOH, available kWh, pack V/A, valid DC/AC power, temperatures, cell min/max/delta, elapsed time, phone battery, USB state, gaps/errors and logger state. Missing or stale data must be null or flagged; estimates must be labeled. No VIN, battery serial, location or raw ECU dumps.
- Show last successful upload and queued/error status. Opening a Drive preview from another device may require manual refresh; do not promise live push updates.

### Full backup and failure handling
- Only after **durable local finalization**, queue resumable upload with network constraints, retries/backoff, idempotent session identity and checksum/size validation where feasible. Keep local copy; never auto-delete it.
- Offline, auth expiry, quota and upload errors must not interrupt local recording. At phone battery cutoff or <=5%, cancel live uploads and prioritize local flush; defer final backup. Offer Wi-Fi-only/charging-only options, account disconnect and manual retry.
- Test OAuth revocation, 429/5xx, offline/reconnect, same-file updates, duplicate prevention, mode changes, phone low battery and user privacy settings.

## Compatibility and acceptance matrix
Record PASS/FAIL/SKIP/NOT TESTED and evidence per version in `android/COMPATIBILITY.md`:
- **API 29-36:** supported; API 29 is the minimum and a priority gate, plus regression testing where environments are available.
- **Below API 29:** unsupported (the APK does not install).

Test groups: clean install/update; offline Demo; persistent storage/export; USB discovery/permission; physical serial/vehicle reads; screen-off 30/120 minutes; crash/recovery; battery cutoff and 5% emergency flush; full storage; Drive offline queue/live updates/OAuth/backup; FGS and notification permissions; UI, WebView version and thermal/battery impact. Mark physical USB/screen-off cases NOT TESTED when no device is available; do not manufacture test evidence. Cloud/CI runs cover builds and unit tests only; device and emulator cases are run by the owner (natural hardware gate, not a failure).

## Phase handoff rules
- Complete and review each phase separately on a feature branch; never auto-merge.
- Do not implement Phase C native storage before defining the single-store ownership and migration contract.
- Do not implement Phase D cloud integration before Phase C local durability and battery stop are validated.
- Each phase starts from the reviewed previous phase commit, records its baseline (commit, open/merged PRs) and never merges PRs automatically.
- Keep web/standalone ZoeWeb functioning independently of Android-specific code.
