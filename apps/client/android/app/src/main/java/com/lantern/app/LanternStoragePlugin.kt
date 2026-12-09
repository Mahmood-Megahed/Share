package com.lantern.app

import android.Manifest
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Intent
import android.database.Cursor
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.os.PowerManager
import android.provider.Settings
import android.os.StatFs
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.util.Base64
import android.webkit.MimeTypeMap
import android.widget.Toast
import androidx.core.content.FileProvider
import androidx.activity.result.ActivityResult
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import java.io.File
import java.io.RandomAccessFile
import org.json.JSONObject
import java.io.FileOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.Semaphore
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

@CapacitorPlugin(name = "LanternStorage", permissions = [Permission(alias = "legacyStorage", strings = [Manifest.permission.WRITE_EXTERNAL_STORAGE])])
class LanternStoragePlugin : Plugin() {
    private val io: ExecutorService = Executors.newSingleThreadExecutor()
    private val httpIo: ExecutorService = Executors.newFixedThreadPool(4)
    private val scanner = Executors.newSingleThreadScheduledExecutor()
    private val scans = ConcurrentHashMap<String, String>()
    private val scanScheduled = java.util.concurrent.atomic.AtomicBoolean(false)
    private val reservedPaths = ConcurrentHashMap.newKeySet<String>()
    private val writerLock = Any()
    private var writerClosing = false
    private val writerSlots = Semaphore(MAX_STORAGE_TASKS)
    // Admission bounds queued + active payloads to four 512 KiB writes. The
    // extra queue slot is reserved for orderly shutdown, even under saturation.
    private val writer: ExecutorService = ThreadPoolExecutor(
        1, 1, 0L, TimeUnit.MILLISECONDS,
        ArrayBlockingQueue<Runnable>(MAX_STORAGE_TASKS + 1),
        { task -> Thread(task, "LanShare-storage-writer") },
        ThreadPoolExecutor.AbortPolicy(),
    )
    private val sources = ConcurrentHashMap<String, SourceHandle>()
    private val guestLock = Any()
    @Volatile private var destroyed = false
    @Volatile private var guestDrop: LanternGuestDropServer? = null
    private val destinations = ConcurrentHashMap<String, DestinationHandle>()
    // Accessed only by writer, including pruning, resume, publication and close.
    // Checkpoint offsets describe completed writes; failed writes stay poisoned
    // until an explicit reopen truncates to the last saved checkpoint.
    private val staging = mutableMapOf<String, StagingHandle>()
    private class StagingHandle(val metadata: JSONObject, val file: RandomAccessFile) {
        var failure: Exception? = null
    }

    private fun enqueueStorage(call: PluginCall, operation: () -> Unit) {
        synchronized(writerLock) {
            if (writerClosing) { call.reject("Storage writer is closed"); return }
            if (!writerSlots.tryAcquire()) { call.reject("Storage writer queue is full"); return }
            try {
                writer.execute {
                    try { operation() } finally { writerSlots.release() }
                }
            } catch (error: RejectedExecutionException) {
                writerSlots.release()
                call.reject("Storage writer is unavailable", error)
            }
        }
    }

    private data class Metadata(val name: String, val size: Long, val mime: String)

    private class SourceHandle(val uri: Uri, val size: Long, val name: String? = null, private val staged: File? = null) {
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
            try { input?.close() } finally { input = null; position = 0L; staged?.delete() }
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
        var committed = false
    }

    override fun handleOnDestroy() {
        synchronized(guestLock) { destroyed = true; guestDrop?.close(); guestDrop = null; httpTasks.values.forEach { it.cancel() } }
        synchronized(writerLock) {
            if (!writerClosing) {
                writerClosing = true
                // FIFO cleanup runs after every accepted write. Never close or
                // delete staging from the bridge while writer tasks still run.
                writer.execute { staging.keys.toList().forEach { runCatching { closeStaging(it) } } }
                writer.shutdown()
            }
        }
        io.execute {
            sources.values.forEach { runCatching { it.close() } }
            destinations.values.forEach { runCatching { deleteDestination(it) } }
            sources.clear()
            destinations.clear()
        }
        io.shutdown()
        httpIo.shutdown()
        scanner.shutdown()
        super.handleOnDestroy()
    }

    private class HttpPacer(private val rate: Long) {
        private var availableAt = 0L
        @Synchronized fun reserve(bytes: Int): Long {
            val now = SystemClock.elapsedRealtimeNanos()
            availableAt = maxOf(now, availableAt) + bytes.toLong() * 1_000_000_000L / rate
            return availableAt
        }
    }
    private val httpPacers = ConcurrentHashMap<Long, HttpPacer>()
    private class HttpTask(private val context: android.content.Context, private val pacer: HttpPacer?, private val stallMs: Long, val reconnecting: (Boolean) -> Unit) {
        val cancelled = java.util.concurrent.atomic.AtomicBoolean(false)
        @Volatile var connection: java.net.HttpURLConnection? = null
        @Volatile var input: InputStream? = null
        @Volatile var output: OutputStream? = null
        private val rangeSockets = ConcurrentHashMap.newKeySet<java.net.Socket>()
        @Synchronized fun rangeSocket(): java.net.Socket {
            check(!cancelled.get()) { "HTTP transfer cancelled" }
            if (paused) throw java.io.IOException("HTTP transfer paused")
            return java.net.Socket().also { socket ->
                socket.tcpNoDelay = true
                socket.receiveBufferSize = SOCKET_BUFFER_BYTES
                socket.sendBufferSize = SOCKET_BUFFER_BYTES
                socket.soTimeout = stallMs.toInt()
                rangeSockets.add(socket)
            }
        }
        fun releaseRangeSocket(socket: java.net.Socket) { rangeSockets.remove(socket); runCatching { socket.close() } }
        fun closeRangeSockets() { rangeSockets.toList().forEach { releaseRangeSocket(it) } }
        var progress: LanternHttpProgress? = null
        private val watchdog = java.util.concurrent.ScheduledThreadPoolExecutor(1).apply { removeOnCancelPolicy = true }
        private var stallTimer: java.util.concurrent.ScheduledFuture<*>? = null
        private var watchdogRevision = 0
        @Volatile private var progressedAt = 0L
        @Synchronized fun watch() {
            stopWatch(); val revision = watchdogRevision; progressedAt = SystemClock.elapsedRealtime()
            fun schedule(delay: Long) {
                stallTimer = watchdog.schedule({
                    synchronized(this) {
                        val remaining = stallMs - (SystemClock.elapsedRealtime() - progressedAt)
                        if (revision == watchdogRevision && stallTimer != null && !paused && !cancelled.get()) {
                            if (remaining > 0) schedule(remaining) else closeConnection()
                        }
                    }
                }, delay, TimeUnit.MILLISECONDS)
            }
            if (!paused && !cancelled.get()) schedule(stallMs)
        }
        @Synchronized fun stopWatch() { watchdogRevision++; stallTimer?.cancel(false); stallTimer = null }
        fun advanced() { progressedAt = SystemClock.elapsedRealtime() }
        fun pace(bytes: Int) {
            val limiter = pacer ?: return
            val deadline = limiter.reserve(bytes)
            while (true) {
                check()
                val remaining = deadline - SystemClock.elapsedRealtimeNanos()
                if (remaining <= 0) return
                retryWake.await(remaining, TimeUnit.NANOSECONDS)
            }
        }
        private val networkNanos = java.util.concurrent.atomic.AtomicLong(0)
        private val storageNanos = java.util.concurrent.atomic.AtomicLong(0)
        private val networkReadNanos = java.util.concurrent.atomic.AtomicLong(0)
        private val networkWriteNanos = java.util.concurrent.atomic.AtomicLong(0)
        private val diskReadNanos = java.util.concurrent.atomic.AtomicLong(0)
        private val diskWriteNanos = java.util.concurrent.atomic.AtomicLong(0)
        var path = "kotlin-download"
        var streams = 1
        var bytesPerSecond = 0L
        private fun <T> measured(counter: java.util.concurrent.atomic.AtomicLong, operation: () -> T): T {
            val started = SystemClock.elapsedRealtimeNanos()
            try { return operation() } finally { counter.addAndGet(SystemClock.elapsedRealtimeNanos() - started) }
        }
        fun <T> network(operation: () -> T): T = measured(networkNanos, operation)
        fun <T> storage(operation: () -> T): T = measured(storageNanos, operation)
        fun <T> networkRead(operation: () -> T): T = network { measured(networkReadNanos, operation) }
        fun <T> networkWrite(operation: () -> T): T = network { measured(networkWriteNanos, operation) }
        fun <T> diskRead(operation: () -> T): T = measured(diskReadNanos, operation)
        fun <T> diskWrite(operation: () -> T): T = measured(diskWriteNanos, operation)
        fun timing(): JSObject = JSObject().put("networkTransferMs", networkNanos.get() / 1_000_000.0).put("hashAndPublishMs", storageNanos.get() / 1_000_000.0)
            .put("execution", JSObject().put("path", path).put("streams", streams).put("bufferBytes", HTTP_BUFFER_BYTES).put("bytesPerSecond", bytesPerSecond)
                .put("networkReadMs", networkReadNanos.get() / 1_000_000.0).put("networkWriteMs", networkWriteNanos.get() / 1_000_000.0)
                .put("diskReadMs", diskReadNanos.get() / 1_000_000.0).put("diskWriteMs", diskWriteNanos.get() / 1_000_000.0))
        @Volatile private var retryWake = java.util.concurrent.CountDownLatch(1)
        @Volatile var pauseRevision = 0
        @Volatile private var paused = false
        @Volatile private var resumed = java.util.concurrent.CountDownLatch(0)
        private var locks: LanternTransferLocks? = null
        @Synchronized fun setPaused(value: Boolean) {
            if (paused == value) return
            paused = value
            if (value) {
                retryWake.countDown(); pauseRevision++; resumed = java.util.concurrent.CountDownLatch(1)
                locks?.close(); locks = null
                closeConnection()
            } else { retryWake = java.util.concurrent.CountDownLatch(1); resumed.countDown() }
        }
        @Synchronized fun releaseLocks() { locks?.close(); locks = null }
        fun closeConnection(reusable: Boolean = false) {
            stopWatch(); closeRangeSockets()
            val current = connection; connection = null
            // Abort first to unblock an active read; consumed responses stay pooled.
            if (!reusable) runCatching { current?.disconnect() }
            runCatching { input?.close() }; input = null
        }
        fun cancel() {
            cancelled.set(true); stopWatch(); watchdog.shutdownNow(); retryWake.countDown(); resumed.countDown(); closeConnection(); releaseLocks()
            runCatching { output?.close() }; output = null
        }
        fun retry(attempt: Int) {
            check(); reconnecting(true)
            retryWake.await(listOf(1000L, 2000L, 4000L, 6000L)[attempt], TimeUnit.MILLISECONDS); check()
        }
        fun check() {
            while (true) {
                val latch = synchronized(this) {
                    check(!cancelled.get()) { "HTTP transfer cancelled" }
                    if (!paused) {
                        check(locks?.expired() != true) { "HTTP transfer exceeded the 30 minute safety timeout" }
                        if (locks == null) locks = LanternTransferLocks(context)
                        return
                    }
                    resumed
                }
                latch.await()
            }
        }
    }
    private val httpTasks = ConcurrentHashMap<String, HttpTask>()

