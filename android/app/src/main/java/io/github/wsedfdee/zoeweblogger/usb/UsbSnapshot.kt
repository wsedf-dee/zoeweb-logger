package io.github.wsedfdee.zoeweblogger.usb

import io.github.wsedfdee.zoeweblogger.serial.SerialStatus
import java.util.Locale

/**
 * What the USB Diagnostics view shows about one attached device, read from the
 * Android USB descriptors. Pure data so formatting/redaction is unit-tested.
 *
 * The USB serial number is deliberately NOT part of this model: it is never
 * read, so it can be neither shown nor exported.
 */
data class UsbDeviceSnapshot(
    val deviceName: String,
    val vendorId: Int,
    val productId: Int,
    val deviceClass: Int,
    val deviceSubclass: Int,
    val deviceProtocol: Int,
    val manufacturerName: String?,
    val productName: String?,
    val deviceRelease: String?,
    val hasPermission: Boolean,
    val interfaces: List<UsbInterfaceSnapshot>,
    val driver: DriverMatch,
)

data class UsbInterfaceSnapshot(
    val id: Int,
    val alternateSetting: Int,
    val interfaceClass: Int,
    val interfaceSubclass: Int,
    val interfaceProtocol: Int,
    val endpoints: List<UsbEndpointSnapshot>,
)

data class UsbEndpointSnapshot(
    val address: Int,
    val directionIn: Boolean,
    val type: Int,
    val maxPacketSize: Int,
    val interval: Int,
)

/** Result of usb-serial-for-android's probe. Probe only: no port is ever opened. */
sealed class DriverMatch {
    data class Found(val driverName: String, val portCount: Int) : DriverMatch()
    object None : DriverMatch()
    data class Error(val message: String) : DriverMatch()
}

/** Environment lines for the report (no phone identifiers such as serial/IMEI/Android ID). */
data class ReportEnvironment(
    val appVersion: String,
    val androidRelease: String,
    val sdkInt: Int,
    val manufacturer: String,
    val model: String,
    val webViewVersion: String?,
    val usbHostFeature: Boolean,
)

object UsbReport {
    /** The app's serial session (Phase B transport), as shown in the view and the report. */
    fun serialStatus(s: SerialStatus.Snapshot): String = buildString {
        if (!s.open && s.linesSent == 0L && s.linesRejected == 0L && s.lastClose == null) {
            appendLine("Serial session: no serial port has been opened since the app started; nothing was sent.")
            return@buildString
        }
        appendLine("Serial session: ${if (s.open) "OPEN" else "closed (${s.lastClose ?: "—"})"}, device ${s.device ?: "—"} @ ${s.baud ?: "—"} Bd")
        appendLine("Since the app started: lines sent ${s.linesSent}; lines blocked by the read-only filter ${s.linesRejected}")
        s.lastRejection?.let { appendLine("Last blocked: $it") }
    }

    fun hex4(v: Int) = String.format(Locale.ROOT, "0x%04X", v and 0xFFFF)
    fun hex2(v: Int) = String.format(Locale.ROOT, "0x%02X", v and 0xFF)

    fun classLabel(c: Int): String = when (c) {
        0x00 -> "per-interface"
        0x02 -> "CDC (communications)"
        0x03 -> "HID"
        0x08 -> "mass storage"
        0x09 -> "hub"
        0x0A -> "CDC data"
        0xE0 -> "wireless"
        0xEF -> "miscellaneous"
        0xFF -> "vendor specific"
        else -> "class ${hex2(c)}"
    }

    fun endpointType(t: Int): String = when (t) {
        0 -> "control"
        1 -> "isochronous"
        2 -> "bulk"
        3 -> "interrupt"
        else -> "type $t"
    }

    fun driverLabel(d: DriverMatch): String = when (d) {
        is DriverMatch.Found -> "candidate ${d.driverName}, ${d.portCount} port(s) — probe only, this view never opens it"
        DriverMatch.None -> "no usb-serial-for-android driver matches"
        is DriverMatch.Error -> "probe error: ${d.message}"
    }

    /** Human-readable block for one device (used in the view and in the report). */
    fun describe(d: UsbDeviceSnapshot): String = buildString {
        appendLine("VID:PID ${hex4(d.vendorId)}:${hex4(d.productId)}")
        appendLine("Manufacturer: ${d.manufacturerName ?: "—"}")
        appendLine("Product: ${d.productName ?: "—"}")
        appendLine("Device release (bcdDevice): ${d.deviceRelease ?: "—"}")
        appendLine("Device class: ${classLabel(d.deviceClass)} (sub ${hex2(d.deviceSubclass)}, proto ${hex2(d.deviceProtocol)})")
        appendLine("Device path: ${d.deviceName}")
        appendLine("Permission: ${if (d.hasPermission) "granted" else "not granted"}")
        appendLine("Serial number: not read (privacy)")
        appendLine("Driver: ${driverLabel(d.driver)}")
        appendLine("Interfaces: ${d.interfaces.size}")
        for (i in d.interfaces) {
            appendLine(
                "  #${i.id} alt ${i.alternateSetting}: ${classLabel(i.interfaceClass)} " +
                    "(sub ${hex2(i.interfaceSubclass)}, proto ${hex2(i.interfaceProtocol)}), ${i.endpoints.size} endpoint(s)",
            )
            for (e in i.endpoints) {
                appendLine(
                    "    EP ${hex2(e.address)} ${if (e.directionIn) "IN " else "OUT"} ${endpointType(e.type)}, " +
                        "max packet ${e.maxPacketSize}, interval ${e.interval}",
                )
            }
        }
    }.trimEnd()

    /**
     * The opt-in diagnostic report. Contains descriptors and environment only;
     * no USB serial number (never read), no phone serial/IMEI/Android ID, no VIN,
     * no recorded data.
     */
    fun redactedReport(
        env: ReportEnvironment,
        devices: List<UsbDeviceSnapshot>,
        generatedUtc: String,
        serial: SerialStatus.Snapshot = SerialStatus.Snapshot(),
    ): String = buildString {
        appendLine("ZoeWeb Logger — USB diagnostics report (redacted)")
        appendLine("Generated (UTC): $generatedUtc")
        appendLine("App: ${env.appVersion}")
        appendLine("Android: ${env.androidRelease} (API ${env.sdkInt})")
        appendLine("Phone: ${env.manufacturer} ${env.model}")
        appendLine("WebView: ${env.webViewVersion ?: "unknown"}")
        appendLine("USB host feature: ${if (env.usbHostFeature) "yes" else "no"}")
        appendLine("Redacted: USB serial numbers are never read; no phone identifiers are included.")
        append(serialStatus(serial))
        appendLine()
        if (devices.isEmpty()) appendLine("No USB devices attached.")
        devices.forEachIndexed { n, d ->
            appendLine("--- Device ${n + 1} ---")
            appendLine(describe(d))
            appendLine()
        }
    }.trimEnd() + "\n"
}
