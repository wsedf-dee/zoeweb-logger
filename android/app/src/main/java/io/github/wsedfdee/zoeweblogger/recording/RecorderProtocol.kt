package io.github.wsedfdee.zoeweblogger.recording

import io.github.wsedfdee.zoeweblogger.recording.store.EventRow
import io.github.wsedfdee.zoeweblogger.recording.store.RawRow
import io.github.wsedfdee.zoeweblogger.recording.store.SessionRow
import io.github.wsedfdee.zoeweblogger.serial.SerialProtocol
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/**
 * Messages of the recorder channel `ZoeWebRec` (Phase C, B2 step 6), protocol v1.
 * Mirrors js/platform/android-recorder.js.
 *
 * JS → native (every message has `v`, `type` and a request `id`):
 *  - rec.status
 *  - rec.start {plan, userThreshold, baud, intervals}: `plan` is a structured
 *    job plan (validated again by [io.github.wsedfdee.zoeweblogger.acq.JobPlan.parse]);
 *  - rec.pause, rec.resume {confirmed}, rec.stop;
 *  - rec.list, rec.get {sessionId}, rec.readRaw / rec.readEvents {sessionId, afterSeq, limit},
 *    rec.delete {sessionId}.
 *
 * There is no message that carries ELM327 text, AT commands or ECU requests:
 * the only way to make the service talk to the adapter is a job plan, and the
 * plan validator and [io.github.wsedfdee.zoeweblogger.serial.ReadOnlyFilter]
 * check every line it can produce. Unknown fields are refused.
 *
 * Native → JS: rec.reply {id, ok, result | code+message}, rec.state, rec.warning,
 * rec.refused, rec.raw {sessionId, rows}.
 */
object RecorderProtocol {
    const val VERSION = 1
    /** A plan is at most 64 KiB (JobPlan.MAX_JSON_CHARS); the envelope adds little. */
    const val MAX_MESSAGE_CHARS = 80 * 1024
    const val MAX_PAGE = 2000
    const val MAX_INTERVALS = 8
    private val ID = Regex("[A-Za-z0-9-]{1,40}")
    private val SESSION_ID = Regex("[A-Za-z0-9-]{1,64}")
    private val TIER = Regex("[a-z][A-Za-z0-9_]{0,19}")

    class ProtocolException(message: String) : Exception(message)

    sealed class Message {
        abstract val id: String
        data class Status(override val id: String) : Message()
        data class Start(
            override val id: String,
            val planJson: String,
            val userThreshold: Int?,
            val baud: Int,
            val intervals: Map<String, Long>,
        ) : Message()
        data class Pause(override val id: String) : Message()
        data class Resume(override val id: String, val confirmed: Boolean) : Message()
        data class Stop(override val id: String) : Message()
        data class ListSessions(override val id: String) : Message()
        data class Get(override val id: String, val sessionId: String) : Message()
        data class ReadRaw(override val id: String, val sessionId: String, val afterSeq: Long, val limit: Int) : Message()
        data class ReadEvents(override val id: String, val sessionId: String, val afterSeq: Long, val limit: Int) : Message()
        data class Delete(override val id: String, val sessionId: String) : Message()
    }

    private val KEYS = mapOf(
        "rec.status" to emptySet(),
        "rec.start" to setOf("plan", "userThreshold", "baud", "intervals"),
        "rec.pause" to emptySet(),
        "rec.resume" to setOf("confirmed"),
        "rec.stop" to emptySet(),
        "rec.list" to emptySet(),
        "rec.get" to setOf("sessionId"),
        "rec.readRaw" to setOf("sessionId", "afterSeq", "limit"),
        "rec.readEvents" to setOf("sessionId", "afterSeq", "limit"),
        "rec.delete" to setOf("sessionId"),
    )
    private val ENVELOPE = setOf("v", "type", "id")

