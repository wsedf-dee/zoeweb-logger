package io.github.wsedfdee.zoeweblogger.acq

import io.github.wsedfdee.zoeweblogger.recording.store.Outcome
import io.github.wsedfdee.zoeweblogger.serial.ReadOnlyFilter
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** The shared transcripts (test/fixtures/elm-transcripts.json, also run against elm327.js) plus native-only cases. */
class ElmTranscriptTest {

    private fun steps(arr: org.json.JSONArray) = List(arr.length()) { k ->
        val s = arr.getJSONObject(k)
        val rx = s.getJSONArray("rx")
        s.getString("tx") to List(rx.length()) { rx.getString(it) }
    }

    @Test fun sharedTranscripts() {
        val cases = fixture("elm-transcripts.json").getJSONArray("cases")
        assertTrue(cases.length() >= 10)
        for (c in 0 until cases.length()) {
            val case = cases.getJSONObject(c)
            val name = case.getString("name")
            val clock = FakeClock()
            val link = ScriptLink(steps(case.getJSONArray("steps")), clock)
            val drv = ElmDriver(link, clock)
            if (case.optBoolean("initialized", true)) forceInitialized(drv)
            val ops = case.getJSONArray("ops")
            for (o in 0 until ops.length()) {
                val op = ops.getJSONObject(o)
                val expect = op.getJSONObject("expect")
                when (op.getString("op")) {
                    "init" -> { drv.init(); assertTrue(name, drv.initialized) }
                    "free" -> check(name, expect, drv.requestFreeFrame(op.getString("id"), op.getLong("timeoutMs")))
                    "isotp" -> check(
                        name, expect,
                        drv.requestIsoTp(IsoTpTarget(op.getString("from"), op.getString("to"), op.getBoolean("ext")), op.getString("req"), op.getLong("timeoutMs")),
                    )
                }
            }
            assertTrue("$name: all scripted lines written", link.allConsumed)
            // every line the native driver wrote would pass the read-only filter
            for (l in link.written) assertTrue("$name: \"$l\"", ReadOnlyFilter.check(l).allowed)
        }
    }

    private fun check(name: String, expect: org.json.JSONObject, ex: Exchange) {
        assertEquals(name, expect.getString("outcome"), ex.outcome)
        if (expect.has("payload")) assertEquals(name, expect.getString("payload"), ex.payloadHex)
        if (expect.has("nrc")) assertEquals(name, expect.getString("nrc"), ex.nrc)
        if (ex.outcome != Outcome.OK) assertTrue(name, !ex.errorText.isNullOrEmpty())
    }

    /** Run a scripted init on a throw-away link, so the driver under test starts "initialized" without its own init lines. */
    private fun forceInitialized(drv: ElmDriver) {
        val f = ElmDriver::class.java.getDeclaredField("initialized")
        f.isAccessible = true
        f.setBoolean(drv, true)
    }

    private fun lbcSetup() = listOf("atsp6", "atsh79b", "atcra7bb", "atfcsh79b").map { it to listOf("OK\r\r>") }
    private val lbc = IsoTpTarget("7bb", "79b", false)

    private fun ready(steps: List<Pair<String, List<String>>>, clock: FakeClock = FakeClock()): Pair<ElmDriver, ScriptLink> {
        val link = ScriptLink(steps, clock)
        val d = ElmDriver(link, clock)
        forceInitialized(d)
        return d to link
    }

    @Test fun timestampsAreTheWriteAndThePromptArrival() {
        val clock = FakeClock()
        val (d, link) = ready(lbcSetup() + ("022101" to listOf("026101\r", "\r>")), clock)
        val ex = d.requestIsoTp(lbc, "2101", 3000)
        assertEquals(Outcome.OK, ex.outcome)
        assertEquals(link.sentAt.last(), ex.sentAt)            // after the request line was written
        assertEquals(clock.stamp(), ex.endAt)                  // the chunk with the prompt
        assertEquals(10L, ex.endAt.monoMs - ex.sentAt!!.monoMs)  // two chunks, 5 ms apart
        assertTrue(ex.startedAt.monoMs < ex.sentAt!!.monoMs)   // addressing came first
        val row = ex.toRawRow(7, "d:7bb.2101")
        assertEquals(ex.sentAt!!.wallMs, row.requestSentMs)
        assertEquals(ex.endAt.monoMs, row.responseEndMono)
        assertEquals("6101", row.payloadHex)
    }

