# Android Phase C — design note

Status: **approved by the owner on 2026-12-14** (Phase C rule 1 of `CLAUDE.md`). The owner's decisions are in [section 9](#9-owner-decisions-2026-12-14). Implementation follows B2, after the A/B spike of [section 11](#11-ab-spike-throw-away).

Baseline: `main` at `b1b929d` (Phase A + B merged). Source requirements: `docs/ANDROID_PHASES_BCD.md`, Phase C.

## 1. Problem and evidence

The Phase B logger runs entirely in the WebView: `js/core/poller.js` → `js/device/elm327.js` → `js/platform/android-usb.js` → `ZoeWebUsb` → `SerialBridge.kt` → `SerialSession.kt` (`ReadOnlyFilter`) → USB. Recordings go through `js/logger/session.js` → `recorder.js` → `storage.js` (IndexedDB).

When the app is not on screen, the WebView stops running the logger. Owner field evidence (`android/COMPATIBILITY.md`):

- charging run, 2026-12-11: 632 s of host gaps in about 11.5 min, the longest about 7.5 min;
- driving run, 2026-12-14: one 9.9 s host gap, 3.7 s after Start.

Both recordings were correctly marked INCOMPLETE. Whether the cause is renderer throttling, CPU suspend or HyperOS freezing is **not established**. The design must not assume one cause.

The Activity owns everything today:
- `MainActivity.onDestroy()` calls `serialBridge.close()`, which closes the port;
- `SerialBridge` keeps the session in Activity-scoped state.

Nothing survives the Activity.

## 2. Goals and constraints (summary of the binding rules)

- **Recording continues with the screen off.** A `connectedDevice` foreground service (FGS) with a persistent notification and a Stop action. `keepScreenOn` and WebView timers do not count.
- **One authoritative store** for Android recordings, including a migration of the existing IndexedDB sessions, read from the fixed origin `https://appassets.androidplatform.net`.
- **One set of ECU definitions and decode semantics.** The JS diagnostic engine is not forked or rewritten without an explicit owner decision.
- **`ReadOnlyFilter` stays the only gate to the port**, via `SerialSession.write()`, in every option.
- **Phone-battery protection:**
  - user threshold: default 15 %, 6–50 % or Off, with a warning at threshold +3;
  - mandatory stop at ≤ 5 %, even while charging, with a warning at 8 %;
  - Start is refused at or below the active cutoff.
- **Fixed stop order:** stop requests → flush → close USB → keep export/recovery possible → mark the recording incomplete.
- **Honest accounting:** gaps, restarts, link losses, discarded acquisitions and write failures are recorded. Nothing is lost silently.
- **Out of scope:** network or cloud (Phase D), new request types, ECU writes.

## 3. Where acquisition runs while the screen is off — the two main alternatives

Both alternatives share one prerequisite:
- the USB port, the battery policy, the wake lock and the recording state machine move out of the Activity into a `RecordingService` (FGS);
- the port gets **one process-wide owner** (section 3.3).

The alternatives differ in **who runs the request loop and the decoding while the screen is off**.

### 3.1 Alternative A — the existing JS engine, hosted by the service

The service owns a WebView, created with an application context wrapped in a `MutableContextWrapper`. That WebView runs the unchanged ZoeWeb page: `Poller`, `Elm327`, `AndroidUsbTransport`, `LoggerSession`, `Recorder`. The Activity attaches this WebView to its layout while visible and detaches it when hidden or destroyed. One JS App instance therefore serves both the screens and the recording, exactly as today.

**How it maps onto the current code:**

| Component | Change |
|---|---|
| `js/core/poller.js`, `js/device/elm327.js`, `js/core/fields.js` etc. | none |
| `js/logger/session.js` | none (it still decodes and timestamps samples) |
| `js/logger/recorder.js` | none; it gets a new backend |
| `js/logger/storage.js` | new `NativeBackend` with the same API as `IdbBackend` (`putSession`, `appendBatch`, `readSamples`, `readEvents`, `count*`, `deleteSession`, `listSessions`). It sends each batch over a new origin-restricted channel; Kotlin writes it in one SQLite transaction. |
| `js/logger/controller.js` | the visibility / host-gap logic stays as a measurement. Start/Stop also tell the service (FGS start/stop). |
| `SerialBridge.kt` | moves from the Activity to the service. `close()` is no longer tied to `Activity.onDestroy()`. |
| `SerialSession.kt`, `ReadOnlyFilter.kt` | none |
| `LocalWebChromeClient.kt` | dialogs need an Activity. While none is attached, `confirm()` returns false (the safe default: no resume without a visible confirmation). |

**What has to be proven first.** Alternative A stands or falls on this; a device spike must show it:

1. JS timers and message handlers in a WebView that is **detached from any window** keep running at the Poller's cadence (30–120 ms sleeps, 1–3 s ELM timeouts) for 30 and 120 min with the screen off, on HyperOS 3 / API 36 and on API 29.
   - Chromium treats a detached or invisible page as hidden and may throttle timers in hidden pages (to about 1 Hz, and in Chrome to 1/min after 5 min).
   - Whether Android WebView applies this to a detached view is **not known** and must be measured, not assumed.
2. The renderer process is not killed while hidden. Mitigation: `WebView.setRendererPriorityPolicy(RENDERER_PRIORITY_IMPORTANT, false)`.
3. Nothing calls `pauseTimers()` or `onPause()` on that WebView. Neither the Activity nor the system may do this.

