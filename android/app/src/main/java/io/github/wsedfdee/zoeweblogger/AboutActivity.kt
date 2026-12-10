package io.github.wsedfdee.zoeweblogger

import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.widget.Button
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.widget.Toolbar

/** GPL-3.0 notice, source link, credits and third-party licences. */
class AboutActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_about)
        setSupportActionBar(findViewById<Toolbar>(R.id.toolbar))
        supportActionBar?.setDisplayHomeAsUpEnabled(true)
        Insets.applySystemBarPadding(findViewById(R.id.root))

        val text = findViewById<TextView>(R.id.text)
        val notices = resources.openRawResource(R.raw.third_party_notices).bufferedReader().use { it.readText() }
        text.text = getString(R.string.app_name) + " " + BuildConfig.VERSION_NAME + "\n\n" + notices

        findViewById<Button>(R.id.btn_source).setOnClickListener {
            try {
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(SOURCE_URL)).addCategory(Intent.CATEGORY_BROWSABLE))
            } catch (_: ActivityNotFoundException) {
                Toast.makeText(this, R.string.no_browser, Toast.LENGTH_SHORT).show()
            }
        }
        findViewById<Button>(R.id.btn_licence).setOnClickListener {
            // LICENSE is bundled with the web assets (repository root)
            text.text = assets.open("LICENSE").bufferedReader().use { it.readText() }
        }
    }

    override fun onSupportNavigateUp(): Boolean {
        finish()
        return true
    }

    companion object {
        const val SOURCE_URL = "https://github.com/wsedf-dee/zoeweb-logger"
    }
}
