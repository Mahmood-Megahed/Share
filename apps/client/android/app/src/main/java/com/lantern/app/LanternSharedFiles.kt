package com.lantern.app

import android.content.ContentResolver
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

internal object LanternSharedFiles {
    // Never run provider queries or source copies on the activity/bridge thread.
    val worker = ThreadPoolExecutor(
        2, 2, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue<Runnable>(16),
        { task -> Thread(task, "LanShare-shared-files") }, ThreadPoolExecutor.AbortPolicy(),
    )
    data class Metadata(val name: String, val size: Long, val mime: String)

    fun metadata(resolver: ContentResolver, uri: Uri): Metadata {
        var name: String? = null
        var size = -1L
        runCatching {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    val sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE)
                    if (nameIndex >= 0 && !cursor.isNull(nameIndex)) name = cursor.getString(nameIndex)?.takeIf { it.isNotBlank() }
                    if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) size = cursor.getLong(sizeIndex)
                }
            }
        }
        val mime = runCatching { resolver.getType(uri) }.getOrNull()?.takeIf { it.contains('/') && !it.any(Character::isISOControl) }
            ?: MimeTypeMap.getSingleton().getMimeTypeFromExtension(name?.substringAfterLast('.', "")?.lowercase(java.util.Locale.ROOT) ?: "")
            ?: "application/octet-stream"
        val extension = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)?.let { ".$it" } ?: ""
        val fallback = uri.lastPathSegment?.takeIf { it.contains('.') && !it.contains(':') && !it.contains('/') }
        return Metadata(name ?: fallback ?: "shared-file$extension", size, mime)
    }
}
