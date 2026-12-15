package io.github.wsedfdee.zoeweblogger.acq

import io.github.wsedfdee.zoeweblogger.serial.PortIo
import io.github.wsedfdee.zoeweblogger.serial.PortOwner
import io.github.wsedfdee.zoeweblogger.serial.SerialStatus
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.IOException
import java.util.concurrent.Executors

/** PortElmLink over a real PortOwner (own single I/O thread) with a fake port: no device. */
class PortElmLinkTest {

    private class FakePort : PortIo {
        val written = mutableListOf<String>()
        var failWrites = false
        override fun write(bytes: ByteArray, timeoutMs: Int) {
            if (failWrites) throw IOException("fake I/O error")
            synchronized(written) { written += String(bytes, Charsets.US_ASCII) }
        }
        override fun close() {}
    }

    private class FakeReader : PortOwner.Reader {
        var listener: PortOwner.Reader.Listener? = null
        override fun start(listener: PortOwner.Reader.Listener) { this.listener = listener }
        override fun stop() {}
        fun push(text: String) = listener!!.onData(text.toByteArray(Charsets.ISO_8859_1))
    }

    /** Wall time from the real clock, monotonic from System.nanoTime (no android.os on the JVM). */
    private val clock = object : AcqClock {
        override fun stamp() = Stamp(System.currentTimeMillis(), System.nanoTime())
        override fun sleepMs(ms: Long) = Thread.sleep(ms)
    }

    private val owner = PortOwner(Executors.newSingleThreadExecutor { r -> Thread(r, "test-serial-io").apply { isDaemon = true } })
    private val port = FakePort()
    private val reader = FakeReader()
    private lateinit var link: PortElmLink
    private lateinit var lease: PortOwner.Lease

    @Before fun open() {
        SerialStatus.reset()
        link = PortElmLink(owner, clock)
        lease = owner.acquire(link)
        link.attach(lease)
        val done = java.util.concurrent.CountDownLatch(1)
        owner.open(lease, { PortOwner.OpenedPort(port, reader, "fake", 115200, "fake") }) { assertTrue(it.isSuccess); done.countDown() }
        assertTrue(done.await(2, java.util.concurrent.TimeUnit.SECONDS))
    }

    @Test fun sendWritesThroughTheFilterAndStampsOnTheIoThread() {
        val before = System.nanoTime()
        val s = link.send("atrv")
        assertEquals(listOf("atrv\r"), port.written)
        assertTrue(s.monoNanos >= before)
        assertEquals(1L, SerialStatus.snapshot.linesSent)
    }

    @Test fun aRefusedLineWritesNothing() {
        val e = assertThrows(LineRejectedException::class.java) { link.send("0210c0") }
        assertEquals("0210c0", e.line)
        assertTrue(port.written.isEmpty())
        assertEquals(1L, SerialStatus.snapshot.linesRejected)
        assertThrows(LineRejectedException::class.java) { link.send("atpp0csv") }
        assertTrue(port.written.isEmpty())
    }

    @Test fun awaitReturnsOnMatchWithTheArrivalTime() {
        link.send("022101")
        val t = Thread { Thread.sleep(30); reader.push("026101\r"); Thread.sleep(30); reader.push("\r>") }
        t.start()
        val r = link.await(2000) { it.contains('>') }
        t.join()
        assertTrue(r.matched)
        assertEquals("026101\r\r>", r.text)
        // the next await starts empty
        assertFalse(link.await(20) { it.contains('>') }.matched)
    }

    @Test fun awaitTimesOutWithWhatArrived() {
        link.send("022101")
        reader.push("1006")
        val t0 = System.nanoTime()
        val r = link.await(80) { it.contains('>') }
        assertFalse(r.matched)
        assertEquals("1006", r.text)
        assertTrue(System.nanoTime() - t0 >= 75_000_000)
    }

    @Test fun sendDiscardsOldInput() {
        reader.push("late answer\r>")
        link.send("atrv")
        assertFalse(link.await(20) { it.contains('>') }.matched)
    }

    @Test fun cancelIsStickyAndWakesAWaiter() {
        link.send("022101")
        val t = Thread { Thread.sleep(50); link.cancel() }
        t.start()
        assertThrows(LinkCancelledException::class.java) { link.await(5000) { it.contains('>') } }
        t.join()
        assertThrows(LinkCancelledException::class.java) { link.send("atrv") }
        assertEquals(1, port.written.size)
    }

    @Test fun readerErrorAndWriteErrorAreLinkLoss() {
        port.failWrites = true
        assertThrows(LinkLostException::class.java) { link.send("atrv") }
        port.failWrites = false
        reader.listener!!.onError(IOException("detached"))
        assertThrows(LinkLostException::class.java) { link.await(1000) { true } }
    }

    @Test fun aReleasedLeaseCannotWrite() {
        owner.release(lease, "test")
        assertThrows(LinkLostException::class.java) { link.send("atrv") }
        assertTrue(port.written.isEmpty())
    }
}
