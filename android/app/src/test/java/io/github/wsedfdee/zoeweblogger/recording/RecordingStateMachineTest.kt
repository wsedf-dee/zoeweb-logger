package io.github.wsedfdee.zoeweblogger.recording

import io.github.wsedfdee.zoeweblogger.recording.RecordingStateMachine.Command
import io.github.wsedfdee.zoeweblogger.recording.RecordingStateMachine.FinalStatus
import io.github.wsedfdee.zoeweblogger.recording.RecordingStateMachine.PauseReason
import io.github.wsedfdee.zoeweblogger.recording.RecordingStateMachine.Refusal
import io.github.wsedfdee.zoeweblogger.recording.RecordingStateMachine.State
import io.github.wsedfdee.zoeweblogger.recording.RecordingStateMachine.StopReason
import io.github.wsedfdee.zoeweblogger.recording.RecordingStateMachine.Trigger
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RecordingStateMachineTest {

    private val mb = 1024L * 1024
    private val okStart = Trigger.Start(batteryPct = 80, charging = false, freeBytes = 500 * mb, usbPermitted = true, notificationsAllowed = true)
    private var now = 1_800_000_000_000L

    private fun RecordingStateMachine.go(t: Trigger): List<Command> = handle(t, now++)

    private fun running(threshold: Int? = 15): RecordingStateMachine = RecordingStateMachine(BatteryPolicy(threshold)).apply {
        go(okStart); go(Trigger.PortReady)
        assertEquals(State.RUNNING, state)
    }

    private inline fun <reified T : Command> List<Command>.of() = filterIsInstance<T>()
    private fun List<Command>.kinds() = map { it::class.simpleName }

    /* ------------------------------------------------------------- start */

    @Test fun startOpensPortThenRunsWithWakeLock() {
        val m = RecordingStateMachine(BatteryPolicy())
        val a = m.go(okStart)
        assertEquals(State.STARTING, m.state)
        assertTrue(a.contains(Command.OpenPort("start")))
        assertTrue(a.of<Command.Warn>().isEmpty())
        val b = m.go(Trigger.PortReady)
        assertEquals(State.RUNNING, m.state)
        assertEquals(listOf("AcquireWakeLock", "StartRequests", "Event", "Notify", "PublishState"), b.kinds())
    }

    @Test fun startRefusals() {
        fun refusal(t: Trigger.Start, threshold: Int? = 15): Refusal? {
            val m = RecordingStateMachine(BatteryPolicy(threshold))
            val out = m.go(t)
            return out.of<Command.Refuse>().singleOrNull()?.refusal.also { if (it != null) assertEquals(State.IDLE, m.state) }
        }
        assertEquals(Refusal.BATTERY_LOW, refusal(okStart.copy(batteryPct = 15)))
        assertNull(refusal(okStart.copy(batteryPct = 16)))
        assertEquals(Refusal.BATTERY_LOW, refusal(okStart.copy(batteryPct = 5, charging = true), threshold = null))
        assertNull(refusal(okStart.copy(batteryPct = 6), threshold = null))
        assertEquals(Refusal.STORAGE_LOW, refusal(okStart.copy(freeBytes = 200 * mb - 1)))
        assertNull(refusal(okStart.copy(freeBytes = 200 * mb)))
        assertEquals(Refusal.NO_USB_PERMISSION, refusal(okStart.copy(usbPermitted = false)))
    }

    @Test fun startWithoutNotificationPermissionIsAllowedWithWarning() {
        val m = RecordingStateMachine(BatteryPolicy())
        val out = m.go(okStart.copy(notificationsAllowed = false))
        assertEquals(State.STARTING, m.state)
        assertEquals("no_notification", out.of<Command.Warn>().single().kind)
    }

    @Test fun portFailureWhileStartingEndsNotStarted() {
        val m = RecordingStateMachine(BatteryPolicy())
        m.go(okStart)
        val out = m.go(Trigger.PortFailed("cannot open"))
        assertEquals(State.FINAL, m.state)
        assertEquals(FinalStatus.NOT_STARTED, m.finalStatus)
        assertTrue(out.of<Command.FlushFinal>().isEmpty())
        assertEquals(1, out.of<Command.ClosePort>().size)
    }

    @Test fun secondStartWhileActiveIsRefused() {
        val m = running()
        assertEquals(Refusal.NOT_IDLE, m.go(okStart).of<Command.Refuse>().single().refusal)
        assertEquals(State.RUNNING, m.state)
    }

    /* ------------------------------------------------------- link loss / resume */

    @Test fun linkLossPausesClosesPortAndReleasesWakeLockInOrder() {
        val m = running()
        val out = m.go(Trigger.LinkLost(detached = true, message = "detached"))
        assertEquals(State.PAUSED, m.state)
        assertEquals(PauseReason.TRANSPORT_DISCONNECTED, m.pauseReason)
        assertEquals(listOf("StopRequests", "Event", "PersistStatus", "ClosePort", "ReleaseWakeLock", "Notify", "PublishState"), out.kinds())
        assertTrue(out.of<Command.StopRequests>().single().abandonInFlight)
        assertEquals(1, m.linkLossCount)
    }

    @Test fun resumeAfterLinkLossNeedsConfirmationAndReopenedPort() {
        val m = running()
        m.go(Trigger.LinkLost(detached = false, message = "io"))
        assertEquals(Refusal.NEEDS_CONFIRMATION, m.go(Trigger.Resume(confirmed = false)).of<Command.Refuse>().single().refusal)
        assertEquals(State.PAUSED, m.state)
        val a = m.go(Trigger.Resume(confirmed = true))
        assertEquals(listOf(Command.OpenPort("resume"), Command.PublishState), a)
        assertTrue(m.reopening)
        assertEquals(State.PAUSED, m.state)           // not running before the port is back
        val b = m.go(Trigger.PortReady)
        assertEquals(State.RUNNING, m.state)
        assertEquals("resume_confirmed", b.of<Command.Event>().single().type)
        assertTrue(b.contains(Command.AcquireWakeLock))
    }

    @Test fun failedReopenStaysPaused() {
        val m = running()
        m.go(Trigger.LinkLost(true, "detached"))
        m.go(Trigger.Resume(true))
        m.go(Trigger.PortFailed("no adapter"))
        assertEquals(State.PAUSED, m.state)
        assertFalse(m.reopening)
        assertEquals(PauseReason.TRANSPORT_DISCONNECTED, m.pauseReason)
    }

    @Test fun userPauseResumesWithoutConfirmation() {
        val m = running()
        val p = m.go(Trigger.PauseByUser)
        assertFalse(p.of<Command.StopRequests>().single().abandonInFlight)
        assertTrue(p.of<Command.ClosePort>().isEmpty())
        val r = m.go(Trigger.Resume(confirmed = false))
        assertEquals(State.RUNNING, m.state)
        assertTrue(r.contains(Command.StartRequests))
    }

    @Test fun linkLostDuringUserPauseThenNeedsConfirmation() {
        val m = running()
        m.go(Trigger.PauseByUser)
        m.go(Trigger.LinkLost(true, "detached"))
        assertEquals(PauseReason.TRANSPORT_DISCONNECTED, m.pauseReason)
        assertEquals(Refusal.NEEDS_CONFIRMATION, m.go(Trigger.Resume(false)).of<Command.Refuse>().single().refusal)
    }

    @Test fun longPauseNeverStopsByItself() {
        val m = running()
        m.go(Trigger.LinkLost(true, "detached"))
        now += 6 * 3600_000L
        m.go(Trigger.Battery(70, false)); m.go(Trigger.FreeSpace(300 * mb))
        assertEquals(State.PAUSED, m.state)
    }

    /* ---------------------------------------------------------------- stop */

    private val stopOrder = listOf("StopRequests", "Event", "FlushFinal", "ClosePort", "ReleaseWakeLock", "EndForeground", "PublishState")

    @Test fun userStopSequenceOrderAndCompleteStatus() {
        val m = running()
        val out = m.go(Trigger.StopByUser)
        assertEquals(stopOrder, out.kinds())
        assertFalse(out.of<Command.StopRequests>().single().abandonInFlight)
        val f = out.of<Command.FlushFinal>().single()
        assertEquals(StopReason.USER_STOP, f.stopReason)
        assertTrue(f.incompleteReasons.isEmpty())
        m.go(Trigger.StopSequenceDone(finalWritten = true))
        assertEquals(State.FINAL, m.state)
        assertEquals(FinalStatus.COMPLETE, m.finalStatus)
    }

    @Test fun criticalBatteryAbandonsInFlightAndIsIncomplete() {
        val m = running(threshold = null)
        val out = m.go(Trigger.Battery(5, charging = true))
        assertEquals(stopOrder, out.kinds())
        assertTrue(out.of<Command.StopRequests>().single().abandonInFlight)
        assertEquals(StopReason.BATTERY_CRITICAL, m.stopReason)
        m.go(Trigger.StopSequenceDone(true))
        assertEquals(FinalStatus.INCOMPLETE, m.finalStatus)
        assertTrue(m.reasons().single().startsWith("stopped by: battery_critical"))
    }

    @Test fun userThresholdStopAwaitsInFlight() {
        val m = running(threshold = 15)
        assertEquals("battery_warning", m.go(Trigger.Battery(18, false)).of<Command.Event>().single().type)
        val out = m.go(Trigger.Battery(15, false))
        assertEquals(StopReason.BATTERY_THRESHOLD, m.stopReason)
        assertFalse(out.of<Command.StopRequests>().single().abandonInFlight)
    }

    @Test fun storageReserveAndWriteErrorStop() {
        val a = running()
        a.go(Trigger.FreeSpace(51 * mb)); assertEquals(State.RUNNING, a.state)
        a.go(Trigger.FreeSpace(50 * mb - 1)); assertEquals(StopReason.STORAGE_LOW, a.stopReason)
        val b = running()
        b.go(Trigger.WriteFailed("SQLITE_FULL")); assertEquals(StopReason.STORAGE_ERROR, b.stopReason)
    }

    @Test fun finalWriteFailureIsReportedIncomplete() {
        val m = running()
        m.go(Trigger.StopByUser)
        m.go(Trigger.StopSequenceDone(finalWritten = false))
        assertEquals(FinalStatus.INCOMPLETE, m.finalStatus)
        assertTrue(m.finalWriteFailed)
    }

    @Test fun linkLossMakesUserStoppedRecordingIncomplete() {
        val m = running()
        m.go(Trigger.LinkLost(true, "detached"))
        val f = m.go(Trigger.StopByUser).of<Command.FlushFinal>().single()
        assertEquals(1, f.incompleteReasons.size)
        assertTrue(f.incompleteReasons[0].contains("transport_disconnected"))
        m.go(Trigger.StopSequenceDone(true))
        assertEquals(FinalStatus.INCOMPLETE, m.finalStatus)
    }

    @Test fun portOpenedAfterStopIsClosed() {
        val m = running()
        m.go(Trigger.LinkLost(true, "detached"))
        m.go(Trigger.Resume(true))
        m.go(Trigger.StopByUser)
        assertEquals(listOf(Command.ClosePort("opened after stop")), m.go(Trigger.PortReady))
        m.go(Trigger.StopSequenceDone(true))
        assertEquals(listOf(Command.ClosePort("opened after stop")), m.go(Trigger.PortReady))
    }

    /* ---------------------------------------- concurrent triggers (C09, idempotency) */

    private val terminal: List<Pair<String, Trigger>> = listOf(
        "user_stop" to Trigger.StopByUser,
        "transport_disconnected" to Trigger.LinkLost(true, "detached"),
        "battery_threshold" to Trigger.Battery(15, false),
        "battery_critical" to Trigger.Battery(5, true),
        "storage_error" to Trigger.WriteFailed("SQLITE_FULL"),
        "service_destroyed" to Trigger.ServiceDestroyed,
    )

    private fun <T> permutations(xs: List<T>): List<List<T>> =
        if (xs.size <= 1) listOf(xs) else xs.indices.flatMap { i -> permutations(xs - xs[i]).map { listOf(xs[i]) + it } }

    @Test fun everyOrderOfTerminalTriggersGivesOneConsistentStop() {
        val expected = mapOf(
            "user_stop" to StopReason.USER_STOP, "battery_threshold" to StopReason.BATTERY_THRESHOLD,
            "battery_critical" to StopReason.BATTERY_CRITICAL, "storage_error" to StopReason.STORAGE_ERROR,
            "service_destroyed" to StopReason.SERVICE_DESTROYED,
        )
        val starts: List<Pair<String, (RecordingStateMachine) -> Unit>> = listOf(
            "running" to { _ -> },
            "paused_user" to { m -> m.go(Trigger.PauseByUser) },
            "paused_link" to { m -> m.go(Trigger.LinkLost(false, "io")) },
            "reopening" to { m -> m.go(Trigger.LinkLost(true, "detached")); m.go(Trigger.Resume(true)) },
        )
        var cases = 0
        for ((startName, prepare) in starts) for (order in permutations(terminal)) {
            val m = running(threshold = 15)
            prepare(m)
            val all = mutableListOf<Command>()
            // StopSequenceDone arrives after the first two triggers, as it would from the service queue
            order.forEachIndexed { i, (_, t) ->
                all += m.go(t)
                if (i == 1 && m.state == State.STOPPING) all += m.go(Trigger.StopSequenceDone(true))
            }
            if (m.state == State.STOPPING) all += m.go(Trigger.StopSequenceDone(true))
            val tag = "$startName ${order.map { it.first }}"

            assertEquals(tag, State.FINAL, m.state)
            assertEquals(tag, 1, all.of<Command.FlushFinal>().size)
            assertEquals(tag, 1, all.of<Command.EndForeground>().size)
            // the stop reason is the first terminal trigger that is not a link loss
            val first = order.first { it.first != "transport_disconnected" }.first
            assertEquals(tag, expected[first], m.stopReason)
            // after the stop decision nothing restarts acquisition
            val flushAt = all.indexOfFirst { it is Command.FlushFinal }
            assertTrue(tag, all.drop(flushAt).none { it is Command.StartRequests || it is Command.AcquireWakeLock || it is Command.OpenPort })
            // the wake lock is never left held: the last wake-lock command is a release
            assertEquals(tag, Command.ReleaseWakeLock, all.last { it is Command.AcquireWakeLock || it is Command.ReleaseWakeLock })
            // the stop sequence order holds for the one stop
            val stop = all.drop(flushAt - 2).take(stopOrder.size)
            assertEquals(tag, stopOrder, stop.kinds())
            // every later terminal trigger is only recorded
            assertTrue(tag, all.drop(flushAt).of<Command.Event>().all { it.type == "also_requested" })
            cases++
        }
        assertEquals(4 * 720, cases)
    }

    @Test fun laterTerminalTriggersAreRecordedAsAlsoRequested() {
        val m = running()
        m.go(Trigger.StopByUser)
        assertEquals(listOf(Command.Event("also_requested", mapOf("trigger" to "battery_critical"))), m.go(Trigger.Battery(4, true)))
        assertEquals(listOf(Command.Event("also_requested", mapOf("trigger" to "user_stop"))), m.go(Trigger.StopByUser))
        assertTrue(m.go(Trigger.Battery(70, false)).isEmpty())
        m.go(Trigger.StopSequenceDone(true))
        assertTrue(m.go(Trigger.StopByUser).isEmpty())
        assertEquals(StopReason.USER_STOP, m.stopReason)
    }
}
