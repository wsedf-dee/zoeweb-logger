package io.github.wsedfdee.zoeweblogger.recording.store

/**
 * The one authoritative store for Android recordings (Phase C,
 * docs/ANDROID_PHASE_C_DESIGN.md §5). Implemented by [SqliteRecordingStore].
 *
 * Invariants (the same as IdbBackend.appendBatch() of the web logger):
 *  - every [commit] writes its records AND the session row in ONE transaction,
 *    so the committed counts always equal what is on disk;
 *  - sequence numbers only grow: a record with a seq at or below the last
 *    committed one is rejected (no duplicate records), and nothing is written;
 *  - a finished session (complete / incomplete / interrupted) accepts no more data;
 *  - INTERRUPTED is set only by [recoverOpenSessions], at process start.
 */
interface RecordingStore {

    fun createSession(s: NewSession)

    /**
     * Append [batch] to [sessionId] and update the session row, atomically.
     * [status] (recording / paused) updates the status; [final] finishes the
     * session in the same transaction.
     * @throws StoreException on any storage failure (nothing is written then)
     */
    fun commit(sessionId: String, batch: Batch, heartbeatMs: Long, status: String? = null, final: Finalization? = null): SessionRow

    fun getSession(id: String): SessionRow?
    fun listSessions(): List<SessionRow>
    fun readRaw(sessionId: String, afterSeq: Long = 0, limit: Int = 2000): List<RawRow>
    fun readSamples(sessionId: String, afterSeq: Long = 0, limit: Int = 2000): List<SampleRow>
    fun readEvents(sessionId: String, afterSeq: Long = 0, limit: Int = 2000): List<EventRow>
    fun deleteSession(id: String)

    /**
     * Mark every session still `recording` / `paused` as `interrupted`, except
     * [live] ones. Each gets endedAt = lastHeartbeat, an incomplete reason and a
     * `service_restart_detected` event, in one transaction per session.
     */
    fun recoverOpenSessions(nowMs: Long, nowMonoMs: Long, live: Set<String> = emptySet()): List<SessionRow>
}

object Status {
    const val RECORDING = "recording"
    const val PAUSED = "paused"
    const val COMPLETE = "complete"
    const val INCOMPLETE = "incomplete"
    const val INTERRUPTED = "interrupted"
    val OPEN = setOf(RECORDING, PAUSED)
    val FINAL_BY_RECORDER = setOf(COMPLETE, INCOMPLETE)
}

/** How a recording was acquired. */
object Acq {
    const val NATIVE = "native"      // B2: raw rows from the native service
    const val JS = "js"              // samples from the JS LoggerSession (Demo on Android)
    const val IMPORTED = "imported"  // migrated from IndexedDB (0.2.x)
    val ALL = setOf(NATIVE, JS, IMPORTED)
}

object Outcome {
    const val OK = "ok"
    const val NO_DATA = "no_data"
    const val NRC = "nrc"
    const val TIMEOUT = "timeout"
    const val ERROR = "error"
    /** Response discarded at a stop/link change; counted in dataLoss.discardedJobs. */
    const val DISCARDED = "discarded"
    val ALL = setOf(OK, NO_DATA, NRC, TIMEOUT, ERROR, DISCARDED)
}

data class NewSession(
    val id: String,
    val acq: String,
    val source: String,
    val profile: String,
    val car: String,
    val appVersion: String,
    val startedAtMs: Long,
    /** Plan, intervals, build info…: opaque JSON kept for the manifest. */
    val metaJson: String = "{}",
)

data class Counts(val raw: Long = 0, val samples: Long = 0, val events: Long = 0)

data class SessionRow(
    val id: String,
    val acq: String,
    val source: String,
    val profile: String,
    val car: String,
    val appVersion: String,
    val status: String,
    val stopReason: String?,
    val startedAtMs: Long,
    val endedAtMs: Long?,
    val lastHeartbeatMs: Long,
    val committed: Counts,
    val lastSeq: Counts,
    val lost: Counts,
    val incompleteReasons: List<String>,
    val metaJson: String,
    val manifestJson: String?,
)

/** One completed native job (B2). Times: wall clock ms + monotonic (elapsedRealtime) ms. */
data class RawRow(
    val seq: Long,
    val jobKey: String,
    val requestSentMs: Long,
    val requestSentMono: Long,
    val responseEndMs: Long,
    val responseEndMono: Long,
    val outcome: String,
    val errorText: String? = null,
    val payloadHex: String? = null,
)

/** A sample record produced by the JS LoggerSession, stored as its JSON. */
data class SampleRow(val seq: Long, val json: String)

data class EventRow(val seq: Long, val hostTimeMs: Long, val monoMs: Long, val type: String, val detailJson: String = "{}")

data class Batch(
    val raw: List<RawRow> = emptyList(),
    val samples: List<SampleRow> = emptyList(),
    val events: List<EventRow> = emptyList(),
) {
    val isEmpty get() = raw.isEmpty() && samples.isEmpty() && events.isEmpty()
}

data class Finalization(
    val status: String,
    val stopReason: String?,
    val endedAtMs: Long,
    val incompleteReasons: List<String> = emptyList(),
    val lost: Counts = Counts(),
    val manifestJson: String? = null,
)

/** A storage failure. [full]: the device storage is full (SQLITE_FULL). */
class StoreException(message: String, val full: Boolean = false, cause: Throwable? = null) : Exception(message, cause)
