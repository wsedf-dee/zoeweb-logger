package io.github.wsedfdee.zoeweblogger

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.Menu
import android.view.MenuItem
import android.view.ViewGroup
import android.webkit.WebSettings
import android.webkit.WebView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.widget.Toolbar
import androidx.webkit.WebViewAssetLoader
import io.github.wsedfdee.zoeweblogger.export.ExportChannel
import io.github.wsedfdee.zoeweblogger.serial.SerialBridge
import io.github.wsedfdee.zoeweblogger.usb.UsbDiagnosticsActivity
import io.github.wsedfdee.zoeweblogger.web.LocalOrigin
import io.github.wsedfdee.zoeweblogger.web.LocalWebChromeClient
import io.github.wsedfdee.zoeweblogger.web.LocalWebViewClient

/**
 * Hosts the bundled ZoeWeb web app in a locked-down WebView.
 * Demo mode, Data Logger with IndexedDB history, SAF export, and (Phase B) the
 * read-only USB serial transport [SerialBridge]. No network access.
 */
class MainActivity : AppCompatActivity() {

    private var webView: WebView? = null
    private var exportChannel: ExportChannel? = null
    private var serialBridge: SerialBridge? = null

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        setSupportActionBar(findViewById<Toolbar>(R.id.toolbar))
        // the bar carries the safety status (read-only, Demo only) and the app menu
        supportActionBar?.setTitle(R.string.toolbar_status)
        Insets.applySystemBarPadding(findViewById(R.id.root))

        val container = findViewById<ViewGroup>(R.id.web_container)

        // The read-only UI layer (hidden write screens) and the export channel both
        // depend on the origin-restricted message listener. Without it, do not load.
        if (!ExportChannel.isSupported()) {
            container.addView(TextView(this).apply {
                text = getString(R.string.webview_unsupported_title) + "\n\n" + getString(R.string.webview_unsupported)
                setPadding(48, 48, 48, 48)
                setTextColor(getColor(R.color.zoe_text))
                textSize = 16f
            })
            return
        }

        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)

        val wv = WebView(this)
        container.addView(wv, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        webView = wv

        val assetLoader = WebViewAssetLoader.Builder()
            .setDomain(LocalOrigin.HOST)
            .setHttpAllowed(false)
            .addPathHandler("/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        with(wv.settings) {
            javaScriptEnabled = true          // the app is JavaScript
            domStorageEnabled = true          // localStorage settings + IndexedDB recordings
            allowFileAccess = false
            allowContentAccess = false
            @Suppress("DEPRECATION")
            allowFileAccessFromFileURLs = false
            @Suppress("DEPRECATION")
            allowUniversalAccessFromFileURLs = false
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setGeolocationEnabled(false)
            mediaPlaybackRequiresUserGesture = true
            cacheMode = WebSettings.LOAD_NO_CACHE
        }
        wv.webViewClient = LocalWebViewClient(assetLoader, ::openExternal)
        // without this, confirm() returns false silently (e.g. "Resume (confirm)", deleting recordings)
        wv.webChromeClient = LocalWebChromeClient(this)
        wv.setDownloadListener { _, _, _, _, _ ->
            Toast.makeText(this, R.string.no_downloads, Toast.LENGTH_LONG).show()
        }

        val channel = ExportChannel(this)
        check(channel.attach(wv)) { "export channel unavailable" }
        exportChannel = channel
        serialBridge = SerialBridge(this).also { it.attach(wv) }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val w = webView
                if (w != null && w.canGoBack()) w.goBack() else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            }
        })

        wv.loadUrl(LocalOrigin.START_URL)
    }

    private fun openExternal(uri: Uri) {
        val intent = Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)
        try {
            startActivity(intent)
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, R.string.no_browser, Toast.LENGTH_SHORT).show()
        }
    }

    override fun onCreateOptionsMenu(menu: Menu): Boolean {
        menuInflater.inflate(R.menu.main, menu)
        return true
    }

    override fun onOptionsItemSelected(item: MenuItem): Boolean = when (item.itemId) {
        R.id.action_usb -> { startActivity(Intent(this, UsbDiagnosticsActivity::class.java)); true }
        R.id.action_about -> { startActivity(Intent(this, AboutActivity::class.java)); true }
        else -> super.onOptionsItemSelected(item)
    }

    override fun onDestroy() {
        exportChannel?.close()
        serialBridge?.close()
        webView?.let {
            (it.parent as? ViewGroup)?.removeView(it)
            it.destroy()
        }
        webView = null
        super.onDestroy()
    }
}