    private class LanHttpConnection(url: java.net.URL) : java.net.HttpURLConnection(url) {
        private val requestHeaders = linkedMapOf<String, String>()
        private val responseHeaders = linkedMapOf<String, String>()
        @Volatile private var socket: java.net.Socket? = null
        @Volatile private var closed = false
        private var wireInput: InputStream? = null
        private var wireOutput: OutputStream? = null
        private var parsedStatus = -1
        private var body: InputStream? = null

        override fun setRequestProperty(name: String, value: String) {
            check(!connected) { "HTTP request already connected" }
            require(name.matches(Regex("[A-Za-z0-9-]+")) && value.none { it == '\r' || it == '\n' }) { "Invalid HTTP header" }
            requestHeaders[name.lowercase(Locale.ROOT)] = value
        }

        override fun connect() {
            if (connected) return
            check(!closed) { "HTTP connection closed" }
            val active = java.net.Socket()
            socket = active
            try {
                check(!closed) { "HTTP connection closed" }
                active.tcpNoDelay = true
                active.receiveBufferSize = SOCKET_BUFFER_BYTES
                active.sendBufferSize = SOCKET_BUFFER_BYTES
                active.soTimeout = readTimeout
                active.connect(java.net.InetSocketAddress(url.host, if (url.port > 0) url.port else 80), connectTimeout)
                wireInput = active.getInputStream().buffered(HTTP_BUFFER_BYTES)
                wireOutput = active.getOutputStream()
                val uri = url.toURI()
                val target = uri.rawPath.ifEmpty { "/" } + (uri.rawQuery?.let { "?$it" } ?: "")
                require(target.none { it <= ' ' || it.code > 126 }) { "Invalid HTTP target" }
                val headers = linkedMapOf("host" to url.authority)
                headers.putAll(requestHeaders)
                headers["connection"] = "close"
                if (doOutput) headers["content-length"] = (if (fixedContentLengthLong >= 0) fixedContentLengthLong else fixedContentLength.toLong()).also { check(it >= 0) }.toString()
                val request = buildString {
                    append(requestMethod).append(' ').append(target).append(" HTTP/1.1\r\n")
                    headers.forEach { (name, value) -> append(name).append(": ").append(value).append("\r\n") }
                    append("\r\n")
                }
                active.getOutputStream().write(request.toByteArray(Charsets.US_ASCII))
                active.getOutputStream().flush()
                connected = true
            } catch (error: Exception) {
                disconnect(); throw error
            }
        }

        private fun line(input: InputStream): String {
            val text = StringBuilder()
            while (true) {
                val value = input.read()
                if (value < 0) throw java.io.EOFException("HTTP response ended in headers")
                check(text.length < 16 * 1024) { "Oversized HTTP header" }
                if (value == '\n'.code) return text.toString().removeSuffix("\r")
                text.append(value.toChar())
            }
        }

        private fun readResponse() {
            if (parsedStatus >= 0) return
            connect()
            val input = wireInput ?: error("HTTP input unavailable")
            val status = line(input).split(' ').getOrNull(1)?.toIntOrNull() ?: error("Invalid HTTP status")
            var headerBytes = 0
            while (true) {
                val header = line(input)
                headerBytes += header.length + 2
                check(headerBytes <= 32 * 1024) { "Oversized HTTP headers" }
                if (header.isEmpty()) break
                val colon = header.indexOf(':')
                check(colon > 0) { "Invalid HTTP response header" }
                val name = header.substring(0, colon).lowercase(Locale.ROOT)
                check(!responseHeaders.containsKey(name) || name !in setOf("content-length", "transfer-encoding")) { "Ambiguous HTTP framing" }
                responseHeaders[name] = header.substring(colon + 1).trim()
            }
            check(responseHeaders["transfer-encoding"] == null) { "Chunked LAN responses are unsupported" }
            val length = if (requestMethod == "HEAD" || status == 204) 0L else responseHeaders["content-length"]?.toLongOrNull() ?: -1L
            check(length >= 0) { "Missing HTTP response length" }
            body = object : InputStream() {
                private var remaining = length
                override fun read(): Int {
                    if (remaining == 0L) return -1
                    val value = input.read()
                    if (value < 0) throw java.io.EOFException("Incomplete HTTP body")
                    remaining--; return value
                }
                override fun read(buffer: ByteArray, offset: Int, count: Int): Int {
                    if (count == 0) return 0
                    if (remaining == 0L) return -1
                    val read = input.read(buffer, offset, minOf(count.toLong(), remaining).toInt())
                    if (read < 0) throw java.io.EOFException("Incomplete HTTP body")
                    remaining -= read; return read
                }
            }
            parsedStatus = status
        }

        override fun getResponseCode(): Int { readResponse(); return parsedStatus }
        override fun getInputStream(): InputStream { readResponse(); check(parsedStatus < 400) { "HTTP $parsedStatus" }; return body ?: error("HTTP body unavailable") }
        override fun getOutputStream(): OutputStream {
            check(doOutput) { "HTTP output is disabled" }
            connect()
            val output = wireOutput ?: error("HTTP output unavailable")
            return object : OutputStream() {
                override fun write(value: Int) { output.write(value) }
                override fun write(buffer: ByteArray, offset: Int, count: Int) { output.write(buffer, offset, count) }
                override fun flush() { output.flush() }
                override fun close() { flush() }
            }
        }
        override fun getHeaderField(name: String?): String? { readResponse(); return name?.let { responseHeaders[it.lowercase(Locale.ROOT)] } }
        override fun disconnect() { closed = true; runCatching { socket?.close() }; socket = null; connected = false }
        override fun usingProxy(): Boolean = false
    }

    private fun httpConnection(value: String): java.net.HttpURLConnection {
        val url = java.net.URL(value)
        val host = url.host
        val parts = host.split('.').map { it.toIntOrNull() }
        val privateHost = parts.size == 4 && parts.all { it != null && it in 0..255 } &&
            (parts[0] == 10 || parts[0] == 192 && parts[1] == 168 || parts[0] == 172 && (parts[1]?.let { it in 16..31 } == true))
        require(url.protocol == "http" && url.userInfo == null && (privateHost || host in setOf("localhost", "127.0.0.1")) &&
            url.path.matches(Regex("/(?:api/lan-stream|drop)/[A-Za-z0-9_-]{32}"))) { "Only token-authenticated LAN HTTP is allowed" }
        return LanHttpConnection(url).apply {
            connectTimeout = 10000; readTimeout = 60000; instanceFollowRedirects = false; useCaches = false
            setRequestProperty("Connection", "Keep-Alive")
            setRequestProperty("Accept-Encoding", "identity")
        }
    }

    private fun runHttp(call: PluginCall, operation: (HttpTask) -> Unit) {
        val id = call.getString("operationId") ?: return call.reject("Missing HTTP operation")
        val rate = call.getInt("bytesPerSecond")?.toLong()?.takeIf { it == 10_000_000L || it == 25_000_000L } ?: 0L
        val pacer = if (rate > 0) httpPacers.computeIfAbsent(rate) { HttpPacer(it) } else null
        val stallMs = call.getInt("stallMs")?.toLong()?.takeIf { it in 1L..60_000L } ?: 12_000L
        val task = HttpTask(context, pacer, stallMs) { value -> notifyListeners("httpProgress", JSObject().put("operationId", id).put("reconnecting", value)) }
        task.bytesPerSecond = rate
        synchronized(guestLock) {
            if (destroyed || httpTasks.size >= 4 || httpTasks.putIfAbsent(id, task) != null) { call.reject("HTTP operation unavailable"); return }
        }
        try {
            httpIo.execute {
                try { task.check(); operation(task) }
                catch (error: Exception) {
                    val host = runCatching { java.net.URL(call.getString("url")).let { "${it.host}:${if (it.port > 0) it.port else 80}" } }.getOrDefault("LAN host")
                    val reason = when (error) {
                        is java.net.SocketTimeoutException -> "Timed out reaching $host. Check Wi-Fi and firewall."
                        is java.net.ConnectException, is java.net.NoRouteToHostException, is java.net.UnknownHostException -> "Cannot reach $host. Allow LanShare through the host firewall."
                        else -> "${error.message ?: "Request failed"} ($host)"
                    }
                    notifyListeners("httpProgress", JSObject().put("operationId", id).put("timing", task.timing()))
                    call.reject(reason, error)
                }
                finally { try { task.reconnecting(false); task.progress?.close(); task.cancel() } finally { httpTasks.remove(id, task) } }
            }
        } catch (error: RejectedExecutionException) { httpTasks.remove(id, task); task.cancel(); call.reject("HTTP worker closed", error) }
    }

