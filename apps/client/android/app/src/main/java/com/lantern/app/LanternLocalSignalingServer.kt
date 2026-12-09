package com.lantern.app

import android.util.Base64
import org.java_websocket.WebSocket
import org.java_websocket.WebSocketImpl
import org.java_websocket.drafts.Draft
import org.java_websocket.drafts.Draft_6455
import org.java_websocket.exceptions.InvalidDataException
import org.java_websocket.framing.Framedata
import org.java_websocket.handshake.ClientHandshake
import org.java_websocket.handshake.ServerHandshakeBuilder
import org.java_websocket.server.WebSocketServer
import org.json.JSONArray
import org.json.JSONObject
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.URI
import java.nio.ByteBuffer
import java.security.SecureRandom
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

private const val RELAY_HEADER_BYTES = 37
private const val RELAY_MAX_PAYLOAD_BYTES = 131_072
private const val RELAY_MAX_FRAME_BYTES = RELAY_HEADER_BYTES + RELAY_MAX_PAYLOAD_BYTES
private const val RELAY_QUEUE_BYTES = 512 * 1024

class LanternLocalSignalingServer(context: android.content.Context, port: Int, cache: java.io.File) : WebSocketServer(
    InetSocketAddress("0.0.0.0", port), 1, listOf(Draft_6455(emptyList(), RELAY_MAX_FRAME_BYTES)),
) {
    private class Peer(val socket: WebSocket) {
        var id = UUID.randomUUID().toString()
        var device: JSONObject? = null
        var room = "lan:local"
        var visibility = "network"
        var tokens = setOf<String>()
        val links = mutableSetOf<String>()
        val visible = mutableSetOf<String>()
        var lastSeen = System.currentTimeMillis()
        var rateAt = lastSeen
        var messages = 0
        var violations = 0
        val creates = ArrayDeque<Long>()
        val joins = ArrayDeque<Long>()
    }
    private data class Ticket(val owner: String, val code: String, val token: String, val expiresAt: Long)
    private data class Pending(val id: String, val ticket: Ticket, val joiner: String, val expiresAt: Long)
    private data class Session(val id: String, val initiator: String, val receiver: String, var answered: Boolean = false, var paused: Boolean = false, var updatedAt: Long = System.currentTimeMillis(), val relayPeers: MutableSet<String> = mutableSetOf(), val streamTransferId: String? = null) {
        fun matches(a: String, b: String) = initiator == a && receiver == b || initiator == b && receiver == a
    }
    private val ready = CountDownLatch(1)
    private val clock = Executors.newSingleThreadScheduledExecutor()
    private val random = SecureRandom()
    private val peers = linkedMapOf<WebSocket, Peer>()
    private val tickets = linkedMapOf<String, Ticket>()
    private val pending = linkedMapOf<String, Pending>()
    private val sessions = linkedMapOf<String, Session>()
    private val streams = LanternLanStreamServer(context, cache) { id, transferId, sender, index, bytes, sha256 ->
        synchronized(this) {
            val session = sessions[id]
            if (session != null && session.streamTransferId == transferId) {
                session.updatedAt = System.currentTimeMillis()
                listOf(session.receiver to sender, sender to session.receiver).forEach { (target, from) ->
                    find(target)?.let { peer ->
                        val event = envelope(if (sha256 != null) "lan-stream.complete" else "lan-stream.progress").put("from", from).put("sessionId", id).put("transferId", transferId).put("fileIndex", index)
                        if (sha256 != null) event.put("sha256", sha256) else event.put("bytes", bytes)
                        send(peer, event)
                    }
                }
            }
        }
    }
    @Volatile var startupError: Exception? = null
        private set
    @Volatile var advertisedUrl = ""
    @Volatile private var stopping = false

    init { setReuseAddr(true); connectionLostTimeout = 45 }
    @Throws(InvalidDataException::class)
    override fun onWebsocketHandshakeReceivedAsServer(conn: WebSocket?, draft: Draft?, request: ClientHandshake?): ServerHandshakeBuilder {
        if (stopping || conn == null || draft == null || request == null || request.resourceDescriptor != "/ws" ||
            !allowedOrigin(request.getFieldValue("Origin")) || !localAddress(conn.remoteSocketAddress?.address?.hostAddress.orEmpty())) {
            throw InvalidDataException(1008, "Local /ws signaling only")
        }
        return super.onWebsocketHandshakeReceivedAsServer(conn, draft, request)
    }
    fun awaitReady(timeout: Long, unit: TimeUnit) = ready.await(timeout, unit)
    override fun onStart() {
        ready.countDown()
        clock.scheduleAtFixedRate({ synchronized(this) { if (!stopping) sweep() } }, 100, 100, TimeUnit.MILLISECONDS)
    }
    @Synchronized override fun onOpen(conn: WebSocket?, handshake: ClientHandshake?) {
        conn?.let { socket ->
            if (stopping || handshake?.resourceDescriptor != "/ws" || peers.size >= 24 || !allowedOrigin(handshake?.getFieldValue("Origin")) || !localAddress(socket.remoteSocketAddress?.address?.hostAddress.orEmpty())) {
                socket.close(1008, "Local /ws signaling only")
            } else peers[socket] = Peer(socket)
        }
    }
    @Synchronized override fun onClose(conn: WebSocket?, code: Int, reason: String?, remote: Boolean) { conn?.let { peers[it]?.let(::remove) } }
    @Synchronized override fun onError(conn: WebSocket?, ex: Exception?) {
        if (ready.count > 0) { startupError = ex ?: IllegalStateException("WebSocket bind failed"); ready.countDown() }
        conn?.let { peers[it]?.let(::remove) }
    }
    @Synchronized override fun onWebsocketPong(conn: WebSocket?, frame: Framedata?) {
        val socket = conn ?: return
        val pong = frame ?: return
        super.onWebsocketPong(socket, pong)
        peers[socket]?.lastSeen = System.currentTimeMillis()
    }
    override fun onMessage(conn: WebSocket?, message: ByteBuffer?) {
        val frame = message?.duplicate() ?: return
        val target = synchronized(this) {
            val peer = conn?.let { peers[it] } ?: return
            if (frame.remaining() !in (RELAY_HEADER_BYTES + 1)..RELAY_MAX_FRAME_BYTES) { evict(peer, "Invalid relay frame"); return }
            val bytes = ByteArray(frame.remaining()); frame.get(bytes)
            if (bytes[36].toInt() !in 0..1) { evict(peer, "Invalid relay channel"); return }
            val session = sessions[String(bytes, 0, 36, Charsets.US_ASCII)]
            val other = session?.let { find(if (it.initiator == peer.id) it.receiver else it.initiator) }
            if (session == null || other == null || peer.id !in session.relayPeers || session.relayPeers.size != 2 || !canReach(peer, other)) { evict(peer, "Unauthorized relay session"); return }
            Triple(peer, other, bytes)
        }
        val (peer, other, bytes) = target
        // Java-WebSocket's selector drains outQueue independently of this decoder worker.
        // Wait outside the hub lock so slow TCP consumers apply bounded backpressure while
        // close, heartbeat sweeping and shutdown remain able to run. Count bytes, not frames.
        while (!stopping && peer.socket.isOpen && other.socket.isOpen && queuedBytes(other) + bytes.size > RELAY_QUEUE_BYTES) {
            try { Thread.sleep(5) } catch (_: InterruptedException) { Thread.currentThread().interrupt(); return }
        }
        synchronized(this) {
            if (stopping || peers[peer.socket] !== peer || peers[other.socket] !== other) return
            val session = sessions[String(bytes, 0, 36, Charsets.US_ASCII)] ?: return
            if (peer.id !in session.relayPeers || other.id !in session.relayPeers || !canReach(peer, other)) return
            session.updatedAt = System.currentTimeMillis(); peer.lastSeen = session.updatedAt
            runCatching { other.socket.send(bytes) }.onFailure { evict(other, "Relay write failed") }
        }
    }
    private fun queuedBytes(peer: Peer): Long = (peer.socket as? WebSocketImpl)?.outQueue?.sumOf { it.remaining().toLong() } ?: 0L
    @Synchronized override fun onMessage(conn: WebSocket?, message: String?) {
        val peer = conn?.let { peers[it] } ?: return
        val text = message ?: return
        val now = System.currentTimeMillis()
        if (now - peer.rateAt >= 1000) { peer.rateAt = now; peer.messages = 0 }
        if (++peer.messages > 80) { evict(peer, "Rate limited"); return }
        if (text.length > 16384 || text.toByteArray(Charsets.UTF_8).size > 16384) { peer.socket.close(1009, "Message too large"); remove(peer); return }
        val json = runCatching { JSONObject(text) }.getOrNull()
        if (json == null || !validMessage(json)) {
            fail(peer, "INVALID_MESSAGE", "Expected a bounded version 1 signaling message")
            if (++peer.violations >= 3) evict(peer, "Invalid messages")
            return
        }
        val type = json.getString("type")
        if (type == "register") { register(peer, json); return }
        if (peer.device == null) { fail(peer, "NOT_REGISTERED", "Register before sending messages"); return }
        peer.lastSeen = now
        when (type) {
            "lan-stream.create", "lan-stream.respond", "lan-stream.publish", "lan-stream.received", "lan-stream.control" -> streamMessage(peer, json)
            "relay.open" -> openRelay(peer, json)
            "heartbeat" -> { peer.lastSeen = now; send(peer, envelope("heartbeat.ack").put("serverTime", now)) }
            "rename" -> peer.device?.let { it.put("name", json.getString("name").trim()); send(peer, envelope("device.upsert").put("device", it)); publish() }
            "visibility.set" -> { peer.visibility = json.getString("visibility"); publish() }
            "trusted.set" -> { peer.tokens = tokens(json); restoreLinks(peer, true); publish() }
            "pair.create" -> createPair(peer)
            "pair.join" -> joinPair(peer, json)
            "pair.respond" -> respondPair(peer, json)
            "pair.cancel" -> cancelPairs(peer.id, "pair.cancelled")
            "signal.offer", "signal.answer", "signal.ice", "session.close" -> signal(peer, json)
        }
    }
    private fun envelope(type: String) = JSONObject().put("version", 1).put("type", type)
    private fun find(id: String) = peers.values.firstOrNull { it.id == id }
    private fun send(peer: Peer, json: JSONObject) {
        if (!peer.socket.isOpen || !peers.containsKey(peer.socket)) return
        val outgoing = JSONObject(json.toString())
        fun annotate(raw: JSONObject): JSONObject {
            val copy = JSONObject(raw.toString())
            val other = find(copy.optString("id"))
            val trusted = other?.let { candidate ->
                peer.links.contains(candidate.id) && candidate.links.contains(peer.id) && peer.tokens.any(candidate.tokens::contains)
            } ?: false
            return copy.put("trusted", trusted)
        }
        when (outgoing.optString("type")) {
            "presence" -> outgoing.optJSONArray("devices")?.let { devices ->
                for (index in 0 until devices.length()) devices.optJSONObject(index)?.let { devices.put(index, annotate(it)) }
            }
            "device.upsert" -> outgoing.optJSONObject("device")?.let { outgoing.put("device", annotate(it)) }
            "pair.linked" -> outgoing.optJSONObject("peer")?.let { outgoing.put("peer", annotate(it)) }
        }
        val text = outgoing.toString()
        if (text.toByteArray(Charsets.UTF_8).size > 16384 || queuedBytes(peer) > RELAY_QUEUE_BYTES + 262144L) {
            evict(peer, "Slow consumer or oversized message"); return
        }
        runCatching { peer.socket.send(text) }.onFailure { remove(peer) }
    }
    private fun fail(peer: Peer, code: String, message: String) = send(peer, envelope("error").put("code", code).put("message", message))
    private fun canReach(a: Peer, b: Peer) = a !== b && a.device != null && b.device != null &&
        (a.links.contains(b.id) && b.links.contains(a.id) || a.visibility == "network" && b.visibility == "network" && a.room == b.room)
    private fun tokens(json: JSONObject): Set<String> {
        val array = json.optJSONArray("trustedTokens") ?: return emptySet()
        return (0 until array.length()).map { array.getString(it) }.toSet()
    }
    private fun restoreLinks(peer: Peer, revoke: Boolean = false) {
        peers.values.toList().forEach { other ->
            if (other !== peer && other.device != null) {
                if (peer.tokens.any { it in other.tokens } && peer.links.size < 32 && other.links.size < 32) {
                    peer.links.add(other.id); other.links.add(peer.id)
                } else if (revoke && peer.tokens.none { it in other.tokens }) { peer.links.remove(other.id); other.links.remove(peer.id) }
            }
        }
    }
    private fun register(peer: Peer, json: JSONObject) {
        if (peer.device != null) { fail(peer, "ALREADY_REGISTERED", "This connection is already registered"); return }
        val profile = json.getJSONObject("device")
        val stableId = json.optString("deviceId", peer.id)
        find(stableId)?.takeIf { it !== peer }?.let { evict(it, "Device reconnected") }
        peer.id = stableId
        peer.device = JSONObject().put("id", peer.id).put("name", profile.getString("name").trim()).put("type", profile.getString("type")).put("os", profile.getString("os").trim())
        peer.room = json.optString("discoveryKey", "lan:local")
        peer.visibility = json.optString("visibility", "network")
        peer.tokens = tokens(json)
        peer.lastSeen = System.currentTimeMillis()
        restoreLinks(peer)
        peer.device?.let { send(peer, envelope("welcome").put("self", it).put("heartbeatIntervalMs", 15000).put("presenceTimeoutMs", 90000).put("lanRelay", true).put("lanStream", true)) }
        val devices = JSONArray()
        val snapshot = envelope("presence").put("devices", devices)
        peers.values.toList().filter { canReach(peer, it) }.forEach { other ->
            other.device?.let { device ->
                devices.put(device)
                if (snapshot.toString().toByteArray(Charsets.UTF_8).size > 16384) devices.remove(devices.length() - 1)
                else peer.visible.add(other.id)
            }
        }
        send(peer, snapshot)
        // Additional upserts deliver peers beyond the bounded initial snapshot.
        publish()
    }
    private fun publish() {
        val all = peers.values.toList()
        all.filter { it.device != null }.forEach { peer ->
            all.filter { it !== peer }.forEach { other ->
                if (canReach(peer, other)) {
                    other.device?.let { device -> peer.visible.add(other.id); send(peer, envelope("device.upsert").put("device", device)) }
                } else if (peer.visible.remove(other.id)) send(peer, envelope("device.left").put("deviceId", other.id))
            }
        }
    }
    private fun token(): String { val bytes = ByteArray(32); random.nextBytes(bytes); return Base64.encodeToString(bytes, Base64.NO_WRAP or Base64.NO_PADDING or Base64.URL_SAFE) }
    private fun pruneAttempts(attempts: ArrayDeque<Long>, now: Long = System.currentTimeMillis()) {
        while (attempts.isNotEmpty() && now - attempts.first() >= 60000) attempts.removeFirst()
    }
    private fun allowed(attempts: ArrayDeque<Long>, limit: Int): Boolean {
        pruneAttempts(attempts)
        if (attempts.size >= limit) return false
        attempts.addLast(System.currentTimeMillis()); return true
    }
    private fun joinAllowed(peer: Peer): Boolean {
        pruneAttempts(peer.joins)
        return peer.joins.size < 5
    }
    private fun failedJoin(peer: Peer) { peer.joins.addLast(System.currentTimeMillis()) }
    private fun createPair(peer: Peer) {
        if (!allowed(peer.creates, 3)) { fail(peer, "RATE_LIMITED", "Pair creation limit reached"); return }
        cancelPairs(peer.id, "pair.cancelled")
        if (tickets.size >= 64) { fail(peer, "PAIR_CAPACITY", "Pairing is at capacity"); return }
        val code = (0 until 100).map { random.nextInt(10000).toString().padStart(4, '0') }.firstOrNull { it !in tickets }
        if (code == null) { fail(peer, "PAIR_CAPACITY", "Pairing is at capacity"); return }
        val ticket = Ticket(peer.id, code, token(), System.currentTimeMillis() + 60000)
        tickets[code] = ticket
        val endpoint = advertisedUrl.ifEmpty { "ws://127.0.0.1:$port/ws" }
        val qr = "lantern://pair?server=${java.net.URLEncoder.encode(endpoint, "UTF-8")}&token=${ticket.token}"
        send(peer, envelope("pair.created").put("code", code).put("token", ticket.token).put("expiresAt", ticket.expiresAt).put("qrPayload", qr))
    }
    private fun pendingFor(id: String) = pending.values.any { it.ticket.owner == id || it.joiner == id }
    private fun joinPair(peer: Peer, json: JSONObject) {
        if (!joinAllowed(peer)) { fail(peer, "RATE_LIMITED", "Pairing attempt limit reached"); return }
        val ticket = if (json.has("code")) tickets[json.getString("code")] else tickets.values.firstOrNull { it.token == json.getString("token") }
        val owner = ticket?.let { find(it.owner) }
        if (ticket == null || owner?.device == null || owner === peer || ticket.expiresAt <= System.currentTimeMillis()) { failedJoin(peer); fail(peer, "PAIR_UNAVAILABLE", "Pairing is unavailable; check the code"); return }
        if (pendingFor(peer.id) || pendingFor(owner.id)) { failedJoin(peer); fail(peer, "PAIR_PENDING", "A pairing confirmation is already pending"); return }
        if (peer.links.size >= 32 || owner.links.size >= 32) { failedJoin(peer); fail(peer, "CAPACITY", "Device pairing limit reached"); return }
        val request = Pending(UUID.randomUUID().toString(), ticket, peer.id, minOf(ticket.expiresAt, System.currentTimeMillis() + 15000))
        pending[request.id] = request
        send(peer, envelope("pair.pending").put("requestId", request.id).put("expiresAt", request.expiresAt))
        peer.device?.let { send(owner, envelope("pair.request").put("requestId", request.id).put("from", it).put("expiresAt", request.expiresAt)) }
    }
    private fun respondPair(owner: Peer, json: JSONObject) {
        val request = pending[json.getString("requestId")]
        if (request == null || request.ticket.owner != owner.id || request.expiresAt <= System.currentTimeMillis()) { fail(owner, "REQUEST_EXPIRED", "Pairing request expired or does not belong to this device"); return }
        val joiner = find(request.joiner)
        dropTicket(request.ticket)
        if (joiner?.device == null || owner.device == null) { fail(owner, "PEER_UNAVAILABLE", "The other device went offline"); return }
        if (!json.getBoolean("accept")) { fail(joiner, "PAIR_REJECTED", "The other device declined pairing"); send(owner, envelope("pair.cancelled")); return }
        if (owner.links.size >= 32 || joiner.links.size >= 32) { fail(owner, "CAPACITY", "Device pairing limit reached"); fail(joiner, "CAPACITY", "Device pairing limit reached"); return }
        val trust = token()
        owner.tokens = owner.tokens + trust; joiner.tokens = joiner.tokens + trust
        owner.links.add(joiner.id); joiner.links.add(owner.id)
        joiner.device?.let { send(owner, envelope("pair.linked").put("peer", it).put("trustToken", trust)) }
        owner.device?.let { send(joiner, envelope("pair.linked").put("peer", it).put("trustToken", trust)) }
        publish()
    }
    private fun dropTicket(ticket: Ticket) { tickets.remove(ticket.code); pending.entries.removeAll { it.value.ticket == ticket } }
    private fun cancelPairs(id: String, type: String) {
        val affected = (tickets.values.filter { it.owner == id } + pending.values.filter { it.joiner == id }.map { it.ticket }).distinct()
        affected.forEach { ticket ->
            val targets = setOf(ticket.owner) + pending.values.filter { it.ticket == ticket }.map { it.joiner }
            dropTicket(ticket)
            targets.forEach { target -> find(target)?.let { send(it, envelope(type)) } }
        }
    }
    private fun signal(peer: Peer, json: JSONObject) {
        val to = json.getString("to")
        val id = json.getString("sessionId")
        val type = json.getString("type")
        val other = find(to)
        var session = sessions[id]
        if (type == "session.close") {
            if (session == null || !session.matches(peer.id, to)) { fail(peer, "SESSION_UNAVAILABLE", "No matching negotiation exists"); return }
            sessions.remove(id); streams.cancel(id, true)
            other?.let { send(it, envelope("session.closed").put("from", peer.id).put("sessionId", id)) }
            return
        }
        if (other == null || !canReach(peer, other)) { fail(peer, "PEER_UNAVAILABLE", "Peer is offline or not discovered or paired"); return }
        val valid = if (type == "signal.ice") json.isNull("candidate") || validHostCandidate(json.getJSONObject("candidate").getString("candidate")) else validSdp(json.getString("sdp"))
        if (!valid) { fail(peer, "INVALID_SIGNAL", "Only data-channel SDP and local host ICE candidates are allowed"); return }
        if (type == "signal.offer") {
            if (session != null || sessions.values.any { it.matches(peer.id, to) } || listOf(peer.id, to).any { target -> sessions.values.count { it.initiator == target || it.receiver == target } >= 8 }) {
                fail(peer, "SESSION_UNAVAILABLE", "Session already exists or negotiation limit reached"); return
            }
            session = Session(id, peer.id, to); sessions[id] = session
        } else if (session == null || !session.matches(peer.id, to)) { fail(peer, "SESSION_UNAVAILABLE", "No matching negotiation exists"); return }
        val active = session ?: return
        if (type == "signal.answer") {
            if (active.receiver != peer.id || active.answered) { fail(peer, "SESSION_UNAVAILABLE", "Only the invited peer may answer once"); return }
            active.answered = true
        }
        active.updatedAt = System.currentTimeMillis()
        val relay = envelope(type).put("from", peer.id).put("sessionId", id)
        if (type == "signal.ice") relay.put("candidate", json.get("candidate")) else relay.put("sdp", json.getString("sdp"))
        send(other, relay)
    }
    private fun streamMessage(peer: Peer, json: JSONObject) {
        try {
            val id = json.getString("sessionId"); val to = json.getString("to"); val transferId = json.getString("transferId")
            val other = find(to) ?: error("Peer unavailable")
            check(canReach(peer, other))
            when (json.getString("type")) {
                "lan-stream.create" -> {
                    check(sessions[id] == null && sessions.values.none { it.matches(peer.id, to) } && listOf(peer.id, to).all { target -> sessions.values.count { it.initiator == target || it.receiver == target } < 8 })
                    val entries = json.getJSONArray("entries")
                    val prepared = streams.prepare(peer.id, to, id, transferId, entries)
                    sessions[id] = Session(id, peer.id, to, streamTransferId = transferId)
                    val offer = envelope("lan-stream.offer").put("sessionId", id).put("transferId", transferId).put("token", prepared.getString("token")).put("urls", prepared.getJSONArray("urls")).put("entries", entries).put("manifestHash", json.getString("manifestHash"))
                    send(peer, JSONObject(offer.toString()).put("from", to)); send(other, JSONObject(offer.toString()).put("from", peer.id))
                }
                "lan-stream.respond" -> {
                    val session = sessions[id] ?: error("Unknown stream")
                    check(session.receiver == peer.id && session.initiator == to && session.streamTransferId == transferId && !session.answered)
                    val accept = json.getBoolean("accept")
                    val indices = if (accept) streams.respond(id, peer.id, transferId, json.optJSONArray("acceptedFileIndices")) else null
                    session.answered = true; session.updatedAt = System.currentTimeMillis()
                    val response = envelope("lan-stream.response").put("from", peer.id).put("sessionId", id).put("transferId", transferId).put("accept", accept)
                    if (indices != null) response.put("acceptedFileIndices", indices)
                    if (accept && json.optBoolean("receiverPush") && peer.socket.remoteSocketAddress?.address?.isLoopbackAddress == true) response.put("receiverPush", true)
                    send(other, response)
                    if (!accept) { sessions.remove(id); streams.cancel(id) }
                }
                "lan-stream.publish" -> {
                    val session = sessions[id] ?: error("Unknown stream")
                    val source = URI(json.getString("sourceUrl"))
                    check(session.initiator == peer.id && session.receiver == to && session.streamTransferId == transferId)
                    val nativeDrop = peer.device?.optString("os") == "Android" && other.device?.optString("os") == "Android" && source.path.matches(Regex("/drop/[A-Za-z0-9_-]{32}"))
                    val parameters = source.rawQuery.orEmpty().split('&').map { it.split('=', limit = 2) }.filter { it.size == 2 }.associate { it[0] to it[1] }
                    val diskSource = source.path.matches(Regex("/api/lan-stream/[A-Za-z0-9_-]{32}")) && source.host == peer.socket.remoteSocketAddress?.address?.hostAddress &&
                        parameters["peer"] == to && parameters["fileIndex"] == json.getInt("fileIndex").toString() && parameters["sessionId"]?.matches(Regex("[0-9a-f-]{36}")) == true
                    check(source.scheme == "http" && source.userInfo == null && source.fragment == null && privateIpv4(source.host.orEmpty()) && (nativeDrop || diskSource))
                    check(streams.publish(id, peer.id, transferId, json.getInt("fileIndex"), json.getString("sha256")))
                    send(other, envelope("lan-stream.complete").put("from", peer.id).put("sessionId", id).put("transferId", transferId).put("fileIndex", json.getInt("fileIndex")).put("sha256", json.getString("sha256")).put("sourceUrl", json.getString("sourceUrl")))
                    session.updatedAt = System.currentTimeMillis()
                }
                "lan-stream.control" -> {
                    val session = sessions[id] ?: error("Unknown stream")
                    check(session.answered && session.matches(peer.id, to) && session.streamTransferId == transferId)
                    session.paused = json.getBoolean("paused"); streams.setPaused(id, session.paused)
                    val control = JSONObject(json.toString()); control.remove("to"); control.put("from", peer.id); send(other, control)
                    session.updatedAt = System.currentTimeMillis()
                }
                "lan-stream.received" -> {
                    val session = sessions[id] ?: error("Unknown stream")
                    check(session.receiver == peer.id && session.initiator == to && session.streamTransferId == transferId && streams.received(id, peer.id, transferId, json.getInt("fileIndex"), json.getString("sha256")))
                    val receipt = JSONObject(json.toString()); receipt.remove("to"); receipt.put("from", peer.id); send(other, receipt)
                    session.updatedAt = System.currentTimeMillis()
                }
            }
        } catch (_: Exception) { fail(peer, "SESSION_UNAVAILABLE", "Direct LAN HTTP session unavailable") }
    }
    private fun validStreamEntries(entries: JSONArray?): Boolean {
        if (entries == null || entries.length() !in 1..4096) return false
        val indices = mutableSetOf<Int>()
        return (0 until entries.length()).all { index ->
            val entry = entries.optJSONObject(index) ?: return@all false
            val path = entry.optString("path")
            if (runCatching { LanternPaths.relativePath(path) == path }.getOrDefault(false).not()) return@all false
            when (entry.optString("kind")) {
                "directory" -> keys(entry, setOf("kind", "path"))
                "file" -> keys(entry, setOf("kind", "path", "fileIndex", "size", "mime")) &&
                    (entry.opt("fileIndex") as? Number)?.toDouble()?.let { it >= 0 && it <= Int.MAX_VALUE && it % 1.0 == 0.0 && indices.add(it.toInt()) } == true &&
                    entry.optString("size").matches(Regex("0|[1-9][0-9]{0,12}")) && entry.optString("size").toLongOrNull()?.let { it <= (1L shl 40) } == true && string(entry, "mime", 0, 127)
                else -> false
            }
        } && indices.isNotEmpty()
    }
    private fun openRelay(peer: Peer, json: JSONObject) {
        val id = json.getString("sessionId")
        val other = find(json.getString("to"))
        if (other == null || !canReach(peer, other)) { fail(peer, "SESSION_UNAVAILABLE", "Local relay requires a LAN negotiation"); return }
        val existing = sessions[id]
        if (existing != null && !existing.matches(peer.id, other.id)) { fail(peer, "SESSION_UNAVAILABLE", "Local relay requires a LAN negotiation"); return }
        val active = existing ?: run {
            if (sessions.values.any { it.matches(peer.id, other.id) } || listOf(peer.id, other.id).any { target -> sessions.values.count { it.initiator == target || it.receiver == target } >= 8 }) {
                fail(peer, "SESSION_UNAVAILABLE", "Session already exists or negotiation limit reached"); return
            }
            Session(id, peer.id, other.id).also { sessions[id] = it }
        }
        if (active.streamTransferId != null) { fail(peer, "SESSION_UNAVAILABLE", "HTTP sessions cannot relay binary"); return }
        if (active.relayPeers.add(peer.id)) send(other, envelope("relay.open").put("from", peer.id).put("sessionId", id))
        active.updatedAt = System.currentTimeMillis()
        if (active.relayPeers.size == 2) {
            send(peer, envelope("relay.ready").put("from", other.id).put("sessionId", id))
            send(other, envelope("relay.ready").put("from", peer.id).put("sessionId", id))
        }
    }
    private fun sweep() {
        val now = System.currentTimeMillis()
        peers.values.toList().filter { now - it.lastSeen > if (it.device == null) 5000 else 90000 }.forEach { evict(it, "Presence heartbeat expired") }
        tickets.values.toList().filter { ticket -> ticket.expiresAt <= now || pending.values.any { it.ticket == ticket && it.expiresAt <= now } }.forEach { cancelPairs(it.owner, "pair.expired") }
        sessions.values.toList().filter { !it.paused && it.relayPeers.isEmpty() && now - it.updatedAt > (if (it.streamTransferId != null) 20 * 60 * 1000L else 90000L) }.forEach { session ->
            sessions.remove(session.id); streams.cancel(session.id, true)
            listOf(session.initiator to session.receiver, session.receiver to session.initiator).forEach { (target, from) -> find(target)?.let { send(it, envelope("session.closed").put("from", from).put("sessionId", session.id)) } }
        }
    }
    private fun evict(peer: Peer, reason: String) { remove(peer); peer.socket.close(1008, reason) }
    private fun remove(peer: Peer) {
        if (peers.remove(peer.socket) == null) return
        cancelPairs(peer.id, "pair.cancelled")
        peers.values.toList().forEach { other ->
            other.links.remove(peer.id)
            if (other.visible.remove(peer.id)) send(other, envelope("device.left").put("deviceId", peer.id))
        }
        sessions.values.toList().filter { it.initiator == peer.id || it.receiver == peer.id }.forEach { session ->
            sessions.remove(session.id); streams.cancel(session.id, true)
            find(if (session.initiator == peer.id) session.receiver else session.initiator)?.let { send(it, envelope("session.closed").put("from", peer.id).put("sessionId", session.id)) }
        }
    }
    override fun stop(timeout: Int) {
        synchronized(this) {
            stopping = true
            clock.shutdownNow()
            peers.values.toList().forEach { send(it, envelope("server.shutdown").put("retryAfterMs", 1000)) }
        }
        streams.close()
        super.stop(timeout)
    }

    private fun keys(json: JSONObject, required: Set<String>, optional: Set<String> = emptySet()) = json.keys().asSequence().toSet().let { it.containsAll(required) && (it - required - optional).isEmpty() }
    private fun string(json: JSONObject, key: String, min: Int, max: Int) = (json.opt(key) as? String)?.let { it.length in min..max } == true
    private fun text(json: JSONObject, key: String, max: Int) = (json.opt(key) as? String)?.let { value -> value.trim().length in 1..max && value.none { it.code <= 31 || it.code == 127 || it.code in 0x202a..0x202e || it.code in 0x2066..0x2069 } } == true
    private fun uuid(json: JSONObject, key: String) = (json.opt(key) as? String)?.matches(Regex("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff")) == true
    private fun validTokens(json: JSONObject): Boolean {
        val values = json.optJSONArray("trustedTokens") ?: return false
        return values.length() <= 32 && (0 until values.length()).map { values.opt(it) }.let { list -> list.distinct().size == list.size && list.all { it is String && it.matches(Regex("[A-Za-z0-9_-]{43}")) } }
    }
    private fun validMessage(json: JSONObject): Boolean {
        if (json.opt("version") !is Number || json.optDouble("version") != 1.0) return false
        val base = setOf("version", "type")
        val type = json.optString("type")
        fun shape(vararg required: String) = keys(json, base + required)
        return when (type) {
            "register" -> {
                val device = json.optJSONObject("device")
                keys(json, base + "device", setOf("discoveryKey", "visibility", "trustedTokens", "deviceId")) && device != null && keys(device, setOf("name", "type", "os")) && text(device, "name", 48) && text(device, "os", 32) && device.optString("type") in setOf("desktop", "laptop", "phone", "tablet", "unknown") && (!json.has("visibility") || json.optString("visibility") in setOf("network", "trusted")) && (!json.has("trustedTokens") || validTokens(json)) && (!json.has("deviceId") || uuid(json, "deviceId")) && (!json.has("discoveryKey") || (json.opt("discoveryKey") as? String)?.matches(Regex("[A-Za-z0-9_-]{32,128}")) == true)
            }
            "heartbeat", "pair.create", "pair.cancel" -> shape()
            "rename" -> shape("name") && text(json, "name", 48)
            "trusted.set" -> shape("trustedTokens") && validTokens(json)
            "visibility.set" -> shape("visibility") && json.optString("visibility") in setOf("network", "trusted")
            "pair.join" -> keys(json, base, setOf("code", "token")) && (json.has("code") xor json.has("token")) && if (json.has("code")) (json.opt("code") as? String)?.matches(Regex("[0-9]{4}")) == true else (json.opt("token") as? String)?.matches(Regex("[A-Za-z0-9_-]{43}")) == true
            "pair.respond" -> shape("requestId", "accept") && uuid(json, "requestId") && json.opt("accept") is Boolean
            "lan-stream.create" -> shape("to", "sessionId", "transferId", "entries", "manifestHash") && uuid(json, "to") && uuid(json, "sessionId") && uuid(json, "transferId") && json.optString("manifestHash").matches(Regex("[0-9a-f]{64}")) && validStreamEntries(json.optJSONArray("entries"))
            "lan-stream.control" -> shape("to", "sessionId", "transferId", "paused") && uuid(json, "to") && uuid(json, "sessionId") && uuid(json, "transferId") && json.opt("paused") is Boolean
            "lan-stream.respond" -> keys(json, base + setOf("to", "sessionId", "transferId", "accept"), setOf("acceptedFileIndices", "receiverPush")) && (!json.has("receiverPush") || json.opt("receiverPush") is Boolean) && uuid(json, "to") && uuid(json, "sessionId") && uuid(json, "transferId") && json.opt("accept") is Boolean && (!json.has("acceptedFileIndices") || json.optJSONArray("acceptedFileIndices")?.let { values -> values.length() in 1..4096 && (0 until values.length()).all { (values.opt(it) as? Number)?.toDouble()?.let { value -> value in 0.0..Int.MAX_VALUE.toDouble() && value % 1.0 == 0.0 } == true } } == true)
            "lan-stream.publish" -> shape("to", "sessionId", "transferId", "fileIndex", "sha256", "sourceUrl") && uuid(json, "to") && uuid(json, "sessionId") && uuid(json, "transferId") && (json.opt("fileIndex") as? Number)?.toDouble()?.let { it in 0.0..Int.MAX_VALUE.toDouble() && it % 1.0 == 0.0 } == true && json.optString("sha256").matches(Regex("[0-9a-f]{64}")) && string(json, "sourceUrl", 1, 512)
            "lan-stream.received" -> shape("to", "sessionId", "transferId", "fileIndex", "sha256") && uuid(json, "to") && uuid(json, "sessionId") && uuid(json, "transferId") && (json.opt("fileIndex") as? Number)?.toDouble()?.let { it in 0.0..Int.MAX_VALUE.toDouble() && it % 1.0 == 0.0 } == true && json.optString("sha256").matches(Regex("[0-9a-f]{64}"))
            "session.close", "relay.open" -> shape("to", "sessionId") && uuid(json, "to") && uuid(json, "sessionId")
            "signal.offer", "signal.answer" -> shape("to", "sessionId", "sdp") && uuid(json, "to") && uuid(json, "sessionId") && string(json, "sdp", 1, 12000)
            "signal.ice" -> shape("to", "sessionId", "candidate") && uuid(json, "to") && uuid(json, "sessionId") && (json.isNull("candidate") || json.optJSONObject("candidate")?.let { candidate ->
                keys(candidate, setOf("candidate", "sdpMid", "sdpMLineIndex"), setOf("usernameFragment")) && string(candidate, "candidate", 1, 1024) && (candidate.isNull("sdpMid") || string(candidate, "sdpMid", 0, 32)) && (candidate.isNull("sdpMLineIndex") || (candidate.opt("sdpMLineIndex") as? Number)?.toDouble()?.let { it in 0.0..16.0 && it % 1.0 == 0.0 } == true) && (!candidate.has("usernameFragment") || string(candidate, "usernameFragment", 1, 256))
            } == true)
            else -> false
        }
    }
    private fun privateIpv4(host: String): Boolean {
        if (!host.matches(Regex("(?:[0-9]{1,3}\\.){3}[0-9]{1,3}"))) return false
        val parts = host.split('.').map { it.toIntOrNull() ?: return false }
        if (parts.any { it !in 0..255 }) return false
        return parts[0] == 10 || parts[0] == 172 && parts[1] in 16..31 || parts[0] == 192 && parts[1] == 168
    }
    private fun allowedOrigin(value: String?): Boolean {
        if (value in setOf("http://localhost", "https://localhost", "capacitor://localhost")) return true
        if (value == null || value.length > 256) return false
        return runCatching {
            val uri = URI(value)
            val host = uri.host ?: return@runCatching false
            uri.scheme == "http" && privateIpv4(host) && uri.port in 1..65535 &&
                value == "http://$host:${uri.port}"
        }.getOrDefault(false)
    }
    private fun localAddress(address: String): Boolean {
        if (!address.matches(Regex("[0-9a-fA-F:.%]+"))) return false
        return runCatching { InetAddress.getByName(address).let { it.isSiteLocalAddress || it.isLinkLocalAddress || it.isLoopbackAddress || address.contains(':') && (address.lowercase().startsWith("fc") || address.lowercase().startsWith("fd")) } }.getOrDefault(false)
    }
    private fun validHostCandidate(candidate: String): Boolean {
        if (candidate.length > 1024 || candidate.any { it == '\r' || it == '\n' || it == '\u0000' }) return false
        val parts = candidate.trim().split(Regex(" +"))
        if (parts.size < 8 || (parts.size - 8) % 2 != 0) return false
        if (!parts[0].matches(Regex("candidate:[a-zA-Z0-9+/]{1,32}")) || parts[1] != "1" || parts[2].lowercase() !in setOf("udp", "tcp")) return false
        if (!parts[3].matches(Regex("[0-9]+")) || (parts[3].toLongOrNull() ?: return false) > 4294967295L) return false
        if (!localAddress(parts[4]) && !(parts[4].length <= 253 && parts[4].matches(Regex("(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.){1,4}local\\.?", RegexOption.IGNORE_CASE)))) return false
        if (!parts[5].matches(Regex("[0-9]+")) || (parts[5].toIntOrNull() ?: return false) !in 1..65535 || parts[6] != "typ" || parts[7] != "host") return false
        val seen = mutableSetOf<String>()
        for (index in 8 until parts.size step 2) {
            val key = parts[index]; val value = parts[index + 1]
            if (!seen.add(key)) return false
            when (key) {
                "tcptype" -> if (value !in setOf("active", "passive", "so")) return false
                "generation", "network-id", "network-cost" -> if (!value.matches(Regex("[0-9]{1,10}"))) return false
                "ufrag" -> if (!value.matches(Regex("[a-zA-Z0-9+/]{4,256}"))) return false
                else -> return false
            }
        }
        return parts[2].lowercase() != "tcp" || "tcptype" in seen
    }
    private val attributes = listOf(
        "a=group:BUNDLE [a-zA-Z0-9_-]{1,32}", "a=extmap-allow-mixed", "a=msid-semantic: ?WMS(?: \\*)? ?",
        "a=ice-options:trickle(?: renomination)?", "a=ice-ufrag:[a-zA-Z0-9+/]{4,256}", "a=ice-pwd:[a-zA-Z0-9+/]{22,256}",
        "a=fingerprint:sha-256 (?:[a-fA-F0-9]{2}:){31}[a-fA-F0-9]{2}", "a=setup:(?:actpass|active|passive)",
        "a=mid:[a-zA-Z0-9_-]{1,32}", "a=sctp-port:[0-9]{1,5}", "a=max-message-size:[0-9]{1,10}", "a=end-of-candidates", "a=sendrecv"
    ).map(::Regex)
    private fun validSdp(sdp: String): Boolean {
        if (sdp.length > 12000 || '\u0000' in sdp) return false
        val lines = sdp.replace("\r\n", "\n").split('\n').let { if (it.lastOrNull() == "") it.dropLast(1) else it }
        if (lines.size > 128 || lines.firstOrNull() != "v=0") return false
        for (line in lines) {
            if (line.isEmpty() || line.length > 1024) return false
            when {
                line.startsWith("m=") -> if (!line.matches(Regex("m=application [0-9]{1,5} UDP/DTLS/SCTP webrtc-datachannel"))) return false
                line.startsWith("a=candidate:") -> if (!validHostCandidate(line.substring(2))) return false
                line.startsWith("c=") -> { val address = Regex("c=IN IP[46] (.+)").matchEntire(line)?.groupValues?.getOrNull(1) ?: return false; if (address !in setOf("0.0.0.0", "::") && !localAddress(address)) return false }
                line.startsWith("o=") -> if (!line.matches(Regex("o=[a-zA-Z0-9_.-]{1,128} [0-9]{1,24} [0-9]{1,24} IN IP[46] [a-fA-F0-9:.]{2,45}"))) return false
                line in setOf("v=0", "s=-", "t=0 0") || line.matches(Regex("b=(?:AS|TIAS):[0-9]{1,10}")) -> Unit
                attributes.none { it.matches(line) } -> return false
            }
        }
        return listOf("m=", "a=fingerprint:", "a=ice-ufrag:", "a=ice-pwd:", "a=setup:").all { prefix -> lines.count { it.startsWith(prefix) } == 1 }
    }
}
