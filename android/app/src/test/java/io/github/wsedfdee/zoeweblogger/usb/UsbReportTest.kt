package io.github.wsedfdee.zoeweblogger.usb

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UsbReportTest {
    // Synthetic descriptors for formatting tests only — NOT the vLinker FS's real IDs.
    private val device = UsbDeviceSnapshot(
        deviceName = "/dev/bus/usb/001/002",
        vendorId = 0x1234, productId = 0xABCD,
        deviceClass = 0, deviceSubclass = 0, deviceProtocol = 0,
        manufacturerName = "TestVendor", productName = "TestAdapter", deviceRelease = "2.00",
        hasPermission = false,
        interfaces = listOf(
            UsbInterfaceSnapshot(
                0, 0, 0xFF, 0, 0,
                listOf(UsbEndpointSnapshot(0x81, true, 2, 64, 0), UsbEndpointSnapshot(0x02, false, 2, 64, 0)),
            ),
        ),
        driver = DriverMatch.Found("TestSerialDriver", 1),
    )
    private val env = ReportEnvironment("0.1.0", "15", 35, "Xiaomi", "TestModel", "com.google.android.webview 140", true)

    @Test fun describesDescriptorsInHex() {
        val s = UsbReport.describe(device)
        assertTrue(s.contains("VID:PID 0x1234:0xABCD"))
        assertTrue(s.contains("EP 0x81 IN  bulk"))
        assertTrue(s.contains("EP 0x02 OUT bulk"))
        assertTrue(s.contains("vendor specific"))
        assertTrue(s.contains("probe only, this view never opens it"))
        assertTrue(s.contains("Permission: not granted"))
    }

    @Test fun reportStatesRedactionAndContainsNoSerial() {
        val r = UsbReport.redactedReport(env, listOf(device), "2026-12-10T07:00:00Z")
        assertTrue(r.contains("Serial number: not read (privacy)"))
        assertTrue(r.contains("no serial port has been opened since the app started"))
        // the model has no serial field at all; make sure nothing serial-like leaks via toString either
        assertFalse(UsbDeviceSnapshot::class.java.declaredFields.any { it.name.contains("serial", ignoreCase = true) })
        assertFalse(ReportEnvironment::class.java.declaredFields.any {
            it.name.contains("serial", true) || it.name.contains("imei", true) || it.name.contains("androidId", true)
        })
    }

    @Test fun emptyAndErrorCases() {
        assertTrue(UsbReport.redactedReport(env, emptyList(), "t").contains("No USB devices attached."))
        assertTrue(UsbReport.driverLabel(DriverMatch.None).contains("no usb-serial-for-android driver"))
        assertTrue(UsbReport.driverLabel(DriverMatch.Error("boom")).contains("boom"))
    }

    @Test fun serialStatusAfterSessions() {
        val t = UsbReport.serialStatus(
            io.github.wsedfdee.zoeweblogger.serial.SerialStatus.Snapshot(
                open = false, device = "0x1234:0xABCD", baud = 115200,
                linesSent = 92, linesRejected = 0, lastClose = "detached",
            ),
        )
        assertTrue(t.contains("closed (detached), device 0x1234:0xABCD @ 115200 Bd"))
        assertTrue(t.contains("Since the app started: lines sent 92; lines blocked by the read-only filter 0"))
    }
}
