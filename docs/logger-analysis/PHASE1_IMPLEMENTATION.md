# Logger Phase 1: implementation report

Phase 1 implements the headless logger core described in
[`LOGGER_ARCHITECTURE_PROPOSAL.md`](LOGGER_ARCHITECTURE_PROPOSAL.md) §3. It has no
UI and no IndexedDB.

**Target:** Renault Zoe Q90 ZE40 (2017), which uses the `ZOE` (Ph1) database,
with a Vgate vLinker FS over USB in Chrome on Windows (Web Serial, `SerialTransport`).

> **Nothing in this phase ran against a vehicle.** All runtime tests use either
> a scripted ELM stand-in (`source: simulated`) or the bundled demo car
> (`source: demo`, synthetic values). The parameter definitions come from the
> shipped CanZE database. Whether they hold on the Q90 is still to be checked
> (see §6).

## 1. What was added

| File | Purpose |
|---|---|
| `js/logger/guard.js` | `ReadOnlyGuard`: validates SIDs, raw requests and Poller jobs against the loaded `VehicleDb` |
| `js/logger/profiles.js` | `driving`, `charging` and `battery` profiles; tiers; interval validation; `resolveProfile()` |
| `js/logger/session.js` | `LoggerSession`: start/pause/resume/stop on the existing Poller; samples, events, freshness, source labelling |
| `js/logger/buffer.js` | `RingBuffer`: bounded in-memory storage that counts drops |
| `js/logger/serialize.js` | CSV (samples, events) and JSON Lines (manifest + samples + events); file names |
| `js/logger/index.js` | Public API barrel |
| `test/*.test.mjs`, `test/helpers.mjs` | 40 tests on the `node:test` runner |
| `package.json` | added `"test": "node --test \"test/*.test.mjs\""` |

**Unchanged:**

- every existing application file (`js/core`, `js/device`, `js/screens`, `js/ui`, `js/main.js`, `index.html`, `sw.js`);
- the ECU databases (`assets/`);
- the ELM327 driver and transports;
- the build.

The logger isn't imported by `js/main.js`, so the shipped app and the
single-file build behave exactly as before. **No dependencies were added**: the
tests use Node's built-in test runner.

## 2. Design as implemented

### 2.1 Read-only guard (`guard.js`)

Two kinds of acquisition are allowed:

- **Passive CAN free-frame capture**, for frames declared in `_Frames.csv`. `ATCRA`/`ATMA` transmit nothing on the bus.
- **Diagnostic reads** to an ECU that `_Ecus.csv` lists with a request address:
  - `21xx`: KWP ReadDataByLocalIdentifier, exactly 2 bytes;
  - `22xxxx`: UDS ReadDataByIdentifier, exactly 3 bytes.

Everything else is rejected with a code (`GUARD_CODES`):

- **`UNKNOWN_SID`:** the SID is not in the database.
- **`VIRTUAL_FIELD`:** a computed field (`800.*`, VFC/FFC).
- **`PLACEHOLDER_REQUEST`:** CanZE's `999999` placeholder.
- **`MALFORMED_REQUEST`:** wrong length or not hex.
- **`UNKNOWN_SERVICE`:** a service that isn't on the allow-list.
- **`UNKNOWN_ECU` / `ECU_MISMATCH`:** the ECU or its address pair isn't known.
- **`FORBIDDEN_SERVICE`:** one of these services:

  | Service | Meaning |
  |---|---|
  | `10` | session control |
  | `11` | reset |
  | `14`, `04` | DTC clear |
  | `17`, `18`, `19` | DTC reads |
  | `27` | security access |
  | `28` | communication control |
  | `2E`, `3B`, `3D` | writes |
  | `2F`, `30` | I/O control |
  | `31` | routines |
  | `34`–`37` | download/upload |
  | `3E` | tester present |
  | `85` | DTC-setting control |

The guard runs at three points:

1. when a profile resolves (`resolveProfile`, strict by default: any rejection throws);
2. on the Poller jobs that the session's subscriptions create (`checkJob`): a violation stops the session;
3. as a test over the **whole Ph1 database**: every field the guard accepts maps to a `21xx`/`22xxxx` request, and all control-service fields are rejected.

ECUs marked `session required` in `_Ecus.csv` (BCB-OBC on Ph1) are allowed, with
a `guard_warning` event: the logger **never** opens a session, so their reads may
be refused and logged as errors.

### 2.2 Profiles (`profiles.js`)

