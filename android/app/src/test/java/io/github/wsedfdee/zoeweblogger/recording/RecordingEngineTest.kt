package io.github.wsedfdee.zoeweblogger.recording

import android.app.Application
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import io.github.wsedfdee.zoeweblogger.acq.Acquisition
import io.github.wsedfdee.zoeweblogger.acq.Exchange
import io.github.wsedfdee.zoeweblogger.acq.FakeClock
import io.github.wsedfdee.zoeweblogger.acq.JobPlan
import io.github.wsedfdee.zoeweblogger.acq.LinkLostException
import io.github.wsedfdee.zoeweblogger.recording.store.Batch
import io.github.wsedfdee.zoeweblogger.recording.store.Finalization
import io.github.wsedfdee.zoeweblogger.recording.store.NewSession
import io.github.wsedfdee.zoeweblogger.recording.store.Outcome
import io.github.wsedfdee.zoeweblogger.recording.store.RawRow
import io.github.wsedfdee.zoeweblogger.recording.store.RecordingStore
import io.github.wsedfdee.zoeweblogger.recording.store.SessionRow
import io.github.wsedfdee.zoeweblogger.recording.store.SqliteRecordingStore
import io.github.wsedfdee.zoeweblogger.recording.store.Status
import io.github.wsedfdee.zoeweblogger.recording.store.StoreException
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.util.PriorityQueue

