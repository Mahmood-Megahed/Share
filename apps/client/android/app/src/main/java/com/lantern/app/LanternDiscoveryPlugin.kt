package com.lantern.app

import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Base64
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket
import java.util.ArrayDeque
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.atomic.AtomicBoolean

@CapacitorPlugin(name = "LanternDiscovery")
class LanternDiscoveryPlugin : Plugin() {
    private val handler = Handler(Looper.getMainLooper())
    private var active: Scan? = null
    private val nsd get() = context.getSystemService(NsdManager::class.java)

    private class Scan(val call: PluginCall) {
        val excluded = call.getArray("excludeUrls")?.let { array -> (0 until array.length()).map { array.optString(it) }.toSet() } ?: emptySet()
        val urls = linkedSetOf<String>()
        val hubs = linkedMapOf<String, Pair<String, String>>()
        val queue = ArrayDeque<NsdServiceInfo>()
        val seen = mutableSetOf<String>()
        val probeFound = AtomicBoolean(false)
        val probeSockets = ConcurrentHashMap.newKeySet<Socket>()
        val probeTasks = mutableListOf<Future<*>>()
        val probes = Executors.newFixedThreadPool(16)
        var listener: NsdManager.DiscoveryListener? = null
        var resolver: NsdManager.ResolveListener? = null
        var modern: NsdManager.ServiceInfoCallback? = null
        var timeout: Runnable? = null
        var lock: WifiManager.MulticastLock? = null
        @Volatile var done = false
        var resolving = false
    }

    private val cachedProbes = Executors.newSingleThreadExecutor()

    @PluginMethod
    fun probeHost(call: PluginCall) {
        val host = call.getString("host").orEmpty()
        val match = Regex("http://((?:[0-9]{1,3}[.]){3}[0-9]{1,3}):8787").matchEntire(host)
        val parts = match?.groupValues?.get(1)?.split('.')?.mapNotNull { it.toIntOrNull() }.orEmpty()
        if (parts.size != 4 || parts.any { it !in 0..255 } || !(parts[0] == 10 || parts[0] == 192 && parts[1] == 168 || parts[0] == 172 && parts[1] in 16..31)) {
            call.resolve(JSObject().put("healthy", false)); return
        }
        cachedProbes.execute {
            val connection = java.net.URL("$host/healthz").openConnection() as java.net.HttpURLConnection
            val healthy = try {
                connection.connectTimeout = 250; connection.readTimeout = 300
                connection.instanceFollowRedirects = false
                connection.responseCode == 200 && connection.inputStream.bufferedReader().use { reader ->
                    val body = CharArray(1025); var count = 0
                    while (count < body.size) { val read = reader.read(body, count, body.size - count); if (read < 0) break; count += read }
                    count in 1..1024 && org.json.JSONObject(String(body, 0, count)).optString("status") == "ok"
                }
            } catch (_: Exception) { false } finally { connection.disconnect() }
            call.resolve(JSObject().put("healthy", healthy))
        }
    }

    @PluginMethod
    fun checkConnection(call: PluginCall) {
        val host = call.getString("host").orEmpty()
        val parts = host.split('.').mapNotNull { it.toIntOrNull() }
        val privateHost = parts.size == 4 && parts.all { it in 0..255 } &&
            (parts[0] == 10 || parts[0] == 192 && parts[1] == 168 || parts[0] == 172 && parts[1] in 16..31)
        if (!host.matches(Regex("(?:[0-9]{1,3}[.]){3}[0-9]{1,3}")) || !(privateHost || host == "127.0.0.1")) {
            call.reject("Only local LAN checks are allowed"); return
        }
        cachedProbes.execute {
            val ready = runCatching { Socket().use { socket ->
                socket.tcpNoDelay = true
                socket.receiveBufferSize = 1_048_576
                socket.sendBufferSize = 1_048_576
                socket.connect(InetSocketAddress(host, 8787), 1500); true
            } }.getOrDefault(false)
            var connection: java.net.HttpURLConnection? = null
            val healthy = try {
                val request = java.net.URL("http://$host:8787/healthz").openConnection() as java.net.HttpURLConnection
                connection = request
                request.connectTimeout = 1500; request.readTimeout = 1500; request.instanceFollowRedirects = false
                request.responseCode == 200 && request.inputStream.bufferedReader().use { reader ->
                    val bytes = CharArray(1025); val count = reader.read(bytes)
                    count in 1..1024 && org.json.JSONObject(String(bytes, 0, count)).optString("status") == "ok"
                }
            } catch (_: Exception) { false } finally { connection?.disconnect() }
            call.resolve(JSObject().put("health", healthy).put("portReady", ready))
        }
    }

