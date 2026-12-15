package io.github.wsedfdee.zoeweblogger.recording.store

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteException
import android.database.sqlite.SQLiteFullException
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONArray
import org.json.JSONObject

/**
 * SQLite implementation of [RecordingStore] (plain SQLiteOpenHelper, no Room:
 * fewer dependencies and the transactions stay explicit).
 *
 * Durability: WAL journal with `synchronous=FULL`, so a transaction that
 * returned from [commit] survives a process kill and a power loss.
 */
class SqliteRecordingStore(context: Context, name: String? = DB_NAME) : RecordingStore {

    private val helper = Helper(context.applicationContext, name)

    private val db: SQLiteDatabase get() = helper.writableDatabase

    fun close() = helper.close()

    override fun createSession(s: NewSession) {
        require(s.id.isNotBlank()) { "session id is empty" }
        require(s.acq in Acq.ALL) { "unknown acq ${s.acq}" }
        storage("create session") {
            val v = ContentValues().apply {
                put("id", s.id); put("acq", s.acq); put("source", s.source)
                put("profile", s.profile); put("car", s.car); put("app_version", s.appVersion)
                put("status", Status.RECORDING)
                put("started_at", s.startedAtMs); put("last_heartbeat", s.startedAtMs)
                put("incomplete_reasons", "[]"); put("meta_json", s.metaJson)
            }
            db.insertOrThrow("sessions", null, v)
        }
    }

    override fun commit(sessionId: String, batch: Batch, heartbeatMs: Long, status: String?, final: Finalization?): SessionRow {
        require(status == null || status in Status.OPEN) { "commit status must be recording/paused, got $status" }
        require(final == null || final.status in Status.FINAL_BY_RECORDER) { "final status must be complete/incomplete, got ${final?.status}" }
        batch.raw.forEach { require(it.outcome in Outcome.ALL) { "unknown outcome ${it.outcome}" } }
        return storage("commit") {
            val d = db
            d.beginTransaction()
            try {
                val cur = readSession(d, sessionId) ?: throw IllegalArgumentException("no session $sessionId")
                check(cur.status in Status.OPEN) { "session $sessionId is already ${cur.status}" }
                checkSeqs("raw", batch.raw.map { it.seq }, cur.lastSeq.raw)
                checkSeqs("sample", batch.samples.map { it.seq }, cur.lastSeq.samples)
                checkSeqs("event", batch.events.map { it.seq }, cur.lastSeq.events)

                for (r in batch.raw) insertRaw(d, sessionId, r)
                for (s in batch.samples) {
                    d.insertOrThrow("samples", null, ContentValues().apply {
                        put("session_id", sessionId); put("seq", s.seq); put("json", s.json)
                    })
                }
                for (e in batch.events) insertEvent(d, sessionId, e)

                val v = ContentValues().apply {
                    put("committed_raw", cur.committed.raw + batch.raw.size)
                    put("committed_samples", cur.committed.samples + batch.samples.size)
                    put("committed_events", cur.committed.events + batch.events.size)
                    batch.raw.lastOrNull()?.let { put("last_seq_raw", it.seq) }
                    batch.samples.lastOrNull()?.let { put("last_seq_samples", it.seq) }
                    batch.events.lastOrNull()?.let { put("last_seq_events", it.seq) }
                    put("last_heartbeat", maxOf(cur.lastHeartbeatMs, heartbeatMs))
                    if (status != null) put("status", status)
                    if (final != null) {
                        put("status", final.status)
                        put("stop_reason", final.stopReason)
                        put("ended_at", final.endedAtMs)
                        put("incomplete_reasons", JSONArray((cur.incompleteReasons + final.incompleteReasons).distinct()).toString())
                        put("lost_raw", cur.lost.raw + final.lost.raw)
                        put("lost_samples", cur.lost.samples + final.lost.samples)
                        put("lost_events", cur.lost.events + final.lost.events)
                        put("manifest_json", final.manifestJson)
                    }
                }
                d.update("sessions", v, "id = ?", arrayOf(sessionId))
                val after = readSession(d, sessionId)!!
                d.setTransactionSuccessful()
                after
            } finally {
                d.endTransaction()
            }
        }
    }

