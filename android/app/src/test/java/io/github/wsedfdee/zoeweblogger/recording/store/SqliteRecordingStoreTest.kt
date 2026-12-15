package io.github.wsedfdee.zoeweblogger.recording.store

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import androidx.test.core.app.ApplicationProvider
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Runs on Robolectric's real (native) SQLite: a JVM test, not a device test. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = android.app.Application::class)
class SqliteRecordingStoreTest {

    private lateinit var ctx: Context
    private lateinit var store: SqliteRecordingStore

    @Before fun setUp() {
        ctx = ApplicationProvider.getApplicationContext()
        ctx.deleteDatabase(DB)
        store = SqliteRecordingStore(ctx, DB)
    }

    @After fun tearDown() {
        store.close()
        ctx.deleteDatabase(DB)
    }

    private fun newSession(id: String = "s1", started: Long = 1_000) = NewSession(
        id = id, acq = Acq.NATIVE, source = "vehicle", profile = "q90-driving", car = "zoe-ph1",
        appVersion = "0.3.0", startedAtMs = started, metaJson = """{"plan":"x"}""",
    )

    private fun raw(seq: Long, outcome: String = Outcome.OK) = RawRow(
        seq = seq, jobKey = "7bb:2101", requestSentMs = 1_000 + seq * 1000, requestSentMono = seq * 1000,
        responseEndMs = 1_050 + seq * 1000, responseEndMono = seq * 1000 + 50, outcome = outcome,
        payloadHex = if (outcome == Outcome.OK) "6101AABB" else null,
        errorText = if (outcome == Outcome.OK) null else "x",
    )

    private fun event(seq: Long, type: String = "start") = EventRow(seq, 1_000 + seq, seq, type, """{"n":$seq}""")

    @Test fun `new session starts recording with zero counts`() {
        store.createSession(newSession())
        val s = store.getSession("s1")!!
        assertEquals(Status.RECORDING, s.status)
        assertEquals(Counts(), s.committed)
        assertEquals(1_000, s.lastHeartbeatMs)
        assertNull(s.endedAtMs)
        assertEquals("""{"plan":"x"}""", s.metaJson)
    }

    @Test fun `duplicate session id is a storage error`() {
        store.createSession(newSession())
        assertThrows(StoreException::class.java) { store.createSession(newSession()) }
    }

    @Test fun `commit writes records and counts together, read back in order`() {
        store.createSession(newSession())
        store.commit("s1", Batch(raw = listOf(raw(1), raw(2, Outcome.TIMEOUT)), events = listOf(event(1))), heartbeatMs = 3_000)
        val s = store.commit("s1", Batch(raw = listOf(raw(3)), samples = listOf(SampleRow(1, "{\"a\":1}"))), heartbeatMs = 4_000)
        assertEquals(Counts(raw = 3, samples = 1, events = 1), s.committed)
        assertEquals(Counts(raw = 3, samples = 1, events = 1), s.lastSeq)
        assertEquals(4_000, s.lastHeartbeatMs)
        assertEquals(listOf(raw(1), raw(2, Outcome.TIMEOUT), raw(3)), store.readRaw("s1"))
        assertEquals(listOf(event(1)), store.readEvents("s1"))
        assertEquals(listOf(SampleRow(1, "{\"a\":1}")), store.readSamples("s1"))
        // paging
        assertEquals(listOf(raw(2, Outcome.TIMEOUT)), store.readRaw("s1", afterSeq = 1, limit = 1))
    }

    @Test fun `duplicate or out-of-order seq rejects the whole batch`() {
        store.createSession(newSession())
        store.commit("s1", Batch(raw = listOf(raw(1), raw(2))), 2_000)
        assertThrows(IllegalArgumentException::class.java) {
            store.commit("s1", Batch(raw = listOf(raw(3)), events = listOf(event(1)), samples = listOf(SampleRow(1, "{}"))).copy(raw = listOf(raw(3), raw(2))), 3_000)
        }
        assertThrows(IllegalArgumentException::class.java) { store.commit("s1", Batch(raw = listOf(raw(2))), 3_000) }
        assertThrows(IllegalArgumentException::class.java) { store.commit("s1", Batch(events = listOf(event(2), event(2))), 3_000) }
        val s = store.getSession("s1")!!
        assertEquals(Counts(raw = 2), s.committed)
        assertEquals(2, store.readRaw("s1").size)
        assertTrue(store.readEvents("s1").isEmpty())
        assertEquals(2_000, s.lastHeartbeatMs)
    }

