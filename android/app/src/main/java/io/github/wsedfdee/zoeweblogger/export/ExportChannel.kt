package io.github.wsedfdee.zoeweblogger.export

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.DocumentsContract
import android.util.Log
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContract
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import io.github.wsedfdee.zoeweblogger.web.LocalOrigin
import java.io.OutputStream
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * The single permitted JS→Kotlin channel in Phase A: saves Data Logger CSV/JSONL
 * exports through the Storage Access Framework (ACTION_CREATE_DOCUMENT).
 *
 * - Injected as `ZoeWebAndroid` only into frames of [LocalOrigin.ORIGIN]
 *   (WebViewCompat.addWebMessageListener); no addJavascriptInterface.
 * - Messages are validated by [ExportProtocol]; only text exports of the allowed
 *   MIME types, bounded in size, are written, and only to the URI the user picked.
 * - It exposes no USB, serial, ELM327 or ECU functionality.
 *
 * RequiresFeature: every reply proxy comes from a listener that [attach] only
 * registers after checking WEB_MESSAGE_LISTENER, so the feature is present.
 */
@SuppressLint("RequiresFeature")
class ExportChannel(private val activity: ComponentActivity) {

    private val main = Handler(Looper.getMainLooper())
    private val io: ExecutorService = Executors.newSingleThreadExecutor()
    private val picker: ActivityResultLauncher<Pair<String, String>> =
        activity.registerForActivityResult(CreateTextDocument()) { uri -> onPicked(uri) }

    /** One transfer at a time; only touched on the main thread. */
    private var active: Active? = null

    private class Active(
        val transfer: ExportTransfer,
        val reply: JavaScriptReplyProxy,
        var uri: Uri? = null,
        var out: OutputStream? = null,
        var failed: Boolean = false,
    )

    companion object {
        const val JS_OBJECT_NAME = "ZoeWebAndroid"
        private const val TAG = "ExportChannel"

        fun isSupported(): Boolean = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
    }

    /** Must be called before the page is loaded. Returns false if the WebView lacks the feature. */
    fun attach(webView: WebView): Boolean {
        if (!isSupported()) return false
        WebViewCompat.addWebMessageListener(webView, JS_OBJECT_NAME, setOf(LocalOrigin.ORIGIN)) { _, message, sourceOrigin, isMainFrame, reply ->
            onMessage(message, sourceOrigin, isMainFrame, reply)
        }
        return true
    }

    fun close() {
        active?.let { abort(it, deletePartial = true) }
        io.shutdown()
    }

    private fun onMessage(message: WebMessageCompat, sourceOrigin: Uri, isMainFrame: Boolean, reply: JavaScriptReplyProxy) {
        // defence in depth: the listener is already restricted to the local origin
        if (!isMainFrame || sourceOrigin.toString().trimEnd('/') != LocalOrigin.ORIGIN) return
        if (message.type != WebMessageCompat.TYPE_STRING) return
        val msg = try {
            ExportProtocol.parse(message.data)
        } catch (e: ExportProtocol.ProtocolException) {
            Log.w(TAG, "rejected message: ${e.message}")
            // Only one export runs at a time: a rejected message during it (e.g. a chunk
            // over the size limit) must fail that export at once, with an error to the
            // page and the partial file removed, instead of leaving it waiting.
            active?.let { fail(it, "export message rejected: ${e.message}") }
            return
        }
        when (msg) {
            is ExportProtocol.Message.Begin -> begin(msg, reply)
            is ExportProtocol.Message.Chunk -> chunk(msg)
            is ExportProtocol.Message.End -> end(msg)
            is ExportProtocol.Message.Abort -> active?.takeIf { it.transfer.id == msg.id }?.let { abort(it, deletePartial = true) }
        }
    }

    private fun begin(msg: ExportProtocol.Message.Begin, reply: JavaScriptReplyProxy) {
        if (active != null) {
            reply.postMessage(ExportProtocol.error(msg.id, "another export is in progress"))
            return
        }
        active = Active(ExportTransfer(msg.id, msg.fileName, msg.mime), reply)
        try {
            picker.launch(msg.mime to msg.fileName)
        } catch (e: Exception) {
            active = null
            reply.postMessage(ExportProtocol.error(msg.id, "cannot open the document picker"))
        }
    }

