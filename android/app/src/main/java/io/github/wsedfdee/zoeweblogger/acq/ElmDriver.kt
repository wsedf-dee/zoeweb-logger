package io.github.wsedfdee.zoeweblogger.acq

import io.github.wsedfdee.zoeweblogger.recording.store.Outcome
import io.github.wsedfdee.zoeweblogger.recording.store.RawRow
import java.util.Locale

/** Where an ISO-TP request goes: as in js/core/ecus.js (from = responses, to = requests). */
data class IsoTpTarget(val fromIdHex: String, val toIdHex: String, val isExtended: Boolean)

/**
 * One finished job, raw (B2 raw-first: decoding stays in JS, `fields.js`).
 * [sentAt] is null when the request line was never written (addressing failed).
 */
data class Exchange(
    val outcome: String,
    val startedAt: Stamp,
    val sentAt: Stamp?,
    val endAt: Stamp,
    val payloadHex: String? = null,
    val errorText: String? = null,
    val nrc: String? = null,
) {
    fun toRawRow(seq: Long, jobKey: String): RawRow {
        val sent = sentAt ?: startedAt
        return RawRow(
            seq = seq, jobKey = jobKey,
            requestSentMs = sent.wallMs, requestSentMono = sent.monoMs,
            responseEndMs = endAt.wallMs, responseEndMono = endAt.monoMs,
            outcome = outcome, errorText = errorText, payloadHex = payloadHex,
        )
    }
}

/** An AT command got no usable answer (JS: `ElmError` from `_cmdOk`). */
class ElmCommandException(message: String) : Exception(message)

/**
 * The subset of `js/device/elm327.js` the logger uses, ported line by line:
 * the same init sequence, the same addressing cache (`_lastId`, `_lastWasFree`,
 * `_lastWasExtended`), the same free-frame capture (`atcra` + `atma` + empty
 * line) and the same CAF0 response assembly. The shared transcripts in
 * `test/fixtures/elm-transcripts.json` check that both drivers write the same
 * lines and reach the same result.
 *
 * Differences, all on the safe side:
 *  - only single-frame requests (the read-only filter refuses anything else);
 *  - results are values ([Exchange] with an outcome) instead of exceptions;
 *    only link problems throw;
 *  - after the prompt `>` nothing more can arrive, so it does not wait a second
 *    time for frames when the prompt came without one (JS waits once more);
 *  - a single frame shorter than its length byte is an error (JS returns it short).
 *
 * Blocking: call it from one acquisition thread only.
 */
class ElmDriver(private val link: ElmLink, private val clock: AcqClock) {

    var initialized = false
        private set
    private var lastId = ""
    private var lastWasFree = false
    private var lastWasExtended = false

    private fun send(cmd: String, timeoutMs: Long = AT_TIMEOUT_MS, test: (String) -> Boolean = PROMPT): Pair<Stamp, Reply> {
        val sent = link.send(cmd)
        return sent to link.await(timeoutMs, test)
    }

    /** JS `_drain`: a bare CR, wait, swallow whatever arrived. Write errors are ignored, as in JS. */
    private fun drain(ms: Long = 350) {
        try {
            link.send("")
        } catch (e: LinkCancelledException) {
            throw e
        } catch (_: LinkException) {
        }
        clock.sleepMs(ms)
        link.clear()
    }

    private fun cmdOk(cmd: String, retries: Int = 0): Reply {
        var last = ""
        for (i in 0..retries) {
            val (_, r) = send(cmd)
            if (r.text.uppercase(Locale.ROOT).contains("OK") || r.text.contains('>')) return r
            last = r.text
            drain()
        }
        throw ElmCommandException("ELM rejected \"$cmd\": ${last.trim().ifEmpty { "no answer" }}")
    }

    /** JS `init()`. Throws [ElmCommandException] or a [LinkException]. */
    fun init(onProgress: (String) -> Unit = {}) {
        initialized = false
        lastId = ""
        onProgress("Waking the link…")
        drain(600)
        drain(300)
        onProgress("Resetting dongle…")
        send("atws", 4000)
        send("atd", 1500)
        drain(200)
        for (c in INIT_COMMANDS) {
            onProgress("Init: $c")
            cmdOk(c, 2)
        }
        initialized = true
        onProgress("Dongle ready")
    }

