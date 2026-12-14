package io.github.wsedfdee.zoeweblogger.spike

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.MutableContextWrapper
import android.content.pm.ServiceInfo
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.hoho.android.usbserial.driver.UsbSerialPort
import com.hoho.android.usbserial.driver.UsbSerialProber
import com.hoho.android.usbserial.util.SerialInputOutputManager
import io.github.wsedfdee.zoeweblogger.BuildConfig
import io.github.wsedfdee.zoeweblogger.serial.PortIo
import io.github.wsedfdee.zoeweblogger.serial.SerialSession
import io.github.wsedfdee.zoeweblogger.usb.UsbReport
import io.github.wsedfdee.zoeweblogger.web.LocalOrigin
import org.json.JSONObject
import java.io.File
import java.io.FileWriter
import java.time.Instant
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/**
 * Phase C A/B spike (THROW-AWAY, build type "spike" only; docs/ANDROID_PHASE_C_DESIGN.md §11).
 *
 * A foreground service of type connectedDevice that, for a fixed time, runs:
 *  - probe A: a WebView detached from any window, running a 30 ms timer chain and
 *    answering a native ping every second (how USB data reaches JS today);
 *  - probe B: a native loop sending `atrv` once per second through [SerialSession]
 *    (so ReadOnlyFilter checks every line) and waiting for the ELM327 prompt.
 * Every 10 s one CSV row with timing and counts is appended to an app-private file.
 * No response contents, no ECU request, no recording storage.
 */
class SpikeService : Service() {

    private val main = Handler(Looper.getMainLooper())
    private var timer: ScheduledExecutorService? = null
    private var loop: Thread? = null
    @Volatile private var running = false

    private var port: UsbSerialPort? = null
    private var ioManager: SerialInputOutputManager? = null
    private var session: SerialSession? = null
    private var deviceId: Int? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var webView: WebView? = null
    private var reply: JavaScriptReplyProxy? = null
    private var out: FileWriter? = null
    private var stats = SpikeStats()
    private var receiverRegistered = false

