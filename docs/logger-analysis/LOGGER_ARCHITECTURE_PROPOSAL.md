# Logger architecture proposal

Everything in this document is a **[RECOMMENDATION]** unless it carries another
tag. It builds on the inventory and on the polling analysis in this folder.
Nothing here has been implemented.

## 1. Goals and non-goals

**Goals**

- Record time-stamped battery, charging and 12 V data for sessions that last minutes to hours. The main use case is an AC/DC charge session or a drive on Zoe Ph1, then Ph2.
- Keep provenance with every value: raw payload, request, decode metadata, freshness, and whether it came from a vehicle or from demo mode.
- Export to open formats (CSV and JSON Lines) for offline analysis.

**Non-goals**

- Writes, routines or DTC clears. The logger is strictly read-only.
- Changing the existing ELM327 protocol flow, the ECU definitions or the transports.
- New runtime dependencies. Browser built-ins (IndexedDB, Blob download, Wake Lock) are enough.

## 2. Architecture

```
┌─────────────────────────────── js/logger/ (new, isolated) ───────────────────────────────┐
│ profiles.js      per-car logging profiles: [{sid, tier}], tiers → interval                 │
│ guard.js         read-only allow-list: free frames + service 21/22 only; rejects 999999,   │
│                  10/11/14/19/27/2E/2F/31/3B/3E; rejects SIDs missing from the registry     │
│ session.js       LoggerSession: start/stop, owner = 'logger', subscribes via Poller,      │
│                  attaches Field listeners, re-attaches after DB/poller replacement         │
│ sampler.js       builds Sample records at decode time (fresh vs carried-over detection)    │
│ store.js         ring buffer in memory → batched IndexedDB writes (chunked, per session)   │
│ export.js        CSV (wide or long) + JSONL + session manifest; Blob download             │
│ events.js        session events: connect, disconnect, pause/resume, db switch, errors     │
└───────────────────────────────────────────────────────────────────────────────────────────┘
          │ uses (read-only)                  │ observes
          ▼                                   ▼
   Poller.subscribe / clearOwner        Field.listeners, Poller.onError/onActivity (chained)
   VehicleDb / FieldRegistry            App connection lifecycle
```

### 2.1 Integration without touching the protocol path

Integration builds on four pieces of existing code **[SOURCE]**:

- **Subscribing.** `poller.subscribe(sid, interval, 'logger')` shares jobs with the screens. The screens' `clearOwner` calls only remove their own owners.
- **Capturing values.** A listener added to `Field.listeners` captures `{value, rawValue, lastUpdated}` on every decode.
- **Freshness.** Chain `poller.onActivity` and `poller.onError`: keep the existing handler and call it after the logger's own. This gives job completion and failure times. A sample counts as fresh when `field.lastUpdated ≥ jobStart`.
- **Lifecycle.**
  - The logger has to survive `App.autoDetectCar()` and `reloadDb()`, which both **replace** `app.poller` and `app.db`.
  - Phase 2 needs a small, explicit `app.onPollerReplaced` hook. Polling for the identity of `app.poller` is the hook-free fallback.

Two things need a decision before Phase 2, because they touch existing files:

1. **Raw payload capture.** Today the response hex isn't visible to listeners. The cleanest option is an optional `onPayload(job, hex, tStart, tEnd)` callback in `Poller._runJob`. It is additive and doesn't change the wire protocol. Wrapping `elm.requestIsoTp` at runtime avoids editing `poller.js` but is fragile.
2. **Session handling for `sessionRequired` ECUs** (BCB-OBC Ph1). Only add it if vehicle tests (Phase 3) show the default session is refused. It would add a `10C0` and periodic `3E00` *for logging only*. That is a diagnostic-command change and needs explicit approval.

### 2.2 Data model

A **Sample** has one row per field decode:

| Column | Source |
|---|---|
| `t_wall` (ms epoch), `t_mono` (`performance.now()`) | at listener call |
| `sid`, `name`, `unit` | `Field` |
| `value`, `raw` | `Field.value`, `Field.rawValue` |
| `fresh` | `true` if decoded in this job, `false` if carried over |
| `job` | `d:<frame>.<req>` or `f:<frame>` |
| `req_t0`, `req_t1` | from the payload hook (Phase 2+) |
| `payload_hex` | optional, per job not per field (dedupe) |

**Event** records: `connect`, `disconnect`, `pause`, `resume`, `db_switch`,
`job_error{job, nrc, message}`, `profile_change`, `wake_lock_lost`,
`visibility_hidden`.

**Session manifest:**

- app version (`APP_VERSION`), car key, detection result and transport kind;
- **`source: vehicle | demo`**;
- the profile and its tiers, start and end times;
- per-SID decode metadata (resolution, offset, unit, enum);
- the database identity: a hash of the `assets/<car>` files used.

### 2.3 Profiles and tiers (Ph1 example)

| Tier | Interval | Requests (Ph1) |
|---|---|---|
| fast | 1–2 s | EVC `223203`, `223204`; free `42e` |
| medium | 5–10 s | LBC `2103`, `2101`; free `427`, `654`, `65b`; BCB `225063`, `222001`, `22503a`, `22503b`, `22502c/d/e`, `22504a`, `225017`, `225026`; EVC `222005`, `223024`, `223025` |
| slow | 30–60 s | LBC `2141`, `2142`, `2104`, `2107` |
| session | at start and stop | EVC `223206`, `222006`; LBC `2161`, `2162`, `2166`; BCB `225062`, `2180` versions |

The BCB requests are only useful when mains is connected. A profile may enable
them conditionally, on `654.2` plug connected or `225063` supervisor state.

