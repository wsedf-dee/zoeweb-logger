package io.github.wsedfdee.zoeweblogger.acq

import io.github.wsedfdee.zoeweblogger.serial.PortOwner
import io.github.wsedfdee.zoeweblogger.serial.SerialSession
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * [ElmLink] over a [PortOwner] lease: the recording's way to the port.
 *
 *  - [send] goes through `PortOwner.write` → `SerialSession.write` →
 *    `ReadOnlyFilter`: no other path. The returned time stamp is taken on the
 *    serial I/O thread right after the port write.
 *  - Incoming text is time-stamped on arrival (the port's reader thread), so
 *    `response_end` is the arrival of the chunk with the prompt, not the moment
 *    the acquisition thread woke up.
 *  - [cancel] is sticky: once called, every send and await throws
 *    [LinkCancelledException].
 *
 * Usage: create it, `owner.acquire(link)`, [attach] the lease, open the port.
 */
class PortElmLink(
    private val owner: PortOwner,
    private val clock: AcqClock,
    override val name: String = "the recording",
    /** Called (on the reader thread) when the port's reader stops with an error, even while no one awaits. */
    private val onLinkError: (Exception) -> Unit = {},
) : ElmLink, PortOwner.Holder {

    private val lock = Object()
    private val buf = StringBuilder()
    private var lastArrival: Stamp? = null
    private var readerError: Exception? = null
    private var cancelled = false
    @Volatile private var lease: PortOwner.Lease? = null

    fun attach(lease: PortOwner.Lease) {
        check(lease.holder === this) { "lease belongs to ${lease.holder.name}" }
        this.lease = lease
    }

    fun cancel() = synchronized(lock) {
        cancelled = true
        lock.notifyAll()
    }

    override fun onData(text: String) {
        val at = clock.stamp()
        synchronized(lock) {
            buf.append(text)
            lastArrival = at
            lock.notifyAll()
        }
    }

    override fun onReaderError(e: Exception) {
        synchronized(lock) {
            readerError = e
            lock.notifyAll()
        }
        onLinkError(e)
    }

    override fun send(line: String): Stamp {
        val l = lease ?: throw LinkLostException("not attached")
        synchronized(lock) {
            checkUsable()
            buf.setLength(0)
        }
        val done = CountDownLatch(1)
        var result: Result<SerialSession.Result>? = null
        var stamp: Stamp? = null
        owner.write(l, line + "\r") { r ->
            stamp = clock.stamp()            // on the serial I/O thread, right after the write
            result = r
            done.countDown()
        }
        if (!done.await(WRITE_WAIT_MS, TimeUnit.MILLISECONDS)) throw LinkLostException("the serial write did not finish in $WRITE_WAIT_MS ms")
        val r = result!!
        r.exceptionOrNull()?.let { throw LinkLostException(it.message ?: it.javaClass.simpleName, it) }
        when (val w = r.getOrThrow()) {
            is SerialSession.Result.Rejected -> throw LineRejectedException(line, w.decision.reason)
            SerialSession.Result.Written -> {}
        }
        return stamp!!
    }

    override fun await(timeoutMs: Long, test: (String) -> Boolean): Reply {
        val deadline = System.nanoTime() + timeoutMs * 1_000_000
        synchronized(lock) {
            while (true) {
                checkUsable()
                if (buf.isNotEmpty() && test(buf.toString())) return Reply(take(), true, lastArrival ?: clock.stamp())
                val left = deadline - System.nanoTime()
                if (left <= 0) return Reply(take(), false, clock.stamp())
                lock.wait(left / 1_000_000, (left % 1_000_000).toInt())
            }
        }
    }

    override fun clear() = synchronized(lock) { buf.setLength(0) }

    private fun take(): String = buf.toString().also { buf.setLength(0) }

    private fun checkUsable() {
        if (cancelled) throw LinkCancelledException()
        readerError?.let { throw LinkLostException("the adapter stopped answering: ${it.message}", it) }
    }

    companion object {
        /** Upper bound for one write to reach the port (the port's own write timeout is 1 s). */
        const val WRITE_WAIT_MS = 5000L
    }
}