    @Test fun failedAddressingIsAnErrorWithoutRequestTime() {
        // AT command answered with nothing (no prompt, no OK) → JS _cmdOk throws; native: ERROR outcome
        val (d, link) = ready(listOf("atsp6" to listOf<String>(), "" to listOf()))
        val ex = d.requestIsoTp(lbc, "2101", 3000)
        assertEquals(Outcome.ERROR, ex.outcome)
        assertNull(ex.sentAt)
        assertTrue(ex.errorText!!.contains("atsp6"))
        assertEquals(listOf("atsp6", ""), link.written)        // one drain after the failed try, no request
        // the next request re-addresses from scratch
    }

    @Test fun initRetriesACommandAfterADrain() {
        val ok = listOf("OK\r\r>")
        val steps = mutableListOf("" to listOf<String>(), "" to listOf(), "atws" to listOf("ELM327 v1.5\r\r>"), "atd" to ok, "" to listOf())
        steps += "ate0" to listOf()            // no answer: retry after a drain
        steps += "" to listOf("?\r>")
        steps += "ate0" to ok
        for (c in ElmDriver.INIT_COMMANDS.drop(1)) steps += c to ok
        val clock = FakeClock()
        val link = ScriptLink(steps, clock)
        val d = ElmDriver(link, clock)
        d.init()
        assertTrue(d.initialized && link.allConsumed)
        assertTrue(clock.sleeps.containsAll(listOf(600L, 300L, 200L, 350L)))
    }

    @Test fun initFailsAfterThreeSilentTries() {
        val steps = mutableListOf("" to listOf<String>(), "" to listOf(), "atws" to listOf(), "atd" to listOf(), "" to listOf())
        repeat(3) { steps += "ate0" to listOf(); steps += "" to listOf() }
        val clock = FakeClock()
        val d = ElmDriver(ScriptLink(steps, clock), clock)
        val e = assertThrows(ElmCommandException::class.java) { d.init() }
        assertTrue(e.message!!.contains("ate0") && e.message!!.contains("no answer"))
        assertFalse(d.initialized)
    }

    @Test fun truncatedSingleFrameIsAnError() {
        val (d, _) = ready(lbcSetup() + ("022101" to listOf("056101AA\r\r>")))
        val ex = d.requestIsoTp(lbc, "2101", 3000)
        assertEquals(Outcome.ERROR, ex.outcome)
        assertEquals("6101aa", ex.payloadHex)
        assertTrue(ex.errorText!!.contains("truncated"))
    }

    @Test fun multiFrameAnswerInSeparateChunks() {
        val clock = FakeClock()
        val (d, _) = ready(lbcSetup() + ("022101" to listOf("100A6101A1A2A3A4\r", "21A5A6A7A8000000\r", "\r>")), clock)
        val ex = d.requestIsoTp(lbc, "2101", 3000)
        assertEquals("6101a1a2a3a4a5a6a7a8", ex.payloadHex)
    }

    @Test fun cancelDuringARequestDiscardsIt() {
        val clock = FakeClock()
        val link = object : ElmLink {
            val inner = ScriptLink(lbcSetup() + ("022101" to listOf("026101\r\r>")), clock)
            override fun send(line: String) = inner.send(line)
            override fun await(timeoutMs: Long, test: (String) -> Boolean): Reply {
                if (inner.written.last() == "022101") inner.cancelled = true   // the stop comes while waiting
                return inner.await(timeoutMs, test)
            }
            override fun clear() = inner.clear()
        }
        val d = ElmDriver(link, clock)
        forceInitialized(d)
        val ex = d.requestIsoTp(lbc, "2101", 3000)
        assertEquals(Outcome.DISCARDED, ex.outcome)
        assertEquals(link.inner.sentAt.last(), ex.sentAt)
        assertNull(ex.payloadHex)
    }

    @Test fun linkLossPropagates() {
        val clock = FakeClock()
        val link = object : ElmLink {
            override fun send(line: String): Stamp = throw LinkLostException("detached")
            override fun await(timeoutMs: Long, test: (String) -> Boolean): Reply = error("not reached")
            override fun clear() {}
        }
        val d = ElmDriver(link, clock)
        forceInitialized(d)
        assertThrows(LinkLostException::class.java) { d.requestIsoTp(lbc, "2101", 3000) }
        assertThrows(LinkLostException::class.java) { d.requestFreeFrame("654", 1200) }
    }

    @Test fun requestsMustBeSingleFrame() {
        val (d, _) = ready(emptyList())
        assertThrows(IllegalArgumentException::class.java) { d.requestIsoTp(lbc, "2101020304050607", 3000) }
        assertThrows(IllegalStateException::class.java) { ElmDriver(ScriptLink(emptyList(), FakeClock()), FakeClock()).requestFreeFrame("654") }
    }
}
