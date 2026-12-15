package io.github.wsedfdee.zoeweblogger.recording

import android.app.Application
import android.content.Context
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import io.github.wsedfdee.zoeweblogger.acq.FakeClock
import io.github.wsedfdee.zoeweblogger.recording.RecorderProtocol.Message
import io.github.wsedfdee.zoeweblogger.recording.store.Acq
import io.github.wsedfdee.zoeweblogger.recording.store.Batch
import io.github.wsedfdee.zoeweblogger.recording.store.EventRow
import io.github.wsedfdee.zoeweblogger.recording.store.NewSession
import io.github.wsedfdee.zoeweblogger.recording.store.RawRow
import io.github.wsedfdee.zoeweblogger.recording.store.SqliteRecordingStore
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.util.concurrent.AbstractExecutorService
import java.util.concurrent.TimeUnit

/** The channel's message handling against the real store (Robolectric); the WebView glue itself is not covered. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
class RecorderChannelTest {

    private class Direct : AbstractExecutorService() {
        private var down = false
        override fun execute(command: Runnable) = command.run()
        override fun shutdown() { down = true }
        override fun shutdownNow(): MutableList<Runnable> { down = true; return mutableListOf() }
        override fun isShutdown() = down
        override fun isTerminated() = down
        override fun awaitTermination(timeout: Long, unit: TimeUnit) = true
    }

    private class Host : RecorderChannel.Host {
        var foreground = true
        var notifications = true
        var attached = true
        var permitted = true
        var holder: String? = null
        var asked = 0
        var hiddenByPrompt = false
        val started = mutableListOf<Message.Start>()
        override fun isVisible() = foreground
        override fun notificationsAllowed() = notifications
        override fun requestNotificationPermission(done: () -> Unit) { asked++; if (hiddenByPrompt) foreground = false; done() }
        override fun adapterState() = RecorderChannel.AdapterState(attached, permitted)
        override fun portHolder() = holder
        override fun startService(m: Message.Start) { started += m }
        override fun recoveredIds() = listOf("old-1")
    }

    private class Loop : EngineLoop {
        override fun post(r: () -> Unit) {}
        override fun postDelayed(delayMs: Long, r: () -> Unit) {}
    }

    private lateinit var ctx: Context
    private lateinit var store: SqliteRecordingStore
    private val host = Host()
    private lateinit var channel: RecorderChannel
    private val out = mutableListOf<JSONObject>()

    @Before fun setUp() {
        ctx = ApplicationProvider.getApplicationContext()
        ctx.deleteDatabase(DB)
        store = SqliteRecordingStore(ctx, DB)
        val engine = RecordingEngine(store, Loop(), FakeClock(), "0.3.0-test")
        channel = RecorderChannel(host, store, engine, Direct())
    }

    @After fun tearDown() { store.close(); ctx.deleteDatabase(DB) }

    private fun send(m: Message): JSONObject {
        out.clear()
        channel.handle(m) { out += JSONObject(it) }
        shadowOf(Looper.getMainLooper()).idle()
        return out.single()
    }

    private fun start() = Message.Start("s1", "{}", 15, 115200, emptyMap())

    @Test fun appHiddenDuringTheNotificationPromptStartsNothing() {
        host.hiddenByPrompt = true
        val r = send(start())
        assertEquals("NOT_FOREGROUND", r.getString("code"))
        assertTrue(host.started.isEmpty())
    }

    @Test fun startOnlyFromTheForegroundWithAFreeAttachedPermittedAdapter() {
        host.foreground = false
        assertEquals("NOT_FOREGROUND", send(start()).getString("code"))
        host.foreground = true
        host.holder = "the web transport"
        assertEquals("PORT_BUSY", send(start()).getString("code"))
        host.holder = null
        host.attached = false
        assertEquals("NO_ADAPTER", send(start()).getString("code"))
        host.attached = true
        host.permitted = false
        assertEquals("NO_USB_PERMISSION", send(start()).getString("code"))
        assertTrue("nothing started", host.started.isEmpty())
        host.permitted = true
        val ok = send(start())
        assertTrue(ok.getBoolean("ok"))
        assertEquals(1, host.started.size)
        assertEquals(1, host.asked)
    }

    @Test fun deniedNotificationsStillStartAndAreReported() {
        host.notifications = false
        val r = send(start())
        assertTrue(r.getBoolean("ok"))
        assertFalse(r.getJSONObject("result").getBoolean("notificationsAllowed"))
        assertEquals(1, host.started.size)
    }

    @Test fun statusCarriesTheSnapshotAdapterAndRecovery() {
        val r = send(Message.Status("q")).getJSONObject("result")
        assertEquals("IDLE", r.getString("state"))
        assertTrue(r.getBoolean("adapterAttached"))
        assertEquals("old-1", r.getJSONArray("recovered").getString(0))
    }

    @Test fun historyReadsAndDeletesTheStore() {
        store.createSession(NewSession("a-1", Acq.NATIVE, "vehicle", "driving", "ZOE", "t", 1000, "{\"startedAtMono\":5}"))
        store.commit("a-1", Batch(
            raw = listOf(RawRow(1, "f:654", 1, 2, 3, 4, "ok", null, "00"), RawRow(2, "f:654", 5, 6, 7, 8, "discarded")),
            events = listOf(EventRow(1, 1000, 5, "started", "{\"x\":1}")),
        ), heartbeatMs = 1100)
        val list = send(Message.ListSessions("l")).getJSONArray("result")
        assertEquals("a-1", list.getJSONObject(0).getString("id"))
        assertEquals(2, list.getJSONObject(0).getJSONObject("committed").getInt("raw"))
        assertEquals(5, list.getJSONObject(0).getJSONObject("meta").getInt("startedAtMono"))
        val raw = send(Message.ReadRaw("r", "a-1", 1, 10)).getJSONArray("result")
        assertEquals(1, raw.length())
        assertEquals("discarded", raw.getJSONObject(0).getString("outcome"))
        val ev = send(Message.ReadEvents("e", "a-1", 0, 10)).getJSONArray("result") as JSONArray
        assertEquals(1, ev.getJSONObject(0).getJSONObject("detail").getInt("x"))
        assertTrue(send(Message.Get("g", "nope")).isNull("result"))
        assertTrue(send(Message.Delete("d", "a-1")).getBoolean("ok"))
        assertEquals(0, send(Message.ListSessions("l")).getJSONArray("result").length())
    }

    private companion object { const val DB = "channel-test.db" }
}
