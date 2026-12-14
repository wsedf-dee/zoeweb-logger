package io.github.wsedfdee.zoeweblogger.recording

import java.time.Instant

/**
 * Lifecycle of ONE native recording (Phase C, docs/ANDROID_PHASE_C_DESIGN.md §4).
 *
 * Pure Kotlin, no Android types. The RecordingService posts every trigger (user,
 * notification, USB, battery, storage, system) to one single-threaded queue and
 * calls [handle] there, so transitions never run concurrently. [handle] returns
 * the side effects as [Command]s; the service executes them in the returned order.
 *
 * Guarantees:
 *  - the first terminal trigger decides the stop reason; later ones only add an
 *    `also_requested` event (idempotent stop);
 *  - the stop sequence is always: stop requests → final flush → close USB →
 *    release wake lock → end foreground → publish state (CLAUDE.md Phase C rule 4);
 *  - a recording paused by link loss resumes only after the user's explicit
 *    confirmation AND a re-opened, re-initialised port (Phase B rule 4);
 *  - INTERRUPTED is never set here: only recovery at the next process start sets it.
 */
class RecordingStateMachine(
    private val battery: BatteryPolicy,
    private val limits: StorageLimits = StorageLimits(),
) {
    enum class State { IDLE, STARTING, RUNNING, PAUSED, STOPPING, FINAL }

    enum class PauseReason(val wire: String, val link: Boolean) {
        USER("user", false),
        TRANSPORT_DISCONNECTED("transport_disconnected", true),
        TRANSPORT_FAILURE("transport_failure", true),
    }

    /** [awaitInFlight]: the request already sent may finish (up to its ELM timeout). */
    enum class StopReason(val wire: String, val awaitInFlight: Boolean, val byUser: Boolean) {
        USER_STOP("user", true, true),
        BATTERY_THRESHOLD("battery_threshold", true, false),
        BATTERY_CRITICAL("battery_critical", false, false),
        STORAGE_LOW("storage_low", false, false),
        STORAGE_ERROR("storage_error", false, false),
        SERVICE_DESTROYED("service_destroyed", false, false),
    }

    enum class FinalStatus { NOT_STARTED, COMPLETE, INCOMPLETE }

    enum class Refusal { BATTERY_LOW, STORAGE_LOW, NO_USB_PERMISSION, NOT_IDLE, NEEDS_CONFIRMATION, NOT_PAUSED }

    sealed class Trigger {
        data class Start(
            val batteryPct: Int,
            val charging: Boolean,
            val freeBytes: Long,
            val usbPermitted: Boolean,
            val notificationsAllowed: Boolean,
        ) : Trigger()
        /** The port is open and the ELM327 init succeeded (after Start or a resume). */
        object PortReady : Trigger()
        data class PortFailed(val message: String) : Trigger()
        object PauseByUser : Trigger()
        /** [confirmed]: the user answered the explicit confirmation dialog with yes. */
        data class Resume(val confirmed: Boolean) : Trigger()
        data class LinkLost(val detached: Boolean, val message: String) : Trigger()
        data class Battery(val levelPct: Int, val charging: Boolean) : Trigger()
        data class FreeSpace(val bytes: Long) : Trigger()
        data class WriteFailed(val message: String) : Trigger()
        object StopByUser : Trigger()
        object ServiceDestroyed : Trigger()
        /** The service finished the stop sequence; [finalWritten] = the final status row is on disk. */
        data class StopSequenceDone(val finalWritten: Boolean) : Trigger()
    }

    sealed class Command {
        data class OpenPort(val purpose: String) : Command()
        object StartRequests : Command()
        data class StopRequests(val abandonInFlight: Boolean) : Command()
        /** Non-final status write (paused / recording), with everything pending. */
        data class PersistStatus(val status: String) : Command()
        /** The one final transaction. The writer adds its own loss reasons and sets complete/incomplete. */
        data class FlushFinal(val stopReason: StopReason, val incompleteReasons: List<String>) : Command()
        /** Idempotent: closing an already closed port is a no-op for the port owner. */
        data class ClosePort(val reason: String) : Command()
        object AcquireWakeLock : Command()
        object ReleaseWakeLock : Command()
        data class Notify(val text: String) : Command()
        data class EndForeground(val finalText: String) : Command()
        data class Event(val type: String, val detail: Map<String, Any?> = emptyMap()) : Command()
        data class Warn(val kind: String, val text: String) : Command()
        data class Refuse(val refusal: Refusal, val message: String) : Command()
        object PublishState : Command()
    }

    var state = State.IDLE; private set
    var pauseReason: PauseReason? = null; private set
    var stopReason: StopReason? = null; private set
    var finalStatus: FinalStatus? = null; private set
    /** true while a resume after link loss waits for the port to be re-opened. */
    var reopening = false; private set
    /** The final status row could not be written: recovery will report the recording as INTERRUPTED. */
    var finalWriteFailed = false; private set

    private val incompleteReasons = mutableListOf<String>()
    private var linkLosses = 0

    fun handle(t: Trigger, nowMs: Long): List<Command> = when (state) {
        State.IDLE -> idle(t)
        State.STARTING -> starting(t)
        State.RUNNING -> running(t, nowMs)
        State.PAUSED -> paused(t, nowMs)
        State.STOPPING -> stopping(t)
        State.FINAL -> final(t)
    }

    /* ------------------------------------------------------------------ IDLE */

    private fun idle(t: Trigger): List<Command> {
        if (t !is Trigger.Start) return emptyList()
        if (!battery.mayStart(t.batteryPct)) return listOf(Command.Refuse(Refusal.BATTERY_LOW,
            "phone battery ${t.batteryPct} % is at or below the stop level ${battery.activeCutoff} %"))
        if (t.freeBytes < limits.minFreeToStart) return listOf(Command.Refuse(Refusal.STORAGE_LOW,
            "not enough free storage: ${mb(t.freeBytes)} MB free, ${mb(limits.minFreeToStart)} MB needed"))
        if (!t.usbPermitted) return listOf(Command.Refuse(Refusal.NO_USB_PERMISSION,
            "no USB permission for the adapter"))
        state = State.STARTING
        val out = mutableListOf<Command>()
        // Owner decision 4: recording is allowed without the notification permission, with a lasting in-app warning.
        if (!t.notificationsAllowed) out += Command.Warn("no_notification",
            "Notifications are off: the recording runs without a visible notification. Stop it in the app.")
        out += Command.Event("start_requested", mapOf("batteryPct" to t.batteryPct, "charging" to t.charging,
            "userThreshold" to battery.userThreshold, "notifications" to t.notificationsAllowed))
        out += Command.OpenPort("start")
        out += Command.PublishState
        return out
    }

    /* -------------------------------------------------------------- STARTING */

    private fun starting(t: Trigger): List<Command> = when (t) {
        Trigger.PortReady -> {
            state = State.RUNNING
            listOf(Command.AcquireWakeLock, Command.StartRequests, Command.Event("started"),
                Command.Notify("Recording"), Command.PublishState)
        }
        is Trigger.PortFailed -> notStarted("adapter could not be opened: ${t.message}")
        is Trigger.LinkLost -> notStarted(if (t.detached) "adapter detached while starting" else "adapter error while starting: ${t.message}")
        Trigger.StopByUser -> notStarted("start cancelled by the user")
        Trigger.ServiceDestroyed -> notStarted("service ended while starting")
        is Trigger.WriteFailed -> notStarted("storage error while starting: ${t.message}")
        is Trigger.FreeSpace -> if (t.bytes < limits.reserve) notStarted("storage below the ${mb(limits.reserve)} MB reserve") else emptyList()
        is Trigger.Battery -> when (battery.evaluate(t.levelPct, t.charging)) {
            is BatteryPolicy.Decision.StopNow -> notStarted("phone battery ${t.levelPct} % reached the stop level")
            else -> emptyList()
        }
        else -> emptyList()
    }

    private fun notStarted(why: String): List<Command> {
        state = State.FINAL
        finalStatus = FinalStatus.NOT_STARTED
        return listOf(Command.Event("start_failed", mapOf("reason" to why)), Command.ClosePort("start failed"),
            Command.EndForeground("Recording not started: $why"), Command.PublishState)
    }

    /* --------------------------------------------------------------- RUNNING */

    private fun running(t: Trigger, now: Long): List<Command> = when (t) {
        Trigger.PauseByUser -> {
            state = State.PAUSED; pauseReason = PauseReason.USER
            listOf(Command.StopRequests(abandonInFlight = false), Command.Event("pause", mapOf("reason" to "user")),
                Command.PersistStatus("paused"), Command.ReleaseWakeLock, Command.Notify("Paused"), Command.PublishState)
        }
        is Trigger.LinkLost -> linkLost(t, now)
        else -> common(t, now)
    }

    private fun linkLost(t: Trigger.LinkLost, now: Long): List<Command> {
        val reason = if (t.detached) PauseReason.TRANSPORT_DISCONNECTED else PauseReason.TRANSPORT_FAILURE
        state = State.PAUSED; pauseReason = reason
        linkLosses++
        incompleteReasons += "vehicle link lost at ${Instant.ofEpochMilli(now)} (${reason.wire}) — no data until resume/stop"
        return listOf(
            Command.StopRequests(abandonInFlight = true),
            Command.Event("pause", mapOf("reason" to reason.wire, "message" to t.message)),
            Command.PersistStatus("paused"),
            Command.ClosePort(reason.wire),
            Command.ReleaseWakeLock,
            Command.Notify("Paused — adapter disconnected. Open the app to resume or stop."),
            Command.PublishState,
        )
    }

    /* ---------------------------------------------------------------- PAUSED */

    private fun paused(t: Trigger, now: Long): List<Command> = when (t) {
        is Trigger.Resume -> resume(t)
        Trigger.PortReady -> if (reopening) {
            reopening = false
            state = State.RUNNING; pauseReason = null
            listOf(Command.AcquireWakeLock, Command.StartRequests, Command.Event("resume_confirmed"),
                Command.Notify("Recording"), Command.PublishState)
        } else emptyList()
        is Trigger.PortFailed -> if (reopening) {
            reopening = false
            listOf(Command.Event("resume_failed", mapOf("message" to t.message)), Command.ClosePort("resume failed"), Command.PublishState)
        } else emptyList()
        is Trigger.LinkLost -> if (reopening) {
            reopening = false
            listOf(Command.Event("resume_failed", mapOf("message" to t.message)), Command.ClosePort("resume failed"), Command.PublishState)
        } else if (pauseReason == PauseReason.USER) {
            // the port was still open during a user pause: it is gone now, so a resume needs confirmation
            pauseReason = if (t.detached) PauseReason.TRANSPORT_DISCONNECTED else PauseReason.TRANSPORT_FAILURE
            linkLosses++
            incompleteReasons += "vehicle link lost at ${Instant.ofEpochMilli(now)} (${pauseReason!!.wire}) while paused"
            listOf(Command.Event("link_lost_while_paused", mapOf("message" to t.message)),
                Command.ClosePort(pauseReason!!.wire), Command.Notify("Paused — adapter disconnected"), Command.PublishState)
        } else listOf(Command.Event("link_event_while_paused", mapOf("message" to t.message)))
        else -> common(t, now)
    }

    private fun resume(t: Trigger.Resume): List<Command> {
        val why = pauseReason ?: return emptyList()
        if (reopening) return emptyList()
        if (!why.link) {
            state = State.RUNNING; pauseReason = null
            return listOf(Command.AcquireWakeLock, Command.StartRequests, Command.Event("resume", mapOf("reason" to "user")),
                Command.Notify("Recording"), Command.PublishState)
        }
        if (!t.confirmed) return listOf(Command.Refuse(Refusal.NEEDS_CONFIRMATION,
            "the vehicle link was lost: resuming needs your explicit confirmation"))
        reopening = true
        return listOf(Command.OpenPort("resume"), Command.PublishState)
    }

    /* ------------------------------------------- shared by RUNNING and PAUSED */

    private fun common(t: Trigger, now: Long): List<Command> = when (t) {
        Trigger.StopByUser -> stop(StopReason.USER_STOP, now)
        Trigger.ServiceDestroyed -> stop(StopReason.SERVICE_DESTROYED, now)
        is Trigger.WriteFailed -> stop(StopReason.STORAGE_ERROR, now, "storage write failed: ${t.message}")
        is Trigger.FreeSpace -> if (t.bytes < limits.reserve)
            stop(StopReason.STORAGE_LOW, now, "free storage ${mb(t.bytes)} MB fell below the ${mb(limits.reserve)} MB reserve") else emptyList()
        is Trigger.Battery -> when (val d = battery.evaluate(t.levelPct, t.charging)) {
            is BatteryPolicy.Decision.StopNow -> if (d.stop == BatteryPolicy.Stop.CRITICAL)
                stop(StopReason.BATTERY_CRITICAL, now, "phone battery ${d.levelPct} % reached the mandatory ${BatteryPolicy.CRITICAL_STOP} % stop")
            else stop(StopReason.BATTERY_THRESHOLD, now, "phone battery ${d.levelPct} % reached the user stop level ${battery.userThreshold} %")
            is BatteryPolicy.Decision.Warn -> {
                val text = if (d.warning == BatteryPolicy.Warning.CRITICAL)
                    "Phone battery ${d.levelPct} %: recording stops at ${BatteryPolicy.CRITICAL_STOP} %"
                else "Phone battery ${d.levelPct} %: recording stops at ${battery.userThreshold} %"
                listOf(Command.Event(d.warning.wire, mapOf("levelPct" to d.levelPct, "charging" to t.charging)),
                    Command.Warn(d.warning.wire, text), Command.Notify(text))
            }
            BatteryPolicy.Decision.Ok -> emptyList()
        }
        is Trigger.Start -> listOf(Command.Refuse(Refusal.NOT_IDLE, "a recording is already active"))
        else -> emptyList()
    }

    private fun stop(reason: StopReason, now: Long, detail: String? = null): List<Command> {
        state = State.STOPPING
        stopReason = reason
        reopening = false
        if (!reason.byUser) incompleteReasons += "stopped by: ${reason.wire}" + (detail?.let { " ($it)" } ?: "")
        val text = when (reason) {
            StopReason.USER_STOP -> "Recording stopped — saved"
            StopReason.BATTERY_THRESHOLD, StopReason.BATTERY_CRITICAL -> "Recording stopped: phone battery low — saved, incomplete"
            StopReason.STORAGE_LOW, StopReason.STORAGE_ERROR -> "Recording stopped: storage problem — incomplete"
            StopReason.SERVICE_DESTROYED -> "Recording stopped by the system — incomplete"
        }
        return listOf(
            Command.StopRequests(abandonInFlight = !reason.awaitInFlight),
            Command.Event("stop", mapOf("reason" to reason.wire, "at" to now) + (detail?.let { mapOf("detail" to it) } ?: emptyMap())),
            Command.FlushFinal(reason, incompleteReasons.toList()),
            Command.ClosePort("stop: ${reason.wire}"),
            Command.ReleaseWakeLock,
            Command.EndForeground(text),
            Command.PublishState,
        )
    }

    /* ------------------------------------------------------ STOPPING / FINAL */

    private fun stopping(t: Trigger): List<Command> = when (t) {
        // a resume's port open that completes after the stop decision: close it again at once
        Trigger.PortReady -> listOf(Command.ClosePort("opened after stop"))
        is Trigger.StopSequenceDone -> {
            state = State.FINAL
            finalWriteFailed = !t.finalWritten
            finalStatus = if (incompleteReasons.isEmpty() && t.finalWritten) FinalStatus.COMPLETE else FinalStatus.INCOMPLETE
            listOf(Command.PublishState)
        }
        else -> alsoRequested(t)
    }

    private fun final(t: Trigger): List<Command> = when (t) {
        Trigger.PortReady -> listOf(Command.ClosePort("opened after stop"))
        is Trigger.Start -> listOf(Command.Refuse(Refusal.NOT_IDLE, "this recording has ended; start a new one"))
        else -> emptyList()
    }

    /** A terminal trigger after the stop reason is decided: record it, change nothing. */
    private fun alsoRequested(t: Trigger): List<Command> {
        val what = when (t) {
            Trigger.StopByUser -> "user_stop"
            Trigger.ServiceDestroyed -> "service_destroyed"
            is Trigger.WriteFailed -> "storage_error"
            is Trigger.LinkLost -> if (t.detached) "transport_disconnected" else "transport_failure"
            is Trigger.Battery -> if (t.levelPct <= BatteryPolicy.CRITICAL_STOP) "battery_critical"
                else if (battery.userThreshold?.let { t.levelPct <= it } == true) "battery_threshold" else null
            is Trigger.FreeSpace -> if (t.bytes < limits.reserve) "storage_low" else null
            else -> null
        } ?: return emptyList()
        return listOf(Command.Event("also_requested", mapOf("trigger" to what)))
    }

    val linkLossCount: Int get() = linkLosses
    fun reasons(): List<String> = incompleteReasons.toList()

    private fun mb(bytes: Long) = bytes / (1024 * 1024)
}

/** Owner decision 7 (2026-12-14): 200 MB free to start, 50 MB reserve while recording. */
data class StorageLimits(
    val minFreeToStart: Long = 200L * 1024 * 1024,
    val reserve: Long = 50L * 1024 * 1024,
)
