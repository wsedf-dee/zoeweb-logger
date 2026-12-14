package io.github.wsedfdee.zoeweblogger.web

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LocalWebChromeClientTest {
    @Test fun dialogsOnlyForTheLocalOrigin() {
        assertTrue(LocalWebChromeClient.isLocalPage("https://appassets.androidplatform.net/index.html"))
        assertFalse(LocalWebChromeClient.isLocalPage("https://example.com/index.html"))
        assertFalse(LocalWebChromeClient.isLocalPage("http://appassets.androidplatform.net/index.html"))
        assertFalse(LocalWebChromeClient.isLocalPage("file:///android_asset/index.html"))
        assertFalse(LocalWebChromeClient.isLocalPage(null))
        assertFalse(LocalWebChromeClient.isLocalPage("not a url"))
    }
}