    fun parse(json: String?): Message {
        if (json == null || json.length > MAX_MESSAGE_CHARS) throw ProtocolException("missing or oversized message")
        val o = try { JSONObject(json) } catch (e: JSONException) { throw ProtocolException("not JSON") }
        if (o.opt("v") != VERSION) throw ProtocolException("unsupported protocol version")
        val type = o.optString("type")
        val allowed = KEYS[type] ?: throw ProtocolException("unknown message type")
        val extra = o.keys().asSequence().toSet() - ENVELOPE - allowed
        if (extra.isNotEmpty()) throw ProtocolException("unknown field \"${extra.first()}\"")
        val id = o.optString("id")
        if (!ID.matches(id)) throw ProtocolException("invalid request id")
        return when (type) {
            "rec.status" -> Message.Status(id)
            "rec.start" -> {
                val plan = o.opt("plan") as? JSONObject ?: throw ProtocolException("plan must be an object")
                val th = when (val t = o.opt("userThreshold")) {
                    null, JSONObject.NULL -> null
                    is Int -> t
                    else -> throw ProtocolException("userThreshold must be a whole number or null")
                }
                val baud = o.opt("baud") as? Int ?: throw ProtocolException("baud must be a whole number")
                if (baud !in SerialProtocol.BAUD_RATES) throw ProtocolException("baud rate $baud not allowed")
                val intervals = parseIntervals(o.opt("intervals") ?: JSONObject())
                Message.Start(id, plan.toString(), th, baud, intervals)
            }
            "rec.pause" -> Message.Pause(id)
            "rec.resume" -> Message.Resume(id, o.opt("confirmed") as? Boolean ?: throw ProtocolException("confirmed must be a boolean"))
            "rec.stop" -> Message.Stop(id)
            "rec.list" -> Message.ListSessions(id)
            "rec.get" -> Message.Get(id, sessionId(o))
            "rec.readRaw" -> Message.ReadRaw(id, sessionId(o), afterSeq(o), limit(o))
            "rec.readEvents" -> Message.ReadEvents(id, sessionId(o), afterSeq(o), limit(o))
            "rec.delete" -> Message.Delete(id, sessionId(o))
            else -> throw ProtocolException("unknown message type")
        }
    }

    private fun sessionId(o: JSONObject): String =
        (o.opt("sessionId") as? String)?.takeIf { SESSION_ID.matches(it) } ?: throw ProtocolException("invalid sessionId")

    private fun afterSeq(o: JSONObject): Long {
        val n = o.opt("afterSeq") as? Number ?: throw ProtocolException("afterSeq must be a number")
        val v = n.toDouble()
        if (v < 0 || v != Math.floor(v) || v > 9.0e15) throw ProtocolException("afterSeq out of range")
        return v.toLong()
    }

    private fun limit(o: JSONObject): Int {
        val n = o.opt("limit") as? Int ?: throw ProtocolException("limit must be a whole number")
        if (n !in 1..MAX_PAGE) throw ProtocolException("limit must be 1–$MAX_PAGE")
        return n
    }

    /** Tier → interval (ms): at most [MAX_INTERVALS] entries, whole numbers in the plan's interval range. */
    fun parseIntervals(v: Any): Map<String, Long> {
        val o = v as? JSONObject ?: throw ProtocolException("intervals must be an object")
        if (o.length() > MAX_INTERVALS) throw ProtocolException("too many intervals")
        val out = linkedMapOf<String, Long>()
        for (k in o.keys()) {
            if (!TIER.matches(k)) throw ProtocolException("bad interval name")
            val d = (o.opt(k) as? Number)?.toDouble() ?: throw ProtocolException("interval $k must be a number")
            if (d != Math.floor(d) || d < 80 || d > 3_600_000) throw ProtocolException("interval $k out of range")
            out[k] = d.toLong()
        }
        return out
    }

    fun intervalsToJson(m: Map<String, Long>): String = JSONObject(m as Map<*, *>).toString()

    /** The service re-reads the intent extra; anything invalid becomes "no intervals". */
    fun intervalsFromJson(s: String?): Map<String, Long> =
        try { if (s == null) emptyMap() else parseIntervals(JSONObject(s)) } catch (e: Exception) { emptyMap() }

