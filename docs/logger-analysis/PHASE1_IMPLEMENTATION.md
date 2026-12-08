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
| `charging` | 37 | 27 | fast 2000 · medium 10000 · slow 30000 · session 300000 |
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
  - **Pause** unsubscribes; **resume** re-subscribes; **stop** also restores `poller.onActivity`/`onError`.
- **Capture:**
  - A listener on each profile `Field` records a sample when the Poller decodes it.
  - Chained `onActivity`/`onError` hooks detect, per job, the fields that weren't decoded and the jobs that failed.
- **Timing:**
  - `t` is the wall-clock decode time of the response.
  - `tMono` is monotonic ms since the session started.
  - **All fields of one response share one acquisition time.** A test caught 62 cells from one `2141` response straddling a millisecond; the session now fixes this.
- **Freshness:**
  - `fresh: true` only for a value decoded by the job that just ran.
  - A failed job produces `quality: error` for its fields. A response without a field's bytes produces `quality: not_decoded`. Both have `value: null` and `fresh: false`. **The old value is never repeated** (tested: the `Field` still holds 371.5 V while the log records `not_decoded`).
  - `latest(sid)` and `snapshot()` report `fresh: false` once the newest record failed, or once it's older than `max(2 × interval, interval + 5 s)`.
- **Quality values:** `ok`, `unavailable` (the ECU reported all-ones, which the decoder turns into `NaN`), `not_decoded`, `error`.
- **Source:**
  - Detected from the Poller's current transport: `DemoTransport` → `demo`; Serial/BLE/WebSocket → `vehicle`.
  - An unknown transport (a test double) must declare `demo` or `simulated`. `vehicle` is refused, and so is a declaration that contradicts the transport.
  - The source is re-checked per sample, so `connect()` swapping the ELM is recorded as `transport_changed` or `source_changed`.
- **Records:**
  - Sample fields: `seq, t, tMono, source, profile, ecu, sid, name, value, raw, unit, quality, fresh, job, error`.
  - Event types: `start, pause, resume, stop, guard_warning, guard_violation, job_error{job, error, nrc}, source_changed, transport_changed`.

### 2.4 Storage and serialization

- `RingBuffer`: samples default to 100,000, events to 10,000; both are configurable. When full, the oldest record is dropped and counted (`samplesDropped`).
- `toCSV()`, `eventsToCSV()`:
  - RFC 4180 with CRLF line endings;
  - a `source` column on **every** row;
  - formula-injection prefixes neutralised.
- `toJSONL()`: line 1 is the manifest (`record: "manifest"`), then samples and events merged by `tMono` (`record: "sample" | "event"`).
- The manifest holds:
  - `sources`, `containsVehicleData`, and `notices` (the **"DEMO DATA: … not vehicle measurements"** text);
  - the intervals and, per SID, its request, ECU, resolution, offset, unit, bits and enum;
  - the guard warnings and the stats.
- `fileName(ext)` puts `-DEMO-` or `-SIMULATED-` in the name of any log that isn't from a vehicle.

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
const log = new LoggerSession({ poller: app.poller, profile: 'battery', intervals: { cells: 10000 } });
log.start();            // … later
log.pause(); log.resume(); log.stop();
const csv = log.toCSV(), jsonl = log.toJSONL(), name = log.fileName('csv');
```

## 3. Test results

Command: `npm test` (Node 22, no network, no extra packages).

```
# tests 40
# pass 40
# fail 0
# duration_ms ~7000
```

The suite ran 5 times in a row and passed every time.

| File | Tests | Covers |
|---|---:|---|
| `guard.test.mjs` | 10 | allow-list and lengths; every forbidden service; placeholder; whole-Ph1-DB sweep (no accepted field maps to a non-read request); ECU address checks; job checks; Ph2 29-bit ECUs and placeholders |
| `profiles.test.mjs` | 11 | all 3 profiles resolve in `assets/ZOE`; 96 cells = 2141 (62) + 2142 (36 incl. sum/pack); cells interval 5–60 s enforced; tier validation; job collapsing; BCB warning; refusal on a non-Ph1 DB |
| `buffer-serialize.test.mjs` | 5 | ring-buffer bounds and drops; CSV escaping and injection; CSV/JSONL layout; DEMO/SIMULATED file names |
| `session.test.mjs` | 11 | real `Poller` + scripted ELM: lifecycle, hook restore; samples with ECU/SID/value/unit/source/quality; `not_decoded` and `error` never carry old values; NRC events; shared jobs with screens (no duplicate jobs, max 1 request in flight, no repeat < 80 ms); pause during shared polling; bounded storage; stale expiry; honest source rules; one session per Poller; export metadata |
| `demo-integration.test.mjs` | 3 | real `Elm327` + `Poller` + `DemoTransport`: **every transmitted diagnostic payload is `21xx`/`22xxxx`**; no `10`/`3E`; post-init AT commands limited to addressing/monitoring; no overlapping commands; every row `demo`; 96 cells from exactly one 2141 + one 2142 request in the 5 s interval, sharing one timestamp per response |

Other checks:

- `node --check` passes on all new files.
- `npm run build` still produces `dist/zoeweb.html` (1.23 MB, logger not bundled).
- The built app loaded in headless Chromium and connected in demo mode with no console errors.

## 4. Fixed during testing

1. **JSONL record type collision (bug).** An event's own `type` (e.g. `start`) overwrote the line's record type. Fixed: the record kind is now a separate `record` key.
2. **One response, several timestamps (bug).** `Field.lastUpdated` is taken per field, so the 62 cells of one response could get two different times. Fixed: the session stamps every field of a response with the first decode time.
3. Test-fixture errors, not code bugs: a 13-bit SOC fixture, the DB's cell names (`Cell 01 V`), and an integration wait condition that was too weak.

## 5. Limitations (known, by design for Phase 1)

- **Request start time isn't observable.** `t` is the decode time and includes the ELM round trip. There's no hook in the Poller, which was deliberately left unchanged.
- **The raw response hex isn't captured** (same reason). The decoded `raw` integer is logged per field.
- **Poller replacement.** `App.autoDetectCar()`/`reloadDb()` create a new Poller. A session bound to the old one stops receiving data silently. The headless API has no app lifecycle hook yet.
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
   - `App.onPollerReplaced(newPoller)`, so a session can re-attach or stop on database switch;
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
