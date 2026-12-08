# Polling architecture analysis

What the current request/decode path does, and what that means for a logger.
File references are to the current `main` (`eb8bc28`).

## 1. Data path today [VERIFIED by reading source]

```
Screen.bind(sid, interval)                 js/screens/screens.js
   └─ Poller.subscribe(sid, interval, owner)   js/core/poller.js
        └─ job per (frameId) or (frameId.requestId); interval = min over owners
Poller._loop  (single async loop)
   └─ pick the job with the earliest dueAt ≤ now
        ├─ free:  Elm327.requestFreeFrame(id)   ATCRA<id> → ATMA → first line → CR stop
        └─ diag:  Elm327.requestIsoTp(ecu, req) ATSH/ATCRA/ATFCSH (+ATSP7/ATCP) → manual ISO-TP
   └─ _decode(hex, fields) → Field.decodeFromBinaryString → Field.setValue
        └─ Field.listeners (screens, virtual fields) are called synchronously
   └─ job.dueAt = now + max(interval, 80 ms) + backoff(errors)
Transport (Serial / BLE / WebSocket / Demo)   js/device/transport.js, demo.js
```

Key properties **[VERIFIED]**:

- **One request at a time.** `_loop` awaits each job, and a new `Elm327.send` aborts any command still waiting (`overlapping command`). Throughput is bounded by round-trip latency, not by CAN bandwidth.
- **Grouping.** All fields of one response are decoded from a single request. Subscribing 7 battery SIDs produced **5 jobs** in the demo run (`42e.0`, `42e.44` and `42e.38` share frame `42e`).
- **Scheduling.**
  - The job with the earliest due time runs next. There's no priority.
  - The period is *interval + job duration* (`dueAt` is set after completion), so the sample rate drifts with bus latency. It is not fixed-rate.
  - The minimum spacing per job is 80 ms.
  - A failure backs off by `errors × 2 s`, capped at 20 s.
- **Addressing cache.** `Elm327` re-sends `ATSH/ATCRA/ATFCSH` only when the target ECU changes, and `ATSP6↔ATSP7` only when the addressing width changes. After a free-frame capture, the next diagnostic request first sends `ATAR`.
  - Interleaving ECUs therefore costs extra round trips.
  - Alternating 11-bit and 29-bit ECUs costs the most.
- **Subscriptions are per screen.**
  - `Screen.unmount` calls `poller.clearOwner(id)`, so navigating away stops that screen's polling.
  - Jobs are shared between owners, and the minimum interval wins.
- **Values are shared, mutable singletons.**
  - `Field.value` is overwritten on each decode.
  - `lastUpdated` is `Date.now()` at decode time.
  - Nothing keeps history, the raw payload, or the request timestamps.

## 2. Demo measurement [VERIFIED — synthetic, not vehicle timing]

The real `Poller` + `Elm327` ran on `DemoTransport` in Node for 5 s with 7 battery
SIDs at interval 0:

| Job | Completions in 5.0 s |
|---|---:|
| `d:7ec.223203` | 42 |
| `d:7ec.223204` | 42 |
| `d:7bb.2103` | 41 |
| `f:42e` | 41 |
| `d:7ec.223206` | 41 |
| **total** | **207 (~41 jobs/s, ~120 ms per job cycle per job)** |

With no bus latency, the **80 ms floor dominates**: each job runs about every
120 ms (80 ms floor plus the time the other jobs take). Real ELM327 latency
adds to this.

## 3. Limitations for logging

### 3.1 Capability gaps (the code does not do this) [VERIFIED]

1. **No time series.** Only the latest value survives. A logger has to copy values out at decode time, through `Field.listeners`.
2. **No sample metadata.**
   - Listeners receive the `Field` only, so request start and end times, the job key, the raw payload hex and the attempt number are not available.
   - `Poller.onActivity(job)` fires after the decode without the payload.
   - Raw capture needs either a hook in `Poller._runJob` or wrapping `Elm327.requestIsoTp` / `requestFreeFrame`.
3. **Stale values look fresh to consumers.**
   - If a response is too short, `decodeFromBinaryString` returns `false` and the field keeps its old value and old `lastUpdated`.
   - If a request fails, nothing marks the field.
   - A logger must compare `lastUpdated` with the job's completion to tell "fresh" from "carried over".
4. **Errors are not structured.** `onError` overwrites the status bar text. There's no per-job error counter outside the job object and no log of NRCs.
5. **The wall clock only.** `Date.now()` can jump (NTP, manual change). There's no monotonic timebase (`performance.now()`).
6. **Diagnostic sessions are never opened by the poller.**
   - `Ecu.sessionRequired` is parsed (`js/core/ecus.js`) but is never read anywhere.
   - BCB-OBC on Ph1 is flagged `1`.
   - `TesterPresent` is never sent periodically. Only one-off `startSession` calls exist in the Service, Pro and Backups screens.