    @PluginMethod
    fun scan(call: PluginCall) {
        handler.post {
            active?.let(::finish)
            val scan = Scan(call)
            active = scan
            scan.timeout = Runnable { finish(scan) }
            scan.timeout?.let { handler.postDelayed(it, (call.getInt("timeoutMs") ?: 2200).coerceIn(250, 2500).toLong()) }
            try {
                val wifi = context.applicationContext.getSystemService(WifiManager::class.java)
                scan.lock = wifi?.createMulticastLock("LanShareDiscovery")?.apply { setReferenceCounted(false); acquire() }
                val listener = object : NsdManager.DiscoveryListener {
                    override fun onDiscoveryStarted(type: String) = Unit
                    override fun onDiscoveryStopped(type: String) = Unit
                    override fun onStartDiscoveryFailed(type: String, error: Int) = Unit
                    override fun onStopDiscoveryFailed(type: String, error: Int) = Unit
                    override fun onServiceLost(service: NsdServiceInfo) = Unit
                    override fun onServiceFound(service: NsdServiceInfo) {
                        handler.post {
                            if (active !== scan || scan.done || service.serviceType.trimEnd('.') != "_lantern._tcp") return@post
                            if (scan.seen.size >= 16 || !scan.seen.add(service.serviceName)) return@post
                            scan.queue.add(service)
                            resolveNext(scan)
                        }
                    }
                }
                scan.listener = listener
                nsd?.discoverServices("_lantern._tcp.", NsdManager.PROTOCOL_DNS_SD, listener)
            } catch (_: Exception) { /* The TCP scan works without NSD. */ }
            try { startSubnetProbe(scan) } catch (_: Exception) { finish(scan) }
        }
    }

    @PluginMethod
    fun cancel(call: PluginCall) {
        handler.post { active?.let(::finish); call.resolve() }
    }

    @Suppress("DEPRECATION")
    private fun resolveNext(scan: Scan) {
        if (active !== scan || scan.done || scan.resolving || scan.queue.isEmpty()) return
        val service = scan.queue.removeFirst()
        scan.resolving = true
        if (Build.VERSION.SDK_INT >= 34) {
            val callback = object : NsdManager.ServiceInfoCallback {
                override fun onServiceInfoCallbackRegistrationFailed(errorCode: Int) { handler.post { if (active === scan && !scan.done && scan.modern === this) { scan.resolving = false; scan.modern = null; resolveNext(scan) } } }
                override fun onServiceUpdated(info: NsdServiceInfo) { handler.post { if (active === scan && !scan.done && scan.modern === this) { scan.resolving = false; scan.modern?.let { runCatching { nsd?.unregisterServiceInfoCallback(it) } }; scan.modern = null; record(scan, info); resolveNext(scan) } } }
                override fun onServiceLost() { handler.post { if (active === scan && !scan.done && scan.modern === this) { scan.resolving = false; scan.modern?.let { runCatching { nsd?.unregisterServiceInfoCallback(it) } }; scan.modern = null; resolveNext(scan) } } }
                override fun onServiceInfoCallbackUnregistered() = Unit
            }
            scan.modern = callback
            try { nsd?.registerServiceInfoCallback(service, context.mainExecutor, callback) } catch (_: Exception) { scan.modern = null; scan.resolving = false; resolveNext(scan) }
            return
        }
        val resolver = object : NsdManager.ResolveListener {
            override fun onResolveFailed(info: NsdServiceInfo, error: Int) { handler.post { if (active === scan && !scan.done) { scan.resolving = false; scan.resolver = null; resolveNext(scan) } } }
            override fun onServiceResolved(info: NsdServiceInfo) { handler.post { if (active === scan && !scan.done) { scan.resolving = false; scan.resolver = null; record(scan, info); resolveNext(scan) } } }
        }
        scan.resolver = resolver
        try { nsd?.resolveService(service, resolver) } catch (_: Exception) { scan.resolving = false; scan.resolver = null; resolveNext(scan) }
    }

    @Suppress("DEPRECATION")
    private fun record(scan: Scan, service: NsdServiceInfo) {
        val address = if (Build.VERSION.SDK_INT >= 34) service.hostAddresses.firstOrNull { it is Inet4Address } else service.host
        val host = address?.hostAddress ?: return
        val path = service.attributes["path"]?.toString(Charsets.UTF_8) ?: "/ws"
        if (path != "/ws" || service.port !in 1..65535) return
        val url = "ws://$host:${service.port}/ws"
        if (url in scan.excluded) return
        val role = service.attributes["hostRole"]?.toString(Charsets.UTF_8)?.takeIf { it == "android" || it == "desktop" } ?: "desktop"
        val deviceId = service.attributes["hubId"]?.toString(Charsets.UTF_8).orEmpty()
        scan.hubs[url] = role to deviceId
        if (scan.urls.add(url)) notifyListeners("serverDiscovered", JSObject().put("url", url).put("name", service.serviceName).put("role", role).put("hubId", deviceId))
    }

