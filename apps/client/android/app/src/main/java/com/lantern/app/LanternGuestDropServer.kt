package com.lantern.app

import android.content.Context
import android.content.ContentResolver
import android.net.Uri
import android.os.SystemClock
import android.util.Base64
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import java.io.Closeable
import java.io.InputStream
import java.net.Inet4Address
import java.net.InetAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.net.URLEncoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Collections
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class LanternGuestDropServer(
    private val context: Context,
    private val resolver: ContentResolver,
    private val uri: Uri,
    name: String,
    private val size: Long,
    private val bytesPerSecond: Long = 0L,
    private val stallMs: Long = 12_000L,
) : Closeable {
    val token: String = ByteArray(24).also { SecureRandom().nextBytes(it) }.let {
        Base64.encodeToString(it, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
    }
    private val expiresAt = System.currentTimeMillis() + TimeUnit.MINUTES.toMillis(10)
    private val stopped = AtomicBoolean(false)
    private val pacingWake = java.util.concurrent.CountDownLatch(1)
    private val downloads = AtomicInteger(0)
    private val connections = ConcurrentHashMap.newKeySet<Socket>()
    private val streams = ConcurrentHashMap.newKeySet<InputStream>()
    private val worker = ThreadPoolExecutor(4, 4, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue(4), { task -> Thread(task, "LanShare-guest-drop") }, ThreadPoolExecutor.AbortPolicy())
    private val expiry = java.util.concurrent.ScheduledThreadPoolExecutor(1).apply { removeOnCancelPolicy = true }
    private val filename = name.filterNot { Character.isISOControl(it) }.replace('/', '_').replace('\\', '_').take(180).ifBlank { "download" }
    private val addresses = wifiAddresses()
    private val server = ServerSocket()
    private var sha256 = ""

    init {
        try {
            require(uri.scheme in setOf("content", "file") && size >= 0 && addresses.isNotEmpty()) { "A Wi-Fi source is required" }
            val digest = MessageDigest.getInstance("SHA-256")
            resolver.openInputStream(uri)?.use { input ->
                val buffer = ByteArray(64 * 1024); var remaining = size
                while (remaining > 0) {
                    check(!stopped.get()); val count = input.read(buffer, 0, minOf(remaining, buffer.size.toLong()).toInt())
                    check(count >= 0) { "Source ended early" }; if (count == 0) continue
                    digest.update(buffer, 0, count); remaining -= count
                }
            } ?: error("Source unavailable")
            sha256 = digest.digest().joinToString("") { "%02x".format(java.util.Locale.ROOT, it) }
            server.receiveBufferSize = 1_048_576
            server.bind(java.net.InetSocketAddress(InetAddress.getByName("0.0.0.0"), 0), 4)
            server.soTimeout = 1000
            worker.execute { acceptLoop() }
            expiry.schedule({ close() }, 10, TimeUnit.MINUTES)
        } catch (error: Exception) { close(); throw error }
    }

    fun status(): JSObject = JSObject().put("token", token).put("expiresAt", expiresAt)
        .put("urls", JSArray(addresses.map { "http://$it:${server.localPort}/drop/$token" }))
        .put("sha256", sha256).put("downloads", downloads.get()).put("running", !stopped.get() && System.currentTimeMillis() < expiresAt)

    private fun acceptLoop() {
        while (!stopped.get()) {
            try {
                val socket = server.accept()
                socket.tcpNoDelay = true
                socket.receiveBufferSize = 1_048_576
                socket.sendBufferSize = 1_048_576
                connections.add(socket)
                if (stopped.get()) { connections.remove(socket); socket.close(); break }
                try {
                    worker.execute {
                        try { socket.use { serve(it) } }
                        finally { connections.remove(socket) }
                    }
                } catch (_: java.util.concurrent.RejectedExecutionException) {
                    connections.remove(socket); socket.close()
                }
            } catch (_: java.net.SocketTimeoutException) { /* Check stop between accepts. */ }
            catch (_: Exception) { if (stopped.get()) break }
        }
    }

    private fun serve(socket: Socket) {
        var transferLocks: LanternTransferLocks? = null
        var progress: LanternHttpProgress? = null
        try {
            socket.soTimeout = 5000
            val input = socket.getInputStream()
            val request = StringBuilder()
            while (request.length < 8192 && !request.endsWith("\r\n\r\n")) {
                val value = input.read()
                if (value < 0) return
                request.append(value.toChar())
            }
            val lines = request.toString().split("\r\n")
            val first = lines.firstOrNull()?.split(' ') ?: emptyList()
            val method = first.getOrNull(0)
            val remote = socket.inetAddress
            val local = remote is Inet4Address && privateIpv4(remote.hostAddress ?: "")
            if (!local || !request.endsWith("\r\n\r\n") || first.size != 3 || method !in setOf("GET", "HEAD") || first[1] != "/drop/$token" || stopped.get() || System.currentTimeMillis() >= expiresAt) {
                socket.getOutputStream().write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray(Charsets.US_ASCII))
                return
            }
            val ranges = lines.drop(1).filter { it.substringBefore(':').equals("Range", ignoreCase = true) }
            val rawRange = ranges.singleOrNull()?.substringAfter(':')?.trim()
            val range = rawRange?.takeUnless { size == 0L && it == "bytes=0-" }
            val match = range?.let { Regex("bytes=([0-9]*)-([0-9]*)").matchEntire(it) }
            val start = match?.groupValues?.get(1)?.takeIf { it.isNotEmpty() }
            val last = match?.groupValues?.get(2)?.takeIf { it.isNotEmpty() }
            val suffix = if (start == null) last?.toLongOrNull() else null
            val offset = if (range == null) 0L else if (start != null) start.toLongOrNull() else suffix?.takeIf { it > 0 }?.let { maxOf(0L, size - it) }
            val end = if (size == 0L) -1L else if (range == null || start == null || last == null) size - 1 else last.toLongOrNull()?.let { minOf(it, size - 1) }
            if (offset == null || end == null || ranges.size > 1 || range != null && (offset >= size || end < offset)) {
                socket.getOutputStream().write("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */$size\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray(Charsets.US_ASCII))
                return
            }
            val encoded = URLEncoder.encode(filename, "UTF-8").replace("+", "%20").replace("*", "%2A")
            val fallback = filename.map { if (it.code in 32..126 && it !in "\"\\;") it else '_' }.joinToString("")
            val status = if (range == null) "200 OK" else "206 Partial Content"
            val rangeHeader = if (range == null) "" else "Content-Range: bytes $offset-$end/$size\r\n"
            val mime = if (filename.endsWith(".apk", ignoreCase = true)) "application/vnd.android.package-archive" else "application/octet-stream"
            val length = if (size == 0L) 0L else end - offset + 1
            val header = "HTTP/1.1 $status\r\nAccept-Ranges: bytes\r\nX-LanShare-SHA256: $sha256\r\n${rangeHeader}Content-Type: $mime\r\nContent-Length: $length\r\nContent-Disposition: attachment; filename=\"$fallback\"; filename*=UTF-8''$encoded\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n"
            val output = socket.getOutputStream().buffered(256 * 1024)
            output.write(header.toByteArray(Charsets.US_ASCII))
            if (method == "HEAD") { output.flush(); return }
            transferLocks = LanternTransferLocks(context)
            progress = LanternHttpProgress(context, filename, size, { close() })
            val source = resolver.openInputStream(uri) ?: return
            streams.add(source)
            try {
                source.use { stream ->
                    if (stopped.get()) return
                    val buffer = ByteArray(256 * 1024)
                    val digest = MessageDigest.getInstance("SHA-256")
                    var skipped = 0L
                    while (skipped < offset) {
                        check(!stopped.get())
                        val count = stream.read(buffer, 0, minOf(offset - skipped, buffer.size.toLong()).toInt())
                        check(count >= 0) { "Source ended early" }; if (count == 0) continue
                        digest.update(buffer, 0, count); skipped += count
                    }
                    val progressedAt = java.util.concurrent.atomic.AtomicLong(SystemClock.elapsedRealtime())
                    val watchdog = expiry.scheduleAtFixedRate({
                        if (SystemClock.elapsedRealtime() - progressedAt.get() >= stallMs) runCatching { socket.close() }
                    }, stallMs, minOf(stallMs, 250L), TimeUnit.MILLISECONDS)
                    var availableAt = 0L
                    try {
                        var remaining = length
                        while (remaining > 0 && !stopped.get()) {
                            val count = stream.read(buffer, 0, minOf(remaining, buffer.size.toLong()).toInt())
                            if (count < 0) return
                            if (count == 0) continue
                            digest.update(buffer, 0, count)
                            if (bytesPerSecond > 0) {
                                val now = SystemClock.elapsedRealtimeNanos()
                                availableAt = maxOf(now, availableAt) + count.toLong() * 1_000_000_000L / bytesPerSecond
                                pacingWake.await(maxOf(0L, availableAt - now), TimeUnit.NANOSECONDS)
                                check(!stopped.get())
                            }
                            output.write(buffer, 0, count); progressedAt.set(SystemClock.elapsedRealtime())
                            remaining -= count
                            progress?.update(offset + length - remaining)
                        }
                        if (remaining == 0L) output.flush()
                        if (remaining == 0L && range == null && !stopped.get() && digest.digest().joinToString("") { "%02x".format(java.util.Locale.ROOT, it) } == sha256) {
                            downloads.incrementAndGet()
                        }
                    } finally { watchdog.cancel(false) }
                }
            } finally { streams.remove(source) }
        } finally {
            try { progress?.close() } finally { transferLocks?.close() }
            connections.remove(socket)
        }
    }

    override fun close() {
        if (!stopped.compareAndSet(false, true)) return
        pacingWake.countDown()
        runCatching { server.close() }
        connections.forEach { runCatching { it.close() } }
        streams.forEach { runCatching { it.close() } }
        connections.clear()
        streams.clear()
        expiry.shutdownNow()
        worker.shutdownNow()
    }

    companion object {
        private fun privateIpv4(address: String): Boolean {
            val parts = address.split('.').map { it.toIntOrNull() }
            if (parts.size != 4 || parts.any { it == null || it !in 0..255 }) return false
            return parts[0] == 10 || parts[0] == 192 && parts[1] == 168 || parts[0] == 172 && (parts[1]?.let { it in 16..31 } == true)
        }
        private fun wifiAddresses(): List<String> {
            val interfaces = NetworkInterface.getNetworkInterfaces() ?: return emptyList()
            return Collections.list(interfaces).filter { network ->
                val name = network.name.lowercase(java.util.Locale.ROOT)
                network.isUp && !network.isLoopback && !network.isVirtual &&
                    listOf("wlan", "swlan", "eth", "en", "ap", "softap", "wifi", "p2p").any { name.startsWith(it) } &&
                    listOf("rmnet", "ccmni", "pdp", "tun", "ppp", "vpn", "wsl", "veth", "docker", "tap").none { name.startsWith(it) }
            }.sortedWith(compareBy<NetworkInterface> {
                val name = it.name.lowercase(java.util.Locale.ROOT)
                when { name.startsWith("wlan") || name.startsWith("wifi") -> 0; name.startsWith("eth") || name.startsWith("en") -> 1; else -> 2 }
            }.thenBy { it.name }).flatMap { Collections.list(it.inetAddresses).sortedBy { address -> address.hostAddress } }.filterIsInstance<Inet4Address>()
                .filterNot { it.isLoopbackAddress }.mapNotNull { it.hostAddress }.filter { privateIpv4(it) }.distinct()
        }
    }
}