    override fun getSession(id: String): SessionRow? = storage("read session") { readSession(db, id) }

    override fun listSessions(): List<SessionRow> = storage("list sessions") {
        db.rawQuery("SELECT * FROM sessions ORDER BY started_at DESC, id", null).use { c ->
            buildList { while (c.moveToNext()) add(sessionFrom(c)) }
        }
    }

    override fun readRaw(sessionId: String, afterSeq: Long, limit: Int): List<RawRow> = page("raw_responses", sessionId, afterSeq, limit) { c ->
        RawRow(
            seq = c.long("seq"), jobKey = c.str("job_key"),
            requestSentMs = c.long("request_sent_ms"), requestSentMono = c.long("request_sent_mono"),
            responseEndMs = c.long("response_end_ms"), responseEndMono = c.long("response_end_mono"),
            outcome = c.str("outcome"), errorText = c.strOrNull("error_text"), payloadHex = c.strOrNull("payload_hex"),
        )
    }

    override fun readSamples(sessionId: String, afterSeq: Long, limit: Int): List<SampleRow> = page("samples", sessionId, afterSeq, limit) { c ->
        SampleRow(c.long("seq"), c.str("json"))
    }

    override fun readEvents(sessionId: String, afterSeq: Long, limit: Int): List<EventRow> = page("events", sessionId, afterSeq, limit) { c ->
        EventRow(c.long("seq"), c.long("host_time_ms"), c.long("mono_ms"), c.str("type"), c.str("detail_json"))
    }

    override fun deleteSession(id: String) = storage("delete session") {
        val d = db
        d.beginTransaction()
        try {
            for (t in listOf("raw_responses", "samples", "events")) d.delete(t, "session_id = ?", arrayOf(id))
            d.delete("sessions", "id = ?", arrayOf(id))
            d.setTransactionSuccessful()
        } finally {
            d.endTransaction()
        }
    }

    override fun recoverOpenSessions(nowMs: Long, nowMonoMs: Long, live: Set<String>): List<SessionRow> = storage("recover") {
        val d = db
        val open = d.rawQuery("SELECT id FROM sessions WHERE status IN (?, ?)", arrayOf(Status.RECORDING, Status.PAUSED)).use { c ->
            buildList { while (c.moveToNext()) add(c.getString(0)) }
        }.filter { it !in live }
        open.mapNotNull { id ->
            d.beginTransaction()
            try {
                val cur = readSession(d, id)
                if (cur == null || cur.status !in Status.OPEN) return@mapNotNull null // changed meanwhile
                val reason = "app process ended (killed, crashed or phone shut down); nothing recorded after ${cur.lastHeartbeatMs}"
                insertEvent(d, id, EventRow(
                    seq = cur.lastSeq.events + 1, hostTimeMs = nowMs, monoMs = nowMonoMs,
                    type = "service_restart_detected",
                    detailJson = JSONObject()
                        .put("previousStatus", cur.status)
                        .put("lastHeartbeat", cur.lastHeartbeatMs)
                        .put("detectedAt", nowMs)
                        .toString(),
                ))
                val v = ContentValues().apply {
                    put("status", Status.INTERRUPTED)
                    put("stop_reason", "process_ended")
                    put("ended_at", cur.lastHeartbeatMs)
                    put("committed_events", cur.committed.events + 1)
                    put("last_seq_events", cur.lastSeq.events + 1)
                    put("incomplete_reasons", JSONArray((cur.incompleteReasons + reason).distinct()).toString())
                }
                d.update("sessions", v, "id = ?", arrayOf(id))
                val after = readSession(d, id)!!
                d.setTransactionSuccessful()
                after
            } finally {
                d.endTransaction()
            }
        }
    }

