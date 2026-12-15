package io.github.wsedfdee.zoeweblogger.acq

/**
 * The request scheduler of `Poller._loop` / `Poller._runJob` (js/core/poller.js):
 *  - the earliest-due job runs first; on a tie the one earlier in the plan;
 *  - after a job: `dueAt = now + max(interval, 80) + backoff`,
 *    backoff = `min(errors × 2000, 20000)`, errors reset by a success;
 *  - one request at a time (the caller runs the picked job to its end).
 *
 * Pure and clock-free: times are monotonic milliseconds passed in. Checked
 * against the shared vectors in `test/fixtures/scheduler-vectors.json`, which
 * the Node tests run against the real JS Poller.
 */
class Scheduler(jobs: List<Job>, startMs: Long) {

    class Slot internal constructor(val job: Job, val index: Int) {
        var dueAt: Long = 0
            internal set
        var errors: Int = 0
            internal set
    }

    val slots: List<Slot> = jobs.mapIndexed { i, j -> Slot(j, i).also { it.dueAt = startMs } }

    /** The job to run at [nowMs], or null if none is due. */
    fun pick(nowMs: Long): Slot? {
        var best: Slot? = null
        for (s in slots) if (s.dueAt <= nowMs && (best == null || s.dueAt < best.dueAt)) best = s
        return best
    }

    /** The earliest due time of all jobs. */
    fun nextDueAt(): Long = slots.minOf { it.dueAt }

    /** Record the end of [slot]'s job at [nowMs]. */
    fun completed(slot: Slot, ok: Boolean, nowMs: Long) {
        slot.errors = if (ok) 0 else slot.errors + 1
        slot.dueAt = nowMs + maxOf(slot.job.intervalMs, FLOOR_MS) + backoff(slot.errors)
    }

    /** Test/restore hook: set a slot's state as the shared vectors describe it. */
    internal fun set(slot: Slot, dueAt: Long, errors: Int) {
        slot.dueAt = dueAt
        slot.errors = errors
    }

    companion object {
        const val FLOOR_MS = 80L
        const val BACKOFF_STEP_MS = 2000L
        const val BACKOFF_MAX_MS = 20000L
        fun backoff(errors: Int): Long = if (errors == 0) 0 else minOf(errors * BACKOFF_STEP_MS, BACKOFF_MAX_MS)
    }
}
