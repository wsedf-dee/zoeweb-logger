package io.github.wsedfdee.zoeweblogger.serial

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class SerialSessionTest {

    private class FakePort : PortIo {
        val written = mutableListOf<String>()
        var closed = false
        override fun write(bytes: ByteArray, timeoutMs: Int) { written += String(bytes, Charsets.US_ASCII) }
        override fun close() { closed = true }
    }

    @Before fun reset() = SerialStatus.reset()

    @Test
    fun allowedTextReachesThePortUnchanged() {
        val port = FakePort()
        val s = SerialSession(port, "0x0403:0x6015", 115200)
        assertEquals(SerialSession.Result.Written, s.write("ate0\r"))
        assertEquals(SerialSession.Result.Written, s.write("03223203\r"))
        assertEquals(SerialSession.Result.Written, s.write("\r"))
        assertEquals(listOf("ate0\r", "03223203\r", "\r"), port.written)
        assertEquals(3L, SerialStatus.snapshot.linesSent)
        assertTrue(SerialStatus.snapshot.open)
    }

    @Test
    fun blockedTextWritesNothingAtAll() {
        val port = FakePort()
        val s = SerialSession(port, "dev", 115200)
        for (bad in listOf("0210c0\r", "0414ffffff\r", "atbrd23\r", "atpp0con\r", "03223203\r023e00\r", "ate0", "1014223203ff\r")) {
            val r = s.write(bad)
            assertTrue(bad, r is SerialSession.Result.Rejected)
        }
        assertTrue("nothing may reach the port", port.written.isEmpty())
        assertEquals(7L, SerialStatus.snapshot.linesRejected)
        assertEquals(0L, SerialStatus.snapshot.linesSent)
    }

    @Test
    fun closedSessionRefusesWritesAndClosesThePortOnce() {
        val port = FakePort()
        val s = SerialSession(port, "dev", 9600)
        s.close("detached")
        s.close("again")
        assertTrue(port.closed)
        assertFalse(SerialStatus.snapshot.open)
        assertEquals("detached", SerialStatus.snapshot.lastClose)
        assertThrows(IllegalStateException::class.java) { s.write("ate0\r") }
        assertTrue(port.written.isEmpty())
    }

    @Test
    fun protocolParsesOnlyValidMessages() {
        assertEquals(SerialProtocol.Message.Connect(115200), SerialProtocol.parse("""{"v":1,"type":"usb.connect","baud":115200}"""))
        assertEquals(SerialProtocol.Message.Write("a-1", "ate0\r"), SerialProtocol.parse("""{"v":1,"type":"usb.write","id":"a-1","data":"ate0\r"}"""))
        assertEquals(SerialProtocol.Message.Disconnect, SerialProtocol.parse("""{"v":1,"type":"usb.disconnect"}"""))
        val bad = listOf(
            null, "nope", """{"v":2,"type":"usb.connect","baud":115200}""",
            """{"v":1,"type":"usb.connect","baud":57600}""",
            """{"v":1,"type":"usb.write","id":"x","data":""}""",
            """{"v":1,"type":"usb.write","id":"bad id!","data":"ate0\r"}""",
            """{"v":1,"type":"usb.write","id":"x","data":5}""",
            """{"v":1,"type":"usb.write","id":"x","data":"${"0".repeat(300)}"}""",
            """{"v":1,"type":"usb.openDevice"}""",
        )
        for (b in bad) assertThrows(b ?: "null", SerialProtocol.ProtocolException::class.java) { SerialProtocol.parse(b) }
    }

    @Test
    fun repliesAreVersionedJson() {
        val r = JSONObject(SerialProtocol.writeRejected("a-1", "FORBIDDEN_SERVICE", "blocked"))
        assertEquals(1, r.getInt("v"))
        assertEquals("usb.writeResult", r.getString("type"))
        assertFalse(r.getBoolean("ok"))
        assertEquals("usb.data", JSONObject(SerialProtocol.data("OK\r>")).getString("type"))
    }
}
