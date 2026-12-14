package io.github.wsedfdee.zoeweblogger.usb

import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import com.hoho.android.usbserial.driver.UsbSerialProber

/**
 * Reads USB descriptors into [UsbDeviceSnapshot]s. Never opens a device
 * connection, never claims an interface, never reads the serial number.
 */
class UsbInspector(private val usbManager: UsbManager) {

    fun snapshotAll(): List<UsbDeviceSnapshot> =
        usbManager.deviceList.values.sortedBy { it.deviceName }.map { snapshot(it) }

    fun snapshot(d: UsbDevice): UsbDeviceSnapshot = UsbDeviceSnapshot(
        deviceName = d.deviceName,
        vendorId = d.vendorId,
        productId = d.productId,
        deviceClass = d.deviceClass,
        deviceSubclass = d.deviceSubclass,
        deviceProtocol = d.deviceProtocol,
        manufacturerName = safe { d.manufacturerName },
        productName = safe { d.productName },
        deviceRelease = safe { d.version },
        hasPermission = safe { usbManager.hasPermission(d) } ?: false,
        interfaces = (0 until d.interfaceCount).map { i ->
            val intf = d.getInterface(i)
            UsbInterfaceSnapshot(
                id = intf.id,
                alternateSetting = intf.alternateSetting,
                interfaceClass = intf.interfaceClass,
                interfaceSubclass = intf.interfaceSubclass,
                interfaceProtocol = intf.interfaceProtocol,
                endpoints = (0 until intf.endpointCount).map { e ->
                    val ep = intf.getEndpoint(e)
                    UsbEndpointSnapshot(
                        address = ep.address,
                        directionIn = ep.direction == UsbConstants.USB_DIR_IN,
                        type = ep.type,
                        maxPacketSize = ep.maxPacketSize,
                        interval = ep.interval,
                    )
                },
            )
        },
        driver = probe(d),
    )

    /** Driver identification only (VID/PID table + descriptor checks); does not open the device. */
    private fun probe(d: UsbDevice): DriverMatch = try {
        val driver = UsbSerialProber.getDefaultProber().probeDevice(d)
        if (driver == null) DriverMatch.None else DriverMatch.Found(driver.javaClass.simpleName, driver.ports.size)
    } catch (e: Exception) {
        DriverMatch.Error(e.javaClass.simpleName + (e.message?.let { ": $it" } ?: ""))
    }

    private inline fun <T> safe(block: () -> T): T? = try {
        block()
    } catch (_: SecurityException) {
        null
    } catch (_: RuntimeException) {
        null
    }
}