    // ------------------------------------------------------------------ native → JS

    private fun msg(type: String, fill: JSONObject.() -> Unit) =
        JSONObject().put("v", VERSION).put("type", type).apply(fill).toString()

    fun ok(id: String, result: Any?) = msg("rec.reply") { put("id", id); put("ok", true); put("result", result ?: JSONObject.NULL) }
    fun fail(id: String?, code: String, message: String) = msg("rec.reply") {
        put("id", id ?: JSONObject.NULL); put("ok", false); put("code", code); put("message", message)
    }
    fun state(s: JSONObject) = msg("rec.state") { put("state", s) }
    fun warning(kind: String, text: String) = msg("rec.warning") { put("kind", kind); put("text", text) }
    fun refused(code: String, message: String) = msg("rec.refused") { put("code", code); put("message", message) }
    fun raw(sessionId: String, rows: List<RawRow>) = msg("rec.raw") {
        put("sessionId", sessionId); put("rows", JSONArray(rows.map { rawJson(it) }))
    }

    fun snapshotJson(s: RecorderSnapshot) = JSONObject()
        .put("sessionId", s.sessionId ?: JSONObject.NULL)
        .put("state", s.state)
        .put("pauseReason", s.pauseReason ?: JSONObject.NULL)
        .put("stopReason", s.stopReason ?: JSONObject.NULL)
        .put("storedStatus", s.storedStatus ?: JSONObject.NULL)
        .put("finalWriteFailed", s.finalWriteFailed)
        .put("responses", s.responses)
        .put("committedRaw", s.committedRaw)
        .put("startedAtMs", s.startedAtMs ?: JSONObject.NULL)
        .put("adapter", s.adapter ?: JSONObject.NULL)
        .put("warnings", JSONArray(s.warnings))
        .put("linkLosses", s.linkLosses)
        .put("lateGaps", s.lateGaps)

    fun sessionJson(r: SessionRow) = JSONObject()
        .put("id", r.id)
        .put("acq", r.acq)
        .put("source", r.source)
        .put("profile", r.profile)
        .put("car", r.car)
        .put("appVersion", r.appVersion)
        .put("status", r.status)
        .put("stopReason", r.stopReason ?: JSONObject.NULL)
        .put("startedAtMs", r.startedAtMs)
        .put("endedAtMs", r.endedAtMs ?: JSONObject.NULL)
        .put("lastHeartbeatMs", r.lastHeartbeatMs)
        .put("committed", JSONObject().put("raw", r.committed.raw).put("samples", r.committed.samples).put("events", r.committed.events))
        .put("lost", JSONObject().put("raw", r.lost.raw).put("samples", r.lost.samples).put("events", r.lost.events))
        .put("incompleteReasons", JSONArray(r.incompleteReasons))
        .put("meta", parseOr(r.metaJson))
        .put("manifest", r.manifestJson?.let { parseOr(it) } ?: JSONObject.NULL)

    fun rawJson(r: RawRow) = JSONObject()
        .put("seq", r.seq)
        .put("jobKey", r.jobKey)
        .put("requestSentMs", r.requestSentMs)
        .put("requestSentMono", r.requestSentMono)
        .put("responseEndMs", r.responseEndMs)
        .put("responseEndMono", r.responseEndMono)
        .put("outcome", r.outcome)
        .put("errorText", r.errorText ?: JSONObject.NULL)
        .put("payloadHex", r.payloadHex ?: JSONObject.NULL)

    fun eventJson(e: EventRow) = JSONObject()
        .put("seq", e.seq)
        .put("t", e.hostTimeMs)
        .put("mono", e.monoMs)
        .put("type", e.type)
        .put("detail", parseOr(e.detailJson))

    private fun parseOr(s: String): Any = try { JSONObject(s) } catch (e: JSONException) { JSONObject().put("unparsed", s) }
}
