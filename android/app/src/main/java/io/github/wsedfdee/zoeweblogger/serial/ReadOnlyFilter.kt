package io.github.wsedfdee.zoeweblogger.serial

import java.util.Locale

/**
 * Hard read-only filter for everything the app writes to the ELM327 adapter.
 *
 * Every text line passes through [check] before it may reach the USB port. The
 * rules are fixed in this file: nothing from the WebView can configure or bypass
 * them. They mirror `js/logger/guard.js` (`classifyRequest`); the shared vectors
 * in `test/fixtures/readonly-filter-vectors.json` are checked against both.
 *
 * Allowed:
 *  - an empty line (ends `atma` monitoring),
 *  - AT commands on [AT_ALLOW] (init, addressing, passive monitoring and
 *    harmless identification used by `js/device/elm327.js`),
 *  - an ISO-TP single frame (CAF0 framing: PCI byte + payload) whose payload is
 *    a read: service 21 with 1 data byte or 22 with 2 data bytes.
 * Everything else is rejected, including multi-frame requests, the 10 C0 ECU
 * probe and every write/clear/reset/session/security/IO/routine/transfer/
 * tester-present/DTC-setting service.
 */
object ReadOnlyFilter {

    const val MAX_LINE_CHARS = 32

    enum class Code {
        EMPTY_LINE, AT_ALLOWED, READ_REQUEST,
        AT_NOT_ALLOWED, MALFORMED_LINE, LINE_TOO_LONG, MULTI_FRAME,
        MALFORMED_REQUEST, PLACEHOLDER_REQUEST, FORBIDDEN_SERVICE, UNKNOWN_SERVICE,
    }

    data class Decision(val allowed: Boolean, val code: Code, val reason: String)

    /** Same table as ALLOWED_SERVICES in js/logger/guard.js: service → request hex length. */
    private val ALLOWED_SERVICES = mapOf("21" to 4, "22" to 6)

    /** Same keys as FORBIDDEN_SERVICES in js/logger/guard.js. */
    val FORBIDDEN_SERVICES: Set<String> = setOf(
        "04", "10", "11", "14", "17", "18", "19", "27", "28", "2e", "2f",
        "30", "31", "34", "35", "36", "37", "3b", "3d", "3e", "85",
    )

    private const val HEX3 = "[0-9a-f]{3}"
    private const val HEX8 = "[0-9a-f]{8}"

    /** AT commands (lower case, without spaces, without the "at" prefix). */
    private val AT_ALLOW: List<Regex> = listOf(
        "ws", "d", "i", "@1", "dp", "rv",          // reset to defaults, identification, voltage
        "e0", "s0", "h0", "h1", "l0", "al", "caf0", // output format (echo, spaces, headers, linefeeds)
        "ar", "ma",                                 // auto receive, passive monitor
        "sp6", "sp7",                               // ISO 15765-4 CAN 11 / 29 bit, 500 kbit/s
        "fcsm1", "fcsd300000",                      // flow control: user mode, "clear to send" only
        "sh$HEX3", "sh[0-9a-f]{6}",                 // request header (11 bit / low 3 bytes of 29 bit)
        "cp[0-9a-f]{2}",                            // 29-bit priority byte
        "cra$HEX3", "cra$HEX8",                     // receive filter (exact id, no wildcards)
        "fcsh$HEX3", "fcsh$HEX8",                   // flow-control header
    ).map { Regex(it) }

    /** Classify a raw request payload like guard.js classifyRequest(). */
    fun classifyRequest(requestHex: String): Decision {
        val req = requestHex.trim().lowercase(Locale.ROOT)
        if (req == "999999") return deny(Code.PLACEHOLDER_REQUEST, "CanZE placeholder request (999999)")
        if (!req.matches(Regex("[0-9a-f]+")) || req.length % 2 != 0 || req.length < 2) {
            return deny(Code.MALFORMED_REQUEST, "malformed request \"$requestHex\"")
        }
        val service = req.substring(0, 2)
        if (service in FORBIDDEN_SERVICES) return deny(Code.FORBIDDEN_SERVICE, "service 0x${service.uppercase(Locale.ROOT)} is forbidden")
        val len = ALLOWED_SERVICES[service]
            ?: return deny(Code.UNKNOWN_SERVICE, "service 0x${service.uppercase(Locale.ROOT)} is not on the read-only allow-list")
        if (req.length != len) return deny(Code.MALFORMED_REQUEST, "service 0x${service.uppercase(Locale.ROOT)} request must be ${len / 2} bytes")
        return Decision(true, Code.READ_REQUEST, "read 0x${service.uppercase(Locale.ROOT)}")
    }

    /** Check one line as written to the adapter, without its trailing CR. */
    fun check(line: String): Decision {
        if (line.length > MAX_LINE_CHARS) return deny(Code.LINE_TOO_LONG, "line longer than $MAX_LINE_CHARS characters")
        if (line.any { it.code < 0x20 || it.code > 0x7e }) return deny(Code.MALFORMED_LINE, "control or non-ASCII character")
        // the ELM327 ignores spaces and letter case
        val l = line.replace(" ", "").lowercase(Locale.ROOT)
        if (l.isEmpty()) return Decision(true, Code.EMPTY_LINE, "empty line")
        if (l.startsWith("at")) {
            val cmd = l.substring(2)
            return if (AT_ALLOW.any { it.matches(cmd) }) Decision(true, Code.AT_ALLOWED, "AT ${cmd.uppercase(Locale.ROOT)}")
            else deny(Code.AT_NOT_ALLOWED, "AT command \"$line\" is not on the allow-list")
        }
        if (!l.matches(Regex("[0-9a-f]+")) || l.length % 2 != 0) return deny(Code.MALFORMED_LINE, "not an AT command and not a hex frame")
        val pci = l[0]
        if (pci != '0') return deny(Code.MULTI_FRAME, "only ISO-TP single frames may be sent (PCI type $pci)")
        val n = l[1].digitToInt(16)
        if (n == 0 || l.length != 2 + 2 * n) return deny(Code.MALFORMED_LINE, "single-frame length byte does not match the data")
        return classifyRequest(l.substring(2))
    }

    /**
     * Check text as JS hands it to the transport: lines separated by CR. The
     * text must end with CR (the driver always terminates its commands).
     * Returns the lines to write, or the first rejection.
     */
    fun checkText(text: String): Pair<List<String>, Decision?> {
        if (!text.endsWith("\r")) return emptyList<String>() to deny(Code.MALFORMED_LINE, "text must end with CR")
        val lines = text.dropLast(1).split('\r')
        for (line in lines) {
            val d = check(line)
            if (!d.allowed) return emptyList<String>() to d
        }
        return lines to null
    }

    private fun deny(code: Code, reason: String) = Decision(false, code, reason)
}
