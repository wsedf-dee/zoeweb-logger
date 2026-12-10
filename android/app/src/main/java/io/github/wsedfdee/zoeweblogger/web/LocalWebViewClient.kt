package io.github.wsedfdee.zoeweblogger.web

import android.net.Uri
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewClientCompat
import java.io.ByteArrayInputStream

/**
 * Serves the bundled web app from [LocalOrigin] and enforces [UrlPolicy]:
 * local pages load in the WebView, web links go to the external browser,
 * everything else is refused. Non-local sub-resources never reach the network.
 */
class LocalWebViewClient(
    private val assetLoader: WebViewAssetLoader,
    private val openExternal: (Uri) -> Unit,
) : WebViewClientCompat() {

    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
        val url = request.url
        val scheme = url.scheme?.lowercase()
        // data:/blob: sub-resources stay inside the page and never hit the network
        if (scheme != "http" && scheme != "https") return null
        return when (UrlPolicy.forSubresource(url.toString())) {
            UrlDecision.LOCAL -> assetLoader.shouldInterceptRequest(url) ?: notFound()
            else -> forbidden()
        }
    }

    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        val url = request.url
        return when (UrlPolicy.forNavigation(url.toString())) {
            UrlDecision.LOCAL -> false
            UrlDecision.EXTERNAL -> {
                if (request.isForMainFrame || request.hasGesture()) openExternal(url)
                true
            }
            UrlDecision.BLOCKED -> true
        }
    }

    private fun notFound() = error(404, "Not Found")
    private fun forbidden() = error(403, "Forbidden")

    private fun error(code: Int, reason: String) = WebResourceResponse(
        "text/plain", "utf-8", code, reason, mapOf("Cache-Control" to "no-store"),
        ByteArrayInputStream(ByteArray(0)),
    )
}
