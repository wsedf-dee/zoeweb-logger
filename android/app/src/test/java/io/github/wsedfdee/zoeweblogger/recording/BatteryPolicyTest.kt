package io.github.wsedfdee.zoeweblogger.recording

import io.github.wsedfdee.zoeweblogger.recording.BatteryPolicy.Decision
import io.github.wsedfdee.zoeweblogger.recording.BatteryPolicy.Stop
import io.github.wsedfdee.zoeweblogger.recording.BatteryPolicy.Warning
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class BatteryPolicyTest {

    @Test fun defaultThresholdIs15() {
        assertEquals(15, BatteryPolicy().userThreshold)
        assertEquals(15, BatteryPolicy().activeCutoff)
    }

    @Test fun thresholdRangeIs6To50OrOff() {
        BatteryPolicy(6); BatteryPolicy(50)
        assertNull(BatteryPolicy(null).userThreshold)
        assertThrows(IllegalArgumentException::class.java) { BatteryPolicy(5) }
        assertThrows(IllegalArgumentException::class.java) { BatteryPolicy(51) }
        assertThrows(IllegalArgumentException::class.java) { BatteryPolicy(0) }
    }

    @Test fun startRefusedAtOrBelowActiveCutoff() {
        val p = BatteryPolicy(15)
        assertFalse(p.mayStart(15)); assertFalse(p.mayStart(3)); assertTrue(p.mayStart(16))
        val off = BatteryPolicy(null)
        assertEquals(5, off.activeCutoff)
        assertFalse(off.mayStart(5)); assertTrue(off.mayStart(6))
    }

    @Test fun userStopAtThresholdAndWarningAtThresholdPlus3Once() {
        val p = BatteryPolicy(15)
        assertEquals(Decision.Ok, p.evaluate(19, false))
        assertEquals(Decision.Warn(Warning.USER_THRESHOLD, 18), p.evaluate(18, false))
        assertEquals(Decision.Ok, p.evaluate(17, false))      // once per band
        assertEquals(Decision.Ok, p.evaluate(16, false))
        assertEquals(Decision.StopNow(Stop.USER_THRESHOLD, 15), p.evaluate(15, false))
    }

    @Test fun criticalWarningAt8AndMandatoryStopAt5EvenWhenCharging() {
        val p = BatteryPolicy(null)
        assertEquals(Decision.Ok, p.evaluate(9, false))
        assertEquals(Decision.Warn(Warning.CRITICAL, 8), p.evaluate(8, false))
        assertEquals(Decision.Ok, p.evaluate(6, true))
        assertEquals(Decision.StopNow(Stop.CRITICAL, 5), p.evaluate(5, true))
        assertEquals(Decision.StopNow(Stop.CRITICAL, 1), BatteryPolicy(null).evaluate(1, true))
    }

    @Test fun userThresholdAlsoAppliesWhileCharging() {
        assertEquals(Decision.StopNow(Stop.USER_THRESHOLD, 20), BatteryPolicy(20).evaluate(20, true))
    }

    @Test fun criticalWinsOverUserStop() {
        assertEquals(Decision.StopNow(Stop.CRITICAL, 4), BatteryPolicy(6).evaluate(4, false))
    }

    @Test fun lowThresholdWarnsCriticalFirstThenUser() {
        // threshold 6: user warning band ≤ 9, critical band ≤ 8
        val p = BatteryPolicy(6)
        assertEquals(Decision.Warn(Warning.USER_THRESHOLD, 9), p.evaluate(9, false))
        assertEquals(Decision.Warn(Warning.CRITICAL, 8), p.evaluate(8, false))
        assertEquals(Decision.Ok, p.evaluate(7, false))
        assertEquals(Decision.StopNow(Stop.USER_THRESHOLD, 6), p.evaluate(6, false))
    }

    @Test fun warningRearmsOnlyAfterRisingTwoPointsAboveItsBand() {
        val p = BatteryPolicy(15)
        assertEquals(Decision.Warn(Warning.USER_THRESHOLD, 18), p.evaluate(18, false))
        assertEquals(Decision.Ok, p.evaluate(19, true))   // +1: not re-armed
        assertEquals(Decision.Ok, p.evaluate(18, true))
        assertEquals(Decision.Ok, p.evaluate(20, true))   // +2 above band (18): re-armed
        assertEquals(Decision.Warn(Warning.USER_THRESHOLD, 18), p.evaluate(18, false))
    }

    @Test fun levelOutOfRangeRejected() {
        assertThrows(IllegalArgumentException::class.java) { BatteryPolicy().evaluate(101, false) }
        assertThrows(IllegalArgumentException::class.java) { BatteryPolicy().evaluate(-1, false) }
    }
}
