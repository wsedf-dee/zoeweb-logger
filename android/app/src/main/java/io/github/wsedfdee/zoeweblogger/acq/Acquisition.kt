package io.github.wsedfdee.zoeweblogger.acq

import io.github.wsedfdee.zoeweblogger.recording.store.Outcome

/**
 * The native acquisition loop of one recording run (B2): adapter init, then the
 * [Scheduler] picks jobs and [ElmDriver] runs them, one at a time. Raw results
 * go to the [Listener]; decoding stays in JS.
 *
 * [run] blocks: call it on the acquisition thread. [stop] may be called from any
 * thread. With `abandonInFlight` the link is cancelled, the current exchange is
 * reported as [Outcome.DISCARDED] and nothing more is sent.
 *
 * Scheduler lateness (how long after its due time a job was picked) is measured
 * here, with the monotonic clock. A lateness above [lateGapMs] is reported as a
 * `scheduler_late` gap: no data was acquired in that time. This replaces the JS
 * `host_gap` measurement for native recordings (same 5 s default).
 */
class Acquisition(
    private val plan: JobPlan,
    private val driver: ElmDriver,
    private val clock: AcqClock,
    private val listener: Listener,
    private val cancel: () -> Unit,
    private val lateGapMs: Long = DEFAULT_LATE_GAP_MS,
) {
    interface Listener {
        /** The adapter answered the init sequence; requests start now. */
        fun onReady()
        /** One job finished (any outcome, including DISCARDED at a stop). */
        fun onExchange(job: Job, exchange: Exchange, lateMs: Long)
        /** A job was picked more than lateGapMs after it was due. */
        fun onSchedulerLate(job: Job, dueAtMono: Long, pickedAtMono: Long, lateMs: Long)
        /** Init failed: the adapter did not answer as expected. */
        fun onInitFailed(e: Exception)
        /** The link is gone (detach, I/O error). The loop has ended. */
        fun onLinkLost(e: LinkLostException)
        /** The read-only filter refused a generated line: a bug, the loop has ended. */
        fun onFailed(e: LineRejectedException)
        /** The loop ended after [stop] (not after a link loss or a failure). */
        fun onStopped()
    }

    data class Stats(val picks: Long, val maxLateMs: Long, val lateGaps: Long)

    @Volatile private var stopping = false
    @Volatile var stats = Stats(0, 0, 0)
        private set

    fun stop(abandonInFlight: Boolean) {
        stopping = true
        if (abandonInFlight) cancel()
    }

    fun run() {
        try {
            if (!driver.initialized) driver.init()
        } catch (e: LinkCancelledException) {
            listener.onStopped(); return
        } catch (e: LinkLostException) {
            listener.onLinkLost(e); return
        } catch (e: LineRejectedException) {
            listener.onFailed(e); return
        } catch (e: ElmCommandException) {
            listener.onInitFailed(e); return
        }
        if (stopping) { listener.onStopped(); return }
        listener.onReady()

        val scheduler = Scheduler(plan.jobs, clock.monoMs())
        while (!stopping) {
            val now = clock.monoMs()
            val slot = scheduler.pick(now)
            if (slot == null) {
                clock.sleepMs((scheduler.nextDueAt() - now).coerceIn(1, IDLE_SLICE_MS))
                continue
            }
            val late = now - slot.dueAt
            stats = stats.copy(picks = stats.picks + 1, maxLateMs = maxOf(stats.maxLateMs, late))
            if (late > lateGapMs) {
                stats = stats.copy(lateGaps = stats.lateGaps + 1)
                listener.onSchedulerLate(slot.job, slot.dueAt, now, late)
            }
            val ex = try {
                val t = slot.job.target
                if (t == null) driver.requestFreeFrame(slot.job.frameIdHex) else driver.requestIsoTp(t, slot.job.requestId!!)
            } catch (e: LinkCancelledException) {
                listener.onStopped(); return
            } catch (e: LinkLostException) {
                listener.onLinkLost(e); return
            } catch (e: LineRejectedException) {
                listener.onFailed(e); return
            }
            listener.onExchange(slot.job, ex, late)
            if (ex.outcome == Outcome.DISCARDED) break
            scheduler.completed(slot, ex.outcome == Outcome.OK, clock.monoMs())
        }
        listener.onStopped()
    }

    companion object {
        /** Same as the JS LoggerController gapMs. */
        const val DEFAULT_LATE_GAP_MS = 5000L
        /** Longest idle sleep, so a stop is seen quickly. */
        const val IDLE_SLICE_MS = 50L
    }
}