/**
 * The engine against the real SQLite store (Robolectric), a virtual-time loop and
 * a fake platform/adapter. JVM only: no device, no USB.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
class RecordingEngineTest {

    // ------------------------------------------------------------------ fakes

    private class ManualLoop(private val clock: FakeClock) : EngineLoop {
        private class Task(val at: Long, val seq: Long, val r: () -> Unit)
        private val q = PriorityQueue<Task>(compareBy<Task> { it.at }.thenBy { it.seq })
        private var seq = 0L
        override fun post(r: () -> Unit) { q += Task(clock.monoMs(), seq++, r) }
        override fun postDelayed(delayMs: Long, r: () -> Unit) { q += Task(clock.monoMs() + delayMs, seq++, r) }
        /** Run everything due up to [ms] from now (virtual time). */
        fun runFor(ms: Long) {
            val end = clock.monoMs() + ms
            while (true) {
                val t = q.peek() ?: break
                if (t.at > end) break
                q.poll()
                clock.advanceTo(t.at)
                t.r()
            }
            clock.advanceTo(end)
        }
    }

    private inner class FakeRun(val listener: Acquisition.Listener) : RunningAcquisition {
        val stops = mutableListOf<Boolean>()
        var inFlight: (() -> Unit)? = null
        override fun stop(abandonInFlight: Boolean) { stops += abandonInFlight }
        override fun join(timeoutMs: Long): Boolean {
            // the request in flight finishes (awaited) or is discarded (abandoned) before the loop ends
            inFlight?.invoke(); inFlight = null
            return true
        }
    }

    private inner class FakePort(override val label: String = "USB fake (FtdiSerialDriver) @ 115200 Bd") : PortSession {
        val runs = mutableListOf<FakeRun>()
        val closes = mutableListOf<String>()
        override fun startAcquisition(plan: JobPlan, listener: Acquisition.Listener) = FakeRun(listener).also { runs += it }
        override fun close(reason: String) { closes += reason }
    }

    private inner class FakePlatform : RecorderPlatform {
        val calls = mutableListOf<String>()
        val ports = mutableListOf<FakePort>()
        var openFails: String? = null
        var attached = true
        var linkError: ((String) -> Unit)? = null
        var ended: String? = null
        override fun openPort(baud: Int, onLinkError: (String) -> Unit, done: (Result<PortSession>) -> Unit) {
            calls += "open"
            linkError = onLinkError
            val f = openFails
            if (f != null) done(Result.failure(IllegalStateException(f)))
            else done(Result.success(FakePort().also { ports += it }))
        }
        override fun adapterAttached() = attached
        override fun wakeLock(hold: Boolean) { calls += if (hold) "wake+" else "wake-" }
        override fun renewWakeLock() { calls += "renew" }
        override fun notify(text: String) { calls += "notify:$text" }
        override fun endForeground(text: String) { calls += "end"; ended = text }
    }

    /** Delegates to the real store; can be told to fail commits (full disk). */
    private class FlakyStore(val inner: RecordingStore) : RecordingStore by inner {
        var failCommits = false
        override fun commit(sessionId: String, batch: Batch, heartbeatMs: Long, status: String?, final: Finalization?): SessionRow {
            if (failCommits) throw StoreException("commit failed: storage full", full = true)
            return inner.commit(sessionId, batch, heartbeatMs, status, final)
        }
    }

    private class Events : RecorderListener {
        val refused = mutableListOf<String>()
        val warnings = mutableListOf<String>()
        var last: RecorderSnapshot? = null
        override fun onState(s: RecorderSnapshot) { last = s }
        override fun onRefused(code: String, message: String) { refused += code }
        override fun onWarning(kind: String, text: String) { warnings += kind }
    }

    // ------------------------------------------------------------------ setup

    private lateinit var ctx: Context
    private lateinit var sqlite: SqliteRecordingStore
    private lateinit var store: FlakyStore
    private val clock = FakeClock()
    private val loop = ManualLoop(clock)
    private val platform = FakePlatform()
    private val events = Events()
    private lateinit var engine: RecordingEngine
    private var ids = 0

    @Before fun setUp() {
        ctx = ApplicationProvider.getApplicationContext()
        ctx.deleteDatabase(DB)
        sqlite = SqliteRecordingStore(ctx, DB)
        store = FlakyStore(sqlite)
        engine = RecordingEngine(store, loop, clock, "0.3.0-test", newId = { "rec-${++ids}" })
        engine.platform = platform
        engine.listeners += events
    }

    @After fun tearDown() { sqlite.close(); ctx.deleteDatabase(DB) }

    private val planJson = JSONObject().put("planVersion", 1).put("profileId", "driving").put("car", "ZOE").put("appVersion", "t")
        .put("jobs", JSONArray(listOf(
            JSONObject().put("key", "d:7bb.2101").put("type", "diag").put("frameIdHex", "7bb").put("requestId", "2101")
                .put("responseId", "6101").put("toIdHex", "79b").put("intervalMs", 1000),
            JSONObject().put("key", "f:654").put("type", "free").put("frameIdHex", "654").put("intervalMs", 250),
        ))).toString()
    private val plan = JobPlan.parse(planJson)

    private fun request(battery: Int = 80, free: Long = 1L shl 30, usb: Boolean = true, notif: Boolean = true, threshold: Int? = 15, json: String = planJson) =
        StartRequest(json, threshold, 115200, battery, false, free, usb, notif)

    private val run get() = platform.ports.last().runs.last()

    private fun exchange(outcome: String = Outcome.OK, payload: String? = "6101aa"): Exchange {
        val s = clock.stamp()
        return Exchange(outcome, s, s, s, payloadHex = payload)
    }

    private fun push(n: Int, job: Int = 0, outcome: String = Outcome.OK) =
        repeat(n) { run.listener.onExchange(plan.jobs[job], exchange(outcome, if (outcome == Outcome.OK) "6101aa" else null), 0) }

    private fun started(): String {
        engine.start(request())
        loop.runFor(10)
        assertEquals("RUNNING", engine.snapshot.state)
        return engine.snapshot.sessionId!!
    }

    // ------------------------------------------------------------------ tests

    @Test fun refusedStartLeavesNoSessionAndEndsTheForeground() {
        engine.start(request(battery = 15))
        loop.runFor(10)
        assertEquals(listOf("BATTERY_LOW"), events.refused)
        assertTrue(platform.ended!!.startsWith("Recording not started"))
        assertTrue(sqlite.listSessions().isEmpty())
        assertTrue("no port opened", platform.ports.isEmpty())

        engine.start(request(json = "{\"planVersion\":1}"))
        loop.runFor(10)
        assertEquals("INVALID_PLAN", events.refused.last())
        engine.start(request(threshold = 3))
        loop.runFor(10)
        assertEquals("INVALID_SETTINGS", events.refused.last())
        assertTrue(sqlite.listSessions().isEmpty())
    }

    @Test fun startOpensThePortCreatesTheSessionAndRecords() {
        val id = started()
        assertEquals(listOf("open", "wake+"), platform.calls.take(2))
        val s = sqlite.getSession(id)!!
        assertEquals(Status.RECORDING, s.status)
        assertEquals("vehicle", s.source)
        assertEquals("native", s.acq)
        assertEquals("driving", s.profile)
        assertTrue(JSONObject(s.metaJson).getJSONArray("jobs").length() == 2)
        push(5)
        loop.runFor(300)                                   // one flush tick
        assertEquals(5, sqlite.readRaw(id).size)
        assertEquals(listOf(1L, 2L, 3L, 4L, 5L), sqlite.readRaw(id).map { it.seq })
        assertEquals(listOf("start_requested", "started"), sqlite.readEvents(id).map { it.type })
    }

    @Test fun twoHundredRowsFlushWithoutWaitingForTheTick() {
        val id = started()
        loop.runFor(300)
        push(200)
        loop.runFor(0)                                     // only the posted flush, no tick
        assertEquals(200, sqlite.readRaw(id, limit = 1000).size)
    }

    @Test fun userStopAwaitsTheRequestInFlightAndCompletes() {
        val id = started()
        push(3)
        run.inFlight = { push(1) }                         // answer arrives while the loop is stopping
        engine.stop()
        loop.runFor(10)
        assertEquals(listOf(false), run.stops)             // await, not abandon
        val s = sqlite.getSession(id)!!
        assertEquals(Status.COMPLETE, s.status)
        assertEquals("user", s.stopReason)
        assertEquals(4L, s.committed.raw)
        assertEquals(4, sqlite.readRaw(id).size)
        // order: requests stopped and written before the port closes, wake lock released, foreground ended
        val calls = platform.calls
        assertTrue(calls.indexOf("wake-") < calls.indexOf("end"))
        assertEquals(listOf("stop: user"), platform.ports.single().closes)
        assertEquals("FINAL", engine.snapshot.state)
        assertEquals(Status.COMPLETE, engine.snapshot.storedStatus)
        val manifest = JSONObject(s.manifestJson!!)
        assertEquals(4, manifest.getInt("responses"))
        assertEquals("Recording stopped — saved", platform.ended)
        // a second stop changes nothing
        engine.stop(); loop.runFor(10)
        assertEquals(1, platform.calls.count { it == "end" })
    }

    @Test fun criticalBatteryAbandonsTheRequestInFlightAndIsIncomplete() {
        val id = started()
        push(2)
        run.inFlight = { push(1, outcome = Outcome.DISCARDED) }
        engine.battery(5, charging = true)
        loop.runFor(10)
        assertEquals(listOf(true), run.stops)
        val s = sqlite.getSession(id)!!
        assertEquals(Status.INCOMPLETE, s.status)
        assertEquals("battery_critical", s.stopReason)
        assertEquals(3, sqlite.readRaw(id).size)
        assertTrue(s.incompleteReasons.any { it.contains("battery_critical") })
        assertTrue(s.incompleteReasons.any { it.contains("1 request(s) discarded") })
        assertEquals(1, JSONObject(s.manifestJson!!).getInt("discardedJobs"))
    }

    @Test fun batteryWarningsAreEventsAndNotifications() {
        val id = started()
        engine.battery(18, false)
        loop.runFor(300)
        assertEquals(listOf("battery_warning"), events.warnings)
        assertTrue(platform.calls.any { it.startsWith("notify:Phone battery 18 %") })
        assertTrue(sqlite.readEvents(id).any { it.type == "battery_warning" })
        engine.battery(15, false)
        loop.runFor(10)
        assertEquals("battery_threshold", sqlite.getSession(id)!!.stopReason)
    }

    @Test fun linkLossPausesThenResumeNeedsConfirmationAndANewPort() {
        val id = started()
        push(2)
        platform.attached = false
        platform.linkError!!("USB get_status request failed")
        loop.runFor(RecordingEngine.DETACH_GRACE_MS + 10)
        assertEquals("PAUSED", engine.snapshot.state)
        assertEquals("transport_disconnected", engine.snapshot.pauseReason)
        assertEquals(Status.PAUSED, sqlite.getSession(id)!!.status)
        assertEquals(listOf("transport_disconnected"), platform.ports[0].closes)
        assertEquals(2, sqlite.readRaw(id).size)

        engine.resume(confirmed = false)
        loop.runFor(10)
        assertEquals("NEEDS_CONFIRMATION", events.refused.last())
        assertEquals(1, platform.ports.size)

        platform.attached = true
        engine.resume(confirmed = true)
        loop.runFor(10)
        assertEquals("RUNNING", engine.snapshot.state)
        assertEquals(2, platform.ports.size)               // a new, re-initialised port
        push(2)
        loop.runFor(300)
        assertEquals(Status.RECORDING, sqlite.getSession(id)!!.status)
        assertEquals(listOf(1L, 2L, 3L, 4L), sqlite.readRaw(id).map { it.seq })

        engine.stop(); loop.runFor(10)
        val s = sqlite.getSession(id)!!
        assertEquals(Status.INCOMPLETE, s.status)
        assertTrue(s.incompleteReasons.single().contains("vehicle link lost"))
        assertTrue(sqlite.readEvents(id).map { it.type }.containsAll(listOf("pause", "resume_confirmed", "stop")))
    }

    @Test fun userPauseKeepsThePortAndResumesWithoutConfirmation() {
        val id = started()
        engine.pause(); loop.runFor(10)
        assertEquals(Status.PAUSED, sqlite.getSession(id)!!.status)
        assertTrue(platform.ports[0].closes.isEmpty())
        engine.resume(confirmed = false); loop.runFor(10)
        assertEquals("RUNNING", engine.snapshot.state)
        assertEquals(1, platform.ports.size)
        assertEquals(2, platform.ports[0].runs.size)
        loop.runFor(300)
        assertEquals(Status.RECORDING, sqlite.getSession(id)!!.status)
    }

    @Test fun portOpenFailureMeansNotStartedAndNoRow() {
        platform.openFails = "cannot open the USB device"
        engine.start(request())
        loop.runFor(10)
        assertEquals("FINAL", engine.snapshot.state)
        assertNull(engine.snapshot.sessionId)
        assertTrue(platform.ended!!.contains("cannot open the USB device"))
        assertTrue(sqlite.listSessions().isEmpty())
        // a new start is possible afterwards
        platform.openFails = null
        engine.start(request()); loop.runFor(10)
        assertEquals("RUNNING", engine.snapshot.state)
        assertEquals(1, sqlite.listSessions().size)
    }

    @Test fun startWhileRecordingIsRefusedAndKeepsTheForeground() {
        started()
        engine.start(request()); loop.runFor(10)
        assertEquals("NOT_IDLE", events.refused.single())
        assertNull(platform.ended)
        assertEquals("RUNNING", engine.snapshot.state)
    }

    @Test fun writeFailureStopsWithStorageErrorAndRecoveryReportsInterrupted() {
        val id = started()
        push(3)
        loop.runFor(300)
        store.failCommits = true
        push(2)
        loop.runFor(300)
        assertEquals("FINAL", engine.snapshot.state)
        assertEquals("storage_error", engine.snapshot.stopReason)
        assertTrue(engine.snapshot.finalWriteFailed)
        assertTrue(platform.ended!!.contains("storage problem"))
        // on disk: what was committed, still "recording" → recovery marks it interrupted
        assertEquals(3, sqlite.readRaw(id).size)
        assertEquals(Status.RECORDING, sqlite.getSession(id)!!.status)
        store.failCommits = false
        val rec = sqlite.recoverOpenSessions(clock.stamp().wallMs, clock.monoMs())
        assertEquals(Status.INTERRUPTED, rec.single().status)
    }

    @Test fun schedulerLatenessMakesTheRecordingIncomplete() {
        val id = started()
        run.listener.onSchedulerLate(plan.jobs[1], 1000, 8000, 7000)
        push(1)
        engine.stop(); loop.runFor(10)
        val s = sqlite.getSession(id)!!
        assertEquals(Status.INCOMPLETE, s.status)
        assertTrue(s.incompleteReasons.any { it.contains("held up 1×") })
        assertTrue(sqlite.readEvents(id).any { it.type == "scheduler_late" && it.detailJson.contains("\"lateMs\":7000") })
        assertEquals(1, engine.snapshot.lateGaps)
        // the notification of a user stop says the recording is incomplete
        assertEquals("Recording stopped — saved, incomplete", platform.ended)
    }

    @Test fun concurrentStopUnplugAndCriticalBatteryGiveOneFinalState() {
        val id = started()
        push(4)
        platform.attached = false
        engine.stop()
        platform.linkError!!("detached")
        engine.adapterDetached()
        engine.battery(4, charging = false)
        engine.serviceDestroyed(waitMs = 0)
        loop.runFor(2_000)
        val s = sqlite.getSession(id)!!
        assertEquals("user", s.stopReason)                // the first trigger decides
        assertEquals(Status.COMPLETE, s.status)
        assertEquals(4, sqlite.readRaw(id).size)
        assertEquals(1, platform.calls.count { it == "end" })
        assertEquals(1, sqlite.readEvents(id).count { it.type == "stop" })
        // nothing more can be written
        push(1)
        loop.runFor(300)
        assertEquals(4, sqlite.readRaw(id).size)
    }

    @Test fun serviceDestroyedStopsTheRecording() {
        val id = started()
        engine.serviceDestroyed(waitMs = 0)
        loop.runFor(10)
        val s = sqlite.getSession(id)!!
        assertEquals("service_destroyed", s.stopReason)
        assertEquals(Status.INCOMPLETE, s.status)
    }

    @Test fun heartbeatAdvancesWhilePaused() {
        val id = started()
        engine.pause(); loop.runFor(10)
        val before = sqlite.getSession(id)!!.lastHeartbeatMs
        loop.runFor(6_000)
        assertTrue(sqlite.getSession(id)!!.lastHeartbeatMs >= before + 5_000)
    }

    @Test fun wakeLockIsRenewedAndTheNotificationUpdatedWhileRunning() {
        started()
        loop.runFor(61_000)
        assertTrue(platform.calls.contains("renew"))
        assertTrue(platform.calls.any { it.startsWith("notify:Recording · 1 min") })
    }

    @Test fun noNotificationPermissionWarnsButRecords() {
        engine.start(request(notif = false))
        loop.runFor(10)
        assertEquals("RUNNING", engine.snapshot.state)
        assertTrue(events.warnings.contains("no_notification"))
        assertTrue(engine.snapshot.warnings.single().contains("Notifications are off"))
    }

    @Test fun aLinkErrorWhileStoppedIsIgnored() {
        val id = started()
        engine.stop(); loop.runFor(10)
        platform.linkError!!("late error")
        loop.runFor(1_000)
        assertEquals(Status.COMPLETE, sqlite.getSession(id)!!.status)
        // the acquisition reporting a link loss after the end changes nothing
        run.listener.onLinkLost(LinkLostException("late"))
        loop.runFor(1_000)
        assertEquals("FINAL", engine.snapshot.state)
        assertFalse(engine.snapshot.finalWriteFailed)
    }

    @Test fun liveRowsReachListenersAndTheMetaKeepsIntervalsAndTheStartMono() {
        val live = mutableListOf<Pair<String, Long>>()
        engine.listeners += object : RecorderListener {
            override fun onRaw(sessionId: String, row: RawRow) { live += sessionId to row.seq }
        }
        clock.advance(1234)
        engine.start(request().copy(intervals = mapOf("fast" to 1000L, "cells" to 30000L)))
        loop.runFor(10)
        val id = engine.snapshot.sessionId!!
        push(3)
        assertEquals(listOf(id to 1L, id to 2L, id to 3L), live)
        val meta = JSONObject(sqlite.getSession(id)!!.metaJson)
        assertEquals(30000, meta.getJSONObject("intervals").getInt("cells"))
        assertTrue(meta.getLong("startedAtMono") >= 1234)
        assertEquals("response", meta.getString("timeBasis"))
        // a listener that throws does not break acquisition or storage
        engine.listeners.add(0, object : RecorderListener { override fun onRaw(sessionId: String, row: RawRow) = error("boom") })
        push(2)
        loop.runFor(300)
        assertEquals(5, sqlite.readRaw(id).size)
        assertEquals(5, live.size)
    }

    private companion object { const val DB = "engine-test.db" }
}
