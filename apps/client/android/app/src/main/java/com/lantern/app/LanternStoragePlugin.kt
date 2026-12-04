package com.lantern.app

import android.app.Activity
import android.content.ContentValues
import android.content.Intent
import android.database.Cursor
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.Base64
import android.widget.Toast
import androidx.core.content.FileProvider
import androidx.activity.result.ActivityResult
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

@CapacitorPlugin(name = "LanternStorage")
class LanternStoragePlugin : Plugin() {
    private val io: ExecutorService = Executors.newSingleThreadExecutor()
    private val sources = ConcurrentHashMap<String, SourceHandle>()
    private val destinations = ConcurrentHashMap<String, DestinationHandle>()

    private data class Metadata(val name: String, val size: Long, val mime: String)

    private class SourceHandle(val uri: Uri, val size: Long) {
        private var input: InputStream? = null
        private var position = 0L

        @Synchronized
        fun read(resolver: android.content.ContentResolver, offset: Long, length: Int): ByteArray {
            if (offset < 0 || length < 0 || offset + length > size) throw IllegalArgumentException("Invalid source range")
            if (input == null || offset < position) reopen(resolver)
            val stream = input ?: throw IllegalStateException("Source stream unavailable")
            val skipBuffer = ByteArray(8192)
            while (position < offset) {
                val count = stream.read(skipBuffer, 0, minOf(skipBuffer.size.toLong(), offset - position).toInt())
                if (count <= 0) throw IllegalStateException("Source ended before requested offset")
                position += count
            }
            val bytes = ByteArray(length)
            var read = 0
            while (read < length) {
                val count = stream.read(bytes, read, length - read)
                if (count < 0) throw IllegalStateException("Source ended before its declared size")
                if (count == 0) continue
                read += count
            }
            position += read
            return bytes
        }

        @Synchronized
        fun close() {
            try { input?.close() } finally { input = null; position = 0L }
        }

        private fun reopen(resolver: android.content.ContentResolver) {
            input?.close()
            input = resolver.openInputStream(uri) ?: throw IllegalStateException("Could not open selected document")
            position = 0L
        }
    }

    private class DestinationHandle(
        val uri: Uri?,
        val file: File?,
        val temporaryFile: File?,
        val output: OutputStream,
        val expectedSize: Long,
        val path: String,
    ) {
        val digest: MessageDigest = MessageDigest.getInstance("SHA-256")
        var written = 0L
        var closed = false
    }

    override fun handleOnDestroy() {
        sources.values.forEach { runCatching { it.close() } }
        destinations.values.forEach { runCatching { deleteDestination(it) } }
        sources.clear()
        destinations.clear()
        io.shutdownNow()
        super.handleOnDestroy()
    }

