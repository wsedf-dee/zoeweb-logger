package io.github.wsedfdee.zoeweblogger.recording

import io.github.wsedfdee.zoeweblogger.acq.AcqClock
import io.github.wsedfdee.zoeweblogger.acq.Acquisition
import io.github.wsedfdee.zoeweblogger.acq.Exchange
import io.github.wsedfdee.zoeweblogger.acq.Job
import io.github.wsedfdee.zoeweblogger.acq.JobPlan
import io.github.wsedfdee.zoeweblogger.acq.LineRejectedException
import io.github.wsedfdee.zoeweblogger.acq.LinkLostException
import io.github.wsedfdee.zoeweblogger.recording.RecordingStateMachine.Command
import io.github.wsedfdee.zoeweblogger.recording.RecordingStateMachine.State
import io.github.wsedfdee.zoeweblogger.recording.RecordingStateMachine.Trigger
import io.github.wsedfdee.zoeweblogger.recording.store.Acq
import io.github.wsedfdee.zoeweblogger.recording.store.Batch
import io.github.wsedfdee.zoeweblogger.recording.store.EventRow
import io.github.wsedfdee.zoeweblogger.recording.store.Finalization
import io.github.wsedfdee.zoeweblogger.recording.store.NewSession
import io.github.wsedfdee.zoeweblogger.recording.store.Outcome
import io.github.wsedfdee.zoeweblogger.recording.store.RawRow
import io.github.wsedfdee.zoeweblogger.recording.store.RecordingStore
import io.github.wsedfdee.zoeweblogger.recording.store.Status
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** The engine's single thread (a HandlerThread on the device, a manual queue in tests). */
interface EngineLoop {
    fun post(r: () -> Unit)
    fun postDelayed(delayMs: Long, r: () -> Unit)
}

/** What the engine needs from Android: the adapter, the wake lock and the foreground notification. */
interface RecorderPlatform {
    /** Open the adapter and run the ELM327 init; [done] may run on any thread. */
    fun openPort(baud: Int, onLinkError: (String) -> Unit, done: (Result<PortSession>) -> Unit)
    fun adapterAttached(): Boolean
    fun wakeLock(hold: Boolean)
    fun renewWakeLock()
    fun notify(text: String)
    /** Leave the foreground state, keep [text] as the final notification, stop the service. */
    fun endForeground(text: String)
}

/** An open, initialised adapter held by the recording. */
interface PortSession {
    val label: String
    fun startAcquisition(plan: JobPlan, listener: Acquisition.Listener): RunningAcquisition
    fun close(reason: String)
}

interface RunningAcquisition {
    fun stop(abandonInFlight: Boolean)
    /** true if the loop has ended. */
    fun join(timeoutMs: Long): Boolean
}

interface RecorderListener {
    fun onState(s: RecorderSnapshot) {}
    fun onWarning(kind: String, text: String) {}
    fun onRefused(code: String, message: String) {}
    /** A raw row was produced (acquisition thread). For the live view only; the store gets it anyway. */
    fun onRaw(sessionId: String, row: RawRow) {}
}

/** A user's Start, with the conditions the service measured at that moment. */
data class StartRequest(
    val planJson: String,
    val userThreshold: Int?,
    val baud: Int,
    val batteryPct: Int,
    val charging: Boolean,
    val freeBytes: Long,
    val usbPermitted: Boolean,
    val notificationsAllowed: Boolean,
    /** The profile's tier intervals (ms) the UI resolved the plan with; kept for decoding and the manifest. */
    val intervals: Map<String, Long> = emptyMap(),
)

data class RecorderSnapshot(
    val sessionId: String?,
    val state: String,
    val pauseReason: String?,
    val stopReason: String?,
    /** The status on disk once the recording ended (complete / incomplete), else null. */
    val storedStatus: String?,
    val finalWriteFailed: Boolean,
    val responses: Long,
    val committedRaw: Long,
    val startedAtMs: Long?,
    val adapter: String?,
    val warnings: List<String>,
    val linkLosses: Int,
    val lateGaps: Int,
) {
    companion object {
        val IDLE = RecorderSnapshot(null, "IDLE", null, null, null, false, 0, 0, null, null, emptyList(), 0, 0)
    }
}

