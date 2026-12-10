package io.github.wsedfdee.zoeweblogger.export

import org.json.JSONObject

/**
 * Export-only message protocol between the web app (js/platform/android.js)
 * and [ExportChannel]. Pure Kotlin + org.json so it is unit-tested on the JVM.
 *
 * Web → native:  export.begin {fileName, mime} | export.chunk {seq, data}
 *                | export.end {chunks} | export.abort
 * Native → web:  export.ready | export.ack {seq} | export.done {bytes}
 *                | export.cancelled | export.error {message}
 *
 * The protocol carries text file content only. It has no message type for USB,
 * serial, ELM327 or ECU traffic, and unknown types are rejected.
 */
object ExportProtocol {
    const val VERSION = 1
    const val MAX_CHUNK_CHARS = 256 * 1024
    const val MAX_TOTAL_BYTES = 512L * 1024 * 1024
    const val MAX_MESSAGE_CHARS = MAX_CHUNK_CHARS + 4096
    const val MAX_FILE_NAME = 120

    /** MIME type → file extension that must end the saved file name. */
    val ALLOWED_MIME = mapOf(
        "text/csv" to ".csv",
        "application/x-ndjson" to ".jsonl",
        "application/jsonl" to ".jsonl",
    )

    private val ID_PATTERN = Regex("^[A-Za-z0-9_-]{1,64}$")

    sealed class Message {
        abstract val id: String

        data class Begin(override val id: String, val fileName: String, val mime: String) : Message()
        data class Chunk(override val id: String, val seq: Int, val data: String) : Message()
        data class End(override val id: String, val chunks: Int) : Message()
        data class Abort(override val id: String) : Message()
    }

    class ProtocolException(message: String) : Exception(message)

    /** Parse and validate one message from the web side; throws [ProtocolException]. */
    fun parse(raw: String?): Message {
        if (raw == null) throw ProtocolException("empty message")
        if (raw.length > MAX_MESSAGE_CHARS) throw ProtocolException("message too large")
        val o = try {
            JSONObject(raw)
        } catch (e: Exception) {
            throw ProtocolException("not JSON")
        }
        if (o.optInt("v", -1) != VERSION) throw ProtocolException("unsupported protocol version")
        val id = o.optString("id", "")
        if (!ID_PATTERN.matches(id)) throw ProtocolException("bad id")
        return when (o.optString("type")) {
            "export.begin" -> {
                val mime = o.optString("mime")
                if (mime !in ALLOWED_MIME) throw ProtocolException("export type not allowed")
                Message.Begin(id, sanitizeFileName(o.optString("fileName"), mime), mime)
            }
            "export.chunk" -> {
                val seq = o.optInt("seq", -1)
                if (seq < 0) throw ProtocolException("bad seq")
                if (!o.has("data") || o.isNull("data")) throw ProtocolException("missing data")
                val data = o.get("data") as? String ?: throw ProtocolException("data must be text")
                if (data.length > MAX_CHUNK_CHARS) throw ProtocolException("chunk too large")
                Message.Chunk(id, seq, data)
            }
            "export.end" -> {
                val n = o.optInt("chunks", -1)
                if (n < 0) throw ProtocolException("bad chunk count")
                Message.End(id, n)
            }
            "export.abort" -> Message.Abort(id)
            else -> throw ProtocolException("unknown message type")
        }
    }

    /**
     * A safe suggested file name: no path parts, control or reserved characters,
     * bounded length, and the extension that matches [mime].
     */
    fun sanitizeFileName(name: String?, mime: String): String {
        val ext = ALLOWED_MIME[mime] ?: throw ProtocolException("export type not allowed")
        var base = (name ?: "").substringAfterLast('/').substringAfterLast('\\')
        base = base.map { c -> if (c.isLetterOrDigit() && c.code < 128 || c in "._-+() ") c else '_' }.joinToString("")
        base = base.trim().trimStart('.')
        if (base.lowercase().endsWith(ext)) base = base.dropLast(ext.length)
        base = base.trimEnd('.', ' ')
        if (base.isEmpty()) base = "zoeweb-export"
        base = base.take(MAX_FILE_NAME - ext.length)
        return base + ext
    }

    private fun reply(id: String, type: String, fill: JSONObject.() -> Unit = {}): String =
        JSONObject().put("v", VERSION).put("id", id).put("type", type).apply(fill).toString()

    fun ready(id: String) = reply(id, "export.ready")
    fun ack(id: String, seq: Int) = reply(id, "export.ack") { put("seq", seq) }
    fun done(id: String, bytes: Long) = reply(id, "export.done") { put("bytes", bytes) }
    fun cancelled(id: String) = reply(id, "export.cancelled")
    fun error(id: String, message: String) = reply(id, "export.error") { put("message", message) }
}

/**
 * Bookkeeping for one transfer: enforces chunk order, the total size limit and
 * the final chunk count. Pure, so it is unit-tested; [ExportChannel] does the I/O.
 */
class ExportTransfer(val id: String, val fileName: String, val mime: String) {
    var nextSeq = 0
        private set
    var bytes = 0L
        private set

    /** Validate the next chunk and return its UTF-8 bytes; throws on any violation. */
    fun accept(chunk: ExportProtocol.Message.Chunk): ByteArray {
        if (chunk.id != id) throw ExportProtocol.ProtocolException("wrong transfer")
        if (chunk.seq != nextSeq) throw ExportProtocol.ProtocolException("chunk out of order")
        val b = chunk.data.toByteArray(Charsets.UTF_8)
        if (bytes + b.size > ExportProtocol.MAX_TOTAL_BYTES) throw ExportProtocol.ProtocolException("export too large")
        bytes += b.size
        nextSeq++
        return b
    }

    fun finish(end: ExportProtocol.Message.End) {
        if (end.id != id) throw ExportProtocol.ProtocolException("wrong transfer")
        if (end.chunks != nextSeq) throw ExportProtocol.ProtocolException("chunk count mismatch")
    }
}