**Strengths:**
- One engine, so one set of decode semantics by construction.
- Smallest change to tested JS code.
- Screens and recording share Poller jobs exactly as today.

**Weaknesses and risks:**
- **Throttling:** depends on WebView behaviour that Google can change in any WebView update, outside the app's control. A spike passing today is not a guarantee.
- **Renderer crash:** a renderer crash (`onRenderProcessGone`) or a WebView update kills acquisition. The JS in-memory batch is lost, up to `flushMs`: 2 s / 500 records by default; 250 ms is proposed on Android.
- **Timestamps:** stay "decode time on the JS clock"; the request/response timing required by Phase C is not observable there. A later step could pass native send/receive times with `ZoeWebUsb` `data` messages.
- **Battery cutoff** has to cross into JS to stop the Poller (an extra hop in the "nothing may delay this" path). The native side can always enforce the order by closing the port itself after a short deadline (section 4.4).
- **Wording conflict:** the source requirement says the *native service owns request scheduling, timestamps, data acquisition*. A keeps scheduling in JS, so it needs the owner to accept a deviation from that wording.

**Size:** small to medium. Service + port owner + `NativeBackend` + SQLite store + state machine. No acquisition code is ported.

### 3.2 Alternative B — native acquisition in the service

The service runs the request loop itself. JS keeps the screens and, depending on the variant, the decoding.

**Common parts (both variants):**

- **`acq/JobPlan.kt`.** When the user starts a recording, JS resolves the profile exactly as today (`profiles.js` → `resolveProfile()`). It sends a **job plan** to the service; the plan is what `Poller.subscribe()` builds today:
  - `{key, type: free|diag, frameIdHex, requestId, responseId, toIdHex, isExtended, intervalMs}` per job;
  - the plan also carries the profile id, the DB car key and the app version.
- **Native validation of the plan:**
  - every `requestId` must pass the same rules as `ReadOnlyFilter` (`21 xx`, `22 xxxx`);
  - CAN ids must be plausible (11-bit `7xx` for diag, or a known free-frame id);
  - `intervalMs` must be at least 80 ms (the Poller floor);
  - the job count is capped.

  The service cannot be told to send anything else, and every generated line still goes through `SerialSession.write()` → `ReadOnlyFilter`.
- **`acq/Scheduler.kt`** reproduces `Poller._loop`/`_runJob`:
  - earliest-due job first;
  - `dueAt = now + max(interval, 80) + backoff`, with backoff = `min(errors × 2000, 20000)`;
  - strictly one request at a time.

  Tested against shared scheduling vectors (`test/fixtures/scheduler-vectors.json`, same idea as `readonly-filter-vectors.json`). The Node tests run them against the real JS `Poller`. The scheduler uses monotonic time, so a wall-clock change cannot shift the cadence.
- **`acq/ElmDriver.kt`** reproduces the subset of `elm327.js` the logger uses:
  - `init()` (the same allow-listed AT sequence);
  - `requestFreeFrame()` (`atma`, then an empty line to stop);
  - `requestIsoTp()`: `atar`, `atsp6/7`, `atcp`, `atsh`, `atcra`, `atfcsh`, the request, prompt handling and CAF0 response line parsing / ISO-TP reassembly.

  Tested against shared ELM transcripts (`test/fixtures/elm-transcripts.json`), which the Node tests also run against `elm327.js`: both drivers must write the same lines in the same order and reach the same result. The transcripts are synthetic, written from the ELM327 line format, with made-up payload bytes and no vehicle data.

  Implemented in B2 step 4. The driver differs from `elm327.js` only on the safe side:
  - it sends only single-frame requests;
  - it returns results as values with an outcome; only link problems throw;
  - when the prompt arrived without a frame it does not wait a second time;
  - a single frame shorter than its length byte is an error.
- **Timestamps** are taken on the serial I/O thread:
  - `request_sent` (after `port.write`) and `response_end` (the `>` prompt);
  - wall clock `System.currentTimeMillis()` plus monotonic `SystemClock.elapsedRealtimeNanos()`, which keeps counting through deep sleep.

  This covers the "request/response timing" requirement.
- **Scheduler lateness** is measured natively, which replaces the JS host-gap measurement during a native recording. A job picked more than 5 s after its due time (the JS `gapMs`) is reported as a `scheduler_late` gap.
- **`acq/Acquisition.kt`** is the loop of one run: adapter init, then the scheduler and driver, one job at a time. It reports every result (including `discarded` at an abandoning stop), lateness, link loss and the end of the run to a listener, which the service connects to the state machine and the store (step 5).
- **`acq/PortElmLink.kt`** is the link from the driver to the port through a `PortOwner` lease:
  - every line goes through `PortOwner.write` → `SerialSession.write` → `ReadOnlyFilter`;
  - `request_sent` is stamped on the serial I/O thread right after the write;
  - `response_end` is stamped when the chunk with the prompt arrives;
  - a filter refusal raises an error and stops the run, because valid plans cannot produce one.
