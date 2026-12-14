package io.github.wsedfdee.zoeweblogger.web

import org.junit.Assert.assertEquals
import org.junit.Test

class UrlPolicyTest {
    @Test fun localOriginLoadsInWebView() {
        assertEquals(UrlDecision.LOCAL, UrlPolicy.forNavigation("https://appassets.androidplatform.net/index.html#logger"))
        assertEquals(UrlDecision.LOCAL, UrlPolicy.forNavigation("https://APPASSETS.androidplatform.net/"))
        assertEquals(UrlDecision.LOCAL, UrlPolicy.forSubresource("https://appassets.androidplatform.net/assets/ZOE/EVC_Fields.csv"))
        assertEquals(LocalOrigin.ORIGIN, "https://appassets.androidplatform.net")
    }

    @Test fun webLinksGoToTheExternalBrowser() {
        assertEquals(UrlDecision.EXTERNAL, UrlPolicy.forNavigation("https://github.com/fesch/CanZE"))
        assertEquals(UrlDecision.EXTERNAL, UrlPolicy.forNavigation("http://example.org/x"))
    }

    @Test fun lookalikeOriginsAreNotLocal() {
        // http, other port, credentials or a different host must never count as the local origin
        assertEquals(UrlDecision.EXTERNAL, UrlPolicy.forNavigation("http://appassets.androidplatform.net/index.html"))
        assertEquals(UrlDecision.EXTERNAL, UrlPolicy.forNavigation("https://appassets.androidplatform.net:8443/index.html"))
        assertEquals(UrlDecision.EXTERNAL, UrlPolicy.forNavigation("https://appassets.androidplatform.net.evil.example/"))
        assertEquals(UrlDecision.BLOCKED, UrlPolicy.forNavigation("https://user@appassets.androidplatform.net/"))
        assertEquals(UrlDecision.BLOCKED, UrlPolicy.forSubresource("http://appassets.androidplatform.net/js/main.js"))
    }

    @Test fun otherSchemesAreBlocked() {
        for (u in listOf(
            "file:///sdcard/x.html", "content://x/y", "intent://scan/#Intent;scheme=zxing;end",
            "javascript:alert(1)", "about:blank", "data:text/html,hi", "", null, "ht tp://bad url",
        )) {
            assertEquals("for $u", UrlDecision.BLOCKED, UrlPolicy.forNavigation(u))
        }
    }

    @Test fun externalSubresourcesNeverLoad() {
        assertEquals(UrlDecision.BLOCKED, UrlPolicy.forSubresource("https://fonts.googleapis.com/css"))
        assertEquals(UrlDecision.BLOCKED, UrlPolicy.forSubresource("https://example.org/track.js"))
    }
}
