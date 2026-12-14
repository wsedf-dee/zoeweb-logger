package io.github.wsedfdee.zoeweblogger.export

import io.github.wsedfdee.zoeweblogger.export.ExportProtocol.Message
import io.github.wsedfdee.zoeweblogger.export.ExportProtocol.ProtocolException
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class ExportProtocolTest {
    private fun msg(vararg kv: Pair<String, Any?>): String {
        val o = JSONObject().put("v", 1).put("id", "abc-1")
        for ((k, v) in kv) o.put(k, v ?: JSONObject.NULL)
        return o.toString()
    }

    @Test fun parsesBegin() {
        val m = ExportProtocol.parse(msg("type" to "export.begin", "fileName" to "zoe-2026-12-10.csv", "mime" to "text/csv"))
        assertEquals(Message.Begin("abc-1", "zoe-2026-12-10.csv", "text/csv"), m)
    }

    @Test fun onlyCsvAndJsonlAreAllowed() {
        for (mime in listOf("text/html", "application/javascript", "application/octet-stream", "", "image/svg+xml")) {
            assertThrows(ProtocolException::class.java) {
                ExportProtocol.parse(msg("type" to "export.begin", "fileName" to "x", "mime" to mime))
            }
        }
        assertEquals("x.jsonl", (ExportProtocol.parse(msg("type" to "export.begin", "fileName" to "x", "mime" to "application/x-ndjson")) as Message.Begin).fileName)
    }

    @Test fun rejectsUnknownTypesVersionsAndIds() {
        val bad = listOf(
            msg("type" to "usb.open"), msg("type" to "serial.write", "data" to "ATZ\r"), msg("type" to "elm.send"),
            JSONObject().put("v", 2).put("id", "a").put("type", "export.abort").toString(),
            JSONObject().put("v", 1).put("id", "../x").put("type", "export.abort").toString(),
            JSONObject().put("v", 1).put("type", "export.abort").toString(),
            "not json", "", "[]",
        )
        for (b in bad) assertThrows("for $b", ProtocolException::class.java) { ExportProtocol.parse(b) }
        assertThrows(ProtocolException::class.java) { ExportProtocol.parse(null) }
    }

    @Test fun chunkLimitsAndTypes() {
        val ok = ExportProtocol.parse(msg("type" to "export.chunk", "seq" to 0, "data" to "a,b\n")) as Message.Chunk
        assertEquals("a,b\n", ok.data)
        assertThrows(ProtocolException::class.java) {
            ExportProtocol.parse(msg("type" to "export.chunk", "seq" to 0, "data" to "x".repeat(ExportProtocol.MAX_CHUNK_CHARS + 1)))
        }
        assertThrows(ProtocolException::class.java) { ExportProtocol.parse(msg("type" to "export.chunk", "seq" to -1, "data" to "x")) }
        assertThrows(ProtocolException::class.java) { ExportProtocol.parse(msg("type" to "export.chunk", "seq" to 0, "data" to 42)) }
        assertThrows(ProtocolException::class.java) { ExportProtocol.parse(msg("type" to "export.chunk", "seq" to 0)) }
    }

    @Test fun sanitizesFileNames() {
        assertEquals("passwd.csv", ExportProtocol.sanitizeFileName("../../etc/passwd", "text/csv"))
        assertEquals("evil.csv", ExportProtocol.sanitizeFileName("C:\\x\\evil.csv", "text/csv"))
        assertEquals("zoeweb-export.csv", ExportProtocol.sanitizeFileName("", "text/csv"))
        assertEquals("zoeweb-export.csv", ExportProtocol.sanitizeFileName("...", "text/csv"))
        assertEquals("a_b_c.jsonl", ExportProtocol.sanitizeFileName("a\u0000b\nc", "application/jsonl"))
        assertEquals("log.html.csv", ExportProtocol.sanitizeFileName("log.html", "text/csv"))
        assertEquals("zoe.csv", ExportProtocol.sanitizeFileName("zoe.CSV", "text/csv"))
        val long = ExportProtocol.sanitizeFileName("x".repeat(500), "text/csv")
        assertTrue(long.length <= ExportProtocol.MAX_FILE_NAME && long.endsWith(".csv"))
    }

    @Test fun transferEnforcesOrderSizeAndCount() {
        val t = ExportTransfer("abc-1", "a.csv", "text/csv")
        assertEquals(3, t.accept(Message.Chunk("abc-1", 0, "é,\n".substring(0, 2))).size) // é is 2 bytes
        assertThrows(ProtocolException::class.java) { t.accept(Message.Chunk("abc-1", 0, "dup")) }
        assertThrows(ProtocolException::class.java) { t.accept(Message.Chunk("other", 1, "x")) }
        t.accept(Message.Chunk("abc-1", 1, "x"))
        assertEquals(4L, t.bytes)
        assertThrows(ProtocolException::class.java) { t.finish(Message.End("abc-1", 1)) }
        t.finish(Message.End("abc-1", 2))
    }

    @Test fun repliesAreWellFormed() {
        val o = JSONObject(ExportProtocol.ack("abc-1", 7))
        assertEquals(1, o.getInt("v")); assertEquals("abc-1", o.getString("id"))
        assertEquals("export.ack", o.getString("type")); assertEquals(7, o.getInt("seq"))
        assertEquals("export.done", JSONObject(ExportProtocol.done("abc-1", 12)).getString("type"))
        assertEquals("disk full", JSONObject(ExportProtocol.error("abc-1", "disk full")).getString("message"))
    }
}