- **While a native recording runs, the service owns the port.**
  - The JS Poller of the visible UI does not talk to the adapter.
  - Live screen values come from the service's stream, through the channel, and are decoded in JS (variant B2) or delivered decoded (B1).
  - Screens that need fields outside the recording plan show "not in this recording".
  - A later option: JS may *add* UI-only jobs to the plan while visible. These are validated the same way, not recorded, and removed when hidden. This keeps today's "screens and logger share jobs" behaviour.
- **Outside a recording**, the Phase B path is unchanged: JS Poller → `ZoeWebUsb` → `SerialSession`.

**Variant B1 — full native port.** Kotlin also decodes fields (`fields.js` bit extraction, resolution/offset, enums) and produces finished samples.

- This is a **second implementation of the decode semantics**. Keeping it equal needs shared decode vectors (response hex → expected values) run in Node against `fields.js` and on the JVM.
- It is exactly the "fork the JS diagnostic engine" that `CLAUDE.md` forbids without an owner decision.
- Size: large.

**Variant B2 — native acquisition, raw-first; decoding stays in JS (chosen).**

- **The service stores raw responses only.** One row per completed job:
  - session, seq, job key;
  - `request_sent` and `response_end` times;
  - outcome: `ok` / `no_data` / `nrc` / `timeout` / `error`, with the ELM error text;
  - the payload hex.

  It decodes nothing.
- **JS decodes** whenever samples are needed: live screens, history view, CSV/JSONL export. The decoder is the existing `fields.js` (`decodeFromBinaryString`), wrapped in a new pure function, `js/logger/raw-decode.js`. It turns a raw row into exactly the sample records `LoggerSession._onJobDone` / `_record` produce today:
  - the same `quality` values (`ok`, `unavailable`, `not_decoded`, `error`);
  - `fresh`;
  - time basis: a new `response` basis, i.e. the native `response_end`.

  Node tests feed recorded raw rows through it and compare with the live `LoggerSession` output for the same responses.
- **Logger profiles use plain fields only:** the read-only guard rejects virtual/computed `800.*` fields (`js/logger/guard.js`, `VIRTUAL_FIELD`), so decoding is the deterministic bit extraction of `fields.js`. A raw row can always be decoded later with the stored DB car key.
- **Live values while screen on:** the service posts each raw row on the channel; the UI decodes it with the same function. Screen off: nothing is posted, nothing is lost, everything is in the store.

**Strengths of B2:**
- Acquisition, scheduling, timestamps and durable writes are native and independent of WebView throttling, renderer death and Activity death. This is the literal Phase C requirement.
- Decode semantics stay single-sourced in JS.
- Raw rows also make later re-decoding possible (e.g. after a CanZE DB fix) without new measurements.
- The battery cutoff path is entirely native (no JS hop).

**Weaknesses and risks of B2:**
- The ELM327 request subset and the scheduler exist twice, JS for the interactive path and Kotlin for recordings. This is mitigated by shared transcript and scheduling vectors, and by both sides still passing through the single `ReadOnlyFilter`.
- Live screens during a recording see only plan fields, unless the UI-job extension is built.
- Export becomes "read raw rows → decode in JS → serialize". Large exports need paging; the export chunking of Phase B already handles size.
- **Manifest change:** the format moves to `formatVersion: 3`. It adds the `response` time basis, `request_sent_ms` and `acq: "native"`; existing fields are unchanged. CSV gets the new columns **appended** at the end, so old readers keep working.

**Size:** medium. Service + port owner + store + state machine (same as A) plus `ElmDriver` (~250 lines), `Scheduler` (~100), `JobPlan` validation, `raw-decode.js` and the vectors.

### 3.3 Port ownership (both alternatives)

| Today | Phase C |
|---|---|
| `SerialBridge` (Activity-scoped) opens the port and holds `SerialSession` | A process-wide `serial/PortOwner` holds the only `SerialSession`. `SerialBridge` (interactive, JS) and `RecordingService` request it. At most one holder at a time. |
| `MainActivity.onDestroy()` closes the port | The Activity releases only *its* holder. A port held by the service stays open. |
| One writer: the single `io` executor in `SerialBridge` | One writer: the single I/O thread inside `PortOwner`, used by whichever holder is active |

`SerialSession.write()` → `ReadOnlyFilter.checkText()` stays the only write path, unchanged. `SerialStatus` counters stay process-wide and keep showing in USB Diagnostics and in the redacted report.

### 3.4 Decision: B2, after an A/B spike

The owner chose **B2**, preceded by a short A/B spike on the Xiaomi (section 11). The spike needs no storage code. It is one throw-away debug build with an FGS that:
- (a) keeps a detached WebView polling Demo-free timers and logs their lateness;
- (b) runs a minimal native loop of `ati` / `atrv` lines through `SerialSession`.

Both run for 30 min with the screen off, so the owner sees both numbers before deciding.

B2 stays the plan even if A passes the spike: A's result can change with any WebView update, while B2 meets the requirement's wording ("native service owns scheduling, timestamps, acquisition") without forking the decode semantics. The spike measures whether the native loop works with the screen off and whether it needs the wake lock; its A half is recorded for reference.

## 4. Stop and recovery state machine

### 4.1 Owner and threading

- `recording/RecordingStateMachine.kt` is a pure Kotlin class with no Android types, so all of it is JVM-unit-testable.
- `RecordingService` owns it. Every trigger (user, notification, USB, battery, storage, system) is posted as an event to **one** single-threaded queue (a `HandlerThread` or a coroutine actor). Transitions therefore never run concurrently.
- Side effects are commands the state machine returns to the service:
  - stop scheduler, flush, close port, release wake lock, stop foreground, notify UI;
  - the service executes them in the returned order.

