package io.github.wsedfdee.zoeweblogger.recording

/**
 * Phone-battery protection (Phase C, docs/ANDROID_PHASE_C_DESIGN.md §4.5). The
 * PHONE's battery, never the vehicle's state of charge. Pure Kotlin, no Android
 * types: the service feeds it levels from ACTION_BATTERY_CHANGED / BatteryManager.
 *
 * Rules (CLAUDE.md, Phase C rule 4):
 *  - user stop threshold: default 15 %, configurable 6–50 % or Off;
 *  - mandatory stop at ≤ 5 %, cannot be disabled, applies even while charging;
 *  - warnings at user threshold + 3 points and at 8 % (critical);
 *  - Start is refused at or below the active cutoff.
 * Both stops apply whether or not the phone is charging: stopping is the safe side.
 *
 * One instance per recording: it remembers which warnings were already given.
 * A warning is re-armed only when the level rises at least 2 points above its band.
 */
class BatteryPolicy(userThreshold: Int? = DEFAULT_THRESHOLD) {

    /** null = Off. */
    val userThreshold: Int? = userThreshold?.also {
        require(it in MIN_THRESHOLD..MAX_THRESHOLD) { "battery threshold must be $MIN_THRESHOLD–$MAX_THRESHOLD % or Off, got $it" }
    }

    enum class Warning(val wire: String) { USER_THRESHOLD("battery_warning"), CRITICAL("battery_critical_warning") }
    enum class Stop { USER_THRESHOLD, CRITICAL }

    sealed class Decision {
        object Ok : Decision()
        data class Warn(val warning: Warning, val levelPct: Int) : Decision()
        data class StopNow(val stop: Stop, val levelPct: Int) : Decision()
    }

    private val warned = mutableSetOf<Warning>()

    /** The level at or below which recording stops and Start is refused. */
    val activeCutoff: Int get() = maxOf(userThreshold ?: 0, CRITICAL_STOP)

    /** Start is allowed only strictly above the active cutoff. */
    fun mayStart(levelPct: Int): Boolean = levelPct > activeCutoff

    /**
     * Evaluate one battery reading. A stop wins over a warning; the critical stop
     * wins over the user stop. Warnings are returned once per band.
     */
    fun evaluate(levelPct: Int, @Suppress("UNUSED_PARAMETER") charging: Boolean): Decision {
        require(levelPct in 0..100) { "battery level out of range: $levelPct" }
        if (levelPct <= CRITICAL_STOP) return Decision.StopNow(Stop.CRITICAL, levelPct)
        val t = userThreshold
        if (t != null && levelPct <= t) return Decision.StopNow(Stop.USER_THRESHOLD, levelPct)
        rearm(levelPct)
        if (levelPct <= CRITICAL_WARN && Warning.CRITICAL !in warned) {
            warned += Warning.CRITICAL
            return Decision.Warn(Warning.CRITICAL, levelPct)
        }
        if (t != null && levelPct <= t + USER_WARN_MARGIN && Warning.USER_THRESHOLD !in warned) {
            warned += Warning.USER_THRESHOLD
            return Decision.Warn(Warning.USER_THRESHOLD, levelPct)
        }
        return Decision.Ok
    }

    private fun rearm(levelPct: Int) {
        if (levelPct >= CRITICAL_WARN + REARM_POINTS) warned -= Warning.CRITICAL
        val t = userThreshold
        if (t != null && levelPct >= t + USER_WARN_MARGIN + REARM_POINTS) warned -= Warning.USER_THRESHOLD
    }

    companion object {
        const val DEFAULT_THRESHOLD = 15
        const val MIN_THRESHOLD = 6
        const val MAX_THRESHOLD = 50
        const val CRITICAL_STOP = 5
        const val CRITICAL_WARN = 8
        const val USER_WARN_MARGIN = 3
        const val REARM_POINTS = 2
    }
}