    // probe B reply buffer, guarded by rxLock
    private val rxLock = Object()
    private val rx = StringBuilder()

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> { finish("stopped by user"); return START_NOT_STICKY }
            ACTION_START -> if (!running) start(
                minutes = intent.getIntExtra(EXTRA_MINUTES, 30),
                useWakeLock = intent.getBooleanExtra(EXTRA_WAKELOCK, false),
            )
        }
        return START_NOT_STICKY
    }

    private fun start(minutes: Int, useWakeLock: Boolean) {
        val usb = getSystemService(Context.USB_SERVICE) as UsbManager
        val driver = runCatching { UsbSerialProber.getDefaultProber().findAllDrivers(usb) }.getOrDefault(emptyList()).singleOrNull()
        // connectedDevice FGS on API 34+ requires USB permission for the device; checked before startForeground.
        if (driver == null || !usb.hasPermission(driver.device)) {
            SpikeState.update(running = false, status = "cannot start: exactly one permitted USB serial adapter is needed")
            stopSelf()
            return
        }
        try {
            startForegroundCompat("Spike running: $minutes min" + if (useWakeLock) ", wake lock" else "")
        } catch (e: Exception) {
            SpikeState.update(running = false, status = "startForeground failed: ${e.javaClass.simpleName}: ${e.message}")
            stopSelf()
            return
        }
        running = true
        stats = SpikeStats()
        val file = File(File(filesDir, "spike").apply { mkdirs() }, "spike-${Instant.now().toString().replace(':', '-')}.csv")
        out = FileWriter(file)
        writeHeader(minutes, useWakeLock, driver.javaClass.simpleName)
        SpikeState.update(running = true, status = "running", file = file)

        if (useWakeLock) {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "zoeweb:spike").apply {
                setReferenceCounted(false)
                acquire((minutes + 1) * 60_000L)
            }
        }
        registerDetach()
        startProbeA()
        startProbeB(usb, driver.device)

        val t = Executors.newSingleThreadScheduledExecutor()
        timer = t
        t.scheduleWithFixedDelay({ writeRow() }, 10, 10, TimeUnit.SECONDS)
        t.scheduleWithFixedDelay({ main.post { ping() } }, 1, 1, TimeUnit.SECONDS)
        t.schedule({ main.post { finish("time elapsed ($minutes min)") } }, minutes.toLong(), TimeUnit.MINUTES)
    }

    @SuppressLint("InlinedApi")
    private fun startForegroundCompat(text: String) {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Spike measurement", NotificationManager.IMPORTANCE_LOW))
        val stop = PendingIntent.getService(
            this, 0, Intent(this, SpikeService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val n: Notification = NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
            .setContentTitle("ZoeWeb spike (measurement only)")
            .setContentText(text)
            .setOngoing(true)
            .addAction(0, "Stop", stop)
            .build()
        ServiceCompat.startForeground(this, NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE)
    }

    private fun writeHeader(minutes: Int, useWakeLock: Boolean, driverName: String) {
        val wv = WebViewCompat.getCurrentWebViewPackage(this)
        val lines = listOf(
            "# ZoeWeb Phase C A/B spike (throw-away measurement build; timing and counts only)",
            "# build ${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})",
            "# android sdk ${Build.VERSION.SDK_INT}, ${Build.MANUFACTURER} ${Build.MODEL}",
            "# webview ${wv?.packageName} ${wv?.versionName}",
            "# started ${Instant.now()}, planned $minutes min, wake lock ${if (useWakeLock) "on" else "off"}, adapter driver $driverName",
            "# probe A: detached WebView, 30 ms timer chain + 1 s native ping; probe B: 'atrv' once per second via SerialSession/ReadOnlyFilter",
            SpikeStats.HEADER,
        )
        lines.forEach { out?.write(it + "\n") }
        out?.flush()
    }

    private fun note(text: String) {
        runCatching { out?.write("# ${Instant.now()} $text\n"); out?.flush() }
    }

    /* ---------------------------------------------------------------- probe A */

    @SuppressLint("SetJavaScriptEnabled", "RequiresFeature")
    private fun startProbeA() {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            note("probe A skipped: WEB_MESSAGE_LISTENER not supported"); return
        }
        val loader = WebViewAssetLoader.Builder()
            .setDomain(LocalOrigin.HOST)
            // the handler gets the path AFTER its prefix: "/" + "spike/a.html" → assets/spike/a.html
            .addPathHandler("/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()
        val wv = WebView(MutableContextWrapper(applicationContext))
        wv.settings.javaScriptEnabled = true
        wv.settings.allowFileAccess = false
        wv.settings.allowContentAccess = false
        // keep the renderer important while not visible (as Alternative A would)
        wv.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
        wv.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                loader.shouldInterceptRequest(request.url)
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
            override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
                note("probe A: renderer gone (crash=${detail.didCrash()})")
                webView = null; reply = null
                view.destroy()
                return true
            }
        }
        WebViewCompat.addWebMessageListener(wv, "SpikeA", setOf(LocalOrigin.ORIGIN)) { _, message, _: Uri, isMainFrame, proxy ->
            if (!isMainFrame) return@addWebMessageListener
            reply = proxy
            val m = runCatching { JSONObject(message.data ?: "") }.getOrNull() ?: return@addWebMessageListener
            when {
                m.has("hello") -> { stats.aHello(m.optString("vis")); note("probe A: page loaded, visibility ${m.optString("vis")}") }
                m.has("rep") -> stats.aReport(m.optInt("ticks"), m.optLong("maxLate"), m.optString("vis"))
                m.has("pong") -> stats.aPong(SystemClock.elapsedRealtime() - m.optLong("pong"))
            }
        }
        wv.loadUrl("${LocalOrigin.ORIGIN}/spike/a.html")
        webView = wv
    }

    @SuppressLint("RequiresFeature")
    private fun ping() {
        val r = reply ?: return
        stats.aPing()
        runCatching { r.postMessage("{\"ping\":${SystemClock.elapsedRealtime()}}") }
    }

    /* ---------------------------------------------------------------- probe B */

    private fun startProbeB(usb: UsbManager, device: UsbDevice) {
        val t = Thread({
            try {
                openPort(usb, device)
                runLoop()
            } catch (e: Exception) {
                note("probe B stopped: ${e.javaClass.simpleName}: ${e.message}")
                main.post { finish("probe B error: ${e.message ?: e.javaClass.simpleName}") }
            }
        }, "spike-probe-b")
        loop = t
        t.start()
    }

    private fun openPort(usb: UsbManager, device: UsbDevice) {
        val driver = UsbSerialProber.getDefaultProber().probeDevice(device) ?: error("adapter not recognised")
        val p = driver.ports.firstOrNull() ?: error("adapter has no serial port")
        val conn = usb.openDevice(device) ?: error("cannot open the USB device")
        p.open(conn)
        p.setParameters(BAUD, 8, UsbSerialPort.STOPBITS_1, UsbSerialPort.PARITY_NONE)
        port = p
        deviceId = device.deviceId
        val id = "${UsbReport.hex4(device.vendorId)}:${UsbReport.hex4(device.productId)}"
        session = SerialSession(object : PortIo {
            override fun write(bytes: ByteArray, timeoutMs: Int) = p.write(bytes, timeoutMs)
            override fun close() = p.close()
        }, id, BAUD)
        val mgr = SerialInputOutputManager(p, object : SerialInputOutputManager.Listener {
            override fun onNewData(data: ByteArray) {
                synchronized(rxLock) { rx.append(String(data, Charsets.ISO_8859_1)); rxLock.notifyAll() }
            }
            override fun onRunError(e: Exception) { note("probe B read error: ${e.javaClass.simpleName}: ${e.message}") }
        })
        ioManager = mgr
        mgr.start()
        note("probe B: port open @ $BAUD Bd")
    }

    private fun runLoop() {
        val s = session ?: return
        val t0 = SystemClock.elapsedRealtime()
        var k = 1L
        while (running) {
            val due = t0 + k * PERIOD_MS
            val wait = due - SystemClock.elapsedRealtime()
            if (wait > 0) Thread.sleep(wait)
            if (!running) break
            val now = SystemClock.elapsedRealtime()
            stats.bLate(now - due)
            // skip slots missed while the phone was asleep: one request per period at most
            k = maxOf(k + 1, (now - t0) / PERIOD_MS + 1)
            synchronized(rxLock) { rx.setLength(0) }
            val sentAt = SystemClock.elapsedRealtime()
            val r = try { s.write("atrv\r") } catch (e: Exception) { stats.bError(); note("probe B write error: ${e.message}"); continue }
            if (r is SerialSession.Result.Rejected) { stats.bRejected(); continue }
            stats.bSent()
            val gotPrompt = synchronized(rxLock) {
                val end = sentAt + TIMEOUT_MS
                while (!rx.contains('>')) {
                    val left = end - SystemClock.elapsedRealtime()
                    if (left <= 0 || !running) break
                    rxLock.wait(left)
                }
                rx.contains('>')
            }
            if (gotPrompt) stats.bOk(SystemClock.elapsedRealtime() - sentAt) else stats.bTimeout()
        }
    }

    /* ---------------------------------------------------------------- rows, detach, finish */

    @Synchronized private fun writeRow() {
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        val bm = getSystemService(Context.BATTERY_SERVICE) as BatteryManager
        val row = stats.takeRow(listOf(
            Instant.now().toString(), SystemClock.elapsedRealtime(),
            pm.isInteractive, pm.isDeviceIdleMode, wakeLock?.isHeld == true,
            bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY),
        ))
        runCatching { out?.write(row + "\n"); out?.flush() }
        SpikeState.update(status = "running — B ok ${stats.totalBOk}, timeouts ${stats.totalBTimeouts}, A reports ${stats.totalAReports}")
    }

    private val detach = object : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
            val d = IntentCompat.getParcelableExtra(intent, UsbManager.EXTRA_DEVICE, UsbDevice::class.java)
            if (d != null && d.deviceId == deviceId) finish("adapter detached")
        }
    }

    private fun registerDetach() {
        ContextCompat.registerReceiver(this, detach, IntentFilter(UsbManager.ACTION_USB_DEVICE_DETACHED), ContextCompat.RECEIVER_NOT_EXPORTED)
        receiverRegistered = true
    }

    /** Main thread. Idempotent. */
    private fun finish(reason: String) {
        if (!running) { stopSelf(); return }
        running = false
        loop?.interrupt()
        timer?.shutdownNow(); timer = null
        writeRow()
        note("finished: $reason; totals: B ok ${stats.totalBOk}, B timeouts ${stats.totalBTimeouts}, B rejected ${stats.totalBRejected}, A reports ${stats.totalAReports}, A contact ${stats.aContact}")
        ioManager?.let { it.listener = null; it.stop() }; ioManager = null
        session?.close("spike: $reason"); session = null; port = null
        if (receiverRegistered) { runCatching { unregisterReceiver(detach) }; receiverRegistered = false }
        webView?.destroy(); webView = null; reply = null
        wakeLock?.let { if (it.isHeld) it.release() }; wakeLock = null
        synchronized(this) { runCatching { out?.close() }; out = null }
        SpikeState.update(running = false, status = "finished: $reason (B ok ${stats.totalBOk}, timeouts ${stats.totalBTimeouts}, A reports ${stats.totalAReports})")
        Log.i(TAG, "finished: $reason")
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        if (running) finish("service destroyed")
        super.onDestroy()
    }

    companion object {
        const val ACTION_START = "io.github.wsedfdee.zoeweblogger.spike.START"
        const val ACTION_STOP = "io.github.wsedfdee.zoeweblogger.spike.STOP"
        const val EXTRA_MINUTES = "minutes"
        const val EXTRA_WAKELOCK = "wakelock"
        private const val CHANNEL = "spike"
        private const val NOTIFICATION_ID = 42
        private const val TAG = "SpikeService"
        private const val BAUD = 115200
        private const val PERIOD_MS = 1000L
        private const val TIMEOUT_MS = 2500L
    }
}

/** Process-wide spike status for the spike screen. */
object SpikeState {
    @Volatile var running = false; private set
    @Volatile var status = "idle"; private set
    @Volatile var file: File? = null; private set

    @Synchronized fun update(running: Boolean? = null, status: String? = null, file: File? = null) {
        running?.let { this.running = it }
        status?.let { this.status = it }
        file?.let { this.file = it }
    }
}
