package io.github.wsedfdee.zoeweblogger.acq

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class JobPlanTest {

    private fun diag(from: String, req: String, to: String, interval: Long = 1000, ext: Boolean = false) = JSONObject()
        .put("key", "d:$from.$req").put("type", "diag").put("frameIdHex", from).put("requestId", req)
        .put("responseId", JobPlan.positiveResponse(req)).put("toIdHex", to).put("isExtended", ext).put("intervalMs", interval)

    private fun free(id: String, interval: Long = 1000) = JSONObject()
        .put("key", "f:$id").put("type", "free").put("frameIdHex", id).put("intervalMs", interval)

    private fun plan(vararg jobs: JSONObject) = JSONObject()
        .put("planVersion", 1).put("profileId", "q90-driving").put("car", "ZOE").put("appVersion", "0.3.0-phase-c")
        .put("jobs", JSONArray(jobs.toList()))

    private fun problems(o: JSONObject): List<String> =
        assertThrows(JobPlan.PlanException::class.java) { JobPlan.parse(o.toString()) }.problems

    @Test fun aValidPlanParses() {
        val p = JobPlan.parse(
            plan(
                diag("7bb", "2101", "79b", 1000), diag("7ec", "222005", "7e4", 10000), free("654", 250),
                diag("18daf1db", "2101", "18dadbf1", 5000, ext = true),
            ).toString(),
        )
        assertEquals("q90-driving", p.profileId)
        assertEquals(listOf("d:7bb.2101", "d:7ec.222005", "f:654", "d:18daf1db.2101"), p.jobs.map { it.key })
        assertEquals(IsoTpTarget("7bb", "79b", false), p.jobs[0].target)
        assertEquals("6101", p.jobs[0].responseId)
        assertEquals(250L, p.jobs[2].intervalMs)
        assertTrue(p.jobs[3].isExtended)
    }

    @Test fun upperCaseIdsAreNormalised() {
        val o = plan(diag("7bb", "2101", "79b").put("frameIdHex", "7BB").put("requestId", "2101"))
        assertEquals("d:7bb.2101", JobPlan.parse(o.toString()).jobs.single().key)
    }

    @Test fun onlyReadRequestsAreAccepted() {
        for (req in listOf("2e2005aa", "3101ff00", "1003", "1101", "14ffffff", "2701", "3e00", "2f200503", "1902ff", "10c0", "999999", "21", "2101ff", "22010203")) {
            val p = problems(plan(diag("7bb", req, "79b")))
            assertTrue("$req: $p", p.any { it.contains("refused") })
        }
    }

    @Test fun theBatterySerialNumberIsNeverRequested() {
        assertTrue(problems(plan(diag("7bb", "2162", "79b"))).any { it.contains("identifying") })
    }

    @Test fun theIntervalFloorIs80ms() {
        assertTrue(problems(plan(free("654", 79))).any { it.contains("intervalMs") })
        assertTrue(problems(plan(free("654", 0))).any { it.contains("intervalMs") })
        assertTrue(problems(plan(free("654", 3_600_001))).any { it.contains("intervalMs") })
        assertTrue(problems(plan(free("654").put("intervalMs", 100.5))).any { it.contains("intervalMs") })
        assertEquals(80L, JobPlan.parse(plan(free("654", 80)).toString()).jobs.single().intervalMs)
    }

    @Test fun theJobCountIsCapped() {
        val many = (0 until JobPlan.MAX_JOBS + 1).map { free("%03x".format(0x100 + it)) }
        assertTrue(problems(plan(*many.toTypedArray())).any { it.contains("more than") })
        JobPlan.parse(plan(*many.take(JobPlan.MAX_JOBS).toTypedArray()).toString())
        assertTrue(problems(plan()).any { it.contains("no jobs") })
    }

    @Test fun canIdsMustBePlausible() {
        assertTrue(problems(plan(diag("6bb", "2101", "79b"))).any { it.contains("7xx") })
        assertTrue(problems(plan(diag("7bb", "2101", "7*b"))).any { it.contains("7xx") })
        assertTrue(problems(plan(diag("7bb", "2101", "18dadbf1"))).any { it.contains("7xx") })
        assertTrue(problems(plan(diag("18daf1db", "2101", "79b", ext = true))).any { it.contains("29-bit") })
        assertTrue(problems(plan(free("800"))).any { it.contains("11-bit") })
        assertTrue(problems(plan(free("65"))).any { it.contains("11-bit") })
        assertTrue(problems(plan(free("654").put("requestId", "2101"))).any { it.contains("no requestId") })
    }

    @Test fun keysAndResponsesMustMatchTheJob() {
        assertTrue(problems(plan(diag("7bb", "2101", "79b").put("key", "d:7bb.2103"))).any { it.contains("does not match") })
        assertTrue(problems(plan(diag("7bb", "2101", "79b").put("responseId", "6103"))).any { it.contains("responseId") })
        assertTrue(problems(plan(free("654"), free("654"))).any { it.contains("duplicate") })
    }

    @Test fun unknownFieldsAndBadHeadersAreRejected() {
        assertTrue(problems(plan(free("654")).put("raw", "atpp")).any { it.contains("unknown plan field") })
        assertTrue(problems(plan(free("654").put("line", "atpp0csv"))).any { it.contains("unknown field") })
        assertTrue(problems(plan(free("654")).put("planVersion", 2)).any { it.contains("planVersion") })
        assertTrue(problems(plan(free("654")).put("profileId", "a b")).any { it.contains("profileId") })
        assertTrue(problems(plan(free("654").put("type", "raw"))).any { it.contains("type") })
        assertThrows(JobPlan.PlanException::class.java) { JobPlan.parse("[]") }
        assertThrows(JobPlan.PlanException::class.java) { JobPlan.parse("x".repeat(JobPlan.MAX_JSON_CHARS + 1)) }
    }

    @Test fun everyGeneratedLinePassesTheFilter() {
        // the lines are derived only from validated ids; this is the belt to the plan's braces
        val ext = IsoTpTarget("18daf1db", "18dadbf1", true)
        assertEquals(
            listOf("atar", "atsp7", "atcp18", "atshdadbf1", "atcra18daf1db", "atfcsh18dadbf1", "022101"),
            ElmDriver.linesForIsoTp(ext, "2101"),
        )
        assertEquals(listOf("atcra654", "atma", ""), ElmDriver.linesForFreeFrame("654"))
    }

    /** The plans js/logger/raw-decode.js builds for the shipped profiles (test/fixtures/job-plans.json) all parse. */
    @Test fun theWebAppsPlansForAllShippedProfilesParse() {
        val plans = fixture("job-plans.json").getJSONObject("plans")
        assertTrue(plans.length() >= 3)
        for (id in plans.keys()) {
            val o = plans.getJSONObject(id)
            val p = JobPlan.parse(o.toString())
            assertEquals(id, p.profileId)
            assertEquals(o.getJSONArray("jobs").length(), p.jobs.size)
            for ((i, j) in p.jobs.withIndex()) assertEquals(o.getJSONArray("jobs").getJSONObject(i).getString("key"), j.key)
        }
    }
}