    private fun activeWifiAddress(): String? = runCatching {
        val interfaces = NetworkInterface.getNetworkInterfaces() ?: return@runCatching null
        val candidates = Collections.list(interfaces)
            .filter { network ->
                val name = network.name.orEmpty()
                network.isUp && !network.isLoopback &&
                    listOf("rmnet", "ccmni", "pdp", "tun", "ppp", "lo").none { name.startsWith(it, true) } &&
                    listOf("wlan", "swlan", "ap", "softap", "wifi", "p2p").any { name.startsWith(it, true) }
            }
            .flatMap { network -> Collections.list(network.inetAddresses).filterIsInstance<Inet4Address>().mapNotNull { address ->
                address.hostAddress?.takeIf { address.isSiteLocalAddress && !address.isLoopbackAddress && !address.isLinkLocalAddress }
            } }
        candidates.firstOrNull()
    }.getOrNull()

    private fun startSubnetProbe(scan: Scan) {
        val address = activeWifiAddress() ?: return
        val octets = address.split('.').mapNotNull { it.toIntOrNull() }
        if (octets.size != 4 || octets.any { it !in 0..255 }) return
        if (!(octets[0] == 10 || octets[0] == 172 && octets[1] in 16..31 || octets[0] == 192 && octets[1] == 168)) return
        val prefix = "${octets[0]}.${octets[1]}.${octets[2]}"
        for (host in 1..254) {
            val ip = "$prefix.$host"
            val url = "ws://$ip:8787/ws"
            if (ip == address || url in scan.excluded) continue
            scan.probeTasks.add(scan.probes.submit {
                if (scan.done || scan.probeFound.get()) return@submit
                if (verifyLanShareHost(scan, ip) && scan.probeFound.compareAndSet(false, true)) {
                    handler.post {
                        if (active === scan && !scan.done) {
                            scan.urls.add(url)
                            scan.hubs[url] = "desktop" to ""
                            notifyListeners("serverDiscovered", JSObject().put("url", url).put("name", "LanShare host").put("role", "desktop"))
                        }
                    }
                }
            })
        }
    }

    private fun verifyLanShareHost(scan: Scan, ip: String): Boolean {
        if (scan.done || scan.probeFound.get()) return false
        if (probeRequest(scan, ip, "GET /healthz HTTP/1.1\r\nHost: $ip:8787\r\nConnection: close\r\n\r\n").startsWith("HTTP/1.1 200")) return true
        if (scan.done || scan.probeFound.get()) return false
        val keyBytes = ByteArray(16)
        java.security.SecureRandom().nextBytes(keyBytes)
        val key = Base64.encodeToString(keyBytes, Base64.NO_WRAP)
        val request = "GET /ws HTTP/1.1\r\nHost: $ip:8787\r\nOrigin: http://localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: $key\r\n\r\n"
        return probeRequest(scan, ip, request).startsWith("HTTP/1.1 101")
    }

    private fun probeRequest(scan: Scan, ip: String, request: String): String {
        val socket = Socket()
        scan.probeSockets.add(socket)
        return try {
            if (scan.done || scan.probeFound.get()) return ""
            socket.tcpNoDelay = true
            socket.receiveBufferSize = 1_048_576
            socket.sendBufferSize = 1_048_576
            socket.connect(InetSocketAddress(ip, 8787), 250)
            socket.soTimeout = 300
            socket.getOutputStream().write(request.toByteArray(Charsets.US_ASCII))
            socket.getOutputStream().flush()
            socket.getInputStream().bufferedReader(Charsets.US_ASCII).use { it.readLine().orEmpty() }
        } catch (_: Exception) { "" }
        finally { scan.probeSockets.remove(socket); runCatching { socket.close() } }
    }

    private fun finish(scan: Scan) {
        if (scan.done) return
        scan.done = true
        if (active === scan) active = null
        try {
            scan.timeout?.let(handler::removeCallbacks)
            scan.listener?.let { runCatching { nsd?.stopServiceDiscovery(it) } }
            if (Build.VERSION.SDK_INT >= 34) scan.modern?.let { runCatching { nsd?.unregisterServiceInfoCallback(it) } }
            scan.modern = null
            scan.resolver = null
            scan.queue.clear()
            scan.probeTasks.forEach { it.cancel(true) }
            scan.probeSockets.forEach { socket -> runCatching { socket.close() } }
            scan.probeSockets.clear()
        } finally {
            scan.probes.shutdownNow()
            scan.lock?.let { runCatching { if (it.isHeld) it.release() } }
            scan.lock = null
        }
        val urls = JSArray()
        val hubs = JSArray()
        scan.urls.sortedWith(compareBy<String> { if (scan.hubs[it]?.first == "android") 1 else 0 }.thenBy { scan.hubs[it]?.second.orEmpty() }.thenBy { it }).forEach { url ->
            urls.put(url)
            val metadata = scan.hubs[url]
            hubs.put(JSObject().put("url", url).put("role", metadata?.first ?: "desktop").put("deviceId", metadata?.second.orEmpty()))
        }
        scan.call.resolve(JSObject().put("urls", urls).put("hubs", hubs))
    }

    override fun handleOnPause() { active?.let(::finish); super.handleOnPause() }
    override fun handleOnDestroy() { cachedProbes.shutdownNow(); try { active?.let(::finish) } finally { super.handleOnDestroy() } }
}