### 4.2 States

```
IDLE ──start(ok)──▶ STARTING ──port+init ok──▶ RUNNING
  ▲                   │ fail                     │  ▲
  │                   ▼                          │  │ resumeConfirmed (user, port re-opened)
  │                FINAL(not started,            ▼  │
  │                no session row kept)        PAUSED(reason)
  │                                              │
  └───────────── FINAL(complete|incomplete) ◀── STOPPING(reason) ◀── any terminal trigger
                                                  (from RUNNING or PAUSED)
INTERRUPTED: assigned only by recovery, never by a running process (4.6)
```

- **PAUSED reasons:**
  - `user`;
  - `transport_disconnected` (detach);
  - `transport_failure` (I/O error after the 600 ms detach grace of Phase B).
- **Terminal triggers:**
  - `user_stop` (UI or the notification's Stop action);
  - `battery_threshold`, `battery_critical`;
  - `storage_low`, `storage_error`;
  - `service_destroyed`;

### 4.3 Triggers and transitions

| Trigger | From RUNNING | From PAUSED | From STARTING | IDLE / FINAL |
|---|---|---|---|---|
| Start (user, app visible) | – | – | – | refused if battery ≤ active cutoff, free storage < 200 MB or no USB permission; else STARTING. A missing notification permission does not refuse Start, it raises a lasting in-app warning (decision 4) |
| Pause (user) | PAUSED(user) | ignored | ignored | ignored |
| Resume (user) | ignored | only with explicit confirmation **and** a re-opened, re-initialised port → RUNNING; event `resume_confirmed` | – | ignored |
| USB detach / I/O error | PAUSED(link), port closed, wake lock released, notification "Paused — adapter disconnected" | event only (already paused) | FINAL(not started) | ignored |
| Battery ≤ threshold +3 / ≤ 8 % | warning event + notification text (once per level band) | same | – | – |
| Battery ≤ user threshold | STOPPING(battery_threshold) | STOPPING(battery_threshold) | abort → FINAL(not started) | – |
| Battery ≤ 5 % (even charging) | STOPPING(battery_critical) | STOPPING(battery_critical) | abort | – |
| Free space < reserve | STOPPING(storage_low) | STOPPING(storage_low) | abort | – |
| Write fails (SQLiteFull / I/O) | STOPPING(storage_error) | STOPPING(storage_error) | abort | – |
| Stop (user / notification) | STOPPING(user_stop) | STOPPING(user_stop) | abort | ignored |
| Service `onDestroy` / `onTimeout` (API 35+) | STOPPING(service_destroyed), synchronous best effort | same | abort | – |
| Process death (kill, crash, OOM, OS shutdown) | – (nothing runs) → recovery at next start (4.6) | – | – | – |

**Idempotency rule:** the first terminal trigger decides `stopReason`. Every later trigger in STOPPING or FINAL is only appended as an event (`also_requested: battery_critical`, …) and changes nothing. A second Stop is a no-op. JVM tests run all permutations of {Stop, detach, battery_threshold, battery_critical, storage_error, service_destroyed} in every state and check:
- exactly one final row;
- no duplicate records;
- every queued sample either committed or counted as lost.

### 4.4 The stop sequence (all terminal triggers)

These steps always run in this order, on the state-machine thread, with no network or UI wait in between:

1. **Stop new requests.** The scheduler accepts no new job.
   - For `battery_critical`, `storage_*` and `service_destroyed`, an in-flight request is **not** awaited. Its response is discarded and counted (`dataLoss.discardedJobs`), as `LoggerSession` does today on transport change.
   - For `user_stop` and `battery_threshold`, the in-flight request may finish, up to its ELM timeout (max 3 s).
2. **Flush.** One SQLite transaction writes the pending raw rows or samples, the pending events, `stopReason`, `endedAt`, `incompleteReasons`, the gap totals and `status = complete | incomplete`.
   - The status is `complete` only if nothing was lost and there were no gaps. These are the same rules as `Recorder.finish()`.
   - If the transaction fails, the status row is left as `recording` / `paused` on disk, so recovery later reports INTERRUPTED. The app never reports a state that is not on disk; this is the existing `finalWriteFailed` rule.
3. **Close USB.** `PortOwner.release()` → `SerialSession.close(reason)`.
4. **Release the wake lock**, then `stopForeground(STOP_FOREGROUND_DETACH)`. The final notification stays: "Recording stopped: phone battery 5 % — saved, incomplete".
5. **Notify the UI if it is attached.** Export and history work from the store as soon as step 2 is done.

**Battery cutoff, data side:** the target is that steps 1–3 take well under one second. The writer commits every 250 ms or every 200 records, so the batch pending at cutoff is small. Android may power off before 5 %, so zero loss is never claimed. Anything not committed is accounted for by recovery.

### 4.5 Battery policy (pure function + service glue)

- `recording/BatteryPolicy.kt` is a pure Kotlin class (one per recording, it remembers the warnings given): `(levelPct, charging, userThreshold|Off, alreadyWarned) → {ok | warn(kind) | stop(reason)}`.
  - The critical stop at ≤ 5 % cannot be disabled. Both the critical stop and the user threshold apply while charging too: stopping is the safe side.
  - The user threshold is 6–50 or Off; the default is 15.
- **Input:** the sticky `ACTION_BATTERY_CHANGED` broadcast (level × 100 / scale), registered by the service. Also a 30 s poll of `BatteryManager.BATTERY_PROPERTY_CAPACITY` as a backup.
  - `adb shell dumpsys battery set level N` changes both, so C07/C08 can be simulated. They are recorded as simulated.
- **Start refusal:** the level is at or below max(user threshold, 5).
- **Warnings:** once per band per session, re-armed only if the level rises by at least 2 points.

### 4.6 Crash / kill recovery

- **Durability bound:** samples and events are committed every 250 ms or 200 records. The session row carries `lastHeartbeat` and `lastCommittedSeq`, updated in the same transaction. A process death loses at most the uncommitted batch.
- **Detection:** at every process start (`Application.onCreate`, before any UI) `Recovery` scans for rows with status `recording` / `paused` that have no live service. Each one is set to `interrupted`, with:
  - `endedAt = lastHeartbeat`;
  - reason "app process ended (killed, crashed or phone shut down) — data after <lastHeartbeat> not recorded";
  - an event `service_restart_detected`.

  This is the same meaning as `recoverInterrupted()` in `recorder.js` today.
- **No silent auto-resume:** the service returns `START_NOT_STICKY`. If the system recreated it, it would restart vehicle polling without the user's confirmation, which the Phase B rule forbids. After a kill the user starts a new recording; the interrupted one stays in history, marked.
- **Renderer death (A only):** `onRenderProcessGone` → the service treats it like `transport_failure` (PAUSED) and recreates the WebView. Resume needs the user, as above.

### 4.7 Storage guard

- **Before Start:** `StatFs` free space ≥ 200 MB, otherwise Start is refused with an explicit reason.
- **While recording:** checked every 30 s. Below a 50 MB reserve the recording stops with `storage_low` *before* SQLite can hit `SQLITE_FULL`, so the final status can still be written.
- **Write errors:** `SQLiteFullException` or any write error → `storage_error`. The data committed so far stays readable and exportable. The failed batch is counted as lost in `lost.samples` / `lost.events`, with the reason.

## 5. Single store and the IndexedDB migration contract

### 5.1 Ownership

| Recording | Authoritative store | Written by |
|---|---|---|
| Android vehicle recording (Phase C+) | native SQLite (`recording/store`) | service only |
| Android Demo recording (Phase C+) | the same native SQLite, source `demo` | JS `LoggerSession` + `Recorder` with `NativeBackend` (foreground only, labelled demo) |
| Android recordings made with 0.2.x | IndexedDB until migrated, then native SQLite | migration only |
| Web / standalone app | IndexedDB, unchanged | JS, as today |

Two rules follow:
- On Android, from Phase C on, no new data is written to IndexedDB.
- A recording is never written to both stores.

### 5.2 Native schema (SQLite, version 1)

Implemented in `recording/store/SqliteRecordingStore.kt` with plain `SQLiteOpenHelper`. Room was dropped during implementation (B2 step 3): it adds an annotation processor and hides the transactions this store depends on. The journal is WAL with `synchronous=FULL`, so a returned commit survives a process kill or power loss.

- **`sessions`:**
  - the IDB `sessions` fields: id, profile, car, source, status, stop_reason, started_at, ended_at, committed and lost counts (raw / samples / events), incomplete_reasons (JSON array), manifest JSON;
  - plus `acq` (`native` | `js` | `imported`), `last_heartbeat`, the last committed seq per table and `meta_json` (plan, intervals, build info);
  - gaps are not a column: they are `gap` events in `events`, and the exporter folds them into the manifest.
- **`raw_responses`** (B2): `(session_id, seq)` primary key; job key, request-sent and response-end times (wall clock and monotonic), outcome (`ok`, `no_data`, `nrc`, `timeout`, `error`, `discarded`), error text, payload hex.
- **`samples`:** `(session_id, seq)` primary key, the sample record as JSON. Used for JS-recorded sessions (Demo and imported legacy).
- **`events`:** `(session_id, seq)` primary key; host time, monotonic time, type, detail JSON.
- **`migrations`:** the bookkeeping of 5.3, keyed by IDB session id.
- **Rules enforced by the store (JVM-tested):**
  - all writes for one batch, together with the session row, go in one transaction. This is the same invariant as `IdbBackend.appendBatch()` today;
  - seqs only grow, so a duplicate or out-of-order record rejects the whole batch and nothing is written;
  - a session that is `complete`, `incomplete` or `interrupted` accepts no more data;
  - `interrupted` is set only by recovery (4.6). At process start, every `recording` / `paused` session the service does not own becomes `interrupted`. In one transaction it gets `ended_at` = last heartbeat, an incomplete reason and a `service_restart_detected` event. This step is idempotent;
  - a full disk raises `StoreException(full = true)`, and the state machine turns that into `STORAGE_ERROR` (4.7).

### 5.3 Migration contract (IndexedDB → native)

1. **Who reads:** only a page of the fixed origin can open its IndexedDB. The migration therefore runs **in the WebView at `https://appassets.androidplatform.net`**, with the existing `IdbBackend` (`zoeweb-logger`, DB version 1). It sends each session to Kotlin over the origin-restricted recorder channel.
2. **When:** at the first launch of the Phase C build, before the history view loads. It runs once per session id.
3. **Before import:** the existing `recoverInterrupted()` rule marks any `recording` / `paused` IDB session as `interrupted`.
4. **Per session:**
   - JS streams the session row and its samples and events in pages (`readSamples`, `readEvents`, 2000 per page). It also sends a SHA-256 over the canonical JSONL of the session (manifest, then samples, then events, in seq order).
   - Kotlin writes everything in **one transaction**, recomputes the hash and checks the counts against `committed.samples` / `committed.events`. It commits only if both match.
5. **Idempotency:** a `migrations` table keyed by IDB session id stores `{status: done|failed, hash, counts, at}`. A session marked `done` is skipped; a `failed` one is retried at the next launch. Importing the same id twice never creates a duplicate.
6. **After success:** the IDB copy is **kept, read-only**. It is not deleted automatically, which gives a rollback source. The history view lists the native copy only. Deleting a recording in the app deletes both copies. A later, separately reviewed release may offer "free old storage", which deletes the verified IDB copies.
7. **Rollback:**
   - a failed transaction leaves nothing in SQLite, and IndexedDB is never modified, so failure is safe by construction;
   - if the native store itself is unusable, the app shows the IDB sessions read-only with "not migrated" and offers export from IDB, as today;
   - downgrading to a 0.2.x APK still finds the untouched IDB data.
8. **Evidence (C10):** the session count, sample/event counts and an exported JSONL of one migrated session are compared with the same export made before the update.

## 6. Record format compatibility

- **CSV and JSONL** keep every existing column and manifest field, including `source`, `quality`, `fresh`, the `dataLoss` block, `incompleteReasons` and `notices`.
- **New fields are additive:**
  - `formatVersion: 3`;
  - `acq: "native" | "js"`;
  - time basis `response` with `request_sent_ms` / `response_end_ms` (B2);
  - `serviceRestarts`;
  - gap entries `kind: scheduler_late | link_loss | process_restart`.
- **CSV:** new columns are appended at the end.
- **Imported legacy sessions** export byte-for-byte as before, apart from an `imported` note in the manifest.
- **The battery serial number** stays excluded (`IDENTIFYING_JOBS`). The native `JobPlan` validator also refuses `22 2162`, so it cannot be requested in a native recording either.

## 7. Foreground service details

- **Manifest:**
  - `<service android:foregroundServiceType="connectedDevice" android:exported="false">`;
  - permissions `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_CONNECTED_DEVICE` (API 34+), `POST_NOTIFICATIONS` (API 33+, runtime) and `WAKE_LOCK`.
- **Prerequisite for the `connectedDevice` type on API 34+:** USB permission for the open device. The service checks `UsbManager.hasPermission(device)` before `startForeground`.
- **Start:** only from the user's Start in the visible app → `startForegroundService()`. `startForeground()` is called within the first seconds, before any USB work. Since API 31 a background start throws `ForegroundServiceStartNotAllowedException`; the design never starts from the background.
- **Notification:**
  - one ongoing notification: state, elapsed time, sample count, battery level;
  - actions: Stop, and Open app. Resume is intentionally absent: it needs the in-app confirmation.
- **Wake lock:** one `PARTIAL_WAKE_LOCK`, held **only in RUNNING**, acquired with a 10 min timeout and renewed by the scheduler. It is released in PAUSED, STOPPING and on any error. The spike showed it is required: without it the acquisition loop stalled for up to 80 s with the screen off (section 11.1).
- **HyperOS:** the owner records the battery-saver / autostart settings used in C03. No setting is changed programmatically.
- **API 29 (minimum):** `foregroundServiceType` exists from API 29. No `POST_NOTIFICATIONS` and no type permission are needed there.

### 7.1 Implementation notes (B2 step 5)

- **`RecordingEngine`** runs on one engine thread. It executes the state machine's commands in order and owns the writer.
- **Session row:**
  - it is created when the adapter is open and initialised;
  - a recording that never started leaves no row (4.2);
  - its `meta_json` holds the validated plan (keys, ids, intervals), the threshold, the baud rate and the adapter label.
- **Writer:**
  - commits every 250 ms or every 200 rows;
  - writes a heartbeat at least every 5 s, also while paused, so recovery ends an interrupted recording close to the real end.
- **A failed commit:**
  - keeps its rows pending and raises `WriteFailed`;
  - if the final commit fails too, the row stays `recording` / `paused`, and recovery reports it as interrupted.
- **Stop order:** the acquisition thread is stopped and joined before the final commit. An awaited response is written; an abandoned one becomes a `discarded` row, counted in the manifest and in the incomplete reasons.
- **Incomplete reasons the writer adds** to the state machine's own:
  - scheduler lateness over 5 s ("acquisition held up N× (S s)");
  - discarded requests.
- **A read-only filter refusal of a generated line** would be a bug, because valid plans cannot produce one. It is handled as a link failure: PAUSED with `transport_failure`, port closed. The user decides to stop.
- **`RecordingService`:**
  - calls `startForeground` at once with the `connectedDevice` type, then hands the Start to the engine;
  - on API 34+, without USB permission, `startForeground` throws and the start is refused;
  - battery comes from the broadcast plus a 30 s poll; free space from `StorageManager.getAllocatableBytes` every 30 s.
- **Wired to the UI in step 6** (section 7.2). Device tests C01–C09 and C11 can start with the step 6 build.

### 7.2 Implementation notes (B2 step 6: `ZoeWebRec` and the web UI)

- **Channel `ZoeWebRec`** (`recording/RecorderProtocol.kt`, `RecorderChannel.kt`):
  - `addWebMessageListener` restricted to the fixed origin; messages from other frames or origins are ignored;
  - validated JSON, at most 80 KiB, unknown types and unknown fields refused;
  - operations: `rec.status`, `rec.start {plan, userThreshold, baud, intervals}`, `rec.pause`, `rec.resume {confirmed}`, `rec.stop`, `rec.list`, `rec.get`, `rec.readRaw`, `rec.readEvents` (pages of at most 2000), `rec.delete` (refused for the live recording);
  - no message carries ELM327, AT or ECU text. The plan is parsed again by `JobPlan.parse` in the engine, and every line it can produce is checked by `ReadOnlyFilter` there and at the port.
- **Start rules** checked by the channel before the service is started: the Activity is resumed (FGS start from a user action), no other holder has the port, an adapter is attached and USB permission is granted. Then, on API 33+, `POST_NOTIFICATIONS` is requested if missing. A denial does not block the recording (owner decision 4); the UI shows a persistent warning while the recording is active.
- **Live view:** while the app is visible the channel forwards the recording's raw rows in batches (at most every 250 ms, at most 400 rows); JS decodes them into the registry fields, so screens show the plan fields. When hidden, nothing is posted; every row is in the store.
- **JS side** (`js/platform/android-recorder.js`):
  - `AndroidLoggerController` gives the Data Logger screen the `LoggerController` surface. A recording started while connected through the USB adapter goes to the native recorder: JS ends its own USB connection first (the service needs the port), builds the job plan from the resolved profile (`buildJobPlan`) and waits for RUNNING. While the service holds the adapter the Connect button reads "Recording…" and is disabled (0.3.3). After a user stop, or a refused start, the live USB connection is opened again by itself when the app is on screen and the adapter is attached and permitted (owner request 2026-12-15, 0.3.4); after a battery, storage or system stop the user presses Connect;
  - `NativeBackend` gives `export.js` the backend API over the native store. Samples are decoded from raw rows on the fly, page by page, with the car database the recording was made with (another loaded car: the list still works, export asks for the right database);
  - phone-battery threshold setting in the screen: Off or 6–50 %, default 15 %.
- **`js/logger/raw-decode.js`:** raw row → the records `LoggerSession` makes, through `Field.decodeFromBinaryString` on a private copy of each field (the screens' fields are not touched). Equivalence is tested against the live `LoggerSession` for all three profiles and every outcome. Differences, all additive: time basis `response` (native response end) for decoded values, `job_end` (also the response end) for null records; `request_sent_ms` / `response_end_ms` CSV columns appended (native recordings only); an `unavailable` record has `raw` null instead of a previous response's raw value; a `discarded` row gives no record and counts in `dataLoss.discardedJobs`. Native events keep their type and detail; `host_mono_ms` is relative to the session row's creation (`meta.startedAtMono`), so the first events can be slightly negative.
- **Manifest (formatVersion 3)** for native recordings: every formatVersion 2 field, plus `acq: "native"`, the native timing notes and a `native` block (adapter, baud, battery threshold, jobs, responses, link losses, scheduler lateness, service restarts). The web/standalone app's exports are unchanged.
- **Deferred to step 7 (deviation from 5.1, approved by the owner on 2026-12-15):** Demo recordings on Android still use the web logger and IndexedDB in this build. Moving them to the native store needs the same "JS samples into SQLite" write path as the migration, so both come together in step 7. The history lists native and IndexedDB recordings side by side until then.

## 8. Code structure (planned, not yet written)

```
android/app/src/main/java/io/github/wsedfdee/zoeweblogger/
  serial/PortOwner.kt              single SerialSession holder + single I/O thread (both alternatives)
  serial/SerialBridge.kt           uses PortOwner; no longer closes a port held by the service
  recording/RecordingService.kt    FGS, notification, wake lock, battery + storage monitoring, USB open + ELM init
  recording/RecordingEngine.kt     executes the state machine's commands; writer (flush/heartbeat/final); JVM-tested
  recording/RecordingRuntime.kt    process-wide store + engine; recovery at process start (ZoeWebApp.onCreate)
  recording/RecordingStateMachine.kt   pure, JVM-tested (section 4)
  recording/BatteryPolicy.kt       pure, JVM-tested
  serial/UsbPorts.kt               finding/opening the one adapter (shared with SerialBridge)
  recording/RecorderProtocol.kt    `ZoeWebRec` message validation (step 6)
  recording/RecorderChannel.kt     third origin-restricted listener `ZoeWebRec`: start(plan)/pause/resume(confirm)/stop/status/list/read pages/delete (migrate: step 7)
  recording/store/…                SQLite store, recovery, migration table
  acq/JobPlan.kt, Scheduler.kt, ElmDriver.kt, Acquisition.kt, ElmLink.kt, PortElmLink.kt   (B only)
js/platform/android-recorder.js    UI facade with the LoggerController surface used by js/screens/logger.js
js/platform/android-recorder.js    NativeBackend (read side, step 6; Android only; web/standalone keep IdbBackend)
js/logger/raw-decode.js            (B2) raw row → sample records, using fields.js
test/fixtures/scheduler-vectors.json, elm-transcripts.json    (B) shared JS/JVM vectors
```

`ZoeWebRec` follows the rules of the two existing channels:
- `addWebMessageListener` restricted to the fixed origin, main frame only;
- validated JSON with size limits;
- no ELM or ECU text accepted, only a structured `JobPlan` that is validated natively.

## 9. Owner decisions (2026-12-14)

1. **Acquisition: B2**: native acquisition, raw-first; decoding stays in JS through `fields.js`. A short A/B spike on the Xiaomi comes first (section 11): a throw-away build with no recording-storage code.
2. **Deviation for A:** not relevant, since A is not chosen.
3. **Live screens during a native recording:** "plan fields only" in the first round. UI-only extra jobs may come later, as a separately reviewed change.
4. **Notification permission denied (API 33+):** option (a). Recording is allowed, with a persistent in-app warning that there is no notification and that Stop is only possible in the app.
5. **Long pause after link loss:** no automatic stop. The recording stays PAUSED until the user confirms resume or stops it, as today. Battery and storage stops still apply while paused.
6. **Migrated IndexedDB copies:** kept, read-only, until a later, separately reviewed "free old storage" step.
7. **Storage limits:** 200 MB free space to start, 50 MB reserve while recording.
8. **Demo recordings on Android (2026-12-15):** they move to the native store in step 7, together with the IndexedDB migration (same write path). Until then the step 6 build keeps them in IndexedDB (section 7.2).

## 10. Test mapping

| Case | Covered by (cloud/CI) | Owner (device) |
|---|---|---|
| C01 FGS start, notification permission | unit: state machine start refusals | Xiaomi + API 29 emulator (C12) |
| C02 / C03 screen-off 30 / 120 min | – | Xiaomi + vLinker FS, car / charging |
| C04 unplug, screen off | unit: detach in every state | Xiaomi |
| C05 Activity destroyed | unit: PortOwner holder rules | Xiaomi |
| C06 kill / crash | unit: Recovery on stale rows | Xiaomi (`adb shell am kill`, force-stop) |
| C07 / C08 battery | unit: BatteryPolicy table, critical-while-charging | Xiaomi, simulated with `dumpsys battery` |
| C09 concurrent triggers | unit: permutation test (4.3) | Xiaomi (Stop + unplug + simulated level) |
| C10 migration | Node: canonical-JSONL hash; JVM: import transaction, idempotency | Xiaomi, update over 0.2.6 |
| C11 full storage | unit: storage guard, SQLiteFull path | Xiaomi (fill storage) or emulator |
| C12 API 29 | build + lint | API 29 emulator, Demo |

Mocks and unit tests establish logic only. Screen-off recording is reported as verified only after the owner's physical 30 and 120 min runs.

## 11. A/B spike (throw-away)

Purpose: before any recording code, measure on the Xiaomi (HyperOS 3, API 36) with the screen off:
- (A) whether a WebView that is detached from any window keeps its JS timers and message handling running;
- (B) whether a native loop of read-only identification requests through `SerialSession` keeps its cadence;
- whether (B) needs a partial wake lock.

Rules:
- **Separate build type `spike`**, application id `io.github.wsedfdee.zoeweblogger.spike`, so it installs next to the normal app and cannot touch its data. Its code lives only in `android/app/src/spike/`. The `debug` and `release` builds do not contain it.
- **It is removed before the Phase C PR**, or kept out of it. It is never merged as product code.
- **Only identification requests:** `atrv` (adapter supply voltage), sent once per second through `SerialSession.write()`, so `ReadOnlyFilter` still checks every line. No ECU request, no CAN data line, no ELM init.
- **The result file holds timing and counts only:** per 10 s bucket, the screen state, the timer lateness, the message round trips, the request round trips and the timeouts. No response contents (not even the voltage) and no USB serial number. The owner exports it through the system document picker.
- **No recording-storage code:** the spike writes one app-private log file and nothing else.
- **Foreground service** of type `connectedDevice` with a Stop action; started from the spike screen with the adapter attached and permitted.

Runs requested from the owner, bench (adapter on OTG, no car needed), screen off the whole time:
1. 30 min without wake lock;
2. 30 min with a partial wake lock.

The evidence is recorded in `android/COMPATIBILITY.md` as spike results, not as C02/C03.

### 11.1 Spike result (2026-12-14, Xiaomi 14T Pro, API 36)

Details are in `android/COMPATIBILITY.md`.

- **Probe B with a partial wake lock:** 1799 of 1800 one-second slots answered in 30 min with the screen off and Doze active. 0 timeouts, worst scheduling delay 4 ms.
- **Probe B without a wake lock:** 25 % of slots answered; the loop stalled for up to 80 s.
- **Probe A:** no data (spike bug, fixed); not needed for the B2 decision.

Consequences for the implementation:
- The `PARTIAL_WAKE_LOCK` in RUNNING (section 7) is **required**. It is still released in PAUSED, STOPPING and on error, with a timeout that the scheduler renews.
- The native B2 path is confirmed feasible with the screen off on the target phone. This is a bench result with `atrv` only; the C02/C03 car runs remain the acceptance evidence.

