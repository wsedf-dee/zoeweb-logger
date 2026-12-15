package io.github.wsedfdee.zoeweblogger.recording

import android.annotation.SuppressLint
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import io.github.wsedfdee.zoeweblogger.recording.RecorderProtocol.Message
import io.github.wsedfdee.zoeweblogger.recording.store.RawRow
import io.github.wsedfdee.zoeweblogger.recording.store.RecordingStore
import io.github.wsedfdee.zoeweblogger.web.LocalOrigin
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * The recorder channel `ZoeWebRec` (Phase C, B2 step 6): the web UI's control and
 * history access to the native recorder. Injected only into main frames of
 * [LocalOrigin.ORIGIN] (WebViewCompat.addWebMessageListener), like `ZoeWebAndroid`
 * (export) and `ZoeWebUsb` (Phase B transport).
 *
 * It accepts the validated messages of [RecorderProtocol] only: a structured job
 * plan to start, pause / resume(confirm) / stop, and reads / deletes of stored
 * recordings. It never accepts ELM327 or ECU text. While the app is visible it
 * forwards the recording's state and its raw rows (for the live view, decoded in
 * JS); with the app hidden nothing is posted and nothing is lost: every row is
 * in the store.
 */
@SuppressLint("RequiresFeature")   // attach() is only called after MainActivity checked WEB_MESSAGE_LISTENER
class RecorderChannel(
    private val host: Host,
    private val store: RecordingStore,
    private val engine: RecordingEngine,
    private val io: ExecutorService = Executors.newSingleThreadExecutor { Thread(it, "recorder-channel") },
) {
    /** What the channel needs from the Activity and the system. */
    interface Host {
        /**
         * The Activity is visible (started). A visible activity is what the FGS start rules
         * require, and it is also when live rows are worth posting. Not "resumed": the
         * notification permission result is delivered at ON_START, before ON_RESUME.
         */
        fun isVisible(): Boolean
        fun notificationsAllowed(): Boolean
        /** API 33+: ask for POST_NOTIFICATIONS if not granted; [done] runs on the main thread either way. */
        fun requestNotificationPermission(done: () -> Unit)
        fun adapterState(): AdapterState
        /** Who holds the USB port right now (e.g. the live web connection), or null. */
        fun portHolder(): String?
        fun startService(m: Message.Start)
        /** Sessions marked interrupted at this process start. */
        fun recoveredIds(): List<String>
    }

    data class AdapterState(val attached: Boolean, val permitted: Boolean)

    companion object {
        const val JS_OBJECT_NAME = "ZoeWebRec"
        private const val TAG = "RecorderChannel"
        /** Live rows are batched: at most one message per this interval. */
        private const val LIVE_BATCH_MS = 250L
        private const val LIVE_MAX_ROWS = 400
    }

    private val main = Handler(Looper.getMainLooper())
    private var reply: JavaScriptReplyProxy? = null
    private var closed = false

    // live rows, collected on the acquisition thread, posted from the main thread
    private val liveLock = Object()
    private var liveSession: String? = null
    private val liveRows = ArrayList<RawRow>()
    private var liveDropped = 0
    private var livePosted = false

    private val listener = object : RecorderListener {
        override fun onState(s: RecorderSnapshot) { main.post { post(RecorderProtocol.state(stateJson(s))) } }
        override fun onWarning(kind: String, text: String) { main.post { post(RecorderProtocol.warning(kind, text)) } }
        override fun onRefused(code: String, message: String) { main.post { post(RecorderProtocol.refused(code, message)) } }
        override fun onRaw(sessionId: String, row: RawRow) {
            var schedule = false
            synchronized(liveLock) {
                if (liveSession != sessionId) { liveSession = sessionId; liveRows.clear() }
                // the live view is a window, not the record: the store keeps every row
                if (liveRows.size >= LIVE_MAX_ROWS) { liveRows.removeAt(0); liveDropped++ }
                liveRows += row
                if (!livePosted) { livePosted = true; schedule = true }
            }
            if (schedule) main.postDelayed(::flushLive, LIVE_BATCH_MS)
        }
    }

    fun attach(webView: WebView) {
        WebViewCompat.addWebMessageListener(webView, JS_OBJECT_NAME, setOf(LocalOrigin.ORIGIN)) { _, message, sourceOrigin, isMainFrame, proxy ->
            onMessage(message, sourceOrigin, isMainFrame, proxy)
        }
        engine.listeners += listener
    }

    fun close() {
        closed = true
        engine.listeners -= listener
        io.shutdown()
        reply = null
    }

    private fun onMessage(message: WebMessageCompat, sourceOrigin: Uri, isMainFrame: Boolean, proxy: JavaScriptReplyProxy) {
        if (!isMainFrame || sourceOrigin.toString().trimEnd('/') != LocalOrigin.ORIGIN) return
        if (message.type != WebMessageCompat.TYPE_STRING) return
        reply = proxy
        val msg = try {
            RecorderProtocol.parse(message.data)
        } catch (e: RecorderProtocol.ProtocolException) {
            Log.w(TAG, "rejected message: ${e.message}")
            post(RecorderProtocol.fail(null, "INVALID_REQUEST", "invalid request: ${e.message}"))
            return
        }
        handle(msg) { post(it) }
    }

    /** Handles one validated message; [send] runs on the main thread. Internal for tests. */
    internal fun handle(msg: Message, send: (String) -> Unit) {
        when (msg) {
            is Message.Status -> send(RecorderProtocol.ok(msg.id, statusJson()))
            is Message.Start -> start(msg, send)
            is Message.Pause -> { engine.pause(); send(RecorderProtocol.ok(msg.id, null)) }
            is Message.Resume -> { engine.resume(msg.confirmed); send(RecorderProtocol.ok(msg.id, null)) }
            is Message.Stop -> { engine.stop(); send(RecorderProtocol.ok(msg.id, null)) }
            is Message.ListSessions -> read(msg.id, send) { JSONArray(store.listSessions().map { RecorderProtocol.sessionJson(it) }) }
            is Message.Get -> read(msg.id, send) { store.getSession(msg.sessionId)?.let { RecorderProtocol.sessionJson(it) } }
            is Message.ReadRaw -> read(msg.id, send) {
                JSONArray(store.readRaw(msg.sessionId, msg.afterSeq, msg.limit).map { RecorderProtocol.rawJson(it) })
            }
            is Message.ReadEvents -> read(msg.id, send) {
                JSONArray(store.readEvents(msg.sessionId, msg.afterSeq, msg.limit).map { RecorderProtocol.eventJson(it) })
            }
            is Message.Delete -> {
                if (msg.sessionId in engine.liveSessionIds) {
                    send(RecorderProtocol.fail(msg.id, "ACTIVE", "cannot delete the active recording — stop it first"))
                } else read(msg.id, send) { store.deleteSession(msg.sessionId); null }
            }
        }
    }

    private fun start(m: Message.Start, send: (String) -> Unit) {
        // FGS start rules: only from a user action while the app is in the foreground
        if (!host.isVisible()) return send(RecorderProtocol.fail(m.id, "NOT_FOREGROUND", "a recording can only be started from the visible app"))
        val st = engine.snapshot.state
        if (st != "IDLE" && st != "FINAL") return send(RecorderProtocol.fail(m.id, "NOT_IDLE", "a recording is already active"))
        host.portHolder()?.let {
            return send(RecorderProtocol.fail(m.id, "PORT_BUSY", "the USB adapter is in use by $it — disconnect first"))
        }
        val a = host.adapterState()
        if (!a.attached) return send(RecorderProtocol.fail(m.id, "NO_ADAPTER", "no USB adapter attached"))
        if (!a.permitted) return send(RecorderProtocol.fail(m.id, "NO_USB_PERMISSION", "USB permission for the adapter is missing — connect once to grant it"))
        // ask for the notification permission once per Start where it is missing; a denial
        // does not block the recording (owner decision 4): the UI keeps a warning instead
        host.requestNotificationPermission {
            if (!host.isVisible()) return@requestNotificationPermission send(
                RecorderProtocol.fail(m.id, "NOT_FOREGROUND", "the app left the foreground before the recording started"))
            try {
                host.startService(m)
                send(RecorderProtocol.ok(m.id, JSONObject().put("notificationsAllowed", host.notificationsAllowed())))
            } catch (e: Exception) {
                // e.g. ForegroundServiceStartNotAllowedException
                send(RecorderProtocol.fail(m.id, "START_FAILED", e.message ?: e.javaClass.simpleName))
            }
        }
    }

    private fun read(id: String, send: (String) -> Unit, block: () -> Any?) {
        val task = Runnable {
            val out = try {
                RecorderProtocol.ok(id, block())
            } catch (e: Exception) {
                RecorderProtocol.fail(id, "STORE_ERROR", e.message ?: e.javaClass.simpleName)
            }
            main.post { send(out) }
        }
        try { io.execute(task) } catch (e: Exception) { send(RecorderProtocol.fail(id, "CLOSED", "the recorder channel is closed")) }
    }

    private fun stateJson(s: RecorderSnapshot): JSONObject {
        val a = host.adapterState()
        return RecorderProtocol.snapshotJson(s)
            .put("adapterAttached", a.attached)
            .put("adapterPermitted", a.permitted)
            .put("notificationsAllowed", host.notificationsAllowed())
    }

    private fun statusJson(): JSONObject = stateJson(engine.snapshot)
        .put("portHolder", host.portHolder() ?: JSONObject.NULL)
        .put("recovered", JSONArray(host.recoveredIds()))

    private fun flushLive() {
        val rows: List<RawRow>
        val session: String?
        val dropped: Int
        synchronized(liveLock) {
            rows = ArrayList(liveRows); liveRows.clear()
            session = liveSession
            dropped = liveDropped; liveDropped = 0
            livePosted = false
        }
        if (closed || session == null || rows.isEmpty() || !host.isVisible()) return
        if (dropped > 0) Log.i(TAG, "live view skipped $dropped rows (all stored)")
        post(RecorderProtocol.raw(session, rows))
    }

    private fun post(json: String) {
        if (closed) return
        runCatching { reply?.postMessage(json) }
    }
}
