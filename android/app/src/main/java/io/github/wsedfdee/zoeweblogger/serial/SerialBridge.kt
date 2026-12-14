package io.github.wsedfdee.zoeweblogger.serial

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.WebView
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import com.hoho.android.usbserial.driver.UsbSerialPort
import com.hoho.android.usbserial.driver.UsbSerialProber
import com.hoho.android.usbserial.util.SerialInputOutputManager
import io.github.wsedfdee.zoeweblogger.usb.UsbReport
import io.github.wsedfdee.zoeweblogger.web.LocalOrigin

/**
 * Phase B USB serial transport for the web app, injected as `ZoeWebUsb` only into
 * main frames of [LocalOrigin.ORIGIN]. It can open the one USB serial adapter the
 * usb-serial-for-android prober recognises (after the user grants permission),
 * write ELM327 text through [SerialSession] (hence [ReadOnlyFilter]) and pass the
 * adapter's replies back. It exposes no other USB functionality.
 *
 * The port itself belongs to the process-wide [PortOwner]: this bridge holds a
 * lease while connected and releases only its own lease (Activity destroy no
 * longer closes a port held by someone else, e.g. the Phase C recording service).
 *
 * Threading: messages and replies on the main thread; open/write/close on the
 * PortOwner's single I/O thread; received bytes come from the reader thread.
 *
 * RequiresFeature: [attach] is only called after MainActivity checked
 * WEB_MESSAGE_LISTENER (see ExportChannel.isSupported).
 */
@SuppressLint("RequiresFeature")
class SerialBridge(private val context: Context, private val owner: PortOwner = PortOwner.shared) {

    private val main = Handler(Looper.getMainLooper())
    private val usbManager = context.getSystemService(Context.USB_SERVICE) as? UsbManager

    // main-thread state
    private var reply: JavaScriptReplyProxy? = null
    private var pendingConnect: Pending? = null
    /** Our lease while a port is open or opening; null otherwise. */
    private var lease: PortOwner.Lease? = null
    private var deviceId: Int? = null
    private var failing: PortOwner.Lease? = null
    private var receiverRegistered = false

    private class Pending(val device: UsbDevice, val baud: Int)