    @Test fun `a storage failure inside the transaction rolls back everything`() {
        store.createSession(newSession())
        store.commit("s1", Batch(raw = listOf(raw(1))), 2_000)
        // a stray row with seq 3, written behind the store's back, makes the INSERT of raw(3) fail
        // after raw(2) and the event were already inserted in the same transaction
        SQLiteDatabase.openDatabase(ctx.getDatabasePath(DB).path, null, SQLiteDatabase.OPEN_READWRITE).use { d ->
            d.execSQL(
                "INSERT INTO raw_responses (session_id, seq, job_key, request_sent_ms, request_sent_mono, response_end_ms, response_end_mono, outcome) " +
                    "VALUES ('s1', 3, 'stray', 0, 0, 0, 0, 'ok')",
            )
        }
        val e = assertThrows(StoreException::class.java) {
            store.commit("s1", Batch(raw = listOf(raw(2), raw(3)), events = listOf(event(1))), 3_000)
        }
        assertEquals(false, e.full)
        val s = store.getSession("s1")!!
        assertEquals(Counts(raw = 1), s.committed)
        assertEquals(2_000, s.lastHeartbeatMs)
        assertEquals(listOf(1L, 3L), store.readRaw("s1").map { it.seq }) // raw(2) rolled back
        assertTrue(store.readEvents("s1").isEmpty())
    }

    @Test fun `status changes between recording and paused`() {
        store.createSession(newSession())
        assertEquals(Status.PAUSED, store.commit("s1", Batch(events = listOf(event(1, "pause"))), 2_000, status = Status.PAUSED).status)
        assertEquals(Status.RECORDING, store.commit("s1", Batch(events = listOf(event(2, "resume"))), 3_000, status = Status.RECORDING).status)
        assertThrows(IllegalArgumentException::class.java) { store.commit("s1", Batch(), 4_000, status = Status.COMPLETE) }
        assertThrows(IllegalArgumentException::class.java) { store.commit("s1", Batch(), 4_000, status = Status.INTERRUPTED) }
    }

    @Test fun `finalize writes the last batch and the final status in one transaction`() {
        store.createSession(newSession())
        store.commit("s1", Batch(raw = listOf(raw(1))), 2_000)
        val s = store.commit(
            "s1", Batch(raw = listOf(raw(2)), events = listOf(event(1, "stop"))), 3_000,
            final = Finalization(
                status = Status.INCOMPLETE, stopReason = "battery_threshold", endedAtMs = 3_100,
                incompleteReasons = listOf("link lost 12:00:01", "battery threshold"),
                lost = Counts(raw = 1), manifestJson = """{"m":1}""",
            ),
        )
        assertEquals(Status.INCOMPLETE, s.status)
        assertEquals("battery_threshold", s.stopReason)
        assertEquals(3_100L, s.endedAtMs)
        assertEquals(Counts(raw = 2, events = 1), s.committed)
        assertEquals(Counts(raw = 1), s.lost)
        assertEquals(listOf("link lost 12:00:01", "battery threshold"), s.incompleteReasons)
        assertEquals("""{"m":1}""", s.manifestJson)
    }

    @Test fun `a finished session accepts no more data and cannot be finished twice`() {
        store.createSession(newSession())
        store.commit("s1", Batch(), 2_000, final = Finalization(Status.COMPLETE, "user_stop", 2_000))
        assertThrows(IllegalStateException::class.java) { store.commit("s1", Batch(raw = listOf(raw(1))), 3_000) }
        assertThrows(IllegalStateException::class.java) {
            store.commit("s1", Batch(), 3_000, final = Finalization(Status.INCOMPLETE, "battery_critical", 3_000))
        }
        val s = store.getSession("s1")!!
        assertEquals(Status.COMPLETE, s.status)
        assertEquals(0, s.committed.raw)
        assertThrows(IllegalArgumentException::class.java) {
            store.commit("s1", Batch(), 3_000, final = Finalization(Status.INTERRUPTED, null, 3_000))
        }
    }

    @Test fun `commit to an unknown session fails`() {
        assertThrows(IllegalArgumentException::class.java) { store.commit("nope", Batch(raw = listOf(raw(1))), 1) }
        assertTrue(store.listSessions().isEmpty())
    }

