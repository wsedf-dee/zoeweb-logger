package io.github.wsedfdee.zoeweblogger.serial

import org.json.JSONException
import org.json.JSONObject

/**
 * Messages of the USB serial transport channel (`ZoeWebUsb`), protocol v1.
 * JS → native: usb.connect {baud}, usb.write {id, data}, usb.disconnect.
 * Native → JS: usb.connected {info, device}, usb.error {message}, usb.writeResult
 * {id, ok, code?, reason?}, usb.data {data}, usb.closed {reason}.
 * Mirrors js/platform/android-usb.js. Carries ELM327 text only; every write is
 * checked by [ReadOnlyFilter] before it reaches the port.
 */
object SerialProtocol {
    const val VERSION = 1
    /** Same choices as the ZoeWeb "Serial baud rate" setting (js/main.js). */
    val BAUD_RATES = setOf(9600, 38400, 115200, 230400)
    const val MAX_WRITE_CHARS = 256
    private val ID = Regex("[A-Za-z0-9-]{1,40}")

    class ProtocolException(message: String) : Exception(message)

    sealed class Message {
        data class Connect(val baud: Int) : Message()
        data class Write(val id: String, val data: String) : Message()
        object Disconnect : Message()
    }

    fun parse(json: String?): Message {
        if (json == null || json.length > 4096) throw ProtocolException("missing or oversized message")
        val o = try { JSONObject(json) } catch (e: JSONException) { throw ProtocolException("not JSON") }
        if (o.optInt("v", -1) != VERSION) throw ProtocolException("unsupported protocol version")
        return when (o.optString("type")) {
            "usb.connect" -> {
                val baud = o.optInt("baud", -1)
                if (baud !in BAUD_RATES) throw ProtocolException("baud rate $baud not allowed")
                Message.Connect(baud)
            }
            "usb.write" -> {
                val id = o.optString("id")
                if (!ID.matches(id)) throw ProtocolException("invalid write id")
                val data = o.opt("data") as? String ?: throw ProtocolException("write data must be text")
                if (data.isEmpty() || data.length > MAX_WRITE_CHARS) throw ProtocolException("write data length out of range")
                Message.Write(id, data)
            }
            "usb.disconnect" -> Message.Disconnect
            else -> throw ProtocolException("unknown message type")
        }
    }

    private fun msg(type: String, fill: JSONObject.() -> Unit = {}) =
        JSONObject().put("v", VERSION).put("type", type).apply(fill).toString()

    fun connected(info: String, device: String) = msg("usb.connected") { put("info", info); put("device", device) }
    fun error(message: String) = msg("usb.error") { put("message", message) }
    fun writeOk(id: String) = msg("usb.writeResult") { put("id", id); put("ok", true) }
    fun writeRejected(id: String, code: String, reason: String) =
        msg("usb.writeResult") { put("id", id); put("ok", false); put("code", code); put("reason", reason) }
    fun data(text: String) = msg("usb.data") { put("data", text) }
    fun closed(reason: String) = msg("usb.closed") { put("reason", reason) }
}