    companion object {
        const val JS_OBJECT_NAME = "ZoeWebUsb"
        private const val TAG = "SerialBridge"
        private const val ACTION_PERMISSION = "io.github.wsedfdee.zoeweblogger.SERIAL_USB_PERMISSION"
        /** How long an I/O error waits for the DETACHED broadcast before it is reported as an error. */
        private const val DETACH_GRACE_MS = 600L
    }

    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
            val device = IntentCompat.getParcelableExtra(intent, UsbManager.EXTRA_DEVICE, UsbDevice::class.java)
            when (intent.action) {
                UsbManager.ACTION_USB_DEVICE_DETACHED ->
                    if (device != null && device.deviceId == deviceId) closeSession("detached", notify = true)
                ACTION_PERMISSION -> {
                    val p = pendingConnect ?: return
                    if (device == null || device.deviceId != p.device.deviceId) return
                    pendingConnect = null
                    if (intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false)) open(p.device, p.baud)
                    else post(SerialProtocol.error("USB permission denied for the adapter"))
                }
            }
        }
    }

    fun attach(webView: WebView) {
        WebViewCompat.addWebMessageListener(webView, JS_OBJECT_NAME, setOf(LocalOrigin.ORIGIN)) { _, message, sourceOrigin, isMainFrame, proxy ->
            onMessage(message, sourceOrigin, isMainFrame, proxy)
        }
        val filter = IntentFilter().apply {
            addAction(UsbManager.ACTION_USB_DEVICE_DETACHED)
            addAction(ACTION_PERMISSION)
        }
        ContextCompat.registerReceiver(context, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
        receiverRegistered = true
    }

    /** Activity is going away: close the port, stop listening. */
    fun close() {
        closeSession("app closed", notify = false)
        if (receiverRegistered) runCatching { context.unregisterReceiver(receiver) }
        receiverRegistered = false
    }

    private fun onMessage(message: WebMessageCompat, sourceOrigin: Uri, isMainFrame: Boolean, proxy: JavaScriptReplyProxy) {
        if (!isMainFrame || sourceOrigin.toString().trimEnd('/') != LocalOrigin.ORIGIN) return
        if (message.type != WebMessageCompat.TYPE_STRING) return
        val msg = try {
            SerialProtocol.parse(message.data)
        } catch (e: SerialProtocol.ProtocolException) {
            Log.w(TAG, "rejected message: ${e.message}")
            proxy.postMessage(SerialProtocol.error("invalid request: ${e.message}"))
            return
        }
        reply = proxy
        when (msg) {
            is SerialProtocol.Message.Connect -> connect(msg.baud)
            is SerialProtocol.Message.Write -> write(msg)
            SerialProtocol.Message.Disconnect -> {
                closeSession("user", notify = false)
                post(SerialProtocol.closed("user"))
            }
        }
    }

    private fun connect(baud: Int) {
        val m = usbManager ?: return post(SerialProtocol.error("this phone has no USB host support"))
        if (lease != null || pendingConnect != null) return post(SerialProtocol.error("the USB adapter is already connected"))
        owner.heldBy?.let { return post(SerialProtocol.error("the USB adapter is in use by $it")) }
        val drivers = try { UsbSerialProber.getDefaultProber().findAllDrivers(m) } catch (e: Exception) { emptyList() }
        val device = when (drivers.size) {
            0 -> return post(SerialProtocol.error("no supported USB serial adapter found — plug the adapter in via USB-C OTG"))
            1 -> drivers[0].device
            else -> return post(SerialProtocol.error("more than one USB serial adapter attached — unplug the others"))
        }
        if (m.hasPermission(device)) { open(device, baud); return }
        pendingConnect = Pending(device, baud)
        val intent = Intent(ACTION_PERMISSION).setPackage(context.packageName)
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or
            (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0)
        try {
            m.requestPermission(device, PendingIntent.getBroadcast(context, 1, intent, flags))
        } catch (e: Exception) {
            pendingConnect = null
            post(SerialProtocol.error("USB permission request failed: ${e.javaClass.simpleName}"))
        }
    }

    private val holder = object : PortOwner.Holder {
        override val name = "the web transport"
        override fun onData(text: String) {
            main.post { val l = lease; if (l != null) post(SerialProtocol.data(text)) }
        }
        override fun onReaderError(e: Exception) {
            main.post { lease?.let { linkFailed(it, e) } }
        }
    }

    private fun open(device: UsbDevice, baud: Int) {
        val m = usbManager ?: return
        val l = try { owner.acquire(holder) } catch (e: PortOwner.PortBusyException) {
            return post(SerialProtocol.error(e.message ?: "the USB adapter is in use"))
        }
        lease = l
        deviceId = device.deviceId
        owner.open(l, opener = { openUsb(m, device, baud) }) { result ->
            main.post {
                if (lease !== l) return@post
                result.onFailure {
                    lease = null; deviceId = null
                    post(SerialProtocol.error("cannot open the adapter: ${it.message ?: it.javaClass.simpleName}"))
                }
                result.onSuccess { post(SerialProtocol.connected(it.label, it.device)) }
            }
        }
    }

    /** Runs on the PortOwner's I/O thread. */
    private fun openUsb(m: UsbManager, device: UsbDevice, baud: Int): PortOwner.OpenedPort {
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

    private fun write(msg: SerialProtocol.Message.Write) {
        val l = lease ?: return post(SerialProtocol.writeRejected(msg.id, "NOT_CONNECTED", "the USB adapter is not connected"))
        owner.write(l, msg.data) { r ->
            main.post {
                r.onSuccess {
                    when (it) {
                        SerialSession.Result.Written -> post(SerialProtocol.writeOk(msg.id))
                        is SerialSession.Result.Rejected ->
                            post(SerialProtocol.writeRejected(msg.id, it.decision.code.name, "blocked by the read-only filter: ${it.decision.reason}"))
                    }
                }
                r.onFailure {
                    if (lease !== l || it is PortOwner.NotConnectedException)
                        return@onFailure post(SerialProtocol.writeRejected(msg.id, "NOT_CONNECTED", "the USB adapter is not connected"))
                    post(SerialProtocol.writeRejected(msg.id, "IO_ERROR", it.message ?: it.javaClass.simpleName))
                    linkFailed(l, it)
                }
            }
        }
    }

    /**
     * An unplug usually shows up first as a failed read or write ("USB get_status
     * request failed"), a moment before ACTION_USB_DEVICE_DETACHED arrives. Wait
     * briefly: if the adapter is gone the session closes as "detached", otherwise
     * as an error. Runs on the main thread.
     */
    private fun linkFailed(l: PortOwner.Lease, e: Throwable) {
        if (lease !== l || failing === l) return
        failing = l
        val devId = deviceId
        val why = "error: ${e.message ?: e.javaClass.simpleName}"
        main.postDelayed({
            if (failing === l) failing = null
            if (lease !== l) return@postDelayed
            val attached = usbManager?.deviceList?.values?.any { it.deviceId == devId } ?: false
            closeSession(if (attached) why else "detached", notify = true)
        }, DETACH_GRACE_MS)
    }

    private fun closeSession(reason: String, notify: Boolean) {
        pendingConnect = null
        val l = lease ?: return
        lease = null
        deviceId = null
        owner.release(l, reason)
        if (notify) post(SerialProtocol.closed(reason))
    }

    private fun post(json: String) {
        runCatching { reply?.postMessage(json) }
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
