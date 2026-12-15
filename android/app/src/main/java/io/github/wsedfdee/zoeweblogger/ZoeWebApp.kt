package io.github.wsedfdee.zoeweblogger

import android.app.Application
import io.github.wsedfdee.zoeweblogger.recording.RecordingRuntime

/** Runs the recording recovery once per process start, before any UI (Phase C, design §4.6). */
class ZoeWebApp : Application() {
    override fun onCreate() {
        super.onCreate()
        RecordingRuntime.init(this)
    }
}