    // ---- internals ----

    private fun checkSeqs(kind: String, seqs: List<Long>, last: Long) {
        var prev = last
        for (s in seqs) {
            require(s > prev) { "$kind seq $s is not above $prev (duplicate or out of order)" }
            prev = s
        }
    }

    private fun insertRaw(d: SQLiteDatabase, sessionId: String, r: RawRow) {
        d.insertOrThrow("raw_responses", null, ContentValues().apply {
            put("session_id", sessionId); put("seq", r.seq); put("job_key", r.jobKey)
            put("request_sent_ms", r.requestSentMs); put("request_sent_mono", r.requestSentMono)
            put("response_end_ms", r.responseEndMs); put("response_end_mono", r.responseEndMono)
            put("outcome", r.outcome); put("error_text", r.errorText); put("payload_hex", r.payloadHex)
        })
    }

    private fun insertEvent(d: SQLiteDatabase, sessionId: String, e: EventRow) {
        d.insertOrThrow("events", null, ContentValues().apply {
            put("session_id", sessionId); put("seq", e.seq); put("host_time_ms", e.hostTimeMs)
            put("mono_ms", e.monoMs); put("type", e.type); put("detail_json", e.detailJson)
        })
    }

    private fun readSession(d: SQLiteDatabase, id: String): SessionRow? =
        d.rawQuery("SELECT * FROM sessions WHERE id = ?", arrayOf(id)).use { c -> if (c.moveToFirst()) sessionFrom(c) else null }

    private fun sessionFrom(c: Cursor): SessionRow {
        val reasons = JSONArray(c.str("incomplete_reasons"))
        return SessionRow(
            id = c.str("id"), acq = c.str("acq"), source = c.str("source"), profile = c.str("profile"),
            car = c.str("car"), appVersion = c.str("app_version"), status = c.str("status"),
            stopReason = c.strOrNull("stop_reason"), startedAtMs = c.long("started_at"),
            endedAtMs = c.longOrNull("ended_at"), lastHeartbeatMs = c.long("last_heartbeat"),
            committed = Counts(c.long("committed_raw"), c.long("committed_samples"), c.long("committed_events")),
            lastSeq = Counts(c.long("last_seq_raw"), c.long("last_seq_samples"), c.long("last_seq_events")),
            lost = Counts(c.long("lost_raw"), c.long("lost_samples"), c.long("lost_events")),
            incompleteReasons = List(reasons.length()) { reasons.getString(it) },
            metaJson = c.str("meta_json"), manifestJson = c.strOrNull("manifest_json"),
        )
    }

    private fun <T> page(table: String, sessionId: String, afterSeq: Long, limit: Int, row: (Cursor) -> T): List<T> {
        require(limit in 1..10_000) { "limit out of range" }
        return storage("read $table") {
            db.rawQuery(
                "SELECT * FROM $table WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT $limit",
                arrayOf(sessionId, afterSeq.toString()),
            ).use { c -> buildList { while (c.moveToNext()) add(row(c)) } }
        }
    }

    /** Maps SQLite failures to [StoreException]; contract errors (require/check) pass through. */
    private inline fun <T> storage(what: String, block: () -> T): T = try {
        block()
    } catch (e: SQLiteFullException) {
        throw StoreException("$what failed: storage full", full = true, cause = e)
    } catch (e: SQLiteException) {
        throw StoreException("$what failed: ${e.message}", cause = e)
    }

    private class Helper(context: Context, name: String?) : SQLiteOpenHelper(context, name, null, SCHEMA_VERSION) {
        init {
            setWriteAheadLoggingEnabled(true)
        }

        override fun onConfigure(db: SQLiteDatabase) {
            db.rawQuery("PRAGMA synchronous = FULL", null).use { it.moveToFirst() }
        }