Every SID is taken from inventory §4.1 or from SIDs that existing screens and the
Service screen already use. A test asserts that each one resolves in
`assets/ZOE` and passes the guard.

| Profile | SIDs | Poller jobs | Default intervals (ms) |
|---|---:|---:|---|
| `driving` | 21 | 15 | fast 1000 · medium 10000 · slow 30000 · session 300000 |
| `charging` | 34 (37 until the Phase 2 field review) | 24 (27) | fast 2000 · medium 10000 · slow 30000 · session 300000 |
| `battery` | 135 | 12 | medium 10000 · slow 30000 · session 300000 · **cells 30000** |

- **Battery profile:** the 96 cell voltages (`7bb.6141.16…992` and `7bb.6142.16…544`, 1 mV) plus *sum of cells* and *pack voltage* from the same 2142 response. That's **2 requests per sweep**.
- **The `cells` tier** is configurable from **5,000 to 60,000 ms**. Anything outside that range throws `RangeError`.
- **Other tiers** accept 250 ms to 1 h; the session tier accepts 1 s to 1 h.
- **Excluded on purpose:**
  - virtual `DcPowerIn/Out`: V and I aren't time-aligned;
  - `1fd.0` "12V Battery Current?": its meaning is unverified.
- **BCB reads** are always polled in `charging`. They aren't yet conditional on the plug.

### 2.3 Session (`session.js`)

- **States:** `idle → running ⇄ paused → stopped`. Invalid transitions throw. Only one active session is allowed per Poller.
- **Polling:**
  - The session only calls `poller.subscribe(sid, interval, owner)` and `poller.clearOwner(owner)`, with a unique owner (`zoelog-<id>`).
  - Requests are therefore shared with the screens: one job per ECU request, with the fastest interval winning.
  - They are strictly sequential, because the Poller's single loop runs them. The logger never touches the ELM.
  - **Pause** unsubscribes and removes the field listeners. **Resume** re-validates the link, then re-subscribes. **Stop** also restores `poller.onActivity`/`onError` and clears the watchdog. A start that fails half-way unwinds the same way.
- **Capture:**
  - A listener on each profile `Field` records a sample when the Poller decodes it.
  - Chained `onActivity`/`onError` hooks detect, per job, the fields that weren't decoded and the jobs that failed.
  - If the app's own `onActivity` throws, the Poller reports that as a job error. The session logs it as a `callback_error` event, not as an `error` sample for data that was in fact decoded.
  - If other code overwrites the Poller callbacks, the watchdog wraps them again. It logs `hooks_reinstalled` and counts a `hookGaps` data loss, because failures in that window weren't seen.
