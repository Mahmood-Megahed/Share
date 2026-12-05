package com.lantern.app

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Parcelable
import android.provider.OpenableColumns
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.util.UUID

@CapacitorPlugin(name = "LanternShare")
class LanternSharePlugin : Plugin() {
    override fun load() {
        synchronized(LOCK) { instance = this }
    }

    @PluginMethod
    fun getPendingSharedFiles(call: PluginCall) {
        val batches = JSArray()
        synchronized(LOCK) { pending.forEach(batches::put) }
        call.resolve(JSObject().put("batches", batches))
    }

    @PluginMethod
    fun acknowledgeSharedFileBatch(call: PluginCall) {
        val id = call.getString("id") ?: return call.reject("Missing shared batch ID")
        synchronized(LOCK) { pending.removeAll { it.getString("id") == id } }
        call.resolve()
    }

    companion object {
        private const val MAX_BATCHES = 8
        private val LOCK = Any()
        private val pending = ArrayDeque<JSObject>()
        private var instance: LanternSharePlugin? = null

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
            if (uris.isEmpty() && sharedIntent.type == "text/plain") {
                val sharedText = sharedIntent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
                    ?: sharedIntent.clipData?.let { if (it.itemCount > 0) it.getItemAt(0).text?.toString() else null }
                sharedText?.let { text ->
                    if (text.isNotBlank()) {
                        val batch = JSObject().put("id", UUID.randomUUID().toString()).put("files", JSArray())
                        if (text.toByteArray(Charsets.UTF_8).size <= 65536) batch.put("text", text)
                        else batch.put("text", "").put("error", "TEXT_TOO_LARGE")
                        synchronized(LOCK) {
                            while (pending.size >= MAX_BATCHES) pending.removeFirst()
                            pending.addLast(batch)
                            instance?.notifyListeners("shareReceived", batch)
                        }
                        return
                    }
                }
            }
            if (uris.isEmpty()) return

            val grantFlags = sharedIntent.flags and (Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
            if (grantFlags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0) {
                uris.forEach { uri -> runCatching { context.contentResolver.takePersistableUriPermission(uri, grantFlags) } }
            }
            val files = JSArray()
            uris.forEach { uri ->
                if (uri.scheme != "content" && uri.scheme != "file") return@forEach
                try {
                    val metadata = context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
                        if (!cursor.moveToFirst()) null else {
                            val nameColumn = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                            val sizeColumn = cursor.getColumnIndex(OpenableColumns.SIZE)
                            val name = if (nameColumn >= 0) cursor.getString(nameColumn) else null
                            val size = if (sizeColumn >= 0 && !cursor.isNull(sizeColumn)) cursor.getLong(sizeColumn) else -1L
                            name to size
                        }
                    } ?: (uri.lastPathSegment to -1L)
                    val name = (metadata.first ?: "shared-file").replace(Regex("[/\\\\\\u0000-\\u001f]"), "_").take(240).ifBlank { "shared-file" }
                    files.put(JSObject()
                        .put("uri", uri.toString())
                        .put("name", name)
                        .put("size", metadata.second.takeIf { it >= 0 }?.toString())
                        .put("mime", runCatching { context.contentResolver.getType(uri) }.getOrNull() ?: "application/octet-stream"))
                } catch (_: Exception) {
                    files.put(JSObject().put("uri", uri.toString()).put("name", uri.lastPathSegment ?: "shared-file")
                        .put("mime", runCatching { context.contentResolver.getType(uri) }.getOrNull() ?: "application/octet-stream"))
                }
            }
            if (files.length() == 0) return
            val batch = JSObject().put("id", UUID.randomUUID().toString()).put("files", files)
            synchronized(LOCK) {
                while (pending.size >= MAX_BATCHES) pending.removeFirst()
                pending.addLast(batch)
                instance?.notifyListeners("shareReceived", batch)
            }
        }
    }
}