    private fun httpProgress(call: PluginCall, task: HttpTask, name: String, total: Long): LanternHttpProgress =
        LanternHttpProgress(
            context, name, total, { task.cancel() },
            call.getString("operationId") ?: error("Missing HTTP operation"),
            call.getString("batchId") ?: call.getString("operationId") ?: error("Missing HTTP operation"),
            call.getString("batchTotalBytes")?.toLongOrNull()?.takeIf { it >= total } ?: total,
            call.getInt("batchFiles")?.takeIf { it in 1..MAX_ENTRIES } ?: 1,
        ) { bytes ->
            notifyListeners("httpProgress", JSObject().put("operationId", call.getString("operationId")).put("bytes", bytes.toString()))
        }

    @PluginMethod
    fun setHttpPaused(call: PluginCall) {
        val id = call.getString("operationId") ?: return call.reject("Missing HTTP operation")
        val paused = call.getBoolean("paused") ?: return call.reject("Missing pause state")
        httpTasks[id]?.setPaused(paused); call.resolve()
    }

    @PluginMethod
    fun cancelHttp(call: PluginCall) {
        call.getString("operationId")?.let { httpTasks[it]?.cancel() }; call.resolve()
    }

    @PluginMethod
    fun uploadHttp(call: PluginCall) {
        val handle = call.getString("handle") ?: return call.reject("Missing source handle")
        val url = call.getString("url") ?: return call.reject("Missing upload URL")
        val peerId = call.getString("peerId") ?: return call.reject("Missing peer")
        val sessionId = call.getString("sessionId") ?: return call.reject("Missing session")
        val fileIndex = call.getInt("fileIndex") ?: return call.reject("Missing file index")
        runHttp(call) { task ->
            task.path = "kotlin-upload"
            val source = sources[handle] ?: error("Source expired")
            task.progress = httpProgress(call, task, source.name ?: metadata(source.uri).name, source.size)
            fun connect(method: String): java.net.HttpURLConnection = httpConnection(url).also { connection ->
                task.connection = connection; task.check(); connection.requestMethod = method
                connection.setRequestProperty("X-LanShare-Peer", peerId)
                connection.setRequestProperty("X-LanShare-Session", sessionId)
                connection.setRequestProperty("X-LanShare-File-Index", fileIndex.toString())
            }
            var failures = 0
            var needsOffsetProbe = false
            while (true) {
                task.check(); val revision = task.pauseRevision
                try {
                    var offset = 0L
                    var completedHash: String? = null
                    // Fresh files have no retained bytes; probe only on retry.
                    if (needsOffsetProbe) {
                        val head = connect("HEAD")
                        if (task.network { head.responseCode } in listOf(408, 502, 503, 504) || head.getHeaderField("Upload-In-Progress") == "true") throw java.io.IOException("HTTP upload offset temporarily unavailable")
                        check(head.responseCode == 200) { "HTTP ${head.responseCode}: upload offset rejected" }
                        offset = head.getHeaderField("Upload-Offset")?.toLongOrNull() ?: error("Missing upload offset")
                        check(offset in 0..source.size) { "Invalid upload offset" }
                        completedHash = head.getHeaderField("X-LanShare-SHA256")
                        head.inputStream.close()
                        task.closeConnection(reusable = true)
                    }
                    val digest = MessageDigest.getInstance("SHA-256")
                    val connection = if (completedHash == null) connect("POST").apply {
                        doOutput = true; setFixedLengthStreamingMode(source.size - offset)
                        setRequestProperty("Content-Type", "application/octet-stream")
                        setRequestProperty("Upload-Offset", offset.toString())
                    } else null
                    val input = try { context.contentResolver.openInputStream(source.uri) ?: error("Source unavailable") } catch (error: java.io.IOException) { throw IllegalStateException("Source unavailable", error) }
                    task.input = input
                    input.use { stream ->
                        val buffer = ByteArray(HTTP_BUFFER_BYTES); var position = 0L
                        // Rehash the exact retained prefix without sending it again.
                        while (position < offset) {
                            task.check()
                            val count = try { task.storage { task.diskRead { stream.read(buffer, 0, minOf(buffer.size.toLong(), offset - position).toInt()) } } } catch (error: java.io.IOException) { throw IllegalStateException("Source read failed", error) }
                            if (count < 0) error("Source ended early"); if (count == 0) continue
                            task.storage { digest.update(buffer, 0, count) }; position += count
                        }
                        if (connection != null) {
                            task.watch()
                            val output = task.network { connection.outputStream.buffered(HTTP_BUFFER_BYTES) }; task.output = output
                            output.use { sink ->
                                while (position < source.size) {
                                    task.check()
                                    val count = try { task.storage { task.diskRead { stream.read(buffer, 0, minOf(buffer.size.toLong(), source.size - position).toInt()) } } } catch (error: java.io.IOException) { throw IllegalStateException("Source read failed", error) }
                                    if (count < 0) error("Source ended early"); if (count == 0) continue
                                    task.pace(count)
                                    task.storage { digest.update(buffer, 0, count) }
                                    task.networkWrite { sink.write(buffer, 0, count) }; position += count; task.advanced()
                                    task.progress?.update(position)
                                }
                                task.networkWrite { sink.flush() }
                            }
                            task.stopWatch(); task.output = null
                        }
                        check(position == source.size) { "Invalid completed upload offset" }
                    }
                    task.check()
                    val sha256 = digest.digest().joinToString("") { "%02x".format(Locale.ROOT, it) }
                    if (connection != null) {
                        if (task.network { connection.responseCode } in listOf(408, 502, 503, 504)) throw java.io.IOException("HTTP ${connection.responseCode}: host temporarily unavailable")
                        check(connection.responseCode == 201) { if (connection.responseCode == 507) "Not enough storage: free some space and retry" else "HTTP ${connection.responseCode}: upload rejected" }
                        val receipt = connection.inputStream.use { stream ->
                            val bytes = ByteArray(4097); var count = 0
                            while (count < bytes.size) { val read = task.networkRead { stream.read(bytes, count, bytes.size - count) }; if (read < 0) break; count += read }
                            check(count < bytes.size) { "Oversized HTTP receipt" }; JSONObject(String(bytes, 0, count, Charsets.UTF_8))
                        }
                        check(receipt.optString("sha256") == sha256 && receipt.optString("size") == source.size.toString()) { "Upload SHA-256 mismatch" }
                    } else check(completedHash == sha256) { "Upload SHA-256 mismatch" }
                    task.closeConnection(reusable = true)
                    task.progress?.complete()
                    call.resolve(JSObject().put("size", source.size.toString()).put("sha256", sha256).put("timing", task.timing()))
                    break
                } catch (error: java.io.IOException) {
                    needsOffsetProbe = true
                    task.closeConnection(); task.check(); if (revision == task.pauseRevision) { if (failures >= 4) throw error; task.retry(failures++) }
                    task.closeConnection()
                } finally {
                    task.closeConnection(); runCatching { task.output?.close() }; task.output = null
                }
            }
        }
    }

    private val batchFolders = ConcurrentHashMap.newKeySet<String>()