    @PluginMethod
    fun pickFiles(call: PluginCall) {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        }
        startActivityForResult(call, intent, "filesPicked")
    }

    @PluginMethod
    fun pickFolder(call: PluginCall) {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
        startActivityForResult(call, intent, "folderPicked")
    }

    @ActivityCallback
    private fun filesPicked(call: PluginCall?, result: ActivityResult?) {
        if (call == null) return
        val data = result?.data
        val uris = linkedSetOf<Uri>()
        if (result?.resultCode == Activity.RESULT_OK && data != null) {
            data.data?.let(uris::add)
            data.clipData?.let { clip -> for (i in 0 until clip.itemCount) clip.getItemAt(i).uri?.let(uris::add) }
        }
        if (uris.isEmpty()) { call.resolve(JSObject().put("cancelled", true).put("entries", JSArray())); return }
        io.execute {
            try {
                val entries = JSArray()
                for (uri in uris) {
                    retainGrant(uri, data?.flags ?: 0)
                    val metadata = metadata(uri)
                    if (metadata.size < 0 || metadata.size > MAX_FILE_SIZE) throw IllegalArgumentException("Selected document has no supported size")
                    val handle = UUID.randomUUID().toString()
                    sources[handle] = SourceHandle(uri, metadata.size)
                    entries.put(sourceEntry(handle, safeSegment(metadata.name), metadata.size, metadata.mime))
                }
                call.resolve(JSObject().put("cancelled", false).put("entries", entries))
            } catch (error: Exception) {
                call.reject("Could not read selected files", error)
            }
        }
    }

    @ActivityCallback
    private fun folderPicked(call: PluginCall?, result: ActivityResult?) {
        if (call == null) return
        val uri = result?.data?.data
        if (result?.resultCode != Activity.RESULT_OK || uri == null) {
            call.resolve(JSObject().put("cancelled", true).put("entries", JSArray()))
            return
        }
        retainGrant(uri, result.data?.flags ?: 0)
        io.execute {
            val registered = mutableListOf<String>()
            try {
                val rootId = DocumentsContract.getTreeDocumentId(uri)
                val rootUri = DocumentsContract.buildDocumentUriUsingTree(uri, rootId)
                val rootName = safeSegment(metadata(rootUri).name)
                val entries = JSArray()
                entries.put(JSObject().put("kind", "directory").put("path", rootName))
                enumerateTree(uri, rootId, rootName, 0, entries, registered)
                call.resolve(JSObject().put("cancelled", false).put("entries", entries))
            } catch (error: Exception) {
                registered.forEach { sources.remove(it)?.let { source -> runCatching { source.close() } } }
                call.reject("Could not enumerate selected folder", error)
            }
        }
    }

    private fun enumerateTree(treeUri: Uri, parentId: String, parentPath: String, depth: Int, entries: JSArray, registered: MutableList<String>) {
        if (depth > MAX_DEPTH || entries.length() >= MAX_ENTRIES) throw IllegalArgumentException("Selected folder exceeds limits")
        val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentId)
        val projection = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE,
        )
        context.contentResolver.query(childrenUri, projection, null, null, null)?.use { cursor ->
            while (cursor.moveToNext()) {
                if (entries.length() >= MAX_ENTRIES) throw IllegalArgumentException("Selected folder exceeds limits")
                val id = cursor.getString(0) ?: continue
                val name = safeSegment(cursor.getString(1) ?: "item")
                val path = "$parentPath/$name"
                if (cursor.getString(2) == DocumentsContract.Document.MIME_TYPE_DIR) {
                    entries.put(JSObject().put("kind", "directory").put("path", path))
                    enumerateTree(treeUri, id, path, depth + 1, entries, registered)
                } else {
                    val size = if (cursor.isNull(3)) -1L else cursor.getLong(3)
                    if (size < 0 || size > MAX_FILE_SIZE) throw IllegalArgumentException("Folder contains a document with unknown size")
                    val childUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, id)
                    val mime = context.contentResolver.getType(childUri) ?: "application/octet-stream"
                    val handle = UUID.randomUUID().toString()
                    sources[handle] = SourceHandle(childUri, size)
                    registered.add(handle)
                    entries.put(sourceEntry(handle, path, size, mime))
                }
            }
        } ?: throw IllegalStateException("Document provider did not return folder contents")
    }

    @PluginMethod
    fun readChunk(call: PluginCall) {
        val handle = call.getString("handle") ?: return call.reject("Missing source handle")
        val offset = call.getString("offset")?.toLongOrNull() ?: return call.reject("Invalid source offset")
        val length = call.getInt("length") ?: return call.reject("Missing source length")
        if (length !in 1..MAX_CHUNK_BYTES) return call.reject("Source chunk exceeds limit")
        io.execute {
            try {
                val source = sources[handle] ?: throw IllegalStateException("Source handle expired")
                val bytes = source.read(context.contentResolver, offset, length)
                call.resolve(JSObject().put("data", Base64.encodeToString(bytes, Base64.NO_WRAP)))
            } catch (error: Exception) { call.reject("Could not read source chunk", error) }
        }
    }

    @PluginMethod
    fun releaseSource(call: PluginCall) {
        val handle = call.getString("handle")
        if (handle != null) sources.remove(handle)?.let { runCatching { it.close() } }
        call.resolve()
    }

    @PluginMethod
    fun registerSharedFiles(call: PluginCall) {
        val uris = call.getArray("uris") ?: return call.reject("Missing shared file URIs")
        if (uris.length() !in 1..MAX_SHARED_FILES) return call.reject("Invalid number of shared files")
        io.execute {
            val registered = mutableListOf<String>()
            try {
                val entries = JSArray()
                for (index in 0 until uris.length()) {
                    val uri = Uri.parse(uris.optString(index))
                    if (uri.scheme != "content" && uri.scheme != "file") throw IllegalArgumentException("Unsupported shared file URI")
                    val item = metadata(uri)
                    if (item.size < 0 || item.size > MAX_FILE_SIZE) throw IllegalArgumentException("Shared file has an unsupported size")
                    val handle = UUID.randomUUID().toString()
                    sources[handle] = SourceHandle(uri, item.size)
                    registered.add(handle)
                    entries.put(sourceEntry(handle, safeSegment(item.name), item.size, item.mime))
                }
                call.resolve(JSObject().put("entries", entries))
            } catch (error: Exception) {
                registered.forEach { handle -> sources.remove(handle)?.let { source -> runCatching { source.close() } } }
                call.reject("Could not register shared files", error)
            }
        }
    }

    @PluginMethod
    fun registerDirectory(call: PluginCall) {
        val path = call.getString("path") ?: return call.reject("Missing directory path")
        if (!safeRelativePath(path)) return call.reject("Invalid directory path")
        call.resolve()
    }

    @PluginMethod
    fun openFile(call: PluginCall) {
        val uri = parseReadableUri(call.getString("uri")) ?: return call.reject("Invalid file URI")
        val mime = call.getString("mime")?.take(128)?.ifBlank { "application/octet-stream" } ?: "application/octet-stream"
        if (openFileViewer(uri, mime)) call.resolve()
        else {
            Toast.makeText(context, "No app can open this file", Toast.LENGTH_SHORT).show()
            call.resolve(JSObject().put("opened", false))
        }
    }

    @PluginMethod
    fun showInDownloads(call: PluginCall) {
        val fileUri = parseReadableUri(call.getString("uri")) ?: return call.reject("Invalid file URI")
        try {
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).putExtra(
                DocumentsContract.EXTRA_INITIAL_URI,
                DocumentsContract.buildTreeDocumentUri("com.android.externalstorage.documents", "primary:Download/Lantern"),
            )
            startActivityForResult(call, intent, "downloadsPicker")
        } catch (_: Exception) {
            val mime = context.contentResolver.getType(fileUri) ?: "application/octet-stream"
            if (openFileViewer(fileUri, mime)) call.resolve(JSObject().put("opened", true))
            else {
                Toast.makeText(context, "No file viewer is available", Toast.LENGTH_SHORT).show()
                call.resolve(JSObject().put("opened", false))
            }
        }
    }

    @ActivityCallback
    private fun downloadsPicker(call: PluginCall?, result: ActivityResult?) {
        call?.resolve(JSObject().put("opened", result?.resultCode == Activity.RESULT_OK))
    }

    private fun openFileViewer(uri: Uri, mime: String): Boolean = try {
        val view = Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        if (view.resolveActivity(context.packageManager) == null) false
        else {
            activity.startActivity(Intent.createChooser(view, null).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
            true
        }
    } catch (_: Exception) { false }

    private fun parseReadableUri(value: String?): Uri? = value?.let(Uri::parse)
        ?.takeIf { it.scheme == "content" || it.scheme == "file" }

    @PluginMethod
    fun createDestination(call: PluginCall) {
        val requested = call.getString("path") ?: return call.reject("Missing destination path")
        val size = call.getString("size")?.toLongOrNull() ?: return call.reject("Invalid destination size")
        val mime = call.getString("mime")?.take(128) ?: "application/octet-stream"
        if (size < 0 || size > MAX_FILE_SIZE || !safeRelativePath(requested)) return call.reject("Invalid destination metadata")
        io.execute {
            try {
                val created = createPending(requested, size, mime)
                val handle = UUID.randomUUID().toString()
                destinations[handle] = created
                call.resolve(JSObject().put("handle", handle).put("path", created.path))
            } catch (error: Exception) { call.reject("Could not prepare Downloads destination", error) }
        }
    }

    @PluginMethod
    fun writeChunk(call: PluginCall) {
        val handle = call.getString("handle") ?: return call.reject("Missing destination handle")
        val offset = call.getString("offset")?.toLongOrNull() ?: return call.reject("Invalid destination offset")
        val encoded = call.getString("data") ?: return call.reject("Missing destination chunk")
        io.execute {
            try {
                val bytes = Base64.decode(encoded, Base64.NO_WRAP)
                if (bytes.isEmpty() || bytes.size > MAX_CHUNK_BYTES) throw IllegalArgumentException("Destination chunk exceeds limit")
                val target = destinations[handle] ?: throw IllegalStateException("Destination handle expired")
                synchronized(target) {
                    if (target.closed || offset != target.written || target.written + bytes.size > target.expectedSize) throw IllegalArgumentException("Invalid destination write range")
                    target.output.write(bytes)
                    target.digest.update(bytes)
                    target.written += bytes.size
                }
                call.resolve()
            } catch (error: Exception) {
                destinations.remove(handle)?.let { runCatching { deleteDestination(it) } }
                call.reject("Could not write destination chunk", error)
            }
        }
    }

    @PluginMethod
    fun commitDestination(call: PluginCall) {
        val handle = call.getString("handle") ?: return call.reject("Missing destination handle")
        val size = call.getString("size")?.toLongOrNull() ?: return call.reject("Invalid commit size")
        val expectedHash = call.getString("sha256") ?: return call.reject("Missing commit hash")
        io.execute {
            val target = destinations[handle]
            try {
                if (target == null) throw IllegalStateException("Destination handle expired")
                synchronized(target) {
                    if (target.closed || size != target.expectedSize || target.written != size) throw IllegalArgumentException("Destination size mismatch")
                    val actualHash = target.digest.digest().joinToString("") { "%02x".format(Locale.ROOT, it) }
                    if (!expectedHash.matches(Regex("[0-9a-f]{64}")) || actualHash != expectedHash) throw SecurityException("SHA-256 verification failed")
                    target.output.flush()
                    target.output.close()
                    target.closed = true
                    if (target.uri != null) {
                        val values = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
                        if (context.contentResolver.update(target.uri, values, null, null) != 1) throw IllegalStateException("MediaStore could not publish the verified file")
                    } else {
                        val temporary = target.temporaryFile ?: throw IllegalStateException("Pending file is missing")
                        val finalFile = target.file ?: throw IllegalStateException("Final file is missing")
                        if (!temporary.renameTo(finalFile)) throw IllegalStateException("Could not publish verified file")
                    }
                }
                destinations.remove(handle, target)
                val path = target.path
                val uri = target.uri ?: target.file?.let { FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", it) }
                call.resolve(JSObject().put("path", path).put("uri", uri?.toString()).put("size", size.toString()).put("sha256", expectedHash))
            } catch (error: Exception) {
                if (target != null) {
                    destinations.remove(handle, target)
                    runCatching { deleteDestination(target) }
                }
                call.reject("Could not commit verified destination", error)
            }
        }
    }

    @PluginMethod
    fun abortDestination(call: PluginCall) {
        val handle = call.getString("handle")
        if (handle != null) destinations.remove(handle)?.let { runCatching { deleteDestination(it) } }
        call.resolve()
    }

    private fun createPending(path: String, size: Long, mime: String): DestinationHandle {
        val normalized = path.split('/').joinToString("/") { safeSegment(it) }
        val parts = normalized.split('/')
        val requestedName = parts.last()
        val parent = parts.dropLast(1).joinToString("/")
        synchronized(STORAGE_LOCK) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val collection = MediaStore.Downloads.EXTERNAL_CONTENT_URI
                val relative = buildString {
                    append(Environment.DIRECTORY_DOWNLOADS).append("/Lantern/")
                    if (parent.isNotEmpty()) append(parent).append('/')
                }
                val uniqueName = uniqueMediaStoreName(collection, relative, requestedName)
                val values = ContentValues().apply {
                    put(MediaStore.MediaColumns.DISPLAY_NAME, uniqueName)
                    put(MediaStore.MediaColumns.MIME_TYPE, mime)
                    put(MediaStore.MediaColumns.RELATIVE_PATH, relative)
                    put(MediaStore.MediaColumns.IS_PENDING, 1)
                }
                val uri = context.contentResolver.insert(collection, values) ?: throw IllegalStateException("MediaStore refused the pending download")
                try {
                    val output = context.contentResolver.openOutputStream(uri, "w") ?: throw IllegalStateException("Could not open pending download")
                    val finalPath = "Downloads/Lantern/" + (if (parent.isEmpty()) "" else "$parent/") + uniqueName
                    return DestinationHandle(uri, null, null, output, size, finalPath)
                } catch (error: Exception) {
                    context.contentResolver.delete(uri, null, null)
                    throw error
                }
            }

            val root = File(context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: context.filesDir, "Lantern")
            val directory = if (parent.isEmpty()) root else File(root, parent)
            if (!directory.mkdirs() && !directory.isDirectory) throw IllegalStateException("Could not create app-scoped download directory")
            val uniqueName = uniqueFileName(directory, requestedName)
            val finalFile = File(directory, uniqueName)
            val temporary = File(directory, ".${UUID.randomUUID()}.pending")
            val output = FileOutputStream(temporary)
            val relative = if (parent.isEmpty()) uniqueName else "$parent/$uniqueName"
            return DestinationHandle(null, finalFile, temporary, output, size, "App files/Downloads/Lantern/$relative")
        }
    }

    private fun uniqueMediaStoreName(collection: Uri, relative: String, requested: String): String {
        var candidate = requested
        var index = 1
        while (mediaStoreExists(collection, relative, candidate)) {
            candidate = duplicateName(requested, index++)
            if (index > MAX_COLLISIONS) throw IllegalStateException("Could not reserve a unique destination name")
        }
        return candidate
    }

    private fun mediaStoreExists(collection: Uri, relative: String, name: String): Boolean {
        val projection = arrayOf(MediaStore.MediaColumns._ID)
        val selection = "${MediaStore.MediaColumns.RELATIVE_PATH}=? AND ${MediaStore.MediaColumns.DISPLAY_NAME}=?"
        return context.contentResolver.query(collection, projection, selection, arrayOf(relative, name), null)?.use(Cursor::moveToFirst) ?: false
    }

    private fun uniqueFileName(directory: File, requested: String): String {
        var candidate = requested
        var index = 1
        while (File(directory, candidate).exists()) {
            candidate = duplicateName(requested, index++)
            if (index > MAX_COLLISIONS) throw IllegalStateException("Could not reserve a unique destination name")
        }
        return candidate
    }

    private fun duplicateName(name: String, index: Int): String {
        val dot = name.lastIndexOf('.').takeIf { it > 0 } ?: name.length
        return name.substring(0, dot) + " ($index)" + name.substring(dot)
    }

    private fun deleteDestination(target: DestinationHandle) {
        synchronized(target) {
            if (!target.closed) {
                runCatching { target.output.close() }
                target.closed = true
            }
            target.uri?.let { context.contentResolver.delete(it, null, null) }
            target.temporaryFile?.delete()
            if (target.file?.exists() == true && target.path.contains(".pending").not()) {
                // Only pending files are removed; a published file is removed from the handle map at commit.
                target.file.delete()
            }
        }
    }

    private fun metadata(uri: Uri): Metadata {
        val projection = arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
        context.contentResolver.query(uri, projection, null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) {
                val name = cursor.getString(cursor.getColumnIndexOrThrow(OpenableColumns.DISPLAY_NAME)) ?: "file"
                val sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE)
                val size = if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) cursor.getLong(sizeIndex) else -1L
                return Metadata(name, size, context.contentResolver.getType(uri) ?: "application/octet-stream")
            }
        }
        throw IllegalStateException("Document metadata is unavailable")
    }

    private fun sourceEntry(handle: String, path: String, size: Long, mime: String): JSObject = JSObject()
        .put("kind", "file").put("handle", handle).put("path", path).put("size", size.toString()).put("mime", mime)

    private fun retainGrant(uri: Uri, flags: Int) {
        val grantFlags = flags and (Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        if (grantFlags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0) {
            runCatching { context.contentResolver.takePersistableUriPermission(uri, grantFlags) }
        }
    }

    private fun safeSegment(value: String): String {
        val cleaned = value.trim().map { char -> if (char == '/' || char == '\\' || char.code < 32 || char.code == 127) '_' else char }.joinToString("")
        return cleaned.take(240).ifEmpty { "file" }.let { if (it == "." || it == "..") "_" else it }
    }

    private fun safeRelativePath(value: String): Boolean = value.isNotBlank() && value.split('/').all { it.isNotBlank() && it != "." && it != ".." && it.length <= 240 && it.none { char -> char == '\\' || char.code < 32 } }

    companion object {
        private const val MAX_CHUNK_BYTES = 262_144
        private const val MAX_FILE_SIZE = 1L shl 40
        private const val MAX_DEPTH = 64
        private const val MAX_ENTRIES = 4096
        private const val MAX_SHARED_FILES = 128
        private const val MAX_COLLISIONS = 10_000
        private val STORAGE_LOCK = Any()
    }
}