    @Test fun `heartbeat never goes backwards`() {
        store.createSession(newSession())
        store.commit("s1", Batch(), 5_000)
        assertEquals(5_000, store.commit("s1", Batch(), 4_000).lastHeartbeatMs)
    }

    @Test fun `committed data survives closing and reopening the database`() {
        store.createSession(newSession())
        store.commit("s1", Batch(raw = listOf(raw(1), raw(2)), events = listOf(event(1))), 2_000)
        store.close()
        store = SqliteRecordingStore(ctx, DB)
        val s = store.getSession("s1")!!
        assertEquals(Counts(raw = 2, events = 1), s.committed)
        assertEquals(listOf(raw(1), raw(2)), store.readRaw("s1"))
    }

    @Test fun `recovery marks open sessions interrupted with heartbeat end, event and reason`() {
        store.createSession(newSession("a", 1_000))
        store.commit("a", Batch(raw = listOf(raw(1)), events = listOf(event(1))), 9_000)
        store.createSession(newSession("b", 2_000))
        store.commit("b", Batch(events = listOf(event(1, "pause"))), 5_000, status = Status.PAUSED)
        store.createSession(newSession("c", 3_000))
        store.commit("c", Batch(), 4_000, final = Finalization(Status.COMPLETE, "user_stop", 4_000))
        store.createSession(newSession("live", 4_000))

        val recovered = store.recoverOpenSessions(nowMs = 100_000, nowMonoMs = 77, live = setOf("live"))
        assertEquals(setOf("a", "b"), recovered.map { it.id }.toSet())

        val a = store.getSession("a")!!
        assertEquals(Status.INTERRUPTED, a.status)
        assertEquals("process_ended", a.stopReason)
        assertEquals(9_000L, a.endedAtMs)
        assertEquals(Counts(raw = 1, events = 2), a.committed)
        assertTrue(a.incompleteReasons.single().contains("app process ended"))
        val ev = store.readEvents("a").last()
        assertEquals(2, ev.seq)
        assertEquals("service_restart_detected", ev.type)
        assertEquals(100_000, ev.hostTimeMs)
        assertTrue(ev.detailJson.contains("\"previousStatus\":\"recording\""))

        val b = store.getSession("b")!!
        assertEquals(Status.INTERRUPTED, b.status)
        assertEquals(5_000L, b.endedAtMs)
        assertTrue(store.readEvents("b").last().detailJson.contains("\"previousStatus\":\"paused\""))

        assertEquals(Status.COMPLETE, store.getSession("c")!!.status)
        assertEquals(Status.RECORDING, store.getSession("live")!!.status)
        // interrupted sessions accept nothing more
        assertThrows(IllegalStateException::class.java) { store.commit("a", Batch(raw = listOf(raw(2))), 1) }
    }

    @Test fun `recovery is idempotent`() {
        store.createSession(newSession("a"))
        assertEquals(1, store.recoverOpenSessions(10, 1).size)
        assertTrue(store.recoverOpenSessions(20, 2).isEmpty())
        assertEquals(1, store.readEvents("a").size)
        assertEquals(1, store.getSession("a")!!.incompleteReasons.size)
    }

    @Test fun `delete removes the session and all its records`() {
        store.createSession(newSession("a"))
        store.commit("a", Batch(raw = listOf(raw(1)), samples = listOf(SampleRow(1, "{}")), events = listOf(event(1))), 2)
        store.createSession(newSession("b"))
        store.commit("b", Batch(raw = listOf(raw(1))), 2)
        store.deleteSession("a")
        assertNull(store.getSession("a"))
        assertTrue(store.readRaw("a").isEmpty() && store.readSamples("a").isEmpty() && store.readEvents("a").isEmpty())
        assertEquals(1, store.readRaw("b").size)
    }

    @Test fun `list is newest first`() {
        store.createSession(newSession("old", 1))
        store.createSession(newSession("new", 2))
        assertEquals(listOf("new", "old"), store.listSessions().map { it.id })
    }

    @Test fun `invalid inputs are rejected before writing`() {
        assertThrows(IllegalArgumentException::class.java) { store.createSession(newSession().copy(acq = "x")) }
        store.createSession(newSession())
        assertThrows(IllegalArgumentException::class.java) { store.commit("s1", Batch(raw = listOf(raw(1, "weird"))), 1) }
        assertEquals(Counts(), store.getSession("s1")!!.committed)
    }

    private companion object { const val DB = "recordings-test.db" }
}
