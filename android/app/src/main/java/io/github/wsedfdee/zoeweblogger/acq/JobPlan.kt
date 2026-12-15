package io.github.wsedfdee.zoeweblogger.acq

import io.github.wsedfdee.zoeweblogger.serial.ReadOnlyFilter
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.util.Locale

/**
 * One polling job, as `Poller.subscribe()` builds it in JS: a free frame
 * (`f:<id>`) or an ISO-TP read (`d:<fromId>.<requestId>`).
 */
data class Job(
    val key: String,
    val type: Type,
    val frameIdHex: String,
    val requestId: String? = null,
    val responseId: String? = null,
    val toIdHex: String? = null,
    val isExtended: Boolean = false,
    val intervalMs: Long,
) {
    enum class Type(val wire: String) { FREE("free"), DIAG("diag") }

    val target: IsoTpTarget? get() = if (type == Type.DIAG) IsoTpTarget(frameIdHex, toIdHex!!, isExtended) else null
}

/** What JS sends to start a native recording; only [JobPlan.parse] creates one. */
class JobPlan private constructor(
    val profileId: String,
    val car: String,
    val appVersion: String,
    val jobs: List<Job>,
) {
    class PlanException(val problems: List<String>) : IllegalArgumentException("invalid job plan: " + problems.joinToString("; "))

    companion object {
        const val PLAN_VERSION = 1
        const val MAX_JOBS = 64
        const val MAX_JSON_CHARS = 64 * 1024
        /** The Poller floor: `max(interval, 80)`. A plan may not ask for less. */
        const val MIN_INTERVAL_MS = 80L
        const val MAX_INTERVAL_MS = 3_600_000L
        /** Same as IDENTIFYING_JOBS in js/logger/profiles.js: the battery serial number is never requested. */
        val IDENTIFYING_JOBS = setOf("d:7bb.2162")

        private val PLAN_KEYS = setOf("planVersion", "profileId", "car", "appVersion", "jobs")
        private val JOB_KEYS = setOf("key", "type", "frameIdHex", "requestId", "responseId", "toIdHex", "isExtended", "intervalMs")
        private val NAME = Regex("[A-Za-z0-9_.-]{1,40}")
        private val VERSION = Regex("[ -~]{1,64}")
        private val HEX3 = Regex("[0-9a-f]{3}")
        private val HEX8 = Regex("[0-9a-f]{8}")

        /**
         * Parse and validate a plan. Every problem is reported; nothing partial is
         * returned. The service can only be told to poll these jobs, and every line
         * the driver would write for them must pass [ReadOnlyFilter.check] here
         * already (and again at the port).
         */
        fun parse(json: String): JobPlan {
            if (json.length > MAX_JSON_CHARS) throw PlanException(listOf("plan larger than $MAX_JSON_CHARS characters"))
            val o = try {
                JSONObject(json)
            } catch (e: JSONException) {
                throw PlanException(listOf("not a JSON object"))
            }
            val p = mutableListOf<String>()
            (o.keys().asSequence().toSet() - PLAN_KEYS).forEach { p += "unknown plan field \"$it\"" }
            if (o.opt("planVersion") != PLAN_VERSION) p += "planVersion must be $PLAN_VERSION"
            val profileId = o.optString("profileId").also { if (!NAME.matches(it)) p += "bad profileId" }
            val car = o.optString("car").also { if (!NAME.matches(it)) p += "bad car" }
            val appVersion = o.optString("appVersion").also { if (!VERSION.matches(it)) p += "bad appVersion" }
            val arr = o.opt("jobs") as? JSONArray
            val jobs = mutableListOf<Job>()
            when {
                arr == null -> p += "jobs must be an array"
                arr.length() == 0 -> p += "no jobs"
                arr.length() > MAX_JOBS -> p += "more than $MAX_JOBS jobs"
                else -> for (i in 0 until arr.length()) {
                    val jo = arr.opt(i) as? JSONObject
                    if (jo == null) { p += "job $i is not an object"; continue }
                    parseJob(jo, "job $i", p)?.let { jobs += it }
                }
            }
            jobs.groupBy { it.key }.filterValues { it.size > 1 }.keys.forEach { p += "duplicate job $it" }
            if (p.isNotEmpty()) throw PlanException(p)
            return JobPlan(profileId, car, appVersion, jobs.toList())
        }

        private fun parseJob(o: JSONObject, at: String, p: MutableList<String>): Job? {
            val before = p.size
            (o.keys().asSequence().toSet() - JOB_KEYS).forEach { p += "$at: unknown field \"$it\"" }
            val key = o.optString("key")
            val type = when (o.optString("type")) {
                "free" -> Job.Type.FREE
                "diag" -> Job.Type.DIAG
                else -> { p += "$at: type must be free or diag"; return null }
            }
            val interval = (o.opt("intervalMs") as? Number)?.toDouble()
            if (interval == null || interval != Math.floor(interval) || interval < MIN_INTERVAL_MS || interval > MAX_INTERVAL_MS) {
                p += "$at: intervalMs must be a whole number $MIN_INTERVAL_MS–$MAX_INTERVAL_MS"
            }
            val frame = o.optString("frameIdHex").lowercase(Locale.ROOT)
            val extended = o.opt("isExtended")
            if (extended != null && extended !is Boolean) p += "$at: isExtended must be a boolean"

            val job: Job
            if (type == Job.Type.FREE) {
                if (!HEX3.matches(frame) || frame.toInt(16) > 0x7ff) p += "$at: free frame id must be 11-bit (3 hex digits)"
                for (f in listOf("requestId", "responseId", "toIdHex")) if (o.has(f) && !o.isNull(f)) p += "$at: free frame has no $f"
                if (extended == true) p += "$at: free frames are 11-bit"
                job = Job("f:$frame", type, frame, intervalMs = interval?.toLong() ?: 0)
                if (p.size == before) linesOk(ElmDriver.linesForFreeFrame(frame), at, p)
            } else {
                val req = o.optString("requestId").lowercase(Locale.ROOT)
                val resp = o.optString("responseId").lowercase(Locale.ROOT)
                val to = o.optString("toIdHex").lowercase(Locale.ROOT)
                val ext = extended == true
                val d = ReadOnlyFilter.classifyRequest(req)
                if (!d.allowed) p += "$at: request \"$req\" refused: ${d.reason}"
                if (ext) {
                    if (!HEX8.matches(frame) || !HEX8.matches(to)) p += "$at: 29-bit ids must be 8 hex digits"
                } else {
                    if (!HEX3.matches(frame) || !HEX3.matches(to) || frame[0] != '7' || to[0] != '7') {
                        p += "$at: 11-bit diagnostic ids must be 7xx"
                    }
                }
                if (d.allowed && resp != positiveResponse(req)) p += "$at: responseId must be ${positiveResponse(req)}"
                job = Job("d:$frame.$req", type, frame, req, resp, to, ext, interval?.toLong() ?: 0)
                if (job.key in IDENTIFYING_JOBS) p += "$at: ${job.key} is identifying data (battery serial number) and is never requested"
                if (p.size == before) linesOk(ElmDriver.linesForIsoTp(job.target!!, req), at, p)
            }
            if (key != job.key) p += "$at: key \"$key\" does not match the job (${job.key})"
            return if (p.size == before) job else null
        }

        private fun linesOk(lines: List<String>, at: String, p: MutableList<String>) {
            for (l in lines) {
                val d = ReadOnlyFilter.check(l)
                if (!d.allowed) p += "$at: line \"$l\" refused by the read-only filter: ${d.reason}"
            }
        }

        /** "2101" → "6101", "222005" → "622005". */
        fun positiveResponse(req: String): String =
            (req.substring(0, 2).toInt(16) + 0x40).toString(16).padStart(2, '0') + req.substring(2)
    }
}
