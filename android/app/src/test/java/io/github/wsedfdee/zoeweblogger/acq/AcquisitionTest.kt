package io.github.wsedfdee.zoeweblogger.acq

import io.github.wsedfdee.zoeweblogger.recording.store.Outcome
import io.github.wsedfdee.zoeweblogger.serial.ReadOnlyFilter
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AcquisitionTest {

    private fun plan(vararg jobs: JSONObject) = JobPlan.parse(
        JSONObject().put("planVersion", 1).put("profileId", "test").put("car", "ZOE").put("appVersion", "t")
            .put("jobs", JSONArray(jobs.toList())).toString(),
    )

    private fun diag(from: String, req: String, to: String, interval: Long) = JSONObject()
        .put("key", "d:$from.$req").put("type", "diag").put("frameIdHex", from).put("requestId", req)
        .put("responseId", JobPlan.positiveResponse(req)).put("toIdHex", to).put("intervalMs", interval)

    private fun free(id: String, interval: Long) = JSONObject().put("key", "f:$id").put("type", "free").put("frameIdHex", id).put("intervalMs", interval)

    private class Rec : Acquisition.Listener {
        val log = mutableListOf<String>()
        val exchanges = mutableListOf<Triple<Job, Exchange, Long>>()
        val late = mutableListOf<Long>()
        var onEach: (Job, Exchange) -> Unit = { _, _ -> }
        override fun onReady() { log += "ready" }
        override fun onExchange(job: Job, exchange: Exchange, lateMs: Long) { exchanges += Triple(job, exchange, lateMs); onEach(job, exchange) }
        override fun onSchedulerLate(job: Job, dueAtMono: Long, pickedAtMono: Long, lateMs: Long) { late += lateMs; log += "late ${job.key}" }
        override fun onInitFailed(e: Exception) { log += "initFailed" }
        override fun onLinkLost(e: LinkLostException) { log += "linkLost" }
        override fun onFailed(e: LineRejectedException) { log += "failed" }
        override fun onStopped() { log += "stopped" }
    }

    private fun setup(p: JobPlan, until: Long = 3_000): Triple<Acquisition, RuleLink, Rec> {
        val clock = FakeClock()
        val link = RuleLink(clock)
        val rec = Rec()
        val drv = ElmDriver(link, clock)
        val acq = Acquisition(p, drv, clock, rec, cancel = { link.cancelled = true })
        val t0 = clock.monoMs()
        rec.onEach = { _, _ -> if (clock.monoMs() - t0 >= until) acq.stop(abandonInFlight = false) }
        return Triple(acq, link, rec)
    }

    @Test fun initThenScheduledReadsInOrder() {
        val (acq, link, rec) = setup(plan(diag("7bb", "2101", "79b", 500), diag("7ec", "222005", "7e4", 1000), free("654", 250)))
        acq.run()
        assertEquals("ready", rec.log.first())
        assertEquals("stopped", rec.log.last())
        assertTrue(rec.exchanges.all { it.second.outcome == Outcome.OK })
        // init lines come first, then requests; every line passes the read-only filter
        val firstRequest = link.lines.indexOf("022101")
        assertTrue(link.lines.subList(0, firstRequest).containsAll(ElmDriver.INIT_COMMANDS))
        for (l in link.lines) assertTrue("\"$l\"", ReadOnlyFilter.check(l).allowed)
        // cadence: each job at least its interval apart, and none starves
        val byKey = rec.exchanges.groupBy { it.first.key }
        assertEquals(setOf("d:7bb.2101", "d:7ec.222005", "f:654"), byKey.keys)
        for ((key, xs) in byKey) {
            val interval = xs.first().first.intervalMs
            xs.zipWithNext { a, b -> assertTrue(key, b.second.startedAt.monoMs - a.second.endAt.monoMs >= interval) }
        }
        assertTrue(byKey.getValue("f:654").size > byKey.getValue("d:7ec.222005").size)
        assertTrue(rec.late.isEmpty())
        assertTrue(acq.stats.maxLateMs < 200)
    }

    @Test fun failingJobBacksOff() {
        val (acq, link, rec) = setup(plan(diag("7ec", "222001", "7e4", 100), diag("7ec", "222005", "7e4", 100)), until = 10_000)
        link.noData = setOf("03222001")
        acq.run()
        val bad = rec.exchanges.filter { it.first.key == "d:7ec.222001" }
        assertTrue(bad.all { it.second.outcome == Outcome.NO_DATA })
        // gaps grow: 2 s, 4 s, ... between the failed tries
        val gaps = bad.zipWithNext { a, b -> b.second.startedAt.monoMs - a.second.endAt.monoMs }
        assertTrue("$gaps", gaps.size >= 2 && gaps[0] >= 2100 && gaps[1] >= 4100)
        assertTrue(rec.exchanges.count { it.first.key == "d:7ec.222005" } > 20)
    }

    @Test fun schedulerLatenessIsReported() {
        val clock = FakeClock()
        val link = RuleLink(clock)
        val rec = Rec()
        val acq = Acquisition(plan(free("654", 1000)), ElmDriver(link, clock), clock, rec, cancel = { link.cancelled = true })
        var n = 0
        rec.onEach = { _, _ ->
            n++
            if (n == 2) clock.suspendOnNextSleepMs = 7_000   // the CPU is suspended for 7 s while idle
            if (n == 4) acq.stop(false)
        }
        acq.run()
        assertEquals(1, rec.late.size)
        assertTrue(rec.late.single() in 5_900..7_100)
        assertEquals(1L, acq.stats.lateGaps)
        assertTrue(rec.exchanges[2].third > 5_000)
    }

    @Test fun aBusyAdapterIsAnOverrunNotAGap() {
        // more work than the link can serve: 6 jobs every 1 s, each exchange takes 1.5 s
        // (like free frames timing out on the bench). Requests run all the time: no gap.
        val clock = FakeClock()
        val link = RuleLink(clock, replyDelayMs = 1_500)
        val rec = Rec()
        val jobs = (1..6).map { diag("7ec", "22200$it", "7e4", 1000) }.toTypedArray()
        val acq = Acquisition(plan(*jobs), ElmDriver(link, clock), clock, rec, cancel = { link.cancelled = true })
        val t0 = clock.monoMs()
        rec.onEach = { _, _ -> if (clock.monoMs() - t0 >= 60_000) acq.stop(false) }
        acq.run()
        assertTrue(rec.late.isEmpty())
        assertEquals(0L, acq.stats.lateGaps)
        assertTrue("${acq.stats.maxLateMs}", acq.stats.maxLateMs > 5_000)
    }

    @Test fun stopWithAbandonDiscardsTheRequestInFlight() {
        val (acq, link, rec) = setup(plan(diag("7bb", "2101", "79b", 100)), until = Long.MAX_VALUE)
        var n = 0
        link.onAwait = { if (link.lines.lastOrNull() == "022101" && ++n == 3) acq.stop(abandonInFlight = true) }
        acq.run()
        assertEquals(Outcome.DISCARDED, rec.exchanges.last().second.outcome)
        assertEquals(2, rec.exchanges.count { it.second.outcome == Outcome.OK })
        assertEquals("stopped", rec.log.last())
        // nothing was written after the discarded request
        assertEquals("022101", link.lines.last())
    }

    @Test fun userStopLetsTheCurrentRequestFinish() {
        val (acq, link, rec) = setup(plan(diag("7bb", "2101", "79b", 100)), until = Long.MAX_VALUE)
        var n = 0
        link.onAwait = { if (link.lines.lastOrNull() == "022101" && ++n == 3) acq.stop(abandonInFlight = false) }
        acq.run()
        assertEquals(3, rec.exchanges.size)
        assertTrue(rec.exchanges.all { it.second.outcome == Outcome.OK })
        assertEquals(listOf("ready", "stopped"), rec.log)
    }

    @Test fun linkLossEndsTheLoop() {
        val (acq, link, rec) = setup(plan(free("654", 100)), until = Long.MAX_VALUE)
        link.loseLinkAtWrite = 40
        acq.run()
        assertEquals("linkLost", rec.log.last())
        assertTrue(rec.exchanges.isNotEmpty())
        assertEquals(40, link.written.size)
    }

    @Test fun linkLossDuringInit() {
        val (acq, link, rec) = setup(plan(free("654", 100)))
        link.loseLinkAtWrite = 3
        acq.run()
        assertEquals(listOf("linkLost"), rec.log)
        assertTrue(rec.exchanges.isEmpty())
    }

    @Test fun stopBeforeReadyEndsWithoutRequests() {
        val (acq, link, rec) = setup(plan(free("654", 100)))
        acq.stop(abandonInFlight = false)
        acq.run()
        assertEquals(listOf("stopped"), rec.log)
        assertTrue(link.lines.none { it == "atma" })
    }
}