    private fun onPicked(uri: Uri?) {
        val a = active
        if (a == null) {
            // the export was abandoned while the picker was open: remove the empty file
            io.execute { deleteQuietly(uri) }
            return
        }
        if (uri == null) {
            active = null
            a.reply.postMessage(ExportProtocol.cancelled(a.transfer.id))
            return
        }
        a.uri = uri
        io.execute {
            val result = runCatching { openOutput(activity, uri) }
            main.post {
                if (active !== a) { result.getOrNull()?.closeQuietly(); return@post }
                result.onSuccess { a.out = it; a.reply.postMessage(ExportProtocol.ready(a.transfer.id)) }
                    .onFailure { fail(a, "cannot open the chosen file") }
            }
        }
    }

    private fun chunk(msg: ExportProtocol.Message.Chunk) {
        val a = active?.takeIf { it.transfer.id == msg.id && it.out != null && !it.failed } ?: return
        val bytes = try {
            a.transfer.accept(msg)
        } catch (e: ExportProtocol.ProtocolException) {
            fail(a, e.message ?: "invalid chunk"); return
        }
        val out = a.out!!
        io.execute {
            val ok = runCatching { out.write(bytes) }.isSuccess
            main.post {
                if (active !== a) return@post
                if (ok) a.reply.postMessage(ExportProtocol.ack(a.transfer.id, msg.seq)) else fail(a, "writing the file failed")
            }
        }
    }

    private fun end(msg: ExportProtocol.Message.End) {
        val a = active?.takeIf { it.transfer.id == msg.id && it.out != null && !it.failed } ?: return
        try {
            a.transfer.finish(msg)
        } catch (e: ExportProtocol.ProtocolException) {
            fail(a, e.message ?: "invalid end"); return
        }
        val out = a.out!!
        io.execute {
            val ok = runCatching { out.flush(); out.close() }.isSuccess
            main.post {
                if (active !== a) return@post
                a.out = null
                active = null
                if (ok) a.reply.postMessage(ExportProtocol.done(a.transfer.id, a.transfer.bytes))
                else {
                    deleteQuietly(a.uri)
                    a.reply.postMessage(ExportProtocol.error(a.transfer.id, "finishing the file failed"))
                }
            }
        }
    }

    private fun fail(a: Active, reason: String) {
        a.failed = true
        a.reply.postMessage(ExportProtocol.error(a.transfer.id, reason))
        abort(a, deletePartial = true)
    }

    /** Close the stream and remove a partially written document so no truncated file is left behind. */
    private fun abort(a: Active, deletePartial: Boolean) {
        if (active === a) active = null
        val out = a.out
        val uri = a.uri
        a.out = null
        io.execute {
            out?.closeQuietly()
            if (deletePartial) deleteQuietly(uri)
        }
    }

    private fun deleteQuietly(uri: Uri?) {
        if (uri == null) return
        runCatching { DocumentsContract.deleteDocument(activity.contentResolver, uri) }
    }

    private fun openOutput(context: Context, uri: Uri): OutputStream {
        val resolver = context.contentResolver
        // "wt" truncates where supported; fall back to "w" for providers that reject it
        return runCatching { resolver.openOutputStream(uri, "wt") }.getOrNull()
            ?: resolver.openOutputStream(uri, "w")
            ?: throw IllegalStateException("no output stream")
    }

    private fun OutputStream.closeQuietly() = runCatching { close() }

    /** ACTION_CREATE_DOCUMENT with a per-call MIME type and suggested name. */
    private class CreateTextDocument : ActivityResultContract<Pair<String, String>, Uri?>() {
        override fun createIntent(context: Context, input: Pair<String, String>): Intent =
            Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType(input.first)
                .putExtra(Intent.EXTRA_TITLE, input.second)

        override fun parseResult(resultCode: Int, intent: Intent?): Uri? =
            if (resultCode == android.app.Activity.RESULT_OK) intent?.data else null
    }
}
