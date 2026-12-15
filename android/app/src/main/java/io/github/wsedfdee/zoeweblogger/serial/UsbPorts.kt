package io.github.wsedfdee.zoeweblogger.serial

import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import com.hoho.android.usbserial.driver.UsbSerialPort
import com.hoho.android.usbserial.driver.UsbSerialProber
import com.hoho.android.usbserial.util.SerialInputOutputManager
import io.github.wsedfdee.zoeweblogger.usb.UsbReport

/**
 * Finding and opening the one USB serial adapter (shared by the web transport
 * [SerialBridge] and the recording service). Only the driver the
 * usb-serial-for-android prober reports is used; no guessed VID/PID.
 */
object UsbPorts {

    sealed class Found {
        data class One(val device: UsbDevice) : Found()
        data class Problem(val message: String) : Found()
    }

    fun findAdapter(m: UsbManager): Found {
        val drivers = try { UsbSerialProber.getDefaultProber().findAllDrivers(m) } catch (e: Exception) { emptyList() }
        return when (drivers.size) {
            0 -> Found.Problem("no supported USB serial adapter found — plug the adapter in via USB-C OTG")
            1 -> Found.One(drivers[0].device)
            else -> Found.Problem("more than one USB serial adapter attached — unplug the others")
        }
    }

    /** Open [device] at [baud]. Runs on the PortOwner's I/O thread. */
    fun open(m: UsbManager, device: UsbDevice, baud: Int): PortOwner.OpenedPort {
        val id = "${UsbReport.hex4(device.vendorId)}:${UsbReport.hex4(device.productId)}"
        val driver = UsbSerialProber.getDefaultProber().probeDevice(device) ?: error("adapter not recognised")
        val port = driver.ports.firstOrNull() ?: error("adapter has no serial port")
        val conn = m.openDevice(device) ?: error("cannot open the USB device")
        try {
            port.open(conn)
            port.setParameters(baud, 8, UsbSerialPort.STOPBITS_1, UsbSerialPort.PARITY_NONE)
        } catch (e: Exception) {
            runCatching { port.close() }
            throw e
        }
        val label = "USB ${device.productName ?: "serial adapter"} (${driver.javaClass.simpleName}) @ $baud Bd"
        return PortOwner.OpenedPort(UsbPortIo(port), UsbReader(port), id, baud, label)
    }

    private class UsbPortIo(private val port: UsbSerialPort) : PortIo {
        override fun write(bytes: ByteArray, timeoutMs: Int) = port.write(bytes, timeoutMs)
        override fun close() = port.close()
    }

    /** usb-serial-for-android's reader thread behind the PortOwner.Reader contract. */
    private class UsbReader(private val port: UsbSerialPort) : PortOwner.Reader {
        private var mgr: SerialInputOutputManager? = null
        override fun start(listener: PortOwner.Reader.Listener) {
            val m = SerialInputOutputManager(port, object : SerialInputOutputManager.Listener {
                override fun onNewData(data: ByteArray) = listener.onData(data)
                override fun onRunError(e: Exception) = listener.onError(e)
            })
            mgr = m
            m.start()
        }
        override fun stop() {
            mgr?.let { it.listener = null; it.stop() }
            mgr = null
        }
    }
}