Ph2 profiles use the resolved aliases from inventory section 4.2. They need a
**round-robin cell sweep**: N per-cell DIDs per cycle, so a full 96-cell sweep is
spread over several minutes instead of blocking.

### 2.4 Storage and export

- Keep an in-memory ring buffer and flush to **IndexedDB** every few seconds or every N samples, in one object store per session and in chunks. **Don't** use `localStorage`, which is small and synchronous.
- Ask for `navigator.storage.persist()` when the user starts a session. Show the used and available quota.
- Export:
  - long-format CSV (`t_wall,t_mono,sid,value,unit,fresh`);
  - optional wide CSV, resampled to the fast-tier grid with clear "last value carried forward" semantics;
  - JSONL of samples and events;
  - `manifest.json`.
- Name every demo-mode export `*-DEMO-*`. Stamp it `source: demo` in both the manifest and each CSV header.

### 2.5 Robustness

- Hold a **screen wake lock** while a session is active, independent of the Dashboard. Log `wake_lock_lost` and `visibility_hidden` events. Warn the user that a hidden tab will throttle **[ASSUMPTION about browser behaviour]**.
- Measure the **stall watchdog** on the monotonic clock. If no job completes for more than X s, emit an event. Don't reconnect automatically in the first version.
- **Never** run Service or Pro writes while a session is active. At minimum, record `pause` and `resume` events so gaps are explained.
- Keep track of 12 V state. Log `7ec.622005.24` and offer an auto-stop threshold, so logging doesn't drain a parked car **[ASSUMPTION: drain risk]**.

## 3. Implementation phases

| Phase | Scope | Touches existing files? | Exit criteria |
|---|---|---|---|
| **0. Analysis** (this work) | inventory, polling analysis, proposal | no (docs only) | reviewed |
| **1. Logger core, headless** | `profiles`, `guard`, `sampler`, `store` (with an in-memory backend for tests), `export`; Node tests driven by the real `Poller` + `DemoTransport` | no (new `js/logger/`, plus a test script) | the guard rejects every non-read service; demo session exports valid CSV/JSONL marked `demo`; freshness detection proven by forcing short responses |
| **2. App integration and UI** | "Logger" screen: start/stop, profile, live counters, errors, quota, export; wake lock; survive DB switch, pause and disconnect | yes, small and additive: register the screen; the `onPollerReplaced` hook; the optional `onPayload` hook | 2 h demo session without loss; DB switch mid-session recorded as an event |
| **3. Vehicle verification, Ph1** | verification matrix per profile SID: answers? plausible? scaling checked against a meter? latency per request? which ECUs answer while charging or parked? | no code changes | a signed-off verification table; measured request latencies replace the [ASSUMPTION] figures |
| **4. Ph2 / ZE50** | Ph2 profile, round-robin cell sweep, alias verification, time-aligned virtual power | possibly the virtual fields (own copy in the logger) | same matrix for Ph2 |
| **5. Analysis helpers** | charge-session detection, energy integration (∫V·I dt) against the BCB mains power, charger efficiency, SOC/SOH trends, simple in-app viewer | no | reproducible results on recorded logs |

Twingo III and Twizy stay out of scope until field definitions for their battery
ECUs exist (inventory section 3).

## 4. Main technical risks

| Risk | Impact | Mitigation |
|---|---|---|
| Wrong or unverified scaling or meaning in the CanZE databases (e.g. `1fd.0`, Ph2 aliases) | wrong conclusions | Phase 3 verification matrix; log `raw` next to `value`; keep DB metadata in the manifest |
| Throughput (one request at a time, ~5–10 req/s **[ASSUMPTION]**) | coarse sampling, slow cell sweeps (Ph2) | tiers, grouping, round-robin sweeps, measured budgets |
| Browser background throttling and tab discard | gaps or a stalled session over hours | wake lock, visibility events, user guidance; out-of-browser capture as a later option (`tools/spp-bridge.py` already relays traffic) |
| Database or poller replacement on auto-detect | silently lost subscriptions | an explicit lifecycle hook (Phase 2) plus a `db_switch` event |
| Stale values reported as fresh | false time resolution | `fresh` flag from job timing; carried-over values never interpolated |
| Non-simultaneous V and I (especially Ph2: LBC vs EVC) | power and energy errors | the logger computes power only from samples within a defined time window; flag the skew |
| ECU sleep or wake behaviour while charging; keeping the car awake | missing data; 12 V drain | measure in Phase 3; 12 V auto-stop; conservative intervals while parked |
| `sessionRequired` ECUs (BCB Ph1) refusing default-session reads | no charger data | test first; add session handling only with approval |
| Accidental write or clear via a generic SID list | ECU misconfiguration | `guard.js` allow-list enforced at profile load **and** subscribe time; unit tests |
| Storage quota or IndexedDB eviction | lost logs | `storage.persist()`, chunked writes, periodic export prompt |
| Demo data mistaken for vehicle data | fabricated results | `source` stamp in the manifest, the CSV header and the file name |

## 5. Recommended next development task

**Phase 1, the read-only guard and the logging profiles.** That means a new
`js/logger/guard.js` and `js/logger/profiles.js`, plus a Node test script. No
existing file changes.

1. Encode the Ph1 profile from section 2.3 as data: the SIDs and their tier.
2. Implement the allow-list: free frames plus `21xx`/`22xxxx` only, and reject `999999` placeholders and unknown SIDs.
3. Validate the profile against `VehicleDb('ZOE')` in a test. Every SID must resolve to a read-only request, and the test should count the resulting jobs per tier.
4. Run the profile against `DemoTransport` and assert the job count and cadence. Label the output as demo.

This turns the inventory into executable, testable data. It also locks in the
safety property (the logger can never issue a write) before any storage or UI
work starts.
