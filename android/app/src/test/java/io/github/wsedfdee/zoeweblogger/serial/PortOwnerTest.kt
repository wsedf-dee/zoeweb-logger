package io.github.wsedfdee.zoeweblogger.serial

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.Executor

class PortOwnerTest {

    private class FakePort : PortIo {
        val written = mutableListOf<String>()
        var closes = 0
        override fun write(bytes: ByteArray, timeoutMs: Int) { written += String(bytes, Charsets.US_ASCII) }
        override fun close() { closes++ }
    }

    private class FakeReader : PortOwner.Reader {
        var listener: PortOwner.Reader.Listener? = null
        var stops = 0
        override fun start(listener: PortOwner.Reader.Listener) { this.listener = listener }
        override fun stop() { stops++ }
        fun push(text: String) = listener!!.onData(text.toByteArray(Charsets.ISO_8859_1))
    }

    private class FakeHolder(override val name: String) : PortOwner.Holder {
        val data = mutableListOf<String>()
        val errors = mutableListOf<Exception>()
        override fun onData(text: String) { data += text }
        override fun onReaderError(e: Exception) { errors += e }
    }

    /** Runs I/O tasks only when [drain] is called, so ordering can be tested. */
    private class QueueExecutor : Executor {
        val tasks = ArrayDeque<Runnable>()
        override fun execute(command: Runnable) { tasks.addLast(command) }
        fun drain() { while (tasks.isNotEmpty()) tasks.removeFirst().run() }
    }

    private val io = QueueExecutor()
    private val owner = PortOwner(io)

    @Before fun reset() = SerialStatus.reset()

    private fun opened(holder: FakeHolder, port: FakePort = FakePort(), reader: FakeReader = FakeReader()): PortOwner.Lease {
        val lease = owner.acquire(holder)
        var r: Result<PortOwner.OpenedPort>? = null
        owner.open(lease, { PortOwner.OpenedPort(port, reader, "0x0403:0x6015", 115200, "fake") }) { r = it }
        io.drain()
        assertTrue(r!!.isSuccess)
        return lease
    }

    private fun write(lease: PortOwner.Lease, text: String): Result<SerialSession.Result> {
        var r: Result<SerialSession.Result>? = null
        owner.write(lease, text) { r = it }
        io.drain()
        return r!!
    }

    @Test fun onlyOneHolderAtATime() {
        val web = FakeHolder("the web transport")
        val lease = owner.acquire(web)
        assertEquals("the web transport", owner.heldBy)
        val e = assertThrows(PortOwner.PortBusyException::class.java) { owner.acquire(FakeHolder("the recording")) }
        assertEquals("the web transport", e.heldBy)
        owner.release(lease, "user"); io.drain()
        assertNull(owner.heldBy)
        owner.acquire(FakeHolder("the recording"))
    }

    @Test fun writesGoThroughTheReadOnlyFilter() {
        val port = FakePort()
        val lease = opened(FakeHolder("h"), port)
        assertEquals(SerialSession.Result.Written, write(lease, "atrv\r").getOrThrow())
        val blocked = write(lease, "0210c0\r").getOrThrow()
        assertTrue(blocked is SerialSession.Result.Rejected)
        assertEquals(listOf("atrv\r"), port.written)
        assertEquals(1L, SerialStatus.snapshot.linesRejected)
    }

    @Test fun dataGoesOnlyToTheCurrentHolder() {
        val h = FakeHolder("h")
        val reader = FakeReader()
        val lease = opened(h, reader = reader)
        reader.push("12.6V\r\r>")
        assertEquals(listOf("12.6V\r\r>"), h.data)
        owner.release(lease, "user")
        reader.push("late")                          // reader not stopped yet: still dropped
        io.drain()
        assertEquals(listOf("12.6V\r\r>"), h.data)
        assertEquals(1, reader.stops)
    }

    @Test fun releaseClosesThePortOnceAndIsIdempotent() {
        val port = FakePort()
        val lease = opened(FakeHolder("h"), port)
        owner.release(lease, "user"); owner.release(lease, "again"); io.drain()
        assertEquals(1, port.closes)
        assertFalse(SerialStatus.snapshot.open)
        assertEquals("user", SerialStatus.snapshot.lastClose)
    }

    @Test fun staleLeaseCannotWriteToANewSession() {
        val oldPort = FakePort()
        val old = opened(FakeHolder("old"), oldPort)
        owner.release(old, "user"); io.drain()
        val newPort = FakePort()
        val fresh = opened(FakeHolder("new"), newPort)
        assertTrue(write(old, "atrv\r").exceptionOrNull() is PortOwner.NotConnectedException)
        assertTrue(newPort.written.isEmpty())
        assertTrue(oldPort.written.isEmpty())
        owner.release(old, "stale release")          // must not close the new session
        io.drain()
        assertEquals(0, newPort.closes)
        assertEquals(SerialSession.Result.Written, write(fresh, "atrv\r").getOrThrow())
    }

    @Test fun writeQueuedBeforeReleaseIsRefusedNotSent() {
        val port = FakePort()
        val lease = opened(FakeHolder("h"), port)
        var r: Result<SerialSession.Result>? = null
        owner.write(lease, "atrv\r") { r = it }
        owner.release(lease, "user")
        io.drain()
        assertTrue(r!!.exceptionOrNull() is PortOwner.NotConnectedException)
        assertTrue(port.written.isEmpty())
    }

    @Test fun writeBeforeOpenIsNotConnected() {
        val lease = owner.acquire(FakeHolder("h"))
        assertTrue(write(lease, "atrv\r").exceptionOrNull() is PortOwner.NotConnectedException)
    }

    @Test fun failedOpenReleasesTheLease() {
        val lease = owner.acquire(FakeHolder("h"))
        var r: Result<PortOwner.OpenedPort>? = null
        owner.open(lease, { error("cannot open the USB device") }) { r = it }
        io.drain()
        assertEquals("cannot open the USB device", r!!.exceptionOrNull()?.message)
        assertNull(owner.heldBy)
        assertFalse(SerialStatus.snapshot.open)
    }

    @Test fun releasedWhileOpeningClosesThePortAtOnce() {
        val port = FakePort()
        val lease = owner.acquire(FakeHolder("h"))
        var r: Result<PortOwner.OpenedPort>? = null
        owner.open(lease, {
            owner.release(lease, "user")             // e.g. Disconnect pressed while opening
            PortOwner.OpenedPort(port, FakeReader(), "dev", 115200, "fake")
        }) { r = it }
        io.drain()
        assertTrue(r!!.isFailure)
        assertEquals(1, port.closes)
        assertFalse(SerialStatus.snapshot.open)
    }

    @Test fun readerErrorReachesTheHolder() {
        val h = FakeHolder("h")
        val reader = FakeReader()
        opened(h, reader = reader)
        reader.listener!!.onError(java.io.IOException("USB get_status request failed"))
        assertEquals("USB get_status request failed", h.errors.single().message)
    }

    @Test fun sharedOwnerIsOnePerProcess() {
        assertSame(PortOwner.shared, PortOwner.shared)
    }
}
