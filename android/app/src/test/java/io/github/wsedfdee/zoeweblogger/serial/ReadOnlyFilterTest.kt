package io.github.wsedfdee.zoeweblogger.serial

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** Native filter vs. the vectors shared with js/logger/guard.js (test/fixtures/readonly-filter-vectors.json). */
class ReadOnlyFilterTest {

    private val vectors: JSONObject by lazy {
        val path = System.getProperty("zoeweb.readonlyVectors") ?: error("zoeweb.readonlyVectors not set")
        JSONObject(File(path).readText())
    }

    @Test
    fun requestsClassifyLikeGuardJs() {
        val arr = vectors.getJSONArray("requests")
        assertTrue(arr.length() >= 30)
        for (i in 0 until arr.length()) {
            val v = arr.getJSONObject(i)
            val d = ReadOnlyFilter.classifyRequest(v.getString("request"))
            assertEquals(v.getString("request"), v.getBoolean("allowed"), d.allowed)
            if (!v.getBoolean("allowed")) assertEquals(v.getString("request"), v.getString("code"), d.code.name)
        }
    }

    @Test
    fun lineVectors() {
        val arr = vectors.getJSONArray("lines")
        for (i in 0 until arr.length()) {
            val v = arr.getJSONObject(i)
            val d = ReadOnlyFilter.check(v.getString("line"))
            assertEquals(v.getString("line"), v.getBoolean("allowed"), d.allowed)
            assertEquals(v.getString("line"), v.getString("code"), d.code.name)
        }
    }

    @Test
    fun everyLineTheDriverSendsIsAllowed() {
        val arr = vectors.getJSONArray("driverLines")
        assertTrue("driverLines must be generated", arr.length() > 30)
        for (i in 0 until arr.length()) {
            val line = arr.getString(i)
            assertTrue("driver line \"$line\" rejected: ${ReadOnlyFilter.check(line).reason}", ReadOnlyFilter.check(line).allowed)
        }
    }

    @Test
    fun everyForbiddenServiceIsRejectedAsSingleFrame() {
        for (s in ReadOnlyFilter.FORBIDDEN_SERVICES) {
            for (payload in listOf(s, s + "01", s + "0101", s + "010101")) {
                val line = "0" + (payload.length / 2).toString(16) + payload
                val d = ReadOnlyFilter.check(line)
                assertEquals(line, false, d.allowed)
            }
        }
    }

    @Test
    fun onlyTheTwoReadServicesPassForAnyServiceByte() {
        for (b in 0..0xff) {
            val s = "%02x".format(b)
            for (payload in listOf(s + "01", s + "0101")) {
                val d = ReadOnlyFilter.check("0" + (payload.length / 2).toString(16) + payload)
                val expected = (s == "21" && payload.length == 4) || (s == "22" && payload.length == 6)
                assertEquals(payload, expected, d.allowed)
            }
        }
    }

    @Test
    fun checkTextSplitsOnCrAndRejectsWholeTextOnAnyBadLine() {
        val (ok, err) = ReadOnlyFilter.checkText("ate0\r")
        assertNull(err); assertEquals(listOf("ate0"), ok)
        assertEquals(listOf(""), ReadOnlyFilter.checkText("\r").first)
        val (none, bad) = ReadOnlyFilter.checkText("03223203\r0210c0\r")
        assertTrue(none.isEmpty()); assertEquals(ReadOnlyFilter.Code.FORBIDDEN_SERVICE, bad?.code)
        assertEquals(ReadOnlyFilter.Code.MALFORMED_LINE, ReadOnlyFilter.checkText("ate0").second?.code)
    }
}
