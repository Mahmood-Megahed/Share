package com.lantern.app

import android.content.Context
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.Closeable
import java.io.File
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.net.URI
import java.net.URLEncoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Collections
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class LanternLanStreamServer(private val context: Context, cache: File, private val notify: (String, String, String, Int, String?, String?) -> Unit) : Closeable {
    private class Entry(val index: Int, val path: String, val size: Long, val file: File) {
        val uploading = AtomicBoolean(false)
        @Volatile var sha256: String? = null
        @Volatile var received = false
    }
    private class Session(val id: String, val transferId: String, val sender: String, val receiver: String, val token: String, val directory: File, val files: Map<Int, Entry>) {
        @Volatile var accepted: Set<Int>? = null
        @Volatile var paused = false
        @Volatile var expiresAt = System.currentTimeMillis() + 60000
        val stopped = AtomicBoolean(false)
        val sockets = ConcurrentHashMap.newKeySet<Socket>()
    }
    private val root = File(cache, "lan-http-streams")
    private val sessions = ConcurrentHashMap<String, Session>()
    private val stopped = AtomicBoolean(false)
    private val connections = ConcurrentHashMap.newKeySet<Socket>()
    private val server = ServerSocket()
    private val acceptor = Executors.newSingleThreadExecutor()
    private val expiry = Executors.newSingleThreadScheduledExecutor()
    private val workers = ThreadPoolExecutor(4, 4, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue<Runnable>(4))
    init {
        try {
            root.deleteRecursively(); check(root.mkdirs() || root.isDirectory)
            server.receiveBufferSize = 1_048_576
            server.bind(InetSocketAddress(InetAddress.getByName("0.0.0.0"), 0), 8); server.soTimeout = 1000
            acceptor.execute {
                while (!stopped.get()) {
                    try {
                        val socket = server.accept()
                        socket.tcpNoDelay = true
                        socket.receiveBufferSize = 1_048_576
                        socket.sendBufferSize = 1_048_576
                        connections.add(socket)
                        if (stopped.get()) { socket.close(); connections.remove(socket); break }
                        try { workers.execute { socket.use { runCatching { serve(it) } }; connections.remove(socket) } }
                        catch (_: Exception) { socket.close(); connections.remove(socket) }
                    } catch (_: java.net.SocketTimeoutException) { /* Recheck shutdown. */ }
                    catch (_: Exception) { if (stopped.get()) break }
                }
            }
            expiry.scheduleAtFixedRate({ sessions.values.filter { !it.paused && it.expiresAt <= System.currentTimeMillis() }.forEach(::remove) }, 1, 1, TimeUnit.SECONDS)
        } catch (error: Exception) { close(); throw error }
    }
    fun prepare(sender: String, receiver: String, id: String, transferId: String, entries: JSONArray): JSONObject {
        check(!stopped.get() && sessions.size < 32)
        val token = ByteArray(24).also { SecureRandom().nextBytes(it) }.let { Base64.encodeToString(it, Base64.NO_WRAP or Base64.NO_PADDING or Base64.URL_SAFE) }
        val directory = File(root, UUID.randomUUID().toString()); check(directory.mkdir())
        try {
            val files = linkedMapOf<Int, Entry>()
            for (index in 0 until entries.length()) {
                val item = entries.getJSONObject(index); if (item.optString("kind") != "file") continue
                val fileIndex = item.getInt("fileIndex"); val size = item.getString("size").toLong()
                require(fileIndex >= 0 && fileIndex !in files && size in 0..(1L shl 40))
                files[fileIndex] = Entry(fileIndex, LanternPaths.relativePath(item.getString("path")), size, File(directory, "file-$fileIndex"))
            }
            require(files.isNotEmpty() && files.size <= 4096)
            val session = Session(id, transferId, sender, receiver, token, directory, files)
            sessions[token] = session
            val urls = JSONArray(addresses().distinct().take(16).map { "http://$it:${server.localPort}/api/lan-stream/$token" })
            return JSONObject().put("token", token).put("urls", urls)
        } catch (error: Exception) { directory.deleteRecursively(); throw error }
    }
    fun respond(id: String, receiver: String, transferId: String, indices: JSONArray?): JSONArray {
        val session = sessions.values.firstOrNull { it.id == id && it.receiver == receiver && it.transferId == transferId } ?: error("Unknown stream")
        check(session.accepted == null && !session.stopped.get())
        val selected = indices?.let { values -> (0 until values.length()).map { values.getInt(it) } } ?: session.files.keys.toList()
        require(selected.isNotEmpty() && selected.distinct().size == selected.size && selected.all { it in session.files })
        session.accepted = selected.toSet(); session.expiresAt = System.currentTimeMillis() + TTL
        return JSONArray(selected)
    }
    fun publish(id: String, sender: String, transferId: String, index: Int, sha256: String): Boolean {
        val session = sessions.values.firstOrNull { it.id == id && it.sender == sender && it.transferId == transferId } ?: return false
        val file = session.files[index] ?: return false
        if (session.accepted?.contains(index) != true || file.sha256 != null || !file.uploading.compareAndSet(false, true)) return false
        file.sha256 = sha256; session.expiresAt = System.currentTimeMillis() + TTL; return true
    }
    fun received(id: String, receiver: String, transferId: String, index: Int, sha256: String): Boolean {
        val session = sessions.values.firstOrNull { it.id == id && it.receiver == receiver && it.transferId == transferId } ?: return false
        val file = session.files[index] ?: return false
        if (session.accepted?.contains(index) != true || file.sha256 != sha256 || file.received) return false
        file.received = true; return true
    }
    fun setPaused(id: String, paused: Boolean) {
        sessions.values.filter { it.id == id }.forEach { it.paused = paused; it.expiresAt = System.currentTimeMillis() + TTL }
    }
    fun cancel(id: String, preserveCompleted: Boolean = false) {
        sessions.values.filter { it.id == id }.forEach { session ->
            val accepted = session.accepted
            if (!preserveCompleted || accepted == null || !accepted.all { session.files[it]?.received == true }) remove(session)
        }
    }
    private fun remove(session: Session) {
        if (!sessions.remove(session.token, session)) return
        session.stopped.set(true); session.sockets.forEach { runCatching { it.close() } }; session.directory.deleteRecursively()
    }
    private fun reply(socket: Socket, status: Int, body: String = "", headers: Map<String, String> = emptyMap()) {
        val bytes = body.toByteArray(Charsets.UTF_8)
        val output = socket.getOutputStream()
        val header = buildString {
            append("HTTP/1.1 $status Result\r\nContent-Length: ${bytes.size}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nConnection: close\r\n")
            headers.forEach { (name, value) -> append("$name: $value\r\n") }; append("\r\n")
        }
        output.write(header.toByteArray(Charsets.US_ASCII)); output.write(bytes); output.flush()
    }
    private fun serve(socket: Socket) {
        socket.soTimeout = 60000
        socket.tcpNoDelay = true
        socket.receiveBufferSize = 1_048_576
        socket.sendBufferSize = 1_048_576
        if (!local(socket.inetAddress.hostAddress.orEmpty())) { reply(socket, 403); return }
        val input = socket.getInputStream().buffered(256 * 1024); val header = StringBuilder()
        while (header.length < 8192 && !header.endsWith("\r\n\r\n")) { val byte = input.read(); if (byte < 0) return; header.append(byte.toChar()) }
        if (!header.endsWith("\r\n\r\n")) { reply(socket, 400); return }
        val lines = header.toString().split("\r\n"); val first = lines.first().split(' ')
        if (first.size != 3) { reply(socket, 400); return }
        val headers = linkedMapOf<String, String>()
        for (line in lines.drop(1).filter { it.isNotEmpty() }) {
            if (':' !in line) { reply(socket, 400); return }
            val key = line.substringBefore(':').lowercase(Locale.ROOT); if (headers.put(key, line.substringAfter(':').trim()) != null) { reply(socket, 400); return }
        }
        val hosts = (listOf("localhost", "127.0.0.1") + addresses()).map { "$it:${server.localPort}" }.toSet()
        if (headers["host"] !in hosts) { reply(socket, 403); return }
        val origin = headers["origin"]
        val cors = if (origin == null) emptyMap() else {
            val allowed = origin in setOf("http://localhost", "https://localhost", "capacitor://localhost") || runCatching { val uri = URI(origin); uri.scheme == "http" && local(uri.host.orEmpty()) && uri.rawAuthority != null && origin == "http://${uri.rawAuthority}" }.getOrDefault(false)
            if (!allowed) { reply(socket, 403); return }; mapOf("Access-Control-Allow-Origin" to origin, "Vary" to "Origin", "Access-Control-Expose-Headers" to "X-LanShare-SHA256, Content-Range, Accept-Ranges, Upload-Offset, Upload-In-Progress")
        }
        if (first[0] == "OPTIONS") { reply(socket, 204, headers = cors + mapOf("Access-Control-Allow-Methods" to "GET, HEAD, POST, OPTIONS", "Access-Control-Allow-Headers" to "Content-Type, X-LanShare-File-Index, X-LanShare-Peer, X-LanShare-Session, X-LanShare-SHA256, Upload-Offset, Range")); return }
        val uri = URI(first[1]); val token = uri.path.removePrefix("/api/lan-stream/")
        if (uri.path != "/api/lan-stream/$token" || !token.matches(Regex("[A-Za-z0-9_-]{32}"))) { reply(socket, 404, headers = cors); return }
        val query = uri.rawQuery?.split('&')?.associate { it.substringBefore('=') to java.net.URLDecoder.decode(it.substringAfter('=', ""), "UTF-8") } ?: emptyMap()
        val session = sessions[token]
        val index = (headers["x-lanshare-file-index"] ?: query["fileIndex"])?.toIntOrNull()
        val file = session?.files?.get(index)
        val peer = headers["x-lanshare-peer"] ?: query["peer"]
        if (session == null || file == null || session.stopped.get() || (!session.paused && session.expiresAt <= System.currentTimeMillis()) || (headers["x-lanshare-session"] ?: query["sessionId"]) != session.id) { reply(socket, 404, headers = cors); return }
        if (session.accepted?.contains(file.index) != true) { reply(socket, 403, headers = cors); return }
        session.sockets.add(socket)
        var transferLocks: LanternTransferLocks? = null
        var progress: LanternHttpProgress? = null
        try {
            if (session.stopped.get()) return
            when {
                first[0] == "HEAD" && peer == session.sender -> {
                    val completed = file.sha256
                    reply(socket, 200, headers = cors + mapOf("Upload-In-Progress" to (file.uploading.get() && completed == null).toString(), "Upload-Offset" to (if (completed == null) file.file.length() else file.size).toString()) +
                        (completed?.let { mapOf("X-LanShare-SHA256" to it) } ?: emptyMap()))
                }
                first[0] == "POST" && peer == session.sender -> {
                    val offset = (headers["upload-offset"] ?: "0").toLongOrNull()
                    if (offset == null || offset !in 0..file.size || headers["content-type"] != "application/octet-stream" || headers["content-length"]?.toLongOrNull() != file.size - offset || headers.containsKey("transfer-encoding")) { reply(socket, 400, headers = cors); return }
                    if (file.sha256 != null || !file.uploading.compareAndSet(false, true)) { reply(socket, 409, headers = cors); return }
                    val digest = MessageDigest.getInstance("SHA-256"); var remaining = file.size - offset; var lastProgress = 0L
                    try {
                        transferLocks = LanternTransferLocks(context)
                        progress = LanternHttpProgress(context, file.path, file.size, { socket.close() })
                        if (file.file.length() != offset) { reply(socket, 409, headers = cors + mapOf("Upload-Offset" to file.file.length().toString())); return }
                        if (session.directory.usableSpace < remaining + 16 * 1024 * 1024L) { reply(socket, 507, headers = cors); return }
                        if (offset > 0) file.file.inputStream().use { prefix ->
                            val buffer = ByteArray(256 * 1024)
                            while (true) { check(!session.stopped.get()); val count = prefix.read(buffer); if (count < 0) break; digest.update(buffer, 0, count) }
                        }
                        java.io.FileOutputStream(file.file, offset > 0).use { fileOutput ->
                            val output = fileOutput.buffered(256 * 1024)
                            val buffer = ByteArray(256 * 1024)
                            while (remaining > 0) {
                                check(!session.stopped.get()); val count = input.read(buffer, 0, minOf(remaining, buffer.size.toLong()).toInt())
                                check(count >= 0) { "Upload ended early" }; if (count == 0) continue
                                digest.update(buffer, 0, count); output.write(buffer, 0, count); remaining -= count
                                progress?.update(file.size - remaining)
                                session.expiresAt = System.currentTimeMillis() + TTL
                                if (System.currentTimeMillis() - lastProgress >= 250) { lastProgress = System.currentTimeMillis(); notify(session.id, session.transferId, session.sender, file.index, (file.size - remaining).toString(), null) }
                            }
                            output.flush(); fileOutput.fd.sync()
                        }
                        check(!session.stopped.get())
                        val sha256 = digest.digest().joinToString("") { "%02x".format(Locale.ROOT, it) }
                        if (headers["x-lanshare-sha256"]?.let { it == sha256 } == false) {
                            file.file.delete(); throw SecurityException("Upload SHA-256 mismatch")
                        }
                        file.sha256 = sha256
                        notify(session.id, session.transferId, session.sender, file.index, null, sha256)
                        reply(socket, 201, JSONObject().put("size", file.size.toString()).put("sha256", sha256).toString(), cors)
                    } finally {
                        file.uploading.set(false)
                        session.expiresAt = System.currentTimeMillis() + TTL
                    }
                }
                first[0] == "GET" && peer == session.receiver -> {
                    val sha256 = file.sha256 ?: run { reply(socket, 409, headers = cors); return }
                    val range = headers["range"]
                    val match = range?.let { Regex("bytes=(0|[1-9][0-9]*)-").matchEntire(it) }
                    val offset = if (range == null) 0L else match?.groupValues?.get(1)?.toLongOrNull()
                    if (offset == null || range != null && offset >= file.size) { reply(socket, 416, headers = cors + mapOf("Content-Range" to "bytes */${file.size}")); return }
                    transferLocks = LanternTransferLocks(context)
                    progress = LanternHttpProgress(context, file.path, file.size, { socket.close() })
                    val status = if (range == null) "200 OK" else "206 Partial Content"
                    val rangeHeader = if (range == null) "" else "Content-Range: bytes $offset-${file.size - 1}/${file.size}\r\n"
                    val filename = file.path.substringAfterLast('/').filterNot { Character.isISOControl(it) }.take(180).ifBlank { "download" }
                    val fallback = filename.map { if (it.code in 32..126 && it !in "\"\\;") it else '_' }.joinToString("")
                    val encoded = URLEncoder.encode(filename, "UTF-8").replace("+", "%20").replace("*", "%2A")
                    val extra = cors.entries.joinToString("") { "${it.key}: ${it.value}\r\n" }
                    val output = socket.getOutputStream().buffered(256 * 1024)
                    output.write(("HTTP/1.1 $status\r\nAccept-Ranges: bytes\r\n${rangeHeader}Content-Length: ${file.size - offset}\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=\"$fallback\"; filename*=UTF-8''$encoded\r\nX-LanShare-SHA256: $sha256\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n$extra\r\n").toByteArray(Charsets.US_ASCII))
                    java.io.RandomAccessFile(file.file, "r").use { source ->
                        source.seek(offset)
                        val buffer = ByteArray(256 * 1024); var remaining = file.size - offset
                        while (remaining > 0) {
                            check(!session.stopped.get()); val count = source.read(buffer, 0, minOf(remaining, buffer.size.toLong()).toInt())
                            check(count >= 0); output.write(buffer, 0, count); remaining -= count
                            progress?.update(file.size - remaining)
                            session.expiresAt = System.currentTimeMillis() + TTL
                        }
                    }; output.flush()
                }
                else -> reply(socket, 403, headers = cors)
            }
        } finally { try { progress?.close(); transferLocks?.close() } finally { session.sockets.remove(socket) } }
    }
    override fun close() {
        if (!stopped.compareAndSet(false, true)) return
        runCatching { server.close() }; connections.forEach { runCatching { it.close() } }; sessions.values.toList().forEach(::remove)
        acceptor.shutdownNow(); workers.shutdownNow(); expiry.shutdownNow()
    }
    companion object {
        private const val TTL = 20 * 60 * 1000L
        private fun local(value: String): Boolean {
            val parts = value.split('.').map { it.toIntOrNull() }
            return value == "127.0.0.1" || parts.size == 4 && parts.all { it != null && it in 0..255 } && (parts[0] == 10 || parts[0] == 192 && parts[1] == 168 || parts[0] == 172 && (parts[1]?.let { it in 16..31 } == true))
        }
        private fun addresses(): List<String> = NetworkInterface.getNetworkInterfaces()?.let { interfaces ->
            Collections.list(interfaces).filter { it.isUp && !it.isLoopback }.flatMap { Collections.list(it.inetAddresses) }.filterIsInstance<Inet4Address>().mapNotNull { it.hostAddress }.filter(::local)
        } ?: emptyList()
    }
}
