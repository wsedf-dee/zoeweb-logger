package io.github.wsedfdee.zoeweblogger.usb

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Typeface
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.widget.Toolbar
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import androidx.webkit.WebViewCompat
import io.github.wsedfdee.zoeweblogger.BuildConfig
import io.github.wsedfdee.zoeweblogger.Insets
import io.github.wsedfdee.zoeweblogger.R
import io.github.wsedfdee.zoeweblogger.serial.SerialStatus
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.concurrent.Executors

/**
 * Native USB Diagnostics (Phase A): lists attached USB devices with their real
 * descriptors, permission state and the candidate usb-serial-for-android driver.
 *
 * It never opens a device or a serial port and never sends any byte: no AT,
 * ELM327 or ECU command exists in Phase A. Physical vLinker FS support is
 * UNVERIFIED until tested on the target phone.
 */
class UsbDiagnosticsActivity : AppCompatActivity() {

    private var usbManager: UsbManager? = null
    private lateinit var devicesView: LinearLayout
    private lateinit var statusView: TextView
    private val io = Executors.newSingleThreadExecutor()
    private var lastReport: String = ""

    private val saveReport = registerForActivityResult(ActivityResultContracts.CreateDocument("text/plain")) { uri ->
        if (uri != null) writeReport(uri, lastReport)
    }

    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val device = IntentCompat.getParcelableExtra(intent, UsbManager.EXTRA_DEVICE, UsbDevice::class.java)
            val id = device?.let { "${UsbReport.hex4(it.vendorId)}:${UsbReport.hex4(it.productId)}" } ?: "unknown device"
            when (intent.action) {
                UsbManager.ACTION_USB_DEVICE_ATTACHED -> status("Attached: $id")
                UsbManager.ACTION_USB_DEVICE_DETACHED -> status("Detached: $id")
                ACTION_USB_PERMISSION -> {
                    val granted = intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false)
                    status(if (granted) "Permission granted: $id" else "Permission denied: $id")
                }
            }
            refresh()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_usb)
        setSupportActionBar(findViewById<Toolbar>(R.id.toolbar))
        supportActionBar?.setDisplayHomeAsUpEnabled(true)
        Insets.applySystemBarPadding(findViewById(R.id.root))

        devicesView = findViewById(R.id.devices)
        statusView = findViewById(R.id.status)
        usbManager = getSystemService(Context.USB_SERVICE) as? UsbManager

        findViewById<Button>(R.id.btn_refresh).setOnClickListener { refresh() }
        findViewById<Button>(R.id.btn_export).setOnClickListener { previewReport() }

        val filter = IntentFilter().apply {
            addAction(UsbManager.ACTION_USB_DEVICE_ATTACHED)
            addAction(UsbManager.ACTION_USB_DEVICE_DETACHED)
            addAction(ACTION_USB_PERMISSION)
        }
        // not exported: only the system (attach/detach) and this app's own PendingIntent reach it
        ContextCompat.registerReceiver(this, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)

        if (!hasUsbHost()) status("This phone reports no USB host (OTG) support. Demo mode still works.")
        else status("This view only reads USB descriptors and never opens a port. Plug in the adapter via USB-C OTG.")
        refresh()
    }

    override fun onDestroy() {
        unregisterReceiver(receiver)
        io.shutdown()
        super.onDestroy()
    }

    override fun onSupportNavigateUp(): Boolean {
        finish()
        return true
    }

    private fun hasUsbHost(): Boolean =
        packageManager.hasSystemFeature(PackageManager.FEATURE_USB_HOST) && usbManager != null

    private fun snapshots(): List<UsbDeviceSnapshot> {
        val m = usbManager ?: return emptyList()
        return try {
            UsbInspector(m).snapshotAll()
        } catch (e: Exception) {
            status("Error reading USB devices: ${e.javaClass.simpleName}: ${e.message}")
            emptyList()
        }
    }

    private fun refresh() {
        devicesView.removeAllViews()
        devicesView.addView(text(UsbReport.serialStatus(SerialStatus.snapshot).trimEnd()))
        val list = snapshots()
        if (list.isEmpty()) {
            devicesView.addView(text(if (hasUsbHost()) "No USB devices attached." else "USB host not available."))
            return
        }
        val byName = usbManager?.deviceList ?: emptyMap()
        for (snap in list) {
            devicesView.addView(text(UsbReport.describe(snap)))
            val device = byName[snap.deviceName]
            devicesView.addView(Button(this).apply {
                text = getString(if (snap.hasPermission) R.string.permission_granted else R.string.request_permission)
                isEnabled = !snap.hasPermission && device != null
                setOnClickListener { device?.let { requestPermission(it) } }
            })
        }
    }

    /** Asks the user for access. Granting it does not open the device; only the Connect button of the web app does. */
    private fun requestPermission(device: UsbDevice) {
        val m = usbManager ?: return
        // explicit (package-scoped) intent; the system must add extras, so mutable on API 31+
        val intent = Intent(ACTION_USB_PERMISSION).setPackage(packageName)
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or
            (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0)
        val pi = PendingIntent.getBroadcast(this, 0, intent, flags)
        try {
            m.requestPermission(device, pi)
            status("Permission requested…")
        } catch (e: Exception) {
            status("Permission request failed: ${e.javaClass.simpleName}: ${e.message}")
        }
    }

    private fun environment() = ReportEnvironment(
        appVersion = BuildConfig.VERSION_NAME,
        androidRelease = Build.VERSION.RELEASE,
        sdkInt = Build.VERSION.SDK_INT,
        manufacturer = Build.MANUFACTURER,
        model = Build.MODEL,
        webViewVersion = WebViewCompat.getCurrentWebViewPackage(this)?.let { "${it.packageName} ${it.versionName}" },
        usbHostFeature = hasUsbHost(),
    )

    /** Opt-in: the user sees the exact redacted text before choosing to save it. */
    private fun previewReport() {
        val report = UsbReport.redactedReport(environment(), snapshots(), Instant.now().truncatedTo(ChronoUnit.SECONDS).toString(), SerialStatus.snapshot)
        lastReport = report
        AlertDialog.Builder(this)
            .setTitle(R.string.report_preview_title)
            .setMessage(getString(R.string.report_preview_hint) + "\n\n" + report)
            .setPositiveButton(R.string.save) { _, _ -> saveReport.launch("zoeweb-usb-report.txt") }
            .setNegativeButton(R.string.cancel, null)
            .show()
    }

    private fun writeReport(uri: Uri, report: String) {
        io.execute {
            val result = runCatching {
                (contentResolver.openOutputStream(uri, "wt") ?: error("no output stream")).use { it.write(report.toByteArray()) }
            }
            runOnUiThread {
                val msg = result.fold({ getString(R.string.report_saved) }, { getString(R.string.report_failed, it.message ?: it.javaClass.simpleName) })
                Toast.makeText(this, msg, Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun status(s: String) {
        statusView.text = s
    }

    private fun text(s: String) = TextView(this).apply {
        text = s
        typeface = Typeface.MONOSPACE
        textSize = 12f
        setTextColor(getColor(R.color.zoe_text))
        setTextIsSelectable(true)
        setPadding(8, 16, 8, 8)
    }

    companion object {
        const val ACTION_USB_PERMISSION = "io.github.wsedfdee.zoeweblogger.USB_PERMISSION"
    }
}