- **Timing (host-side only, never invented):**
  - `t` / `host_time_ms` is the browser clock (the session's `clock`) when the record was made.
  - `tMono` / `host_mono_ms` is monotonic ms since start.
  - `timeBasis` / `time_basis` says which moment that was:
    - `decode`: the Poller decoded the response. All fields of one response share it.
    - `job_end`: the job failed or ended without this field.
  - **The ECU's acquisition time is not available.** The response carries no timestamp, and the request start isn't observable without a Poller hook. No column pretends otherwise.
  - A `decode` time is *later* than the ECU sampled the value by the round trip plus any queueing. For free frames, the broadcast happened somewhere between the capture request and the decode.
  - The manifest's `timing` section states all of this.
- **Freshness:**
  - `fresh: true` only for a value decoded by the job that just ran.
  - A failed job produces `quality: error` for its fields. A response without a field's bytes produces `quality: not_decoded`. Both have `value: null` and `fresh: false`. **The old value is never repeated** (tested: the `Field` still holds 371.5 V while the log records `not_decoded`).
  - `latest(sid)` and `snapshot()` report `fresh: false` once the newest record failed, once it's older than `max(2 × interval, interval + 5 s)`, or once the session isn't running.
- **Quality values:** `ok`, `unavailable` (the ECU reported all-ones, which the decoder turns into `NaN`), `not_decoded`, `error`.
- **Source (one per session, never mixed):**
  - Detected from the Poller's transport: `DemoTransport` → `demo`; Serial/BLE/WebSocket bridge → `vehicle`.
  - An unrecognised transport (a test double) may only be declared `simulated`. `demo` and `vehicle` are refused, and so is any declaration that contradicts the detected transport.
  - The source is locked at start (`lockedSource`), and the session is bound to that ELM instance.
- **Link and context changes:** the session checks these on every decode, on every job completion, and every `watchdogMs` (default 1 s; `checkHealth()` runs the check by hand).

  | Change | Response | Resume |
  |---|---|---|
  | ELM/transport replaced (`App.connect()`, another dongle, demo↔vehicle) | `transport_replaced` → **pause**. Anything decoded through the new link is discarded and counted. | Allowed only if the new transport produces the **same** source and is initialised; logs `transport_reattached`. Otherwise `resume()` throws and the session stays paused. |
  | Link lost (`elm.initialized === false`, or the Poller stopped after running: USB unplug, `App.disconnect()`) | `transport_disconnected` → **pause** | after the app reconnects |
  | App replaced its Poller or vehicle database (`autoDetectCar()`, `reloadDb()`), when the session was given `app` | `database_changed` / `poller_replaced` → **stop**. The old Poller is cleaned up. | No. A new session is needed. |
- **Records:**
  - Sample fields: `seq, t, tMono, timeBasis, source, profile, ecu, sid, name, value, raw, unit, quality, fresh, job, error`.
  - Event types:
    - lifecycle: `start, pause{reason}, resume, resume_refused, stop{reason, dataLoss}`;
    - guard: `guard_warning, guard_violation`;
    - jobs: `job_error{job, error, nrc}, callback_error`;
    - link and context: `transport_replaced, transport_disconnected, transport_reattached, database_changed, poller_replaced`;
    - data loss: `hooks_reinstalled, buffer_overflow`.

### 2.4 Storage and serialization

- `RingBuffer`: samples default to 100,000, events to 10,000; both are configurable. When full, the oldest record is dropped and counted.
- **Data loss is always reported**:
  - A `buffer_overflow` event is logged on the first dropped sample, then each time another `capacity` samples have been dropped.
  - `dataLoss()` returns:
    - `complete`;
    - `samplesDropped` and `eventsDropped`;
    - `oldestRetainedSampleSeq`;
    - `discardedDecodes` and `discardedJobs` (after a transport change or disconnect);
    - `hookGaps`.
  - The same data is in the `stop` event and in the manifest. An incomplete log also gets an `INCOMPLETE LOG` notice and `-INCOMPLETE` in its file name.
  - Gaps in `seq` also show where samples were dropped.
- `toCSV()`, `eventsToCSV()`:
  - RFC 4180 with CRLF line endings;
  - time columns `host_time_iso, host_time_ms, host_mono_ms, time_basis`;
  - a `source` column on **every** row;
  - formula-injection prefixes neutralised.
- `toJSONL()`: line 1 is the manifest (`record: "manifest"`), then samples and events merged by `tMono` (`record: "sample" | "event"`).
- The manifest holds:
  - `sources`, `containsVehicleData`, and `notices` (the **"DEMO DATA: … not vehicle measurements"** text);
  - the intervals and, per SID, its request, ECU, resolution, offset, unit, bits and enum;
  - `timing` (what each time means, and the ECU time stated as unavailable), `dataLoss` and `stopReason`;
  - the guard warnings and the stats.
  - The manifest is `formatVersion: 2`.
- `fileName(ext)` puts `-DEMO-` or `-SIMULATED-` in the name of any log that isn't from a vehicle, and `-INCOMPLETE-` in the name of any log that lost data.

Rough buffer duration at the default intervals (upper bound: on a real car the
bus may deliver fewer samples):

| Profile | Samples per second | 100k samples last |
|---|---:|---|
| `driving` | ~8 | ~3.5 h |
| `charging` | ~5.4 | ~5 h |
| `battery` | ~4.7 | ~6 h |

### 2.5 Usage (headless, e.g. from the browser console in a later phase)

```js
import { LoggerSession } from './js/logger/index.js';
const log = new LoggerSession({ poller: app.poller, app, profile: 'battery', intervals: { cells: 10000 } });
log.start();            // … later
log.pause(); log.resume(); log.stop();
const csv = log.toCSV(), jsonl = log.toJSONL(), name = log.fileName('csv');
log.dataLoss();         // { complete, samplesDropped, eventsDropped, discardedDecodes, … }
```

## 3. Test results

Command: `npm test` (Node 22, no network, no extra packages).

```
# tests 52
# pass 52
# fail 0
# duration_ms ~10000
```

The suite ran 5 times in a row and passed every time.

| File | Tests | Covers |
|---|---:|---|
| `guard.test.mjs` | 10 | allow-list and lengths; every forbidden service; placeholder; whole-Ph1-DB sweep (no accepted field maps to a non-read request); ECU address checks; job checks; Ph2 29-bit ECUs and placeholders |
| `profiles.test.mjs` | 11 | all 3 profiles resolve in `assets/ZOE`; 96 cells = 2141 (62) + 2142 (36 incl. sum/pack); cells interval 5–60 s enforced; tier validation; job collapsing; BCB warning; refusal on a non-Ph1 DB |
| `buffer-serialize.test.mjs` | 5 | ring-buffer bounds and drops; CSV escaping and injection; CSV/JSONL layout; DEMO/SIMULATED file names |
| `session.test.mjs` | 11 | real `Poller` + scripted ELM: lifecycle, hook restore; samples with ECU/SID/value/unit/source/quality; `not_decoded` and `error` never carry old values; NRC events; shared jobs with screens (no duplicate jobs, max 1 request in flight, no repeat < 80 ms); pause during shared polling; bounded storage; stale expiry; honest source rules; one session per Poller; export metadata |
| `hardening.test.mjs` | 12 | review regressions: a source swap pauses, nothing mixed, resume refused across sources; an unknown transport is never demo/vehicle; a USB disconnect pauses via the watchdog and resume needs a re-initialised link; database/Poller replacement stops the session and restores the old Poller; host clock + `time_basis`, no ECU time column; an app callback throw isn't a data error; overwritten callbacks re-wrapped and reported; repeated pause/resume/stop and a failed start leave no jobs, listeners, hooks or timer; buffer and event overflow reported everywhere |
| `demo-integration.test.mjs` | 3 | real `Elm327` + `Poller` + `DemoTransport`: **every transmitted diagnostic payload is `21xx`/`22xxxx`**; no `10`/`3E`; post-init AT commands limited to addressing/monitoring; no overlapping commands; every row `demo`; 96 cells from exactly one 2141 + one 2142 request in the 5 s interval, sharing one timestamp per response |

Other checks:

- `node --check` passes on all new files.
- `npm run build` still produces `dist/zoeweb.html` (1.23 MB, logger not bundled).
- The built app loaded in headless Chromium and connected in demo mode with no console errors.

## 4. Fixed during testing

1. **JSONL record type collision (bug).** An event's own `type` (e.g. `start`) overwrote the line's record type. Fixed: the record kind is now a separate `record` key.
2. **One response, several timestamps (bug).** `Field.lastUpdated` is taken per field, so the 62 cells of one response could get two different times. Fixed: the session stamps every field of a response with the first decode time.
3. Test-fixture errors, not code bugs: a 13-bit SOC fixture, the DB's cell names (`Cell 01 V`), and an integration wait condition that was too weak.

### 4.1 Hardening review (second pass)

Each issue below was first reproduced with a probe script, then fixed and covered by `test/hardening.test.mjs`.

| # | Confirmed bug | Fix |
|---|---|---|
| 1 | **Source mixing.** Swapping `poller.elm` from demo to a Serial transport mid-session recorded both `demo` and `vehicle` samples in one log. | The source is locked at start. A transport replacement pauses the session and discards (and counts) data from the new link. `resume()` accepts only the same source. |
| 2 | An **unrecognised transport could be labelled `demo`.** | Unrecognised transports may only be `simulated`. |
| 3 | **USB disconnect / `App.disconnect()` went unnoticed.** The session stayed `running` with no event. | The watchdog and per-record checks pause with `transport_disconnected`. Resume requires an initialised link. |
| 4 | **Database switch (`autoDetectCar`/`reloadDb`) silently orphaned the session** on the old Poller. | Optional `app` context; the session stops with `database_changed`/`poller_replaced` and cleans up. |
| 5 | **An exception in the app's `onActivity` produced `error` samples** for a job whose data had been decoded, because the Poller reports it through `onError`. | The session detects it and logs a `callback_error` event instead. |
| 6 | **Overwritten Poller callbacks silently stopped error logging.** | Detected and re-wrapped; reported as `hooks_reinstalled` and as a `hookGaps` loss. |
| 7 | **Buffer overflow was silent** apart from a counter in `stats()`. | `buffer_overflow` events, `dataLoss()`, manifest notice, `-INCOMPLETE` file name. |
| 8 | **Decode timestamps ignored the session clock** (they used `Field.lastUpdated`), and failure records shared the same unlabelled time column. | One clock for all records; `time_basis` (`decode` / `job_end`); renamed `host_time_*` columns; manifest states that the ECU acquisition time is unavailable. |

Defensive changes made alongside, with no failure reproduced first:

- `start()` now unwinds on any exception. The guard-violation path already cleaned up, and that is now tested.
- A job failure after some of its fields were decoded no longer overwrites those decoded fields with `error` records.

The changes are confined to `js/logger/session.js` and `js/logger/serialize.js`.
The test updates cover the intentional changes: the CSV column layout, the
source rules, and `fresh: false` after stop.

## 5. Limitations (known, by design for Phase 1)

- **Neither the ECU acquisition time nor the request start time is observable.** Records carry host decode or job-end times only (`time_basis`). The offset from the true sampling moment (round trip plus queueing) is unknown and is not estimated.
- **The raw response hex isn't captured** (same reason). The decoded `raw` integer is logged per field.
- **Poller and database replacement** are detected only when the session is given `app` (an object exposing the current `poller`/`db`), and with up to one watchdog period of delay. Without `app`, only `poller.db` changes are seen.
- **Disconnect detection** relies on `elm.initialized === false` or the Poller stopping. A link that hangs without either shows up as `error` records (ELM timeouts), not as a disconnect.
- **The same source on a new link is not proof of the same car.** Resume after a reconnect is the user's decision. A different Zoe Ph1 can't be told apart from the database alone.
- **Callback gaps:** while another piece of code has replaced the Poller callbacks (up to one watchdog period), job errors and `not_decoded` records are missed. They are counted, not reconstructed.
- **`poller.pause()` by other screens** (DTC, Service, Detect) creates gaps that show only as time gaps, not as events.
- **The sampling period isn't fixed-rate.** It's the interval plus the duration of the job and of the other queued jobs. A screen subscribed to the same request at a faster interval makes the logger record faster too. Those samples are genuine acquisitions.
- **The Poller's own back-off** after errors is up to 20 s per job. Error records appear at that cadence.
- **No persistence.** The data lives in memory only and is lost on reload or tab close.
- **Ph1 only.** Profiles refuse other databases (strict). Ph2, Twingo and Twizy need their own verified profiles.
- **BCB-OBC (`session required`)** is polled in the default session. If the Q90 refuses, the charger fields will log as `error` (see §6).
- Free frames like `42e` and `654` depend on what the EVC broadcasts in each vehicle state. If a frame doesn't appear within the ELM timeout, its fields log as `error`.

## 6. Blockers and open items needing the vehicle

- **No access to the Q90 or to the vLinker FS from this environment.** Nothing has been measured on the vehicle: real request latency, which ECUs answer while charging or parked, and whether the BCB reads work without a session. This is the main open item, not a code blocker.
- Real-hardware detection: `SerialTransport` is classified as `vehicle` (tested in Node by class). The Web Serial path itself is unchanged and wasn't exercised here.

## 7. Phase 2 recommendations

1. **Vehicle verification run** (Q90 + vLinker FS, Chrome on Windows):
   - Run each profile for 10–20 minutes while parked, during AC charging and while driving, then export.
   - Fill the verification matrix of inventory §5: answers, plausibility, scaling against a meter, latency per request.
   - Decide on BCB session handling from the observed NRCs.
2. **Additive app hooks**, the only changes to existing files. Each needs review:
   - `App.onPollerReplaced(newPoller)`, so a session can react immediately instead of on the next watchdog tick (pass `app` to `LoggerSession` meanwhile);
   - an optional `Poller.onJobStart(job)` / `onPayload(job, hex, t0, t1)` for request start times and raw hex;
   - `Poller` pause/resume notifications.
3. **Logger screen:**
   - profile picker;
   - cell-interval slider (5–60 s);
   - start/pause/resume/stop;
   - live counts per quality;
   - errors;
   - the DEMO banner;
   - CSV/JSONL download (Blob).
4. **Screen Wake Lock** while a session is active, plus `visibilitychange` events in the log.
5. **IndexedDB persistence:** chunked flushes from the ring buffer, `navigator.storage.persist()`, recovery after a reload.
6. **Charging profile refinement:** enable the BCB jobs only while `654.2` (plug) is connected. Add a 12 V auto-stop threshold on `7ec.622005.24`.
7. **CI:** add `npm test` to a workflow. It wasn't added in this PR to keep CI configuration untouched.
