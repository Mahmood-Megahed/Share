package com.lantern.app

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Parcelable
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.util.UUID
import java.util.concurrent.RejectedExecutionException

@CapacitorPlugin(name = "LanternShare")
class LanternSharePlugin : Plugin() {
    override fun load() {
        synchronized(LOCK) { instance = this }
    }

    override fun handleOnDestroy() {
        synchronized(LOCK) { if (instance === this) instance = null }
        super.handleOnDestroy()
    }

    @PluginMethod
    fun getPendingSharedFiles(call: PluginCall) {
        val batches = JSArray()
        synchronized(LOCK) { pending.forEach { batches.put(it.batch) } }
        call.resolve(JSObject().put("batches", batches))
    }

    @PluginMethod
    fun acknowledgeSharedFileBatch(call: PluginCall) {
        val id = call.getString("id") ?: return call.reject("Missing shared batch ID")
        synchronized(LOCK) { pending.removeAll { it.batch.getString("id") == id } }
        call.resolve()
    }

    companion object {
        private const val MAX_BATCHES = 8
        private const val MAX_FILES = 128
        private val LOCK = Any()
        // Keep the original grant-bearing intent until storage has staged the URIs.
        private data class Pending(val batch: JSObject, val intent: Intent)
        private val pending = ArrayDeque<Pending>()
        private var instance: LanternSharePlugin? = null

        private fun publish(batch: JSObject, intent: Intent) {
            synchronized(LOCK) {
                while (pending.size >= MAX_BATCHES) pending.removeFirst()
                pending.addLast(Pending(batch, intent))
                instance?.notifyListeners("shareReceived", batch)
            }
        }

        @JvmStatic
        fun captureIntent(context: android.content.Context, intent: Intent?) {
            if (intent?.action != Intent.ACTION_SEND && intent?.action != Intent.ACTION_SEND_MULTIPLE) return
            val sharedIntent = intent ?: return
            val uris = linkedSetOf<Uri>()
            sharedIntent.data?.let(uris::add)
            if (Build.VERSION.SDK_INT >= 33) {
                if (sharedIntent.action == Intent.ACTION_SEND) {
                    sharedIntent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)?.let(uris::add)
                } else {
                    sharedIntent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Parcelable::class.java)
                        ?.mapNotNull { it as? Uri }?.forEach(uris::add)
                }
            } else {
                @Suppress("DEPRECATION")
                if (sharedIntent.action == Intent.ACTION_SEND) {
                    (sharedIntent.getParcelableExtra<Parcelable>(Intent.EXTRA_STREAM) as? Uri)?.let(uris::add)
                } else {
                    @Suppress("DEPRECATION")
                    sharedIntent.getParcelableArrayListExtra<Parcelable>(Intent.EXTRA_STREAM)
                        ?.mapNotNull { it as? Uri }?.forEach(uris::add)
                }
            }
            sharedIntent.clipData?.let { clip ->
                for (index in 0 until clip.itemCount) clip.getItemAt(index).uri?.let(uris::add)
            }
            val text = sharedIntent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
                ?: sharedIntent.clipData?.let { if (it.itemCount > 0) it.getItemAt(0).text?.toString() else null }
            val batch = JSObject().put("id", UUID.randomUUID().toString()).put("files", JSArray())
            if (uris.size > MAX_FILES) { publish(batch.put("error", "TOO_MANY_FILES"), sharedIntent); return }
            try {
                LanternSharedFiles.worker.execute {
                    val files = JSArray()
                    uris.filter { it.scheme == "content" || it.scheme == "file" }.forEach { uri ->
                        val metadata = LanternSharedFiles.metadata(context.contentResolver, uri)
                        files.put(JSObject().put("uri", uri.toString()).put("name", metadata.name)
                            .put("size", metadata.size.takeIf { it >= 0 }?.toString()).put("mime", metadata.mime))
                    }
                    batch.put("files", files)
                    if (!text.isNullOrBlank()) {
                        if (text.toByteArray(Charsets.UTF_8).size <= 65536) batch.put("text", text)
                        else batch.put("error", "TEXT_TOO_LARGE")
                    }
                    if (files.length() > 0 || batch.has("text") || batch.has("error")) publish(batch, sharedIntent)
                }
            } catch (_: RejectedExecutionException) { publish(batch.put("error", "SHARE_QUEUE_FULL"), sharedIntent) }
        }
    }
}