7. **Pauses create silent gaps.** `poller.pause()` (used by Detect, DTC and Service procedures) stops every job, and nothing records it.
8. **A database switch replaces the poller.** `App.autoDetectCar()` and `reloadDb()` build a **new** `Poller` and `VehicleDb`. Any subscription and listener attached to the old instances is silently lost. `disconnect()` stops the loop.
9. **Placeholder requests.** On Ph2, Twingo and Twizy some well-known SIDs map to `999999`. Subscribing them makes the poller send `03999999`, which fails and backs off. That wastes bus time.
10. **Virtual fields aren't time-aligned.** `DcPowerIn/Out` and `InstantConsumption` recompute on *any* dependency update. They combine a fresh V with an I that may be seconds old, or that comes from another ECU on Ph2.
11. **Per-response field lookup scans the whole registry.** `fieldsForResponse` filters `registry.all` on every job: 39,486 fields on Ph2. That's a cost per job; an index would avoid it **[ASSUMPTION: negligible at ≤10 jobs/s; not measured]**.
12. **No persistence suited to logs.** The only storage in the app is `localStorage` (write journal, settings). Its quota is about 5 MB and it is synchronous **[ASSUMPTION: typical browser quota]**.

### 3.2 Throughput constraints [ASSUMPTION — must be measured on a car]

These are typical ELM327-class figures, not measurements from this repository:

| Operation | Expected cost |
|---|---|
| Single-frame UDS/KWP read, same ECU as the last one | ~30–80 ms over USB, ~60–150 ms over BLE |
| ECU switch (`ATSH`+`ATCRA`+`ATFCSH`, each a round trip) | +3 round trips |
| 11-bit ↔ 29-bit switch (`ATSP6/7`, `ATCP`) | +1–2 more round trips |
| Multi-frame response (e.g. Ph1 `2141`, ~128 bytes ≈ 19 CAN frames) | ~100–300 ms |
| Free-frame capture (`ATCRA`+`ATMA`+stop+`ATAR`) | ≥ 1 broadcast period of the frame (100–500 ms per `_Frames.csv`) plus ~3 round trips |
| BLE writes | chunked at 20 bytes (`BleTransport.write`) **[VERIFIED]** |

Consequences, assuming about 100 ms per request:

- About **5–10 requests/s** in total.
- A Ph1 battery+charging profile of about 15 requests can refresh every **~2–3 s**.
- A full Ph2 cell sweep (≥96 DIDs) takes **~10–20 s**, and other values stall while it runs unless it's interleaved.

### 3.3 Browser and platform constraints

- **Background tabs** **[ASSUMPTION: Chromium behaviour]**: timers are throttled to about 1/s, and harder after about 5 minutes hidden. Mobile browsers may freeze or discard the tab. A charge session of several hours with the screen off will **lose data or stall**.
- **Screen Wake Lock** is requested only on the Dashboard screen (`js/screens/screens.js`) **[VERIFIED]**. The lock is released when the user leaves that screen.
- **`pagehide` disconnects the transport** **[VERIFIED]** (`js/main.js`). Any reload or navigation ends the logging session.
- **Web Serial and Web Bluetooth** are Chromium-only. iOS works only through Bluefy over BLE (README) **[VERIFIED: documented]**.
- **Demo mode produces synthetic values** **[VERIFIED]**. Logs recorded in demo mode must be marked as such and never mixed with vehicle data.

### 3.4 Vehicle-side constraints [ASSUMPTION]

- Polling keeps the CAN bus and ECUs awake. During long parked or charging sessions this drains the 12 V battery and can block normal sleep. The Zoe's most common breakdown is the 12 V battery (README, Service screen).
- Which ECUs answer while the car is off and charging is unknown. See inventory section 5, item 10.
- The ZE50 (Ph2) gateway (`S-GW3`) may restrict some diagnostic traffic. This analysis has not tested that.

## 4. What can be reused unchanged [SOURCE]

| Reusable piece | Why it fits a logger |
|---|---|
| `Poller.subscribe(sid, interval, owner)` with its own owner (e.g. `logger`) | Shares jobs with screens. The screens' `clearOwner` won't touch the logger's subscriptions. |
| `Field.listeners` | Gives a hook at decode time with no source change. |
| `FieldRegistry` / `VehicleDb` | Complete decode metadata: unit, scaling, enum, request. |
| Request grouping by `(ECU, requestId)` | Already minimises requests. |
| `Elm327` + transports | Unchanged. The logger never needs a new command. |
| `DemoTransport` | A deterministic test harness for logger code, provided its data is labelled synthetic. |
