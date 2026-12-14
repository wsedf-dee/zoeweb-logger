package io.github.wsedfdee.zoeweblogger.web

import java.net.URI

/**
 * The one fixed origin the bundled web app is served from.
 *
 * PERMANENT: IndexedDB/localStorage data (recorded sessions) is bound to this
 * origin, and the Phase C migration reads it from here. Changing it requires an
 * explicit migration plan (see CLAUDE.md).
 */
object LocalOrigin {
    const val HOST = "appassets.androidplatform.net"
    const val ORIGIN = "https://$HOST"
    const val START_URL = "$ORIGIN/index.html"
}

/** What the WebView may do with a URL. */
enum class UrlDecision {
    /** Bundled asset on the local origin: load inside the WebView. */
    LOCAL,

    /** Ordinary web link: hand to the user's browser, never load in the WebView. */
    EXTERNAL,

    /** Anything else (file:, content:, intent:, javascript:, malformed…): refuse. */
    BLOCKED,
}

object UrlPolicy {
    /** Decision for a top-level navigation (link click, location change). */
    fun forNavigation(url: String?): UrlDecision {
        val uri = parse(url) ?: return UrlDecision.BLOCKED
        val scheme = uri.scheme?.lowercase() ?: return UrlDecision.BLOCKED
        return when {
            isLocal(uri) -> UrlDecision.LOCAL
            (scheme == "https" || scheme == "http") && !uri.host.isNullOrEmpty() && uri.userInfo == null -> UrlDecision.EXTERNAL
            else -> UrlDecision.BLOCKED
        }
    }

    /**
     * Decision for a sub-resource request (script, CSS, fetch, image) that reached
     * shouldInterceptRequest. Only the local origin is served; every other
     * http(s) request is answered with an error instead of touching the network.
     */
    fun forSubresource(url: String?): UrlDecision {
        val uri = parse(url) ?: return UrlDecision.BLOCKED
        return if (isLocal(uri)) UrlDecision.LOCAL else UrlDecision.BLOCKED
    }

    fun isLocal(uri: URI): Boolean =
        uri.scheme.equals("https", ignoreCase = true) &&
            uri.host.equals(LocalOrigin.HOST, ignoreCase = true) &&
            (uri.port == -1 || uri.port == 443) &&
            uri.userInfo == null

    private fun parse(url: String?): URI? {
        if (url.isNullOrBlank()) return null
        return try {
            URI(url.trim())
        } catch (_: Exception) {
            null
        }
    }
}
