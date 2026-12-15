package io.github.wsedfdee.zoeweblogger.recording

import android.Manifest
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
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.os.BatteryManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.storage.StorageManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import io.github.wsedfdee.zoeweblogger.MainActivity
import io.github.wsedfdee.zoeweblogger.R
import io.github.wsedfdee.zoeweblogger.acq.Acquisition
import io.github.wsedfdee.zoeweblogger.acq.ElmDriver
import io.github.wsedfdee.zoeweblogger.acq.JobPlan
import io.github.wsedfdee.zoeweblogger.acq.PortElmLink
import io.github.wsedfdee.zoeweblogger.acq.SystemAcqClock
import io.github.wsedfdee.zoeweblogger.recording.store.SqliteRecordingStore
import io.github.wsedfdee.zoeweblogger.serial.PortOwner
import io.github.wsedfdee.zoeweblogger.serial.UsbPorts

/**
 * The Phase C recording service (design §7): a foreground service of type
 * `connectedDevice` that owns the USB adapter while a native recording runs.
 *
 *  - Started only by [start] from a user action in the visible app; it calls
 *    startForeground at once, then hands the Start to [RecordingEngine], which may
 *    still refuse it (battery, storage, USB permission).
 *  - On API 34+ the connectedDevice type needs USB permission for the adapter;
 *    without it startForeground throws, and the start is refused.
 *  - Battery: the ACTION_BATTERY_CHANGED broadcast plus a 30 s poll; free storage
 *    every 30 s. USB detach of the recording's adapter pauses the recording.
 *  - The PARTIAL_WAKE_LOCK is held only in RUNNING (the engine decides), with a
 *    10 min timeout the engine renews.
 *  - START_NOT_STICKY: after a process death nothing restarts by itself; recovery
 *    marks the recording interrupted at the next launch.
 */
class RecordingService : Service() {