        override fun onCreate(db: SQLiteDatabase) {
            SCHEMA.forEach(db::execSQL)
        }

        override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
            // Version 1 is the first schema. Later versions add explicit, tested steps here;
            // recorded data is never dropped to "upgrade".
            throw IllegalStateException("no upgrade path from schema $oldVersion to $newVersion")
        }

        override fun onDowngrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
            throw IllegalStateException("recording store schema $oldVersion is newer than this app ($newVersion)")
        }
    }

    companion object {
        const val DB_NAME = "recordings.db"
        const val SCHEMA_VERSION = 1

        internal val SCHEMA = listOf(
            """CREATE TABLE sessions (
                id TEXT PRIMARY KEY NOT NULL,
                acq TEXT NOT NULL,
                source TEXT NOT NULL,
                profile TEXT NOT NULL,
                car TEXT NOT NULL,
                app_version TEXT NOT NULL,
                status TEXT NOT NULL,
                stop_reason TEXT,
                started_at INTEGER NOT NULL,
                ended_at INTEGER,
                last_heartbeat INTEGER NOT NULL,
                committed_raw INTEGER NOT NULL DEFAULT 0,
                committed_samples INTEGER NOT NULL DEFAULT 0,
                committed_events INTEGER NOT NULL DEFAULT 0,
                last_seq_raw INTEGER NOT NULL DEFAULT 0,
                last_seq_samples INTEGER NOT NULL DEFAULT 0,
                last_seq_events INTEGER NOT NULL DEFAULT 0,
                lost_raw INTEGER NOT NULL DEFAULT 0,
                lost_samples INTEGER NOT NULL DEFAULT 0,
                lost_events INTEGER NOT NULL DEFAULT 0,
                incomplete_reasons TEXT NOT NULL DEFAULT '[]',
                meta_json TEXT NOT NULL DEFAULT '{}',
                manifest_json TEXT
            )""",
            """CREATE TABLE raw_responses (
                session_id TEXT NOT NULL,
                seq INTEGER NOT NULL,
                job_key TEXT NOT NULL,
                request_sent_ms INTEGER NOT NULL,
                request_sent_mono INTEGER NOT NULL,
                response_end_ms INTEGER NOT NULL,
                response_end_mono INTEGER NOT NULL,
                outcome TEXT NOT NULL,
                error_text TEXT,
                payload_hex TEXT,
                PRIMARY KEY (session_id, seq)
            ) WITHOUT ROWID""",
            """CREATE TABLE samples (
                session_id TEXT NOT NULL,
                seq INTEGER NOT NULL,
                json TEXT NOT NULL,
                PRIMARY KEY (session_id, seq)
            ) WITHOUT ROWID""",
            """CREATE TABLE events (
                session_id TEXT NOT NULL,
                seq INTEGER NOT NULL,
                host_time_ms INTEGER NOT NULL,
                mono_ms INTEGER NOT NULL,
                type TEXT NOT NULL,
                detail_json TEXT NOT NULL DEFAULT '{}',
                PRIMARY KEY (session_id, seq)
            ) WITHOUT ROWID""",
            // IndexedDB migration bookkeeping (step 7); created now so schema 1 is complete.
            """CREATE TABLE migrations (
                idb_session_id TEXT PRIMARY KEY NOT NULL,
                status TEXT NOT NULL,
                sha256 TEXT,
                samples INTEGER,
                events INTEGER,
                at_ms INTEGER NOT NULL,
                message TEXT
            )""",
        )
    }
}

private fun Cursor.idx(col: String) = getColumnIndexOrThrow(col)
private fun Cursor.str(col: String): String = getString(idx(col))
private fun Cursor.strOrNull(col: String): String? = idx(col).let { if (isNull(it)) null else getString(it) }
private fun Cursor.long(col: String): Long = getLong(idx(col))
private fun Cursor.longOrNull(col: String): Long? = idx(col).let { if (isNull(it)) null else getLong(it) }
