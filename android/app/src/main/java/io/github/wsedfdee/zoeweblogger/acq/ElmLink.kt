package io.github.wsedfdee.zoeweblogger.acq

import android.os.SystemClock

/** A time stamp: wall clock (for the record) and monotonic time (for intervals; counts through deep sleep). */
data class Stamp(val wallMs: Long, val monoNanos: Long) {
    val monoMs: Long get() = monoNanos / 1_000_000
}

/** Time source of the native acquisition; a fake in JVM tests. */
interface AcqClock {
    fun stamp(): Stamp
    fun monoMs(): Long = stamp().monoMs
    fun sleepMs(ms: Long)
}

object SystemAcqClock : AcqClock {
    override fun stamp() = Stamp(System.currentTimeMillis(), SystemClock.elapsedRealtimeNanos())
    override fun monoMs() = SystemClock.elapsedRealtimeNanos() / 1_000_000
    override fun sleepMs(ms: Long) = Thread.sleep(ms)
}

/** What the adapter sent back while a command was waited for. */
data class Reply(val text: String, val matched: Boolean, val at: Stamp)

/**
 * The text link to the ELM327 adapter as [ElmDriver] sees it. On a device it is
 * [PortElmLink]: every line goes through `PortOwner.write` → `SerialSession.write`
 * → `ReadOnlyFilter`, so this interface adds no other way to the port.
 */
interface ElmLink {
    /**
     * Discard the text received so far, then write [line] + CR. Returns the time
     * stamp taken right after the port write, on the serial I/O thread.
     */
    fun send(line: String): Stamp

    /**
     * Wait until the text received since the last [send] or the last [await]
     * satisfies [test], or until [timeoutMs] passes. Returns that text and takes
     * it out of the buffer. [Reply.at] is the arrival time of the chunk that
     * completed the match, or the time of the timeout.
     */
    fun await(timeoutMs: Long, test: (String) -> Boolean): Reply

    /** Discard the text received so far. */
    fun clear()
}

sealed class LinkException(message: String, cause: Throwable? = null) : Exception(message, cause)

/** The port is gone: I/O error, detach, or not connected. */
class LinkLostException(message: String, cause: Throwable? = null) : LinkException(message, cause)

/** The acquisition was stopped with "abandon in flight"; the current exchange is discarded. */
class LinkCancelledException : LinkException("cancelled by stop")

/**
 * The read-only filter refused a line the native code generated. The job plan
 * validation makes this impossible for valid plans; if it happens anyway it is a
 * bug and the recording stops.
 */
class LineRejectedException(val line: String, reason: String) : LinkException("read-only filter refused \"$line\": $reason")