    /** JS `requestFreeFrame()`: passively capture one frame with an 11-bit id. */
    fun requestFreeFrame(idHex: String, timeoutMs: Long = FREE_FRAME_TIMEOUT_MS): Exchange {
        check(initialized) { "not initialized" }
        val id = idHex.lowercase(Locale.ROOT)
        val started = clock.stamp()
        var sent: Stamp? = null
        try {
            try {
                cmdOk(cra(id))
            } catch (e: ElmCommandException) {
                return Exchange(Outcome.ERROR, started, null, clock.stamp(), errorText = e.message)
            }
            lastWasFree = true
            lastId = ""
            sent = link.send(MONITOR)
            val resp = link.await(timeoutMs, HEX_LINE)
            // stop the monitor and swallow the leftovers (errors ignored, as in JS)
            try {
                send(STOP_MONITOR, 300)
            } catch (_: LinkException) {
            }
            val line = resp.text.split(LINE_SPLIT).map { it.trim().replace(WS, "") }.firstOrNull { HEX_ONLY.matches(it) }
                ?: return Exchange(Outcome.NO_DATA, started, sent, resp.at, errorText = "no frame captured for id $id")
            return Exchange(Outcome.OK, started, sent, resp.at, payloadHex = line.lowercase(Locale.ROOT))
        } catch (e: LinkCancelledException) {
            return discarded(started, sent)
        }
    }

    /** JS `requestIsoTp()` for single-frame read requests. */
    fun requestIsoTp(target: IsoTpTarget, requestId: String, timeoutMs: Long = ISOTP_TIMEOUT_MS): Exchange {
        check(initialized) { "not initialized" }
        val req = requestId.lowercase(Locale.ROOT)
        require(req.length in 2..14 && req.length % 2 == 0) { "only single-frame requests are sent" }
        val started = clock.stamp()
        var sent: Stamp? = null
        try {
            try {
                address(target)
            } catch (e: ElmCommandException) {
                return Exchange(Outcome.ERROR, started, null, clock.stamp(), errorText = e.message)
            }
            sent = link.send(requestLine(req))
            val first = link.await(timeoutMs, PROMPT)
            return assemble(first, req, timeoutMs, started, sent)
        } catch (e: LinkCancelledException) {
            return discarded(started, sent)
        }
    }

    private fun address(t: IsoTpTarget) {
        if (lastWasFree) {
            cmdOk(AUTO_RECEIVE)
            lastWasFree = false
            lastId = ""
        }
        if (lastId == t.fromIdHex) return
        if (t.isExtended) {
            if (!lastWasExtended) {
                cmdOk(PROTOCOL_29)
                lastWasExtended = true
            }
            cmdOk(cp(t.toIdHex))
            cmdOk(sh(t.toIdHex))
        } else {
            if (lastWasExtended || lastId == "") {
                cmdOk(PROTOCOL_11)
                lastWasExtended = false
            }
            cmdOk(sh(t.toIdHex))
        }
        cmdOk(cra(t.fromIdHex))
        cmdOk(fcsh(t.toIdHex))
        lastId = t.fromIdHex
    }

    private fun assemble(r0: Reply, req: String, timeoutMs: Long, started: Stamp, sent: Stamp): Exchange {
        var r = r0
        var text = r.text
        var lines = clean(text)
        if (lines.any { it.contains("canerror") }) return err(started, sent, r.at, "CAN ERROR (car asleep or wrong car type?)")
        var first = lines.firstOrNull { FRAME_START.containsMatchIn(it) }
        // frames may still be on their way: wait for the prompt (only if it has not come yet)
        if ((first == null || first[0] == '1') && !text.contains('>')) {
            val more = link.await(timeoutMs, PROMPT)
            r = more
            text += more.text
            lines = lines + clean(more.text)
            if (first == null) first = lines.firstOrNull { FRAME_START.containsMatchIn(it) }
        }
        if (lines.any { it.contains("canerror") }) return err(started, sent, r.at, "CAN ERROR (car asleep or wrong car type?)")
        if (first == null) {
            return when {
                lines.any { it.contains("nodata") } -> Exchange(Outcome.NO_DATA, started, sent, r.at, errorText = "NO DATA")
                !text.contains('>') && lines.isEmpty() -> Exchange(Outcome.TIMEOUT, started, sent, r.at, errorText = "no answer within $timeoutMs ms")
                else -> err(started, sent, r.at, "empty/invalid answer: \"${text.trim().take(60)}\"")
            }
        }
        val payload: String
        if (first[0] == '0') {                                   // single frame
            val n = first[1].digitToInt(16)
            val p = first.substring(2).take(n * 2)
            if (p.length < n * 2) return Exchange(Outcome.ERROR, started, sent, r.at, payloadHex = p, errorText = "single frame truncated: got ${p.length / 2}/$n bytes")
            payload = p
        } else {                                                 // first + consecutive frames
            if (first.length < 4) return err(started, sent, r.at, "malformed first frame")
            val expected = first.substring(1, 4).toInt(16)
            val sb = StringBuilder(first.substring(4))
            for (l in lines) {
                if (l == first || !CONSECUTIVE.containsMatchIn(l)) continue
                sb.append(l.substring(2))
            }
            val p = sb.toString().take(expected * 2)
            if (p.length < expected * 2) {
                return Exchange(Outcome.ERROR, started, sent, r.at, payloadHex = p, errorText = "ISO-TP rx incomplete: got ${p.length / 2}/$expected bytes")
            }
            payload = p
        }
        if (payload.startsWith("7f")) {
            val nrc = payload.substring(4.coerceAtMost(payload.length), 6.coerceAtMost(payload.length))
            return Exchange(
                Outcome.NRC, started, sent, r.at, payloadHex = payload, nrc = nrc,
                errorText = "ECU refused $req (${NRC_TEXT[nrc] ?: "NRC 0x$nrc"})",
            )
        }
        return Exchange(Outcome.OK, started, sent, r.at, payloadHex = payload)
    }