    @PluginMethod
    fun reserveReceiveFolder(call: PluginCall) {
        val name = call.getString("name") ?: return call.reject("Missing batch folder")
        if (!name.matches(Regex("LanShare-[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{2}-[0-9]{2}"))) return call.reject("Invalid batch folder")
        io.execute {
            try {
                synchronized(STORAGE_LOCK) {
                    check(batchFolders.size < MAX_ENTRIES) { "Too many batch folders" }
                    for (suffix in 0 until MAX_COLLISIONS) {
                        val candidate = name + if (suffix == 0) "" else " ($suffix)"
                        if (batchFolders.contains(candidate)) continue
                        val exists = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                            val relative = "${Environment.DIRECTORY_DOWNLOADS}/LanShare/$candidate/"
                            context.contentResolver.query(MediaStore.Downloads.EXTERNAL_CONTENT_URI, arrayOf(MediaStore.MediaColumns._ID),
                                "${MediaStore.MediaColumns.RELATIVE_PATH}=?", arrayOf(relative), null)?.use(Cursor::moveToFirst) == true ||
                                File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "LanShare/$candidate").exists()
                        } else !File(downloadsRoot(), candidate).mkdir()
                        if (exists) continue
                        batchFolders.add(candidate)
                        call.resolve(JSObject().put("folder", candidate))
                        return@execute
                    }
                    throw IllegalStateException("Too many folder collisions")
                }
            } catch (error: Exception) { call.reject("Could not reserve batch folder", error) }
        }
    }

    private fun supportsParallelDownload(task: HttpTask, url: String, size: Long, sha256: String): Boolean {
        val connection = httpConnection(url); task.connection = connection
        try {
            task.check(); connection.requestMethod = "HEAD"
            if (connection.responseCode != 200) return false
            check(connection.getHeaderField("Content-Length")?.toLongOrNull() == size) { "Download size changed" }
            val hash = connection.getHeaderField("X-LanShare-SHA256")
            check(hash == null || hash == sha256) { "Download digest changed" }
            return connection.getHeaderField("Accept-Ranges")?.equals("bytes", ignoreCase = true) == true
        } catch (_: java.io.IOException) { task.check(); return false }
        finally { task.closeConnection() }
    }

    private fun downloadParallel(call: PluginCall, task: HttpTask, url: String, path: String, size: Long, sha256: String, mime: String, streamCount: Int) {
        task.path = "kotlin-range-download"; task.streams = streamCount
        val endpoint = java.net.URL(url)
        val requestUri = java.net.URI(endpoint.toURI().toASCIIString())
        val requestTarget = requestUri.rawPath + (requestUri.rawQuery?.let { "?$it" } ?: "")
        require(requestTarget.none { it <= ' ' || it.code > 126 } && endpoint.authority.none { it <= ' ' || it.code > 126 }) { "Invalid range request URL" }
        val temporary = File.createTempFile("lantern-range-", ".part", context.cacheDir)
        var pending: DestinationHandle? = null
        val received = java.util.concurrent.atomic.AtomicLong(0)
        try {
            check(StatFs(context.cacheDir.absolutePath).availableBytes >= size + 16L * 1024 * 1024) { "Not enough temporary storage" }
            RandomAccessFile(temporary, "rw").use { it.setLength(size) }
            val workers = Executors.newFixedThreadPool(streamCount)
            val finished = java.util.concurrent.CountDownLatch(streamCount)
            val failure = java.util.concurrent.atomic.AtomicReference<Exception?>(null)
            val progressLock = Any()
            try {
                repeat(streamCount) { worker ->
                    workers.execute {
                        try {
                            val start = size * worker / streamCount
                            val end = size * (worker + 1) / streamCount - 1
                            var position = start
                            var failures = 0
                            RandomAccessFile(temporary, "rw").use { output ->
                                val channel = output.channel
                                val buffer = ByteArray(HTTP_BUFFER_BYTES)
                                while (position <= end) {
                                    task.check(); failure.get()?.let { throw it }
                                    val revision = task.pauseRevision
                                    var socket: java.net.Socket? = null
                                    try {
                                        val active = task.rangeSocket(); socket = active
                                        task.network { active.connect(java.net.InetSocketAddress(endpoint.host, if (endpoint.port > 0) endpoint.port else 80), 10000) }
                                        task.check()
                                        val host = endpoint.authority
                                        val request = "GET $requestTarget HTTP/1.1\r\nHost: $host\r\nRange: bytes=$position-$end\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n"
                                        task.networkWrite { active.getOutputStream().write(request.toByteArray(Charsets.US_ASCII)) }
                                        val input = active.getInputStream().buffered(HTTP_BUFFER_BYTES)
                                        var headerBytes = 0
                                        fun line(): String {
                                            val text = StringBuilder()
                                            while (true) {
                                                val byte = task.networkRead { input.read() }
                                                if (byte < 0) throw java.io.EOFException("Range headers interrupted")
                                                headerBytes++
                                                check(headerBytes <= 32768 && text.length <= 8192) { "Oversized range headers" }
                                                if (byte == 10) return text.toString().removeSuffix("\r")
                                                text.append(byte.toChar())
                                            }
                                        }
                                        val status = line().split(' ').getOrNull(1)?.toIntOrNull()
                                        if (status in listOf(408, 502, 503, 504)) throw java.io.IOException("HTTP $status: host temporarily unavailable")
                                        check(status == 206) { "HTTP $status: range download rejected" }
                                        val headers = mutableMapOf<String, String>()
                                        while (true) {
                                            val header = line(); if (header.isEmpty()) break
                                            val colon = header.indexOf(':'); check(colon > 0) { "Invalid range header" }
                                            val name = header.substring(0, colon).lowercase(Locale.ROOT)
                                            check(headers.put(name, header.substring(colon + 1).trim()) == null) { "Duplicate range header" }
                                        }
                                        check(headers["content-range"] == "bytes $position-$end/$size" &&
                                            headers["content-length"]?.toLongOrNull() == end - position + 1 &&
                                            headers["transfer-encoding"] == null &&
                                            headers["content-encoding"].let { it == null || it == "identity" } &&
                                            headers["x-lanshare-sha256"].let { it == null || it == sha256 }) { "Invalid range response" }
                                        while (position <= end) {
                                            task.check(); failure.get()?.let { throw it }
                                            val count = task.networkRead { input.read(buffer, 0, minOf(buffer.size.toLong(), end - position + 1).toInt()) }
                                            if (count < 0) throw java.io.EOFException("Range download interrupted")
                                            if (count == 0) continue
                                            task.pace(count)
                                            try {
                                                task.storage { task.diskWrite {
                                                    var written = 0
                                                    while (written < count) {
                                                        val chunk = ByteBuffer.wrap(buffer, written, count - written)
                                                        val write = channel.write(chunk, position + written)
                                                        check(write > 0) { "Range destination write made no progress" }
                                                        written += write
                                                    }
                                                } }
                                            }
                                            catch (error: java.io.IOException) { throw IllegalStateException("Range destination write failed", error) }
                                            position += count
                                            synchronized(progressLock) { task.progress?.update(received.addAndGet(count.toLong())) }
                                        }
                                    } catch (error: java.io.IOException) {
                                        socket?.let { task.releaseRangeSocket(it) }; socket = null
                                        task.check(); failure.get()?.let { throw it }
                                        if (position <= end && revision == task.pauseRevision) {
                                            if (failures >= 4) throw error
                                            task.retry(failures++)
                                        }
                                    } finally { socket?.let { task.releaseRangeSocket(it) } }
                                }
                            }
                        } catch (error: Exception) {
                            if (failure.compareAndSet(null, error)) task.cancel()
                        } finally { finished.countDown() }
                    }
                }
                finished.await()
                failure.get()?.let { throw it }
            } finally {
                workers.shutdownNow(); task.closeRangeSockets()
                while (!workers.awaitTermination(1, TimeUnit.SECONDS)) task.closeRangeSockets()
            }
            task.check()
            task.storage {
                check(received.get() == size && temporary.length() == size) { "Parallel download size mismatch" }
                val digest = MessageDigest.getInstance("SHA-256")
                temporary.inputStream().use { input ->
                    val buffer = ByteArray(HTTP_BUFFER_BYTES)
                    while (true) {
                        task.check(); val count = task.diskRead { input.read(buffer) }; if (count < 0) break
                        digest.update(buffer, 0, count)
                    }
                }
                check(digest.digest().joinToString("") { "%02x".format(Locale.ROOT, it) } == sha256) { "Download SHA-256 mismatch" }
                val target = createPending(path, size, mime); pending = target
                val output = target.output.buffered(HTTP_BUFFER_BYTES); task.output = output
                temporary.inputStream().use { input ->
                    val buffer = ByteArray(HTTP_BUFFER_BYTES)
                    while (true) {
                        task.check(); val count = task.diskRead { input.read(buffer) }; if (count < 0) break
                        task.diskWrite { output.write(buffer, 0, count) }
                    }
                }
                task.diskWrite { output.flush(); if (target.output is FileOutputStream) target.output.fd.sync() }
                output.close(); task.output = null; target.closed = true
                task.check(); publishDestination(target, mime)
            }
            val target = pending ?: error("Pending download missing")
            task.progress?.complete()
            val uri = target.uri ?: target.file?.let { FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", it) } ?: error("Download URI missing")
            call.resolve(JSObject().put("uri", uri.toString()).put("path", target.path).put("size", size.toString()).put("sha256", sha256).put("timing", task.timing()))
        } catch (error: Exception) {
            pending?.let { runCatching { deleteDestination(it) } }
            throw error
        } finally { temporary.delete() }
    }

    @PluginMethod
    fun downloadHttp(call: PluginCall) {
        val url = call.getString("url") ?: return call.reject("Missing download URL")
        val path = call.getString("path") ?: return call.reject("Missing download path")
        val size = call.getString("size")?.toLongOrNull() ?: return call.reject("Invalid download size")
        val sha256 = call.getString("sha256") ?: return call.reject("Missing download digest")
        val mime = receivedMime(path, call.getString("mime"))
        if (size !in 0..MAX_FILE_SIZE || !safeRelativePath(path) || !sha256.matches(Regex("[0-9a-f]{64}"))) return call.reject("Invalid download metadata")
        runHttp(call) { task ->
            task.progress = httpProgress(call, task, path, size)
            val streamCount = if (size >= 8L * 1024 * 1024) 6 else 4
            if (size >= 2L * 1024 * 1024 && supportsParallelDownload(task, url, size, sha256)) {
                downloadParallel(call, task, url, path, size, sha256, mime, streamCount)
                return@runHttp
            }
            var pending: DestinationHandle? = null
            var received = 0L
            try {
                val target = task.storage { createPending(path, size, mime) }; pending = target
                val output = target.output.buffered(HTTP_BUFFER_BYTES); task.output = output
                val digest = MessageDigest.getInstance("SHA-256")
                var failures = 0
                while (true) {
                    task.check(); val revision = task.pauseRevision
                    try {
                        val connection = httpConnection(url); task.connection = connection; task.check()
                        connection.requestMethod = "GET"
                        if (received > 0) connection.setRequestProperty("Range", "bytes=$received-")
                        val input = task.network {
                            if (connection.responseCode in listOf(408, 502, 503, 504)) throw java.io.IOException("HTTP ${connection.responseCode}: host temporarily unavailable")
                            check(connection.responseCode == (if (received > 0) 206 else 200) &&
                                connection.getHeaderField("Content-Length")?.toLongOrNull() == size - received &&
                                (received == 0L || connection.getHeaderField("Content-Range") == "bytes $received-${size - 1}/$size")) { "HTTP ${connection.responseCode}: download rejected or invalid range" }
                            connection.inputStream
                        }
                        task.input = input; task.watch()
                        input.use { stream ->
                            val buffer = ByteArray(HTTP_BUFFER_BYTES)
                            while (received < size) {
                                task.check()
                                val count = task.networkRead { stream.read(buffer, 0, minOf(buffer.size.toLong(), size - received).toInt()) }
                                if (count < 0) throw java.io.EOFException("Download interrupted")
                                if (count == 0) continue
                                task.advanced(); task.pace(count)
                                // Only a completed write advances the hash and resume offset.
                                task.storage {
                                    try { task.diskWrite { output.write(buffer, 0, count) } }
                                    catch (error: java.io.IOException) { throw IllegalStateException("Destination write failed", error) }
                                    digest.update(buffer, 0, count); received += count
                                }
                                task.progress?.update(received)
                            }
                        }
                        task.closeConnection(reusable = true)
                        break
                    } catch (error: java.io.IOException) {
                        task.closeConnection(); task.check(); if (received == size && size > 0L) break
                        if (revision == task.pauseRevision) { if (failures >= 4) throw error; task.retry(failures++) }
                        task.closeConnection()
                    } finally { task.closeConnection() }
                }
                task.check()
                val actual = task.storage {
                    val hash = digest.digest().joinToString("") { "%02x".format(Locale.ROOT, it) }
                    check(received == size && hash == sha256) { "Download SHA-256 mismatch" }
                    task.diskWrite { output.flush(); if (target.output is FileOutputStream) target.output.fd.sync() }
                    output.close(); task.output = null; target.closed = true; task.check()
                    publishDestination(target, mime)
                    hash
                }
                task.progress?.complete()
                val uri = target.uri ?: target.file?.let { FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", it) } ?: error("Download URI missing")
                call.resolve(JSObject().put("uri", uri.toString()).put("path", target.path).put("size", size.toString()).put("sha256", actual).put("timing", task.timing()))
            } catch (error: Exception) {
                pending?.let { runCatching { task.storage { deleteDestination(it) } } }
                notifyListeners("httpProgress", JSObject().put("operationId", call.getString("operationId")).put("bytes", received.toString()).put("timing", task.timing()))
                throw error
            }
        }
    }

    @PluginMethod
    fun testLanSpeed(call: PluginCall) {
        val rawUrl = call.getString("url") ?: return call.reject("Missing speed-test URL")
        val credential = call.getString("credential") ?: return call.reject("Missing speed-test credential")
        val streamCount = call.getInt("streamCount") ?: return call.reject("Missing speed-test stream count")
        val durationMs = call.getInt("durationMs")?.toLong() ?: SPEED_TEST_DEFAULT_MS
        io.execute {
            try {
                require(streamCount == SPEED_TEST_STREAMS && durationMs in 250L..20_000L) { "Invalid speed-test options" }
                require(credential.isNotBlank() && credential.all { it.code in 33..126 }) { "Invalid speed-test credential" }
                val endpoint = java.net.URI(rawUrl)
                val host = endpoint.host ?: error("Missing speed-test host")
                val parts = host.split('.').map { it.toIntOrNull() }
                val privateHost = parts.size == 4 && parts.all { it != null && it in 0..255 } &&
                    (parts[0] == 10 || parts[0] == 192 && parts[1] == 168 || parts[0] == 172 && parts[1]?.let { it in 16..31 } == true)
                require(endpoint.scheme == "http" && endpoint.userInfo == null && endpoint.fragment == null && endpoint.path == "/api/lan-speedtest" &&
                    (privateHost || host in setOf("localhost", "127.0.0.1"))) { "Invalid speed-test URL" }
                LanternTransferLocks(context).use {
                    val connections = ConcurrentHashMap.newKeySet<LanHttpConnection>()
                    val stopped = java.util.concurrent.atomic.AtomicBoolean(false)
                    fun probe(size: Long): Long {
                        val url = java.net.URL("http://${endpoint.rawAuthority}/api/lan-speedtest?bytes=$size")
                        val connection = LanHttpConnection(url)
                        connection.connectTimeout = 5000; connection.readTimeout = SPEED_TEST_SOCKET_TIMEOUT_MS
                        connection.setRequestProperty("Origin", "http://localhost")
                        connection.setRequestProperty("X-LanShare-Credential", credential)
                        connection.setRequestProperty("Accept-Encoding", "identity")
                        connections.add(connection)
                        try {
                            check(!stopped.get()) { "Speed test stopped" }
                            check(connection.responseCode == 200) { "HTTP ${connection.responseCode}: speed test rejected" }
                            check(connection.getHeaderField("Content-Length")?.toLongOrNull() == size) { "Invalid speed-test response length" }
                            var received = 0L
                            val buffer = ByteArray(HTTP_BUFFER_BYTES)
                            val input = connection.inputStream
                            while (received < size) {
                                val count = input.read(buffer, 0, minOf(buffer.size.toLong(), size - received).toInt())
                                check(count > 0) { "Incomplete speed-test response" }
                                received += count
                            }
                            return received
                        } finally { connection.disconnect(); connections.remove(connection) }
                    }
                    val pingStarted = SystemClock.elapsedRealtime()
                    probe(0)
                    val rtt = SystemClock.elapsedRealtime() - pingStarted
                    val started = SystemClock.elapsedRealtime()
                    val deadline = started + durationMs
                    val bytes = java.util.concurrent.atomic.AtomicLong(0L)
                    val failure = java.util.concurrent.atomic.AtomicReference<Exception?>(null)
                    val done = java.util.concurrent.CountDownLatch(SPEED_TEST_STREAMS)
                    val workers = Executors.newFixedThreadPool(SPEED_TEST_STREAMS)
                    try {
                        repeat(SPEED_TEST_STREAMS) {
                            workers.execute {
                                try {
                                    do { bytes.addAndGet(probe(SPEED_TEST_REQUEST_BYTES)) }
                                    while (!stopped.get() && SystemClock.elapsedRealtime() < deadline)
                                } catch (error: Exception) {
                                    failure.compareAndSet(null, error); stopped.set(true)
                                    connections.toList().forEach { it.disconnect() }
                                } finally { done.countDown() }
                            }
                        }
                        check(done.await(durationMs + SPEED_TEST_GRACE_MS, TimeUnit.MILLISECONDS)) { "Speed test timed out" }
                        failure.get()?.let { throw it }
                        val elapsed = (SystemClock.elapsedRealtime() - started).coerceAtLeast(1L)
                        call.resolve(JSObject().put("bytes", bytes.get().toString()).put("elapsedMs", elapsed).put("rttMs", rtt).put("streamCount", SPEED_TEST_STREAMS))
                    } finally {
                        stopped.set(true)
                        connections.toList().forEach { it.disconnect() }
                        workers.shutdownNow()
                        workers.awaitTermination(1000, TimeUnit.MILLISECONDS)
                    }
                }
            } catch (error: Exception) { call.reject("LAN speed test failed", error) }
        }
    }

    @PluginMethod
    fun startGuestDrop(call: PluginCall) {
        val handle = call.getString("handle") ?: return call.reject("Missing source handle")
        io.execute {
            try {
                val source = sources[handle] ?: throw IllegalStateException("Source expired")
                guestDrop?.close()
                guestDrop = null
                val name = source.name ?: metadata(source.uri).name
                val rate = call.getInt("bytesPerSecond")?.toLong()?.takeIf { it == 10_000_000L || it == 25_000_000L } ?: 0L
                val server = LanternGuestDropServer(context, context.contentResolver, source.uri, name, source.size, rate)
                synchronized(guestLock) {
                    if (destroyed) { server.close(); throw IllegalStateException("Plugin destroyed") }
                    guestDrop = server
                }
                call.resolve(server.status())
            } catch (error: Exception) { call.reject("Could not create direct link", error) }
        }
    }

    @PluginMethod
    fun getGuestDropStatus(call: PluginCall) {
        val server = guestDrop ?: return call.reject("Unknown direct link")
        if (call.getString("token") != server.token) return call.reject("Unknown direct link")
        call.resolve(server.status())
    }

    @PluginMethod
    fun stopGuestDrop(call: PluginCall) {
        val server = guestDrop ?: return call.resolve()
        if (call.getString("token") != server.token) return call.reject("Unknown direct link")
        server.close()
        call.resolve(server.status())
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
        try { LanternSharedFiles.worker.execute {
            val registered = mutableListOf<String>()
            val copied = mutableListOf<File>()
            try {
                val entries = JSArray()
                val usedNames = mutableSetOf<String>()
                for (index in 0 until uris.length()) {
                    check(!destroyed) { "Storage is closed" }
                    val uri = Uri.parse(uris.optString(index))
                    if (uri.scheme != "content" && uri.scheme != "file") throw IllegalArgumentException("Unsupported shared file URI")
                    if (uri.scheme == "file") {
                        val file = File(uri.path ?: "").canonicalFile
                        require(file.path.startsWith(Environment.getExternalStorageDirectory().canonicalPath + File.separator)) { "Shared file must be on external storage" }
                    }
                    require(uri.authority != "${context.packageName}.fileprovider") { "Cannot import private app content" }
                    val item = metadata(uri)
                    if (item.size > MAX_FILE_SIZE) throw IllegalArgumentException("Shared file has an unsupported size")
                    val base = safeSegment(item.name)
                    var name = base
                    var collision = 1
                    while (!usedNames.add(name.lowercase(Locale.ROOT))) {
                        val extension = base.substringAfterLast('.', "").let { if (it.isEmpty()) "" else ".$it" }
                        name = safeSegment("${base.removeSuffix(extension)} (${++collision})$extension")
                    }
                    // ACTION_SEND grants are often temporary and not persistable.
                    // Own a private copy before acknowledging the grant-bearing batch.
                    val file = File.createTempFile("shared-", ".part", context.cacheDir)
                    copied.add(file)
                    val free = StatFs(context.cacheDir.absolutePath).availableBytes - 16L * 1024 * 1024
                    require(free >= 0 && (item.size < 0 || item.size <= free)) { "Insufficient shared-file storage" }
                    var size = 0L
                    context.contentResolver.openInputStream(uri)?.use { input ->
                        FileOutputStream(file).use { output ->
                            val buffer = ByteArray(64 * 1024)
                            while (true) {
                                check(!destroyed) { "Storage is closed" }
                                val count = input.read(buffer)
                                if (count < 0) break
                                size += count
                                require(size <= MAX_FILE_SIZE && size <= free) { "Shared file exceeds storage limits" }
                                output.write(buffer, 0, count)
                            }
                        }
                    } ?: throw IllegalStateException("Shared file is no longer readable")
                    require(item.size < 0 || size == item.size) { "Shared file size changed" }
                    val handle = UUID.randomUUID().toString()
                    synchronized(guestLock) {
                        check(!destroyed) { "Storage is closed" }
                        sources[handle] = SourceHandle(Uri.fromFile(file), size, name, file)
                        registered.add(handle)
                    }
                    entries.put(sourceEntry(handle, name, size, item.mime))
                }
                call.resolve(JSObject().put("entries", entries))
            } catch (error: Exception) {
                registered.forEach { handle -> sources.remove(handle)?.let { source -> runCatching { source.close() } } }
                copied.forEach { it.delete() }
                call.reject("Could not register shared files", error)
            }
        } } catch (error: RejectedExecutionException) { call.reject("Shared file queue is full", error) }
    }

    @PluginMethod
    fun registerDirectory(call: PluginCall) {
        val path = call.getString("path") ?: return call.reject("Missing directory path")
        if (!safeRelativePath(path)) return call.reject("Invalid directory path")
        call.resolve()
    }

    @PluginMethod
    fun openSavedFile(call: PluginCall) {
        val value = call.getString("uriOrPath") ?: return call.reject("Missing saved file")
        val uri = try {
            val parsed = Uri.parse(value)
            if (parsed.scheme == "content") {
                require(parsed.authority in setOf("media", "downloads", "${context.packageName}.fileprovider")) { "Invalid saved content URI" }
                parsed
            } else {
                require(parsed.scheme == null || parsed.scheme == "file") { "Invalid saved file URI" }
                val file = File(if (parsed.scheme == "file") parsed.path ?: "" else value).canonicalFile
                val roots = listOfNotNull(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS))
                require(file.isFile && roots.any { file.path.startsWith(it.canonicalPath + File.separator) }) { "Invalid saved file path" }
                FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
            }
        } catch (error: Exception) { call.reject("File unavailable", error); return }
        val detected = try { context.contentResolver.getType(uri) }
            catch (error: Exception) { call.reject("File unavailable", error); return }
        val mime = detected?.takeIf { it != "application/octet-stream" } ?: call.getString("mimeType") ?: "application/octet-stream"
        if (!(mime.startsWith("image/") || mime.startsWith("video/") || mime.startsWith("audio/") || mime == "application/pdf" || mime in setOf("text/plain", "text/csv"))) {
            call.reject("No safe viewer for this file"); return
        }
        activity.runOnUiThread {
            if (openFileViewer(uri, mime)) call.resolve(JSObject().put("opened", true))
            else {
                call.resolve(JSObject().put("opened", false))
            }
        }
    }

    @PluginMethod
    fun openFile(call: PluginCall) {
        val uri = parseReadableUri(call.getString("uri")) ?: return call.reject("Invalid file URI")
        val mime = call.getString("mime")?.take(128)?.ifBlank { "application/octet-stream" } ?: "application/octet-stream"
        if (openFileViewer(uri, mime)) call.resolve()
        else {
            Toast.makeText(context, "No app can open this file / لا يوجد تطبيق لفتح هذا الملف", Toast.LENGTH_SHORT).show()
            call.resolve(JSObject().put("opened", false))
        }
    }

    @PluginMethod
    fun showInDownloads(call: PluginCall) {
        val fileUri = parseReadableUri(call.getString("uri")) ?: return call.reject("Invalid file URI")
        try {
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION).putExtra(
                DocumentsContract.EXTRA_INITIAL_URI,
                DocumentsContract.buildDocumentUri("com.android.externalstorage.documents", "primary:" + downloadsFolderPath(call.getString("folderPath"))),
            )
            startActivityForResult(call, intent, "downloadsPicker")
        } catch (_: Exception) {
            val mime = context.contentResolver.getType(fileUri) ?: "application/octet-stream"
            if (openFileViewer(fileUri, mime)) call.resolve(JSObject().put("opened", true))
            else {
                Toast.makeText(context, "No file viewer is available / لا يوجد تطبيق لعرض الملفات", Toast.LENGTH_SHORT).show()
                call.resolve(JSObject().put("opened", false))
            }
        }
    }

    private fun downloadsFolderPath(value: String?): String {
        if (value == null) return "Download/LanShare"
        val path = value.removePrefix("Downloads/").removePrefix("Download/")
        require(path == "LanShare" || path.startsWith("LanShare/")) { "Invalid downloads folder" }
        require(safeRelativePath(path)) { "Invalid downloads folder" }
        return "Download/$path"
    }

    @ActivityCallback
    private fun downloadsPicker(call: PluginCall?, result: ActivityResult?) {
        call?.resolve(JSObject().put("opened", result?.resultCode == Activity.RESULT_OK))
    }

    private fun openFileViewer(uri: Uri, mime: String): Boolean = try {
        val view = Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        activity.startActivity(view)
        true
    } catch (_: ActivityNotFoundException) { false } catch (_: SecurityException) { false }

    private fun parseReadableUri(value: String?): Uri? = value?.let(Uri::parse)
        ?.takeIf { it.scheme == "content" || it.scheme == "file" }

    override fun load() {
        synchronized(writerLock) {
            if (!writerClosing) writer.execute { runCatching { pruneStaging() } }
        }
    }

    private fun stagingRoot(): File {
        val root = File(context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: context.filesDir, ".lanshare-staging")
        if (!root.mkdirs() && !root.isDirectory) throw IllegalStateException("Could not open staging directory")
        return root
    }

    private fun stagingFile(handle: String, extension: String): File {
        if (!handle.matches(Regex("[0-9a-f-]{36}"))) throw IllegalArgumentException("Invalid staging handle")
        return File(stagingRoot(), "$handle.$extension")
    }

    private fun stagingMetadata(handle: String): JSONObject {
        val metadata = JSONObject(stagingFile(handle, "json").readText())
        if (metadata.getLong("expiresAt") <= System.currentTimeMillis()) throw IllegalStateException("Checkpoint expired")
        return metadata
    }

    private fun openStaging(handle: String, allowFailed: Boolean = false): StagingHandle {
        staging[handle]?.let {
            if (it.metadata.getLong("expiresAt") <= System.currentTimeMillis()) throw IllegalStateException("Checkpoint expired")
            if (!allowFailed) it.failure?.let { error -> throw IllegalStateException("Destination write previously failed", error) }
            return it
        }
        val metadata = stagingMetadata(handle)
        if (metadata.has("publishedUri")) throw IllegalStateException("Destination already published")
        val file = RandomAccessFile(stagingFile(handle, "part"), "rw")
        return StagingHandle(metadata, file).also { staging[handle] = it }
    }

    private fun closeStaging(handle: String, sync: Boolean = true) {
        val target = staging.remove(handle) ?: return
        try { if (sync) target.file.fd.sync() } finally { target.file.close() }
    }

    private fun saveStaging(handle: String, metadata: JSONObject) {
        val target = stagingFile(handle, "json")
        val temporary = stagingFile(handle, "new")
        FileOutputStream(temporary).use { output -> output.write(metadata.toString().toByteArray(Charsets.UTF_8)) }
        if (!temporary.renameTo(target)) throw IllegalStateException("Could not save checkpoint metadata")
    }

    private fun pruneStaging() {
        val now = System.currentTimeMillis()
        stagingRoot().listFiles()?.filter { it.extension == "json" }?.forEach { file ->
            val expired = runCatching { JSONObject(file.readText()).getLong("expiresAt") <= now }.getOrDefault(true)
            if (expired) {
                closeStaging(file.nameWithoutExtension, sync = false)
                stagingFile(file.nameWithoutExtension, "part").delete()
                file.delete()
            }
        }
    }

    private fun downloadsRoot(): File {
        @Suppress("DEPRECATION")
        val root = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "LanShare")
        check(root.mkdirs() || root.isDirectory) { "Could not open downloads directory" }
        return root
    }

    @PermissionCallback
    private fun legacyStoragePermission(call: PluginCall) {
        if (getPermissionState("legacyStorage") == PermissionState.GRANTED) getAvailableStorageBytes(call)
        else call.reject("Allow storage access to save files in Downloads / اسمح بالوصول للتخزين لحفظ الملفات")
    }

    @PluginMethod
    fun getBatteryOptimizationStatus(call: PluginCall) {
        try {
            val manager = context.getSystemService(PowerManager::class.java)
            call.resolve(JSObject().put("ignoring", manager?.isIgnoringBatteryOptimizations(context.packageName) == true))
        } catch (error: Exception) { call.reject("Could not query battery optimization", error) }
    }

    @PluginMethod
    fun requestBatteryOptimizationExemption(call: PluginCall) {
        activity.runOnUiThread {
            try {
                val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${context.packageName}"))
                activity.startActivity(intent)
                call.resolve()
            } catch (_: Exception) {
                try {
                    activity.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
                    call.resolve()
                } catch (error: Exception) { call.reject("Battery settings unavailable", error) }
            }
        }
    }

    @PluginMethod
    fun checkDownloadsStorage(call: PluginCall) {
        io.execute {
            var writable = false
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q || getPermissionState("legacyStorage") == PermissionState.GRANTED) {
                runCatching {
                    val target = createPending("LanShare-self-check.tmp", 1L, "application/octet-stream")
                    try { target.output.write(0); target.output.flush() } finally { deleteDestination(target) }
                    writable = true
                }
            }
            val result = JSObject().put("downloadsWritable", writable)
            runCatching {
                @Suppress("DEPRECATION")
                val root = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS).takeIf { it.isDirectory }
                    ?: Environment.getExternalStorageDirectory()
                result.put("freeBytes", StatFs(root.absolutePath).availableBytes.toString())
            }
            call.resolve(result)
        }
    }

    @PluginMethod
    fun getAvailableStorageBytes(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q && getPermissionState("legacyStorage") != PermissionState.GRANTED) {
            requestPermissionForAlias("legacyStorage", call, "legacyStoragePermission")
            return
        }
        io.execute {
            try {
                @Suppress("DEPRECATION")
                val directory = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS).takeIf { it.isDirectory } ?: Environment.getExternalStorageDirectory()
                } else downloadsRoot()
                call.resolve(JSObject().put("bytes", StatFs(directory.absolutePath).availableBytes.toString()))
            } catch (error: Exception) { call.reject("Could not query free storage", error) }
        }
    }

    @PluginMethod
    fun createDestination(call: PluginCall) {
        val path = call.getString("path") ?: return call.reject("Missing destination path")
        val size = call.getString("size")?.toLongOrNull() ?: return call.reject("Invalid destination size")
        val mime = receivedMime(path, call.getString("mime"))
        if (size < 0 || size > MAX_FILE_SIZE || !safeRelativePath(path)) return call.reject("Invalid destination metadata")
        enqueueStorage(call) {
            try {
                val handle = UUID.randomUUID().toString()
                val metadata = JSONObject().put("path", path).put("size", size).put("mime", mime).put("checkpointOffset", 0L)
                    .put("expiresAt", System.currentTimeMillis() + 20 * 60 * 1000L)
                val target = StagingHandle(metadata, RandomAccessFile(stagingFile(handle, "part"), "rw"))
                staging[handle] = target
                try { saveStaging(handle, metadata) } catch (error: Exception) {
                    closeStaging(handle, sync = false)
                    stagingFile(handle, "part").delete()
                    throw error
                }
                call.resolve(JSObject().put("handle", handle).put("path", path))
            } catch (error: Exception) { call.reject("Could not prepare staging destination", error) }
        }
    }

    @PluginMethod
    fun writeChunk(call: PluginCall) {
        val handle = call.getString("handle") ?: return call.reject("Missing destination handle")
        val offset = call.getString("offset")?.toLongOrNull() ?: return call.reject("Invalid destination offset")
        val encoded = call.getString("data") ?: return call.reject("Missing destination chunk")
        // Reject oversized input before retaining it in the bounded queue. Decode
        // and all file access run on writer, never on Capacitor's bridge thread.
        if (encoded.length > ((MAX_WRITE_BYTES + 2) / 3) * 4) return call.reject("Destination chunk exceeds limit")
        enqueueStorage(call) {
            var target: StagingHandle? = null
            try {
                val bytes = Base64.decode(encoded, Base64.NO_WRAP)
                val destination = openStaging(handle)
                target = destination
                if (bytes.isEmpty() || bytes.size > MAX_WRITE_BYTES || offset < 0 || offset + bytes.size > destination.metadata.getLong("size")) throw IllegalArgumentException("Invalid destination write range")
                if (destination.file.length() != offset) throw IllegalArgumentException("Nonsequential destination write")
                destination.file.seek(offset)
                destination.file.write(bytes)
                // ACK means this write completed, not merely queue admission.
                // fd.sync is reserved for durable checkpoint close/publication.
                call.resolve()
            } catch (error: Exception) {
                target?.let { if (it.failure == null) it.failure = error }
                call.reject("Could not write destination chunk", error)
            }
        }
    }

    @PluginMethod
    fun checkpointDestination(call: PluginCall) {
        val handle = call.getString("handle") ?: return call.reject("Missing destination handle")
        enqueueStorage(call) {
            try {
                val target = openStaging(handle)
                val offset = target.file.length()
                val metadata = JSONObject(target.metadata.toString()).put("checkpointOffset", offset)
                    .put("expiresAt", System.currentTimeMillis() + 20 * 60 * 1000L)
                if (call.getBoolean("close") == true) closeStaging(handle)
                saveStaging(handle, metadata)
                target.metadata.put("checkpointOffset", offset).put("expiresAt", metadata.getLong("expiresAt"))
                call.resolve(JSObject().put("offset", offset.toString()))
            } catch (error: Exception) { call.reject("Could not checkpoint destination", error) }
        }
    }

    @PluginMethod
    fun readDestination(call: PluginCall) {
        val handle = call.getString("handle") ?: return call.reject("Missing destination handle")
        val offset = call.getString("offset")?.toLongOrNull() ?: return call.reject("Invalid destination offset")
        val length = call.getInt("length") ?: return call.reject("Missing read length")
        if (offset < 0 || length < 1 || length > MAX_CHUNK_BYTES) return call.reject("Invalid destination read")
        enqueueStorage(call) {
            try {
                val target = openStaging(handle)
                if (offset + length > target.file.length()) throw IllegalArgumentException("Read exceeds written prefix")
                val bytes = ByteArray(length)
                target.file.seek(offset)
                target.file.readFully(bytes)
                call.resolve(JSObject().put("data", Base64.encodeToString(bytes, Base64.NO_WRAP)))
            } catch (error: Exception) { call.reject("Could not read checkpoint prefix", error) }
        }
    }

    @PluginMethod
    fun reopenDestination(call: PluginCall) {
        val handle = call.getString("handle") ?: return call.reject("Missing destination handle")
        val offset = call.getString("offset")?.toLongOrNull() ?: return call.reject("Invalid destination offset")
        enqueueStorage(call) {
            try {
                val target = openStaging(handle, allowFailed = true)
                val metadata = target.metadata
                val checkpointOffset = metadata.optLong("checkpointOffset", target.file.length())
                if (offset < 0 || offset > target.file.length() || offset > checkpointOffset || offset > metadata.getLong("size")) throw IllegalArgumentException("Invalid checkpoint offset")
                target.file.setLength(offset)
                target.file.seek(offset)
                val updated = JSONObject(metadata.toString()).put("checkpointOffset", offset)
                saveStaging(handle, updated)
                metadata.put("checkpointOffset", offset)
                target.failure = null
                call.resolve(JSObject().put("handle", handle).put("path", metadata.getString("path")))
            } catch (error: Exception) { call.reject("Could not reopen checkpoint", error) }
        }
    }

    private fun hashInput(input: InputStream): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(65536)
        while (true) { val count = input.read(buffer); if (count < 0) break; digest.update(buffer, 0, count) }
        return digest.digest().joinToString("") { "%02x".format(Locale.ROOT, it) }
    }

    @PluginMethod
    fun verifyDestination(call: PluginCall) {
        val handle = call.getString("handle") ?: return call.reject("Missing destination handle")
        enqueueStorage(call) {
            try {
                val metadata = stagingMetadata(handle)
                val uri = Uri.parse(metadata.getString("publishedUri"))
                val verified = context.contentResolver.openInputStream(uri)?.use { hashInput(it) == call.getString("sha256") } == true &&
                    metadata.getLong("size").toString() == call.getString("size")
                call.resolve(JSObject().put("verified", verified))
            } catch (_: Exception) { call.resolve(JSObject().put("verified", false)) }
        }
    }

    @PluginMethod
    fun commitDestination(call: PluginCall) {
        val handle = call.getString("handle") ?: return call.reject("Missing destination handle")
        val size = call.getString("size")?.toLongOrNull() ?: return call.reject("Invalid commit size")
        val expectedHash = call.getString("sha256") ?: return call.reject("Missing commit hash")
        enqueueStorage(call) {
            var pending: DestinationHandle? = null
            try {
                val metadata = openStaging(handle).metadata
                closeStaging(handle)
                val staged = stagingFile(handle, "part")
                if (size != metadata.getLong("size") || staged.length() != size || staged.inputStream().use { hashInput(it) } != expectedHash) throw SecurityException("SHA-256 verification failed")
                val target = createPending(metadata.getString("path"), size, metadata.getString("mime"))
                pending = target
                staged.inputStream().use { input -> input.copyTo(target.output, 65536) }
                target.output.flush()
                if (target.output is FileOutputStream) target.output.fd.sync()
                target.output.close(); target.closed = true
                publishDestination(target, metadata.getString("mime"))
                val uri = target.uri ?: target.file?.let { FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", it) }
                metadata.put("publishedUri", uri?.toString()).put("expiresAt", System.currentTimeMillis() + 20 * 60 * 1000L)
                saveStaging(handle, metadata)
                staged.delete()
                call.resolve(JSObject().put("path", target.path).put("uri", uri?.toString()).put("size", size.toString()).put("sha256", expectedHash))
            } catch (error: Exception) {
                pending?.let { runCatching { deleteDestination(it) } }
                call.reject("Could not commit verified destination", error)
            }
        }
    }

    @PluginMethod
    fun abortDestination(call: PluginCall) {
        val handle = call.getString("handle") ?: return call.reject("Missing destination handle")
        enqueueStorage(call) {
            try {
                closeStaging(handle, sync = false)
                for (extension in listOf("part", "json", "new")) {
                    val file = stagingFile(handle, extension)
                    if (file.exists() && !file.delete()) throw IllegalStateException("Could not delete staging file")
                }
                call.resolve()
            } catch (error: Exception) { call.reject("Could not remove pending destination", error) }
        }
    }

    private fun receivedMime(path: String, requested: String?): String {
        val mime = requested?.take(128)?.trim()?.takeIf { it.isNotEmpty() && it != "application/octet-stream" }
        return mime ?: MimeTypeMap.getSingleton().getMimeTypeFromExtension(path.substringAfterLast('.', "").lowercase(Locale.ROOT)) ?: "application/octet-stream"
    }

    private fun publishDestination(target: DestinationHandle, mime: String) {
        val scanTarget = if (target.uri != null) {
            val values = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
            check(context.contentResolver.update(target.uri, values, null, null) == 1) { "Could not publish download" }
            target.uri.toString()
        } else {
            val temporary = target.temporaryFile ?: error("Pending file missing")
            val file = target.file ?: error("Final file missing")
            check(temporary.renameTo(file)) { "Could not publish download" }
            reservedPaths.remove(file.absolutePath)
            file.absolutePath
        }
        target.committed = true
        if (listOf("image/", "video/", "audio/").any { mime.startsWith(it) }) {
            scans[scanTarget] = mime
            scheduleMediaScan()
        }
    }

    private fun scheduleMediaScan() {
        if (!scanScheduled.compareAndSet(false, true)) return
        try {
            scanner.schedule(Runnable {
                scanScheduled.set(false)
                if (destroyed) return@Runnable
                if (httpTasks.isNotEmpty()) { scheduleMediaScan(); return@Runnable }
                val pending = scans.entries.map { it.key to it.value }
                pending.forEach { (path, mime) -> scans.remove(path, mime) }
                // MediaStore path lookup can block on indexing too; keep it off HTTP workers.
                val batch = pending.mapNotNull { (target, mime) ->
                    if (!target.startsWith("content://")) target to mime
                    else runCatching {
                        @Suppress("DEPRECATION")
                        context.contentResolver.query(Uri.parse(target), arrayOf(MediaStore.MediaColumns.DATA), null, null, null)?.use { cursor ->
                            if (cursor.moveToFirst() && !cursor.isNull(0)) cursor.getString(0) to mime else null
                        }
                    }.getOrNull()
                }
                if (batch.isNotEmpty()) runCatching {
                    MediaScannerConnection.scanFile(context, batch.map { it.first }.toTypedArray(), batch.map { it.second }.toTypedArray(), null)
                }
            }, 500L, TimeUnit.MILLISECONDS)
        } catch (_: RejectedExecutionException) { scanScheduled.set(false) }
    }

    private fun createPending(path: String, size: Long, mime: String): DestinationHandle {
        val normalized = sanitizedPath(path)
        val parts = normalized.split('/')
        val requestedName = parts.last()
        val parent = parts.dropLast(1).joinToString("/")
        synchronized(STORAGE_LOCK) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val collection = MediaStore.Downloads.EXTERNAL_CONTENT_URI
                val relative = buildString {
                    append(Environment.DIRECTORY_DOWNLOADS).append("/LanShare/")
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
                    val finalPath = "Downloads/LanShare/" + (if (parent.isEmpty()) "" else "$parent/") + uniqueName
                    return DestinationHandle(uri, null, null, output, size, finalPath)
                } catch (error: Exception) {
                    context.contentResolver.delete(uri, null, null)
                    throw error
                }
            }

            val root = downloadsRoot()
            val directory = if (parent.isEmpty()) root else File(root, parent)
            var checked = root.canonicalFile
            for (segment in parent.split('/').filter { it.isNotEmpty() }) {
                val child = File(checked, segment)
                check(child.mkdirs() || child.isDirectory) { "Could not create download directory" }
                check(child.canonicalFile == child.absoluteFile && child.canonicalPath.startsWith(root.canonicalPath + File.separator)) { "Unsafe download directory" }
                checked = child
            }
            val uniqueName = uniqueFileName(directory, requestedName)
            val finalFile = File(directory, uniqueName)
            val temporary = File(directory, ".${UUID.randomUUID()}.pending")
            reservedPaths.add(finalFile.absolutePath)
            val output = try { FileOutputStream(temporary) } catch (error: Exception) {
                reservedPaths.remove(finalFile.absolutePath)
                temporary.delete()
                throw error
            }
            val relative = if (parent.isEmpty()) uniqueName else "$parent/$uniqueName"
            return DestinationHandle(null, finalFile, temporary, output, size, "Downloads/LanShare/$relative")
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
        while (File(directory, candidate).exists() || reservedPaths.contains(File(directory, candidate).absolutePath) || destinations.values.any { it.file == File(directory, candidate) }) {
            candidate = duplicateName(requested, index++)
            if (index > MAX_COLLISIONS) throw IllegalStateException("Could not reserve a unique destination name")
        }
        return candidate
    }

    private fun duplicateName(name: String, index: Int): String {
        val dot = name.lastIndexOf('.').takeIf { it > 0 } ?: name.length
        val extension = name.substring(dot).take(40)
        val suffix = " ($index)"
        var stem = name.substring(0, dot).take(180 - suffix.length - extension.length)
        while ((stem + suffix + extension).toByteArray(Charsets.UTF_8).size > 180) stem = stem.dropLast(1)
        return stem + suffix + extension
    }

    private fun deleteDestination(target: DestinationHandle) {
        synchronized(target) {
            if (target.committed) return
            if (!target.closed) {
                runCatching { target.output.close() }
                target.closed = true
            }
            target.file?.let { reservedPaths.remove(it.absolutePath) }
            target.uri?.let { context.contentResolver.delete(it, null, null) }
            target.temporaryFile?.let { file ->
                if (file.exists() && !file.delete()) throw IllegalStateException("Could not delete pending file")
            }
        }
    }

    private fun metadata(uri: Uri): Metadata {
        if (uri.scheme == "file") {
            val file = File(uri.path ?: throw IllegalArgumentException("Missing file path"))
            return Metadata(file.name, file.length(), MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase(Locale.ROOT)) ?: "application/octet-stream")
        }
        val item = LanternSharedFiles.metadata(context.contentResolver, uri)
        return Metadata(item.name, item.size, item.mime)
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
        val cleaned = value.filterNot { Character.isISOControl(it) }.map { char ->
            if (char in "/\\<>:\"|?*" || char.code in 0x202a..0x202e || char.code in 0x2066..0x2069) '_' else char
        }.joinToString("").trim().trimEnd('.', ' ')
        val reserved = cleaned.substringBefore('.').uppercase(Locale.ROOT).matches(Regex("CON|PRN|AUX|NUL|CLOCK\\$|CONIN\\$|CONOUT\\$|COM[1-9¹²³]|LPT[1-9¹²³]"))
        val base = cleaned.ifEmpty { "file" }.let { if (reserved || it == "." || it == "..") "_$it" else it }
        if (base == value && base.length <= 180 && base.toByteArray(Charsets.UTF_8).size <= 180) return base
        val suffix = "-" + MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8)).take(8).joinToString("") { "%02x".format(it) }
        var bounded = base.take(180 - suffix.length)
        while (bounded.toByteArray(Charsets.UTF_8).size > 180 - suffix.length) bounded = bounded.dropLast(1)
        return bounded + suffix
    }

    private fun sanitizedPath(value: String): String = LanternPaths.relativePath(value)

    private fun safeRelativePath(value: String): Boolean = runCatching { sanitizedPath(value) == value }.getOrDefault(false)

    companion object {
        private const val HTTP_BUFFER_BYTES = 512 * 1024
        private const val SOCKET_BUFFER_BYTES = 1_048_576
        private const val SPEED_TEST_STREAMS = 6
        private const val SPEED_TEST_DEFAULT_MS = 3_000L
        private const val SPEED_TEST_GRACE_MS = 5_000L
        private const val SPEED_TEST_SOCKET_TIMEOUT_MS = 15_000
        private const val SPEED_TEST_REQUEST_BYTES = 8L * 1024 * 1024
        private const val MAX_CHUNK_BYTES = 262_144
        private const val MAX_WRITE_BYTES = 524_288
        private const val MAX_STORAGE_TASKS = 4
        private const val MAX_FILE_SIZE = 1L shl 40
        private const val MAX_DEPTH = 64
        private const val MAX_ENTRIES = 4096
        private const val MAX_SHARED_FILES = 128
        private const val MAX_COLLISIONS = 10_000
        private val STORAGE_LOCK = Any()
    }
}
