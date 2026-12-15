package io.github.wsedfdee.zoeweblogger.recording

import android.content.Context
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import io.github.wsedfdee.zoeweblogger.BuildConfig
import io.github.wsedfdee.zoeweblogger.acq.SystemAcqClock
import io.github.wsedfdee.zoeweblogger.recording.store.SessionRow
import io.github.wsedfdee.zoeweblogger.recording.store.SqliteRecordingStore

/**
 * Process-wide recording objects: the one store and the one engine. The engine
 * outlives the service, so the UI can read the final state after it stopped.
 */
object RecordingRuntime {
    private const val TAG = "RecordingRuntime"

    @Volatile private var ready = false
    lateinit var store: SqliteRecordingStore
        private set
    lateinit var engine: RecordingEngine
        private set
    /** Sessions recovery marked interrupted at this process start. */
    @Volatile var recovered: List<SessionRow> = emptyList()
        private set

    /**
     * Called from Application.onCreate, before any UI: a fresh process has no live
     * recording, so every session still `recording`/`paused` was cut off by a process
     * death and is marked interrupted (design §4.6).
     */
    @Synchronized fun init(context: Context) {
        if (ready) return
        val app = context.applicationContext
        store = SqliteRecordingStore(app)
        engine = RecordingEngine(store, HandlerLoop("recording-engine"), SystemAcqClock, BuildConfig.VERSION_NAME)
        ready = true
        recovered = try {
            val s = SystemAcqClock.stamp()
            store.recoverOpenSessions(s.wallMs, s.monoMs, live = engine.liveSessionIds)
        } catch (e: Exception) {
            Log.e(TAG, "recovery failed", e)   // the rows stay open; the next start tries again
            emptyList()
        }
        if (recovered.isNotEmpty()) Log.i(TAG, "recovered ${recovered.size} interrupted recording(s)")
    }

    private class HandlerLoop(name: String) : EngineLoop {
        private val handler = Handler(HandlerThread(name).apply { start() }.looper)
        override fun post(r: () -> Unit) { handler.post(r) }
        override fun postDelayed(delayMs: Long, r: () -> Unit) { handler.postDelayed(r, delayMs) }
    }
}