    private val main = Handler(Looper.getMainLooper())
    private val engine get() = RecordingRuntime.engine
    private var wakeLock: PowerManager.WakeLock? = null
    private var deviceId: Int? = null
    private var receiversRegistered = false
    private var foreground = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        RecordingRuntime.init(this)
        createChannel()
        engine.platform = platform
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_BATTERY_CHANGED)
            addAction(UsbManager.ACTION_USB_DEVICE_DETACHED)
        }
        ContextCompat.registerReceiver(this, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
        receiversRegistered = true
        main.postDelayed(poll, POLL_MS)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> engine.stop()
            ACTION_START -> onStart(intent)
            else -> if (!foreground) stopSelf()
        }
        return START_NOT_STICKY
    }

    private fun onStart(intent: Intent) {
        val usb = getSystemService(Context.USB_SERVICE) as? UsbManager
        val device = (usb?.let { UsbPorts.findAdapter(it) } as? UsbPorts.Found.One)?.device
        val permitted = device != null && usb.hasPermission(device)
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification("Starting the recording…", ongoing = true),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE)
            foreground = true
        } catch (e: Exception) {
            // API 34+: no USB permission for the adapter → the connectedDevice type is not allowed
            Log.w(TAG, "startForeground failed", e)
            engine.listeners.forEach { it.onRefused("NO_USB_PERMISSION", "the recording cannot run in the background without USB permission for the adapter") }
            if (!foreground) stopSelf()
            return
        }
        val (level, charging) = batteryNow()
        engine.start(StartRequest(
            planJson = intent.getStringExtra(EXTRA_PLAN) ?: "",
            userThreshold = intent.getIntExtra(EXTRA_THRESHOLD, -1).takeIf { it >= 0 },
            baud = intent.getIntExtra(EXTRA_BAUD, DEFAULT_BAUD),
            batteryPct = level,
            charging = charging,
            freeBytes = freeBytes(),
            usbPermitted = permitted,
            notificationsAllowed = NotificationManagerCompat.from(this).areNotificationsEnabled(),
            intervals = RecorderProtocol.intervalsFromJson(intent.getStringExtra(EXTRA_INTERVALS)),
        ))
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        // API 35+ FGS time limit (does not apply to connectedDevice today): stop cleanly
        engine.serviceDestroyed(waitMs = 3_000)
        stopSelf()
    }

    override fun onDestroy() {
        main.removeCallbacks(poll)
        // a no-op if the recording already ended; otherwise the stop sequence (service_destroyed)
        engine.serviceDestroyed(waitMs = 3_000)
        if (engine.platform === platform) engine.platform = null
        if (receiversRegistered) runCatching { unregisterReceiver(receiver) }
        receiversRegistered = false
        releaseWakeLock()
        super.onDestroy()
    }

    // ------------------------------------------------------------------ monitoring

    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
            when (intent.action) {
                Intent.ACTION_BATTERY_CHANGED -> batteryFrom(intent)?.let { (level, charging) -> engine.battery(level, charging) }
                UsbManager.ACTION_USB_DEVICE_DETACHED -> {
                    val d = IntentCompat.getParcelableExtra(intent, UsbManager.EXTRA_DEVICE, UsbDevice::class.java)
                    if (d != null && d.deviceId == deviceId) engine.adapterDetached()
                }
            }
        }
    }

    private val poll = object : Runnable {
        override fun run() {
            val (level, charging) = batteryNow()
            if (level >= 0) engine.battery(level, charging)
            engine.freeSpace(freeBytes())
            main.postDelayed(this, POLL_MS)
        }
    }

    private fun batteryFrom(i: Intent): Pair<Int, Boolean>? {
        val level = i.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
        val scale = i.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
        if (level < 0 || scale <= 0) return null
        return (level * 100 / scale) to (i.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0)
    }

    private fun batteryNow(): Pair<Int, Boolean> {
        val bm = getSystemService(Context.BATTERY_SERVICE) as BatteryManager
        val level = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
        val sticky = ContextCompat.registerReceiver(this, null, IntentFilter(Intent.ACTION_BATTERY_CHANGED), ContextCompat.RECEIVER_NOT_EXPORTED)
        val plugged = (sticky?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0) != 0
        val fromSticky = sticky?.let { batteryFrom(it)?.first }
        return (if (level in 0..100) level else fromSticky ?: -1) to plugged
    }

    /** Space the store can still use on its volume (counting cache the system may clear). */
    @SuppressLint("UsableSpace")   // fallback only, when StorageManager cannot answer
    private fun freeBytes(): Long {
        val dir = getDatabasePath(SqliteRecordingStore.DB_NAME).parentFile ?: filesDir
        return try {
            val sm = getSystemService(StorageManager::class.java)
            sm.getAllocatableBytes(sm.getUuidForPath(dir))
        } catch (e: Exception) {
            dir.usableSpace
        }
    }

    /** Without the notification permission (API 33+) nothing is shown; the app warns in its own UI. */
    private fun postNotification(text: String, ongoing: Boolean) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) return
        try {
            NotificationManagerCompat.from(this).notify(NOTIFICATION_ID, notification(text, ongoing))
        } catch (e: SecurityException) {
            Log.w(TAG, "notification refused", e)
        }
    }

    // ------------------------------------------------------------------ platform for the engine

    private val platform = object : RecorderPlatform {
        override fun openPort(baud: Int, onLinkError: (String) -> Unit, done: (Result<PortSession>) -> Unit) {
            Thread({ openAndInit(baud, onLinkError, done) }, "recording-open").start()
        }

        override fun adapterAttached(): Boolean {
            val id = deviceId ?: return false
            val usb = getSystemService(Context.USB_SERVICE) as? UsbManager ?: return false
            return usb.deviceList.values.any { it.deviceId == id }
        }

        override fun wakeLock(hold: Boolean) = if (hold) acquireWakeLock() else releaseWakeLock()
        override fun renewWakeLock() = acquireWakeLock()

        override fun notify(text: String) {
            if (foreground) postNotification(text, ongoing = true)
        }

        override fun endForeground(text: String) {
            main.post {
                releaseWakeLock()
                if (foreground) ServiceCompat.stopForeground(this@RecordingService, ServiceCompat.STOP_FOREGROUND_DETACH)
                foreground = false
                postNotification(text, ongoing = false)
                stopSelf()
            }
        }
    }

    /** Runs on its own thread: open the port (PortOwner I/O thread), then the blocking ELM init. */
    private fun openAndInit(baud: Int, onLinkError: (String) -> Unit, done: (Result<PortSession>) -> Unit) {
        val usb = getSystemService(Context.USB_SERVICE) as? UsbManager
            ?: return done(Result.failure(IllegalStateException("this phone has no USB host support")))
        val device = when (val f = UsbPorts.findAdapter(usb)) {
            is UsbPorts.Found.One -> f.device
            is UsbPorts.Found.Problem -> return done(Result.failure(IllegalStateException(f.message)))
        }
        if (!usb.hasPermission(device)) return done(Result.failure(IllegalStateException("no USB permission for the adapter")))
        val owner = PortOwner.shared
        val link = PortElmLink(owner, SystemAcqClock, onLinkError = { onLinkError(it.message ?: it.javaClass.simpleName) })
        val lease = try {
            owner.acquire(link)
        } catch (e: PortOwner.PortBusyException) {
            return done(Result.failure(e))
        }
        link.attach(lease)
        owner.open(lease, { UsbPorts.open(usb, device, baud) }) { opened ->
            opened.onFailure { return@open done(Result.failure(it)) }     // the lease was released
            Thread({
                try {
                    val driver = ElmDriver(link, SystemAcqClock)
                    driver.init()
                    deviceId = device.deviceId
                    done(Result.success(UsbPortSession(owner, lease, link, driver, opened.getOrThrow().label)))
                } catch (e: Exception) {
                    owner.release(lease, "adapter init failed")
                    done(Result.failure(IllegalStateException("adapter init failed: ${e.message ?: e.javaClass.simpleName}", e)))
                }
            }, "recording-init").start()
        }
    }

    private class UsbPortSession(
        private val owner: PortOwner,
        private val lease: PortOwner.Lease,
        private val link: PortElmLink,
        private val driver: ElmDriver,
        override val label: String,
    ) : PortSession {
        override fun startAcquisition(plan: JobPlan, listener: Acquisition.Listener): RunningAcquisition {
            val a = Acquisition(plan, driver, SystemAcqClock, listener, cancel = link::cancel)
            val t = Thread({ a.run() }, "recording-acq").apply { start() }
            return object : RunningAcquisition {
                override fun stop(abandonInFlight: Boolean) = a.stop(abandonInFlight)
                override fun join(timeoutMs: Long): Boolean { t.join(timeoutMs); return !t.isAlive }
            }
        }

        override fun close(reason: String) {
            link.cancel()
            owner.release(lease, reason)
        }
    }

    @SuppressLint("WakelockTimeout")
    private fun acquireWakeLock() {
        val wl = wakeLock ?: (getSystemService(Context.POWER_SERVICE) as PowerManager)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "zoeweb:recording").apply { setReferenceCounted(false) }
            .also { wakeLock = it }
        wl.acquire(WAKE_LOCK_TIMEOUT_MS)   // not reference-counted: re-acquiring renews the timeout
    }

    private fun releaseWakeLock() {
        wakeLock?.let { if (it.isHeld) it.release() }
    }

    // ------------------------------------------------------------------ notification

    private fun createChannel() {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, getString(R.string.recording_channel), NotificationManager.IMPORTANCE_LOW))
    }

    private fun notification(text: String, ongoing: Boolean): Notification {
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val b = NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_recording)
            .setContentTitle(getString(R.string.recording_title))
            .setContentText(text)
            .setContentIntent(open)
            .setOngoing(ongoing)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
        if (ongoing) {
            val stop = PendingIntent.getService(
                this, 1, Intent(this, RecordingService::class.java).setAction(ACTION_STOP),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            // no Resume action: resuming after link loss needs the in-app confirmation
            b.addAction(0, getString(R.string.recording_stop), stop)
        } else {
            b.setAutoCancel(true)
        }
        return b.build()
    }

    companion object {
        private const val TAG = "RecordingService"
        const val ACTION_START = "io.github.wsedfdee.zoeweblogger.recording.START"
        const val ACTION_STOP = "io.github.wsedfdee.zoeweblogger.recording.STOP"
        const val EXTRA_PLAN = "plan"
        const val EXTRA_THRESHOLD = "userThreshold"
        const val EXTRA_BAUD = "baud"
        const val EXTRA_INTERVALS = "intervals"
        const val DEFAULT_BAUD = 115200
        private const val CHANNEL = "recording"
        private const val NOTIFICATION_ID = 42
        private const val POLL_MS = 30_000L
        private const val WAKE_LOCK_TIMEOUT_MS = 10 * 60_000L

        /**
         * Start a native recording. Call ONLY from a user action while the app is in
         * the foreground (FGS start rules). [userThreshold]: 6–50, or null for Off.
         */
        fun start(context: Context, planJson: String, userThreshold: Int?, baud: Int, intervals: Map<String, Long> = emptyMap()) {
            val i = Intent(context, RecordingService::class.java).setAction(ACTION_START)
                .putExtra(EXTRA_PLAN, planJson)
                .putExtra(EXTRA_THRESHOLD, userThreshold ?: -1)
                .putExtra(EXTRA_BAUD, baud)
                .putExtra(EXTRA_INTERVALS, RecorderProtocol.intervalsToJson(intervals))
            ContextCompat.startForegroundService(context, i)
        }
    }
}