/**
 * Runs ONE native recording at a time (Phase C, B2): executes the commands of
 * [RecordingStateMachine] in order on the engine thread, writes raw responses
 * and events to the [RecordingStore] and drives the acquisition through
 * [RecorderPlatform].
 *
 * Writing (design §4.4, §4.6):
 *  - the session row is created when the adapter is ready; a recording that
 *    never started leaves no row;
 *  - pending rows are committed every [FLUSH_MS] or every [FLUSH_ROWS] rows, and
 *    at least every [HEARTBEAT_MS] (heartbeat for recovery);
 *  - a failed commit keeps the rows pending and raises `WriteFailed` (stop with
 *    `storage_error`); if the final commit fails too, the row stays
 *    `recording`/`paused` on disk and recovery reports it as interrupted;
 *  - requests are stopped and the acquisition thread is joined BEFORE the final
 *    commit, so an in-flight response is either written or counted as discarded.
 */
class RecordingEngine(
    private val store: RecordingStore,
    private val loop: EngineLoop,
    private val clock: AcqClock,
    private val appVersion: String,
    private val newId: () -> String = { UUID.randomUUID().toString() },
) {
    @Volatile var platform: RecorderPlatform? = null
    val listeners = CopyOnWriteArrayList<RecorderListener>()

    @Volatile var snapshot: RecorderSnapshot = RecorderSnapshot.IDLE
        private set

    /** The recording in progress (engine thread only). */
    @Volatile private var run: Run? = null

    /** Session ids a running process owns: excluded from recovery. */
    val liveSessionIds: Set<String> get() = run?.takeIf { it.sessionCreated && it.machine.state != State.FINAL }?.let { setOf(it.id) } ?: emptySet()

    // ---------------------------------------------------------------- public API (any thread)

    fun start(req: StartRequest) = loop.post { doStart(req) }
    fun pause() = trigger(Trigger.PauseByUser)
    fun resume(confirmed: Boolean) = trigger(Trigger.Resume(confirmed))
    fun stop() = trigger(Trigger.StopByUser)
    fun battery(levelPct: Int, charging: Boolean) = trigger(Trigger.Battery(levelPct, charging))
    fun freeSpace(bytes: Long) = trigger(Trigger.FreeSpace(bytes))
    /** USB detach broadcast for the recording's adapter. */
    fun adapterDetached() = trigger(Trigger.LinkLost(detached = true, message = "adapter detached"))

    /** onDestroy / onTimeout: run the stop sequence, waiting up to [waitMs] (0: do not wait). */
    fun serviceDestroyed(waitMs: Long) {
        val done = CountDownLatch(1)
        loop.post {
            try { run?.let { handle(it, Trigger.ServiceDestroyed) } } finally { done.countDown() }
        }
        if (waitMs > 0) done.await(waitMs, TimeUnit.MILLISECONDS)
    }

    private fun trigger(t: Trigger) = loop.post { run?.let { handle(it, t) } }

    // ---------------------------------------------------------------- run state

    private inner class Run(val id: String, val plan: JobPlan, val req: StartRequest) {
        val machine = RecordingStateMachine(BatteryPolicy(req.userThreshold))
        var port: PortSession? = null
        var acq: RunningAcquisition? = null
        var sessionCreated = false
        var statusToWrite: String? = null
        var finalWritten = false
        var storedStatus: String? = null
        var lastCommitMono = 0L
        var runningSinceMono: Long? = null
        var startedAtMs: Long? = null
        var adapter: String? = null
        var lastNotifyText = "Recording"
        var lastNotifyMono = 0L
        var lastWakeRenewMono = 0L
        var committedRaw = 0L
        val warnings = mutableListOf<String>()

        // shared with the acquisition thread, guarded by lock
        val lock = Object()
        val pendingRaw = ArrayList<RawRow>()
        val pendingEvents = ArrayList<EventRow>()
        var rawSeq = 0L
        var eventSeq = 0L
        var responses = 0L
        var discarded = 0
        var finalized = false
        var droppedAfterFinal = 0
        var lateGaps = 0
        var lateTotalMs = 0L
        var lateMaxMs = 0L
        var overrunMaxMs = 0L   // largest wait for a busy adapter (not a gap)
    }

    private fun isCurrent(r: Run) = run === r

    // ---------------------------------------------------------------- start

    private fun doStart(req: StartRequest) {
        val active = run
        if (active != null && active.machine.state != State.FINAL) {
            handle(active, startTrigger(req))     // the machine refuses: NOT_IDLE
            return
        }
        val plan = try {
            JobPlan.parse(req.planJson)
        } catch (e: JobPlan.PlanException) {
            refusedBeforeStart("INVALID_PLAN", e.message ?: "invalid job plan")
            return
        } catch (e: IllegalArgumentException) {
            refusedBeforeStart("INVALID_PLAN", e.message ?: "invalid start request")
            return
        }
        val r = try {
            Run(newId(), plan, req)
        } catch (e: IllegalArgumentException) {      // BatteryPolicy: threshold out of range
            refusedBeforeStart("INVALID_SETTINGS", e.message ?: "invalid battery threshold")
            return
        }
        run = r
        handle(r, startTrigger(req))
        if (r.machine.state == State.IDLE) run = active   // refused: nothing happened
        else scheduleTick(r)
    }

    private fun startTrigger(req: StartRequest) =
        Trigger.Start(req.batteryPct, req.charging, req.freeBytes, req.usbPermitted, req.notificationsAllowed)

    private fun refusedBeforeStart(code: String, message: String) {
        listeners.forEach { it.onRefused(code, message) }
        if (run == null || run?.machine?.state == State.FINAL) platform?.endForeground("Recording not started: $message")
    }

    // ---------------------------------------------------------------- command execution (engine thread)

    private fun handle(r: Run, t: Trigger) {
        if (!isCurrent(r)) return
        execute(r, r.machine.handle(t, clock.stamp().wallMs))
    }

    private fun execute(r: Run, cmds: List<Command>) {
        var flushedFinal = false
        for (c in cmds) {
            when (c) {
                is Command.OpenPort -> openPort(r)
                Command.StartRequests -> startRequests(r)
                is Command.StopRequests -> stopRequests(r, c.abandonInFlight)
                is Command.PersistStatus -> { r.statusToWrite = c.status; flush(r, force = true) }
                is Command.FlushFinal -> { flushFinal(r, c); flushedFinal = true }
                is Command.ClosePort -> closePort(r, c.reason)
                Command.AcquireWakeLock -> { platform?.wakeLock(true); r.lastWakeRenewMono = clock.monoMs() }
                Command.ReleaseWakeLock -> platform?.wakeLock(false)
                is Command.Notify -> { r.lastNotifyText = c.text; notifyNow(r) }
                is Command.EndForeground -> platform?.endForeground(finalText(r, c.finalText))
                is Command.Event -> addEvent(r, c.type, c.detail)
                is Command.Warn -> { r.warnings += c.text; listeners.forEach { it.onWarning(c.kind, c.text) } }
                is Command.Refuse -> {
                    listeners.forEach { it.onRefused(c.refusal.name, c.message) }
                    if (r.machine.state == State.IDLE) platform?.endForeground("Recording not started: ${c.message}")
                }
                Command.PublishState -> publish(r)
            }
        }
        if (flushedFinal) execute(r, r.machine.handle(Trigger.StopSequenceDone(r.finalWritten), clock.stamp().wallMs))
    }

    private fun openPort(r: Run) {
        val p = platform
        if (p == null) {
            loop.post { handle(r, Trigger.PortFailed("the recording service is not running")) }
            return
        }
        p.openPort(r.req.baud, onLinkError = { msg -> linkProblem(r, msg) }) { result ->
            loop.post {
                val session = result.getOrNull()
                if (!isCurrent(r)) { session?.close("recording ended"); return@post }
                if (session == null) {
                    val e = result.exceptionOrNull()
                    handle(r, Trigger.PortFailed(e?.message ?: e?.javaClass?.simpleName ?: "unknown error"))
                    return@post
                }
                r.port = session
                r.adapter = session.label
                if (r.machine.state == State.STARTING && !r.sessionCreated) {
                    try {
                        createSession(r)
                    } catch (e: Exception) {
                        handle(r, Trigger.WriteFailed(e.message ?: e.javaClass.simpleName))
                        return@post
                    }
                }
                handle(r, Trigger.PortReady)
            }
        }
    }

    private fun createSession(r: Run) {
        val now = clock.stamp().wallMs
        val meta = JSONObject()
            .put("planVersion", JobPlan.PLAN_VERSION)
            .put("jobs", JSONArray(r.plan.jobs.map { j ->
                JSONObject().put("key", j.key).put("type", j.type.wire).put("frameIdHex", j.frameIdHex)
                    .put("requestId", j.requestId ?: JSONObject.NULL).put("responseId", j.responseId ?: JSONObject.NULL)
                    .put("toIdHex", j.toIdHex ?: JSONObject.NULL).put("isExtended", j.isExtended).put("intervalMs", j.intervalMs)
            }))
            .put("userThreshold", r.req.userThreshold ?: JSONObject.NULL)
            .put("baud", r.req.baud)
            .put("adapter", r.adapter ?: JSONObject.NULL)
            .put("timeBasis", "response")
            .put("intervals", JSONObject(r.req.intervals as Map<*, *>))
            .put("startedAtMono", clock.monoMs())
        store.createSession(NewSession(
            id = r.id, acq = Acq.NATIVE, source = SOURCE, profile = r.plan.profileId, car = r.plan.car,
            appVersion = appVersion, startedAtMs = now, metaJson = meta.toString(),
        ))
        r.sessionCreated = true
        r.startedAtMs = now
        r.lastCommitMono = clock.monoMs()
    }

    private fun startRequests(r: Run) {
        val port = r.port
        if (port == null) {
            loop.post { handle(r, Trigger.LinkLost(false, "no open adapter")) }
            return
        }
        r.statusToWrite = Status.RECORDING
        if (r.runningSinceMono == null) r.runningSinceMono = clock.monoMs()
        r.acq = port.startAcquisition(r.plan, sink(r))
    }

    private fun stopRequests(r: Run, abandon: Boolean) {
        val a = r.acq ?: return
        r.acq = null
        a.stop(abandon)
        if (!a.join(if (abandon) JOIN_ABANDON_MS else JOIN_AWAIT_MS)) {
            addEvent(r, "acquisition_stop_timeout", mapOf("abandon" to abandon))
        }
    }

    private fun closePort(r: Run, reason: String) {
        r.acq?.let { it.stop(true); it.join(JOIN_ABANDON_MS) }
        r.acq = null
        r.port?.close(reason)
        r.port = null
    }

    // ---------------------------------------------------------------- acquisition → engine

    private fun sink(r: Run) = object : Acquisition.Listener {
        override fun onReady() {}
        override fun onExchange(job: Job, exchange: Exchange, lateMs: Long) {
            var flushNow = false
            val row: RawRow
            synchronized(r.lock) {
                if (r.finalized) { r.droppedAfterFinal++; return }
                row = exchange.toRawRow(++r.rawSeq, job.key)
                r.pendingRaw += row
                r.responses++
                r.overrunMaxMs = maxOf(r.overrunMaxMs, lateMs)
                if (exchange.outcome == Outcome.DISCARDED) r.discarded++
                flushNow = r.pendingRaw.size + r.pendingEvents.size >= FLUSH_ROWS
            }
            if (flushNow) loop.post { if (isCurrent(r)) flush(r, force = false) }
            listeners.forEach { runCatching { it.onRaw(r.id, row) } }
        }
        override fun onSchedulerLate(job: Job, dueAtMono: Long, pickedAtMono: Long, lateMs: Long) {
            synchronized(r.lock) {
                r.lateGaps++
                r.lateTotalMs += lateMs
                r.lateMaxMs = maxOf(r.lateMaxMs, lateMs)
            }
            addEvent(r, "scheduler_late", mapOf("jobKey" to job.key, "lateMs" to lateMs, "dueAtMono" to dueAtMono, "pickedAtMono" to pickedAtMono))
        }
        override fun onInitFailed(e: Exception) {}  // the init runs in openPort
        override fun onLinkLost(e: LinkLostException) = linkProblem(r, e.message ?: "link lost")
        override fun onFailed(e: LineRejectedException) {
            loop.post { handle(r, Trigger.LinkLost(false, "internal error: ${e.message}")) }
        }
        override fun onStopped() {}
    }

    /** An I/O problem: wait for the DETACHED broadcast (Phase B grace), then classify. */
    private fun linkProblem(r: Run, message: String) {
        loop.postDelayed(DETACH_GRACE_MS) {
            val attached = platform?.adapterAttached() ?: false
            handle(r, Trigger.LinkLost(detached = !attached, message = message))
        }
    }

    // ---------------------------------------------------------------- writing

    private fun addEvent(r: Run, type: String, detail: Map<String, Any?>) {
        val s = clock.stamp()
        synchronized(r.lock) {
            if (r.finalized) { r.droppedAfterFinal++; return }
            r.pendingEvents += EventRow(++r.eventSeq, s.wallMs, s.monoMs, type, json(detail))
        }
    }

    private fun takePending(r: Run): Batch = synchronized(r.lock) {
        Batch(raw = ArrayList(r.pendingRaw), events = ArrayList(r.pendingEvents)).also {
            r.pendingRaw.clear(); r.pendingEvents.clear()
        }
    }

    private fun putBack(r: Run, b: Batch) = synchronized(r.lock) {
        r.pendingRaw.addAll(0, b.raw)
        r.pendingEvents.addAll(0, b.events)
    }

    /** Non-final commit. A failure keeps the rows and raises WriteFailed (after the current command list). */
    private fun flush(r: Run, force: Boolean) {
        if (!r.sessionCreated || r.finalized) return
        val now = clock.monoMs()
        val b = takePending(r)
        if (b.isEmpty && !force && r.statusToWrite == null && now - r.lastCommitMono < HEARTBEAT_MS) return
        try {
            val row = store.commit(r.id, b, clock.stamp().wallMs, status = r.statusToWrite)
            r.statusToWrite = null
            r.lastCommitMono = now
            r.committedRaw = row.committed.raw
        } catch (e: Exception) {
            putBack(r, b)
            loop.post { handle(r, Trigger.WriteFailed(e.message ?: e.javaClass.simpleName)) }
        }
    }

    /** The stop text of the state machine, plus "incomplete" when the stored status says so (e.g. a user stop after a gap). */
    private fun finalText(r: Run, text: String): String =
        if (r.storedStatus != null && r.storedStatus != Status.COMPLETE && !text.contains("incomplete")) "$text, incomplete" else text

    private fun flushFinal(r: Run, c: Command.FlushFinal) {
        if (!r.sessionCreated) { r.finalWritten = true; return }
        val b = takePending(r)
        val reasons = c.incompleteReasons.toMutableList()
        val (late, lateMs, lateMax, discarded) = synchronized(r.lock) { listOf(r.lateGaps.toLong(), r.lateTotalMs, r.lateMaxMs, r.discarded.toLong()) }
        if (late > 0) reasons += "acquisition held up ${late}× (${lateMs / 1000} s in total) — no data in those gaps"
        if (discarded > 0) reasons += "$discarded request(s) discarded at a stop or link loss"
        val status = if (reasons.isEmpty()) Status.COMPLETE else Status.INCOMPLETE
        val now = clock.stamp().wallMs
        val manifest = JSONObject()
            .put("acq", Acq.NATIVE)
            .put("source", SOURCE)
            .put("stopReason", c.stopReason.wire)
            .put("adapter", r.adapter ?: JSONObject.NULL)
            .put("linkLosses", r.machine.linkLossCount)
            .put("schedulerLate", JSONObject().put("count", late).put("totalMs", lateMs).put("maxMs", lateMax))
            .put("scheduleOverrunMaxMs", synchronized(r.lock) { r.overrunMaxMs })
            .put("discardedJobs", discarded)
            .put("responses", r.responses)
        try {
            val row = store.commit(r.id, b, now, final = Finalization(
                status = status, stopReason = c.stopReason.wire, endedAtMs = now,
                incompleteReasons = reasons, manifestJson = manifest.toString(),
            ))
            synchronized(r.lock) { r.finalized = true }
            r.finalWritten = true
            r.storedStatus = row.status
            r.committedRaw = row.committed.raw
        } catch (e: Exception) {
            // the row stays recording/paused on disk: recovery reports it as interrupted
            putBack(r, b)
            r.finalWritten = false
        }
    }

    // ---------------------------------------------------------------- ticks, notification, state

    private fun scheduleTick(r: Run) {
        loop.postDelayed(FLUSH_MS) {
            if (!isCurrent(r) || r.machine.state == State.FINAL) return@postDelayed
            flush(r, force = false)
            val now = clock.monoMs()
            if (r.machine.state == State.RUNNING) {
                if (now - r.lastWakeRenewMono >= WAKE_RENEW_MS) { platform?.renewWakeLock(); r.lastWakeRenewMono = now }
                if (now - r.lastNotifyMono >= NOTIFY_MS) notifyNow(r)
            }
            scheduleTick(r)
        }
    }

    private fun notifyNow(r: Run) {
        r.lastNotifyMono = clock.monoMs()
        val parts = mutableListOf(r.lastNotifyText)
        r.runningSinceMono?.let { parts += "${(clock.monoMs() - it) / 60_000} min" }
        parts += "${synchronized(r.lock) { r.responses }} responses"
        platform?.notify(parts.joinToString(" · "))
    }

    private fun publish(r: Run) {
        val m = r.machine
        val s = RecorderSnapshot(
            sessionId = r.id.takeIf { r.sessionCreated },
            state = m.state.name,
            pauseReason = m.pauseReason?.wire,
            stopReason = m.stopReason?.wire,
            storedStatus = r.storedStatus,
            finalWriteFailed = m.finalWriteFailed,
            responses = synchronized(r.lock) { r.responses },
            committedRaw = r.committedRaw,
            startedAtMs = r.startedAtMs,
            adapter = r.adapter,
            warnings = r.warnings.toList(),
            linkLosses = m.linkLossCount,
            lateGaps = synchronized(r.lock) { r.lateGaps },
        )
        snapshot = s
        listeners.forEach { it.onState(s) }
    }

    private fun json(m: Map<String, Any?>): String {
        val o = JSONObject()
        for ((k, v) in m) o.put(k, v ?: JSONObject.NULL)
        return o.toString()
    }

    companion object {
        /** The native path talks to the real adapter: always vehicle data. */
        const val SOURCE = "vehicle"
        const val FLUSH_MS = 250L
        const val FLUSH_ROWS = 200
        const val HEARTBEAT_MS = 5_000L
        const val NOTIFY_MS = 30_000L
        const val WAKE_RENEW_MS = 60_000L
        const val DETACH_GRACE_MS = 600L
        /** User stop / battery threshold: the request in flight may finish (ELM timeout 3 s, twice). */
        const val JOIN_AWAIT_MS = 8_000L
        const val JOIN_ABANDON_MS = 1_500L
    }
}
