package io.github.wsedfdee.zoeweblogger.web

import android.app.Activity
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.WebChromeClient
import android.webkit.WebView
import androidx.appcompat.app.AlertDialog

/**
 * Shows the web app's alert() and confirm() as native dialogs.
 *
 * Without a WebChromeClient, Android's WebView shows no dialog and confirm()
 * returns false at once. That silently broke every confirmation in the app,
 * for example "Resume (confirm)" after a vehicle link loss and deleting
 * recordings. The dialogs are shown only for pages of [LocalOrigin]; anything
 * else is cancelled (answer "no"). prompt() is not used by the Android build
 * and is always cancelled.
 */
class LocalWebChromeClient(private val activity: Activity) : WebChromeClient() {

    override fun onJsAlert(view: WebView, url: String?, message: String?, result: JsResult): Boolean =
        show(url, message, result, withCancel = false)

    override fun onJsConfirm(view: WebView, url: String?, message: String?, result: JsResult): Boolean =
        show(url, message, result, withCancel = true)

    override fun onJsPrompt(view: WebView, url: String?, message: String?, defaultValue: String?, result: JsPromptResult): Boolean {
        result.cancel()
        return true
    }

    private fun show(url: String?, message: String?, result: JsResult, withCancel: Boolean): Boolean {
        if (!isLocalPage(url) || activity.isFinishing || activity.isDestroyed) {
            result.cancel()
            return true
        }
        var answered = false
        val builder = AlertDialog.Builder(activity)
            .setMessage(message ?: "")
            .setPositiveButton(android.R.string.ok) { _, _ -> answered = true; result.confirm() }
            .setOnDismissListener { if (!answered) { answered = true; result.cancel() } }
        if (withCancel) builder.setNegativeButton(android.R.string.cancel) { _, _ -> answered = true; result.cancel() }
        builder.show()
        return true
    }

    companion object {
        fun isLocalPage(url: String?): Boolean = UrlPolicy.forSubresource(url) == UrlDecision.LOCAL
    }
}
