package io.github.wsedfdee.zoeweblogger.serial

/** The only operations the session needs from a serial port (a real USB port or a test double). */
interface PortIo {
    fun write(bytes: ByteArray, timeoutMs: Int)
    fun close()
}

/**
 * One open serial port. [write] is the only path to the port and always runs
 * [ReadOnlyFilter] first: a rejected text writes nothing at all. Counters are
 * published to [SerialStatus] for the USB Diagnostics view.
 */
class SerialSession(private val port: PortIo, val device: String, val baud: Int) {

    sealed class Result {
        object Written : Result()
        data class Rejected(val decision: ReadOnlyFilter.Decision) : Result()
    }

    @Volatile var closed = false
        private set

    init { SerialStatus.opened(device, baud) }

    /** Called on the single serial I/O thread. Throws IOException from the port. */
    fun write(text: String): Result {
        check(!closed) { "serial port is closed" }
        val (lines, rejection) = ReadOnlyFilter.checkText(text)
        if (rejection != null) {
            SerialStatus.rejected(rejection)
            return Result.Rejected(rejection)
        }
        // ASCII only: the filter has already refused anything else
        port.write(text.toByteArray(Charsets.US_ASCII), WRITE_TIMEOUT_MS)
        SerialStatus.sent(lines.size)
        return Result.Written
    }

    fun close(reason: String) {
        if (closed) return
        closed = true
        runCatching { port.close() }
        SerialStatus.closed(reason)
    }

    companion object { const val WRITE_TIMEOUT_MS = 1000 }
}

/** Process-wide serial state shown in USB Diagnostics and in the redacted report. */
object SerialStatus {
    data class Snapshot(
        val open: Boolean = false,
        val device: String? = null,
        val baud: Int? = null,
        val linesSent: Long = 0,
        val linesRejected: Long = 0,
        val lastRejection: String? = null,
        val lastClose: String? = null,
    )

    @Volatile var snapshot = Snapshot()
        private set

    @Synchronized fun opened(device: String, baud: Int) {
        snapshot = snapshot.copy(open = true, device = device, baud = baud, lastClose = null)
    }
    @Synchronized fun sent(lines: Int) { snapshot = snapshot.copy(linesSent = snapshot.linesSent + lines) }
    @Synchronized fun rejected(d: ReadOnlyFilter.Decision) {
        snapshot = snapshot.copy(linesRejected = snapshot.linesRejected + 1, lastRejection = "${d.code}: ${d.reason}")
    }
    @Synchronized fun closed(reason: String) { snapshot = snapshot.copy(open = false, lastClose = reason) }

    /** Tests only. */
    @Synchronized fun reset() { snapshot = Snapshot() }
}
