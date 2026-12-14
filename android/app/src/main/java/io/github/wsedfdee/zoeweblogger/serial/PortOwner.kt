package io.github.wsedfdee.zoeweblogger.serial

import java.util.concurrent.Executor
import java.util.concurrent.Executors

/**
 * The one owner of the USB serial port in the app process (Phase C,
 * docs/ANDROID_PHASE_C_DESIGN.md §3.3).
 *
 *  - At most one holder at a time: the interactive web transport ([SerialBridge])
 *    or, from a later step, the recording service. A second holder is refused.
 *  - One I/O thread for open, write and close: one port, one writer.
 *  - [SerialSession.write] (hence [ReadOnlyFilter]) stays the only write path.
 *  - Every operation names its [Lease]; a released (stale) lease can neither
 *    write nor receive data, so an old holder can never reach a newer session.
 *  - The owner lives as long as the process, not as long as an Activity: a holder
 *    releases only its own lease.
 *
 * Callbacks run on the I/O thread (open/write results) or on the port's reader
 * thread (data, reader errors); holders post them to their own thread.
 */
class PortOwner(private val io: Executor) {

    /** What a holder receives from the port. */
    interface Holder {
        val name: String
        fun onData(text: String)
        /** The reader stopped with an error (often a detach); the port is still held. */
        fun onReaderError(e: Exception)
    }

    /** The reader side of an opened port (SerialInputOutputManager on a device, a fake in tests). */
    interface Reader {
        fun start(listener: Listener)
        fun stop()
        interface Listener {
            fun onData(bytes: ByteArray)
            fun onError(e: Exception)
        }
    }

    class OpenedPort(val io: PortIo, val reader: Reader, val device: String, val baud: Int, val label: String)

    class Lease internal constructor(val holder: Holder, internal val id: Long) {
        @Volatile internal var released = false
        override fun toString() = "Lease(${holder.name}#$id${if (released) ", released" else ""})"
    }

    class PortBusyException(val heldBy: String) : IllegalStateException("the USB adapter is in use by $heldBy")

    /** The lease has no open port (not opened yet, released, or opening failed). Not an I/O error. */
    class NotConnectedException : IllegalStateException("the USB adapter is not connected")

    private var current: Lease? = null
    private var nextId = 1L
    // touched only on the I/O thread
    private var session: SerialSession? = null
    private var reader: Reader? = null
    private var sessionLease: Lease? = null

    /** The current holder's name, or null. */
    @get:Synchronized val heldBy: String? get() = current?.holder?.name

    /** Take the port for [holder]. Throws [PortBusyException] if someone else holds it. */
    @Synchronized fun acquire(holder: Holder): Lease {
        current?.let { throw PortBusyException(it.holder.name) }
        return Lease(holder, nextId++).also { current = it }
    }

    @Synchronized private fun isCurrent(lease: Lease) = !lease.released && current === lease

    /**
     * Open the port for [lease] on the I/O thread. [opener] runs there and returns
     * the opened port or throws. On failure the lease is released.
     */
    fun open(lease: Lease, opener: () -> OpenedPort, done: (Result<OpenedPort>) -> Unit) {
        io.execute {
            val r = runCatching {
                check(isCurrent(lease)) { "lease is no longer valid" }
                check(session == null) { "the port is already open" }
                val p = opener()
                if (!isCurrent(lease)) {           // released while opening: close again at once
                    runCatching { p.io.close() }
                    error("released while opening")
                }
                session = SerialSession(p.io, p.device, p.baud)
                sessionLease = lease
                reader = p.reader
                p.reader.start(object : Reader.Listener {
                    override fun onData(bytes: ByteArray) {
                        if (isCurrent(lease)) lease.holder.onData(String(bytes, Charsets.ISO_8859_1))
                    }
                    override fun onError(e: Exception) {
                        if (isCurrent(lease)) lease.holder.onReaderError(e)
                    }
                })
                p
            }
            if (r.isFailure) release(lease, "open failed")
            done(r)
        }
    }

    /** Write ELM327 text through the read-only filter, on the I/O thread. */
    fun write(lease: Lease, text: String, done: (Result<SerialSession.Result>) -> Unit) {
        io.execute {
            done(runCatching {
                val s = session
                if (!isCurrent(lease) || s == null || sessionLease !== lease || s.closed) throw NotConnectedException()
                s.write(text)
            })
        }
    }

    /** Release [lease] and close its port. Idempotent; a stale lease changes nothing. */
    fun release(lease: Lease, reason: String) {
        synchronized(this) {
            if (lease.released) return
            lease.released = true
            if (current === lease) current = null
        }
        io.execute {
            if (sessionLease !== lease) return@execute
            reader?.let { runCatching { it.stop() } }
            reader = null
            session?.close(reason)
            session = null
            sessionLease = null
        }
    }

    companion object {
        /** The process-wide owner. Its I/O thread lives as long as the process. */
        val shared: PortOwner by lazy {
            PortOwner(Executors.newSingleThreadExecutor { r -> Thread(r, "serial-io").apply { isDaemon = true } })
        }
    }
}
