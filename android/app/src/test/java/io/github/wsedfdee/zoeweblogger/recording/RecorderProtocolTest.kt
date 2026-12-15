package io.github.wsedfdee.zoeweblogger.recording

import io.github.wsedfdee.zoeweblogger.recording.RecorderProtocol.Message
import io.github.wsedfdee.zoeweblogger.recording.store.RawRow
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** The ZoeWebRec message validation: only structured plans and control/history operations get through. */
class RecorderProtocolTest {

    private val plan = JSONObject().put("planVersion", 1).put("profileId", "driving").put("car", "ZOE").put("appVersion", "t")
        .put("jobs", org.json.JSONArray())

    private fun m(type: String, fill: JSONObject.() -> Unit = {}) =
        JSONObject().put("v", 1).put("type", type).put("id", "r1-2").apply(fill).toString()

    private fun refused(json: String?): String =
        assertThrows(RecorderProtocol.ProtocolException::class.java) { RecorderProtocol.parse(json) }.message!!

    @Test fun everyOperationParses() {
        assertEquals(Message.Status("r1-2"), RecorderProtocol.parse(m("rec.status")))
        val start = RecorderProtocol.parse(m("rec.start") {
            put("plan", plan); put("userThreshold", 15); put("baud", 115200); put("intervals", JSONObject().put("fast", 1000).put("cells", 30000))
        }) as Message.Start
        assertEquals(15, start.userThreshold)
        assertEquals(115200, start.baud)
        assertEquals(mapOf("fast" to 1000L, "cells" to 30000L), start.intervals)
        assertEquals("driving", JSONObject(start.planJson).getString("profileId"))
        val off = RecorderProtocol.parse(m("rec.start") { put("plan", plan); put("userThreshold", JSONObject.NULL); put("baud", 38400) }) as Message.Start
        assertNull(off.userThreshold)
        assertTrue(off.intervals.isEmpty())
        assertEquals(Message.Pause("r1-2"), RecorderProtocol.parse(m("rec.pause")))
        assertEquals(Message.Resume("r1-2", true), RecorderProtocol.parse(m("rec.resume") { put("confirmed", true) }))
        assertEquals(Message.Stop("r1-2"), RecorderProtocol.parse(m("rec.stop")))
        assertEquals(Message.ListSessions("r1-2"), RecorderProtocol.parse(m("rec.list")))
        val sid = "0f8fad5b-d9cb-469f-a165-70867728950e"
        assertEquals(Message.Get("r1-2", sid), RecorderProtocol.parse(m("rec.get") { put("sessionId", sid) }))
        assertEquals(Message.ReadRaw("r1-2", sid, 4000, 2000),
            RecorderProtocol.parse(m("rec.readRaw") { put("sessionId", sid); put("afterSeq", 4000); put("limit", 2000) }))
        assertEquals(Message.ReadEvents("r1-2", sid, 0, 10),
            RecorderProtocol.parse(m("rec.readEvents") { put("sessionId", sid); put("afterSeq", 0); put("limit", 10) }))
        assertEquals(Message.Delete("r1-2", sid), RecorderProtocol.parse(m("rec.delete") { put("sessionId", sid) }))
    }

    @Test fun noMessageCarriesAdapterOrEcuText() {
        // the transport's message types, or anything like them, are not part of this channel
        for (t in listOf("usb.write", "rec.write", "rec.send", "rec.raw", "rec.command", "rec.at", "rec.migrate")) {
            assertTrue(t, refused(m(t) { put("data", "atz") }).contains("unknown message type"))
        }
        // and no known message accepts an extra field to smuggle text in
        assertTrue(refused(m("rec.stop") { put("data", "04") }).contains("unknown field"))
        assertTrue(refused(m("rec.start") { put("plan", plan); put("baud", 115200); put("lines", "atsh7e4") }).contains("unknown field"))
    }

    @Test fun malformedMessagesAreRefused() {
        assertTrue(refused(null).contains("missing"))
        assertTrue(refused("x".repeat(RecorderProtocol.MAX_MESSAGE_CHARS + 1)).contains("oversized"))
        assertTrue(refused("[1]").contains("not JSON"))
        assertTrue(refused(JSONObject().put("v", 2).put("type", "rec.status").put("id", "a").toString()).contains("version"))
        assertTrue(refused(JSONObject().put("v", 1).put("type", "rec.status").put("id", "a b").toString()).contains("request id"))
        assertTrue(refused(m("rec.start") { put("plan", plan.toString()); put("baud", 115200) }).contains("plan must be an object"))
        assertTrue(refused(m("rec.start") { put("plan", plan); put("baud", 57600) }).contains("baud rate"))
        assertTrue(refused(m("rec.start") { put("plan", plan); put("baud", 115200); put("userThreshold", "15") }).contains("userThreshold"))
        assertTrue(refused(m("rec.start") { put("plan", plan); put("baud", 115200); put("intervals", JSONObject().put("fast", 10)) }).contains("out of range"))
        assertTrue(refused(m("rec.start") { put("plan", plan); put("baud", 115200); put("intervals", JSONObject().put("Fast!", 1000)) }).contains("bad interval"))
        assertTrue(refused(m("rec.resume")).contains("confirmed"))
        assertTrue(refused(m("rec.get") { put("sessionId", "../x") }).contains("sessionId"))
        assertTrue(refused(m("rec.readRaw") { put("sessionId", "a"); put("afterSeq", -1); put("limit", 5) }).contains("afterSeq"))
        assertTrue(refused(m("rec.readRaw") { put("sessionId", "a"); put("afterSeq", 0); put("limit", 2001) }).contains("limit"))
        assertTrue(refused(m("rec.readEvents") { put("sessionId", "a"); put("limit", 5) }).contains("afterSeq"))
    }

    @Test fun intervalsFromTheServiceIntentFallBackToNone() {
        assertEquals(mapOf("slow" to 30000L), RecorderProtocol.intervalsFromJson(RecorderProtocol.intervalsToJson(mapOf("slow" to 30000L))))
        assertTrue(RecorderProtocol.intervalsFromJson(null).isEmpty())
        assertTrue(RecorderProtocol.intervalsFromJson("{\"slow\":1}").isEmpty())
        assertTrue(RecorderProtocol.intervalsFromJson("nonsense").isEmpty())
    }

    @Test fun repliesAndRowsSerialise() {
        val ok = JSONObject(RecorderProtocol.ok("a", JSONObject().put("x", 1)))
        assertEquals("rec.reply", ok.getString("type"))
        assertTrue(ok.getBoolean("ok"))
        val fail = JSONObject(RecorderProtocol.fail(null, "INVALID_REQUEST", "nope"))
        assertTrue(fail.isNull("id"))
        val raw = JSONObject(RecorderProtocol.raw("s", listOf(RawRow(7, "f:654", 1, 2, 3, 4, "ok", null, "00ff"))))
        val r = raw.getJSONArray("rows").getJSONObject(0)
        assertEquals(7, r.getInt("seq"))
        assertEquals("00ff", r.getString("payloadHex"))
        assertTrue(r.isNull("errorText"))
    }
}