    private fun err(started: Stamp, sent: Stamp?, at: Stamp, text: String) = Exchange(Outcome.ERROR, started, sent, at, errorText = text)

    private fun discarded(started: Stamp, sent: Stamp?) =
        Exchange(Outcome.DISCARDED, started, sent, clock.stamp(), errorText = "abandoned at stop")

    companion object {
        const val AT_TIMEOUT_MS = 2500L
        const val FREE_FRAME_TIMEOUT_MS = 1200L
        const val ISOTP_TIMEOUT_MS = 3000L

        /** The JS init list, in order. */
        val INIT_COMMANDS = listOf("ate0", "ats0", "ath0", "atl0", "atal", "atcaf0", "atfcsh77b", "atfcsd300000", "atfcsm1", "atsp6")

        const val MONITOR = "atma"
        const val STOP_MONITOR = ""
        const val AUTO_RECEIVE = "atar"
        const val PROTOCOL_11 = "atsp6"
        const val PROTOCOL_29 = "atsp7"
        fun cra(id: String) = "atcra$id"
        fun fcsh(to: String) = "atfcsh$to"
        fun sh(to: String) = if (to.length > 3) "atsh${to.substring(2)}" else "atsh$to"
        fun cp(to: String) = "atcp${to.substring(0, 2)}"
        fun requestLine(req: String) = "0" + (req.length / 2).toString(16) + req

        /** Every line the driver can write for [target] / [requestId]; checked by the plan validation. */
        fun linesForIsoTp(target: IsoTpTarget, requestId: String): List<String> =
            listOf(AUTO_RECEIVE) +
                (if (target.isExtended) listOf(PROTOCOL_29, cp(target.toIdHex)) else listOf(PROTOCOL_11)) +
                listOf(sh(target.toIdHex), cra(target.fromIdHex), fcsh(target.toIdHex), requestLine(requestId))

        fun linesForFreeFrame(id: String): List<String> = listOf(cra(id), MONITOR, STOP_MONITOR)

        private val PROMPT: (String) -> Boolean = { it.contains('>') }
        private val HEX_LINE_RE = Regex("(^|[\\r\\n])[0-9a-fA-F]{2,}[\\r\\n]")
        private val HEX_LINE: (String) -> Boolean = { HEX_LINE_RE.containsMatchIn(it) }
        private val HEX_ONLY = Regex("[0-9a-fA-F]{2,}")
        private val LINE_SPLIT = Regex("[\\r\\n]+")
        private val WS = Regex("\\s")
        private val FRAME_START = Regex("^[01][0-9a-f]")
        private val CONSECUTIVE = Regex("^2[0-9a-f]")

        private fun clean(text: String): List<String> = text.split(LINE_SPLIT)
            .map { it.trim().replace(WS, "").lowercase(Locale.ROOT) }
            .filter { it.isNotEmpty() && it != ">" && it != "ok" }

        private val NRC_TEXT = mapOf(
            "10" to "general reject", "11" to "service not supported", "12" to "sub-function not supported",
            "13" to "incorrect message length", "22" to "conditions not correct", "31" to "request out of range",
            "33" to "security access denied", "35" to "invalid key", "7f" to "service not supported in active session",
            "78" to "response pending",
        )
    }
}
