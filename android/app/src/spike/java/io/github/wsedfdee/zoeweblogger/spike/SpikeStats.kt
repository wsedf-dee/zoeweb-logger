package io.github.wsedfdee.zoeweblogger.spike

/**
 * Phase C spike (THROW-AWAY): per-10 s counters of both probes. Timing and counts
 * only — never response contents. All methods are synchronized; they are called
 * from the probe-B loop thread, the main thread (probe A messages) and the bucket
 * writer.
 */
class SpikeStats {
    // probe A (detached WebView)
    private var aReports = 0
    private var aTicks = 0
    private var aMaxTimerLate = 0L
    private var aVisibility = ""
    private var aPings = 0
    private var aPongs = 0
    private var aMaxPongRtt = 0L

    // probe B (native atrv loop through SerialSession)
    private var bSent = 0
    private var bOk = 0
    private var bTimeouts = 0
    private var bRejected = 0
    private var bErrors = 0
    private var bRttSum = 0L
    private var bMaxRtt = 0L
    private var bMaxLate = 0L

    // whole run
    var totalBOk = 0L; private set
    var totalBTimeouts = 0L; private set
    var totalBRejected = 0L; private set
    var totalAReports = 0L; private set
    var aContact = false; private set

    @Synchronized fun aHello(vis: String) { aContact = true; aVisibility = vis }
    @Synchronized fun aReport(ticks: Int, maxLate: Long, vis: String) {
        aContact = true; aReports++; totalAReports++
        aTicks += ticks; aMaxTimerLate = maxOf(aMaxTimerLate, maxLate); aVisibility = vis
    }
    @Synchronized fun aPing() { aPings++ }
    @Synchronized fun aPong(rttMs: Long) { aPongs++; aMaxPongRtt = maxOf(aMaxPongRtt, rttMs) }

    @Synchronized fun bLate(lateMs: Long) { bMaxLate = maxOf(bMaxLate, lateMs) }
    @Synchronized fun bSent() { bSent++ }
    @Synchronized fun bOk(rttMs: Long) { bOk++; totalBOk++; bRttSum += rttMs; bMaxRtt = maxOf(bMaxRtt, rttMs) }
    @Synchronized fun bTimeout() { bTimeouts++; totalBTimeouts++ }
    @Synchronized fun bRejected() { bRejected++; totalBRejected++ }
    @Synchronized fun bError() { bErrors++ }

    /** One CSV row for the bucket that just ended, then reset the bucket counters. */
    @Synchronized fun takeRow(prefix: List<Any>): String {
        val avg = if (bOk > 0) bRttSum / bOk else 0
        val row = prefix + listOf(
            aReports, aTicks, aMaxTimerLate, aVisibility, aPings, aPongs, aMaxPongRtt,
            bSent, bOk, bTimeouts, bRejected, bErrors, bMaxRtt, avg, bMaxLate,
        )
        aReports = 0; aTicks = 0; aMaxTimerLate = 0; aPings = 0; aPongs = 0; aMaxPongRtt = 0
        bSent = 0; bOk = 0; bTimeouts = 0; bRejected = 0; bErrors = 0; bRttSum = 0; bMaxRtt = 0; bMaxLate = 0
        return row.joinToString(",")
    }

    companion object {
        const val HEADER = "wall_iso,elapsed_ms,screen_interactive,device_idle,wakelock_held,battery_pct," +
            "a_reports,a_timer_ticks,a_max_timer_late_ms,a_visibility,a_pings,a_pongs,a_max_pong_rtt_ms," +
            "b_sent,b_ok,b_timeouts,b_rejected,b_errors,b_max_rtt_ms,b_avg_rtt_ms,b_max_sched_late_ms"
    }
}
