package io.github.wsedfdee.zoeweblogger.acq

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** test/fixtures/scheduler-vectors.json, also run against the JS Poller (test/scheduler-vectors.test.mjs). */
class SchedulerTest {

    private val v = fixture("scheduler-vectors.json")

    private fun job(o: JSONObject): Job {
        val key = o.getString("key")
        val interval = o.getLong("interval")
        return if (key.startsWith("f:")) Job(key, Job.Type.FREE, key.substring(2), intervalMs = interval)
        else {
            val (from, req) = key.substring(2).split('.')
            Job(key, Job.Type.DIAG, from, req, JobPlan.positiveResponse(req), "79b", false, interval)
        }
    }

    @Test fun constantsMatchTheVectors() {
        assertEquals(v.getLong("floorMs"), Scheduler.FLOOR_MS)
        assertEquals(v.getLong("backoffStepMs"), Scheduler.BACKOFF_STEP_MS)
        assertEquals(v.getLong("backoffMaxMs"), Scheduler.BACKOFF_MAX_MS)
        assertEquals(JobPlan.MIN_INTERVAL_MS, Scheduler.FLOOR_MS)
    }

    @Test fun pickVectors() {
        val cases = v.getJSONArray("pick")
        assertTrue(cases.length() >= 5)
        for (i in 0 until cases.length()) {
            val c = cases.getJSONObject(i)
            val arr = c.getJSONArray("jobs")
            val objs = List(arr.length()) { arr.getJSONObject(it) }
            val s = Scheduler(objs.map(::job), 0)
            s.slots.forEachIndexed { k, slot -> s.set(slot, objs[k].getLong("dueAt"), objs[k].optInt("errors", 0)) }
            val picked = s.pick(c.getLong("now"))
            val expect = if (c.isNull("expect")) null else c.getString("expect")
            assertEquals(c.getString("name"), expect, picked?.job?.key)
        }
    }

    @Test fun completionVectors() {
        val cases = v.getJSONArray("complete")
        assertTrue(cases.length() >= 5)
        for (i in 0 until cases.length()) {
            val c = cases.getJSONObject(i)
            val jo = c.getJSONObject("job")
            val s = Scheduler(listOf(job(jo)), 0)
            val slot = s.slots.single()
            s.set(slot, 0, jo.getInt("errors"))
            s.completed(slot, c.getBoolean("ok"), c.getLong("doneAt"))
            val e = c.getJSONObject("expect")
            assertEquals(c.getString("name"), e.getLong("dueAt"), slot.dueAt)
            assertEquals(c.getString("name"), e.getInt("errors"), slot.errors)
        }
    }

    @Test fun allJobsAreDueAtTheStartAndNextDueIsTheMinimum() {
        val a = Job("f:654", Job.Type.FREE, "654", intervalMs = 100)
        val b = Job("f:5d7", Job.Type.FREE, "5d7", intervalMs = 1000)
        val s = Scheduler(listOf(a, b), 1000)
        assertNull(s.pick(999))
        assertEquals("f:654", s.pick(1000)!!.job.key)
        s.completed(s.slots[0], true, 1010)
        assertEquals("f:5d7", s.pick(1010)!!.job.key)
        s.completed(s.slots[1], true, 1020)
        assertEquals(1110, s.nextDueAt())
        assertNull(s.pick(1109))
    }
}
