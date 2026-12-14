package io.github.wsedfdee.zoeweblogger.spike

import android.Manifest
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.hardware.usb.UsbManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup
import android.widget.Button
import android.widget.CheckBox
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.hoho.android.usbserial.driver.UsbSerialProber

/**
 * Phase C A/B spike screen (THROW-AWAY, build type "spike" only).
 * Starts/stops [SpikeService] and exports its result file through the system
 * document picker.
 */
class SpikeActivity : AppCompatActivity() {

    private val main = Handler(Looper.getMainLooper())
    private lateinit var status: TextView
    private lateinit var wake: CheckBox
    private lateinit var minutes: RadioGroup
    private var receiverRegistered = false

    private val export = registerForActivityResult(ActivityResultContracts.CreateDocument("text/csv")) { uri ->
        val f = SpikeState.file ?: return@registerForActivityResult
        if (uri == null) return@registerForActivityResult
        val ok = runCatching { contentResolver.openOutputStream(uri, "wt")!!.use { o -> f.inputStream().use { it.copyTo(o) } } }.isSuccess
        Toast.makeText(this, if (ok) "Exported" else "Export failed", Toast.LENGTH_LONG).show()
    }

    private val notifPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (!granted) Toast.makeText(this, "No notification permission: the spike runs, but its notification is hidden. Stop it here.", Toast.LENGTH_LONG).show()
        startChecked()
    }

    private val usbPermission = object : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
            if (intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false)) startService()
            else Toast.makeText(this@SpikeActivity, "USB permission denied", Toast.LENGTH_LONG).show()
        }
    }

    private val refresh = object : Runnable {
        override fun run() {
            val f = SpikeState.file
            status.text = "Status: ${SpikeState.status}\nResult file: ${f?.name ?: "–"}"
            main.postDelayed(this, 1000)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val pad = (16 * resources.displayMetrics.density).toInt()
        val col = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(pad, pad, pad, pad) }
        col.addView(TextView(this).apply {
            text = "Phase C A/B spike — measurement only, throw-away build.\n\n" +
                "Plug the vLinker FS in via OTG (no car needed). Start, then turn the screen off and leave the phone " +
                "for the whole run. It sends only 'atrv' once per second through the read-only filter and records " +
                "timing and counts — no response contents. Export the file afterwards.\n\n" +
                "Runs requested: 30 min without wake lock, then 30 min with wake lock."
        })
        minutes = RadioGroup(this).apply {
            listOf(30, 120, 5).forEachIndexed { i, m ->
                addView(RadioButton(this@SpikeActivity).apply { id = 1000 + m; text = if (m == 5) "5 min (quick check)" else "$m min"; isChecked = i == 0 })
            }
        }
        col.addView(minutes)
        wake = CheckBox(this).apply { text = "Hold a partial wake lock" }
        col.addView(wake)
        col.addView(Button(this).apply { text = "Start"; setOnClickListener { onStart_() } })
        col.addView(Button(this).apply {
            text = "Stop"
            setOnClickListener { startService(Intent(this@SpikeActivity, SpikeService::class.java).setAction(SpikeService.ACTION_STOP)) }
        })
        col.addView(Button(this).apply {
            text = "Export last result"
            setOnClickListener {
                val f = SpikeState.file
                if (f == null || SpikeState.running) Toast.makeText(this@SpikeActivity, "No finished result yet", Toast.LENGTH_SHORT).show()
                else export.launch(f.name)
            }
        })
        status = TextView(this)
        col.addView(status)
        val scroll = ScrollView(this).apply { addView(col, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT) }
        ViewCompat.setOnApplyWindowInsetsListener(scroll) { v, insets ->
            val b = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            v.setPadding(b.left, b.top, b.right, b.bottom)
            insets
        }
        setContentView(scroll)
        ContextCompat.registerReceiver(this, usbPermission, IntentFilter(ACTION_USB_PERMISSION), ContextCompat.RECEIVER_NOT_EXPORTED)
        receiverRegistered = true
    }

    override fun onResume() { super.onResume(); main.post(refresh) }
    override fun onPause() { main.removeCallbacks(refresh); super.onPause() }
    override fun onDestroy() {
        if (receiverRegistered) runCatching { unregisterReceiver(usbPermission) }
        super.onDestroy()
    }

    @Suppress("FunctionName")
    private fun onStart_() {
        if (SpikeState.running) { Toast.makeText(this, "Already running", Toast.LENGTH_SHORT).show(); return }
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) notifPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        else startChecked()
    }

    private fun startChecked() {
        val usb = getSystemService(Context.USB_SERVICE) as UsbManager
        val drivers = runCatching { UsbSerialProber.getDefaultProber().findAllDrivers(usb) }.getOrDefault(emptyList())
        val d = when (drivers.size) {
            1 -> drivers[0].device
            0 -> { Toast.makeText(this, "No USB serial adapter found — plug in the vLinker via OTG", Toast.LENGTH_LONG).show(); return }
            else -> { Toast.makeText(this, "More than one adapter attached", Toast.LENGTH_LONG).show(); return }
        }
        if (usb.hasPermission(d)) { startService(); return }
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
        usb.requestPermission(d, PendingIntent.getBroadcast(this, 7, Intent(ACTION_USB_PERMISSION).setPackage(packageName), flags))
    }

    private fun startService() {
        val m = minutes.checkedRadioButtonId - 1000
        ContextCompat.startForegroundService(this, Intent(this, SpikeService::class.java)
            .setAction(SpikeService.ACTION_START)
            .putExtra(SpikeService.EXTRA_MINUTES, if (m > 0) m else 30)
            .putExtra(SpikeService.EXTRA_WAKELOCK, wake.isChecked))
        SpikeState.update(status = "starting…")
    }

    companion object {
        private const val ACTION_USB_PERMISSION = "io.github.wsedfdee.zoeweblogger.spike.USB_PERMISSION"
    }
}
