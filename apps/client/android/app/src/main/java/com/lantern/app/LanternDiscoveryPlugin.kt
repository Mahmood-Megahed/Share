package com.lantern.app

import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.net.Inet4Address
import java.util.ArrayDeque

@CapacitorPlugin(name = "LanternDiscovery")
class LanternDiscoveryPlugin : Plugin() {
    private val handler = Handler(Looper.getMainLooper())
    private var active: Scan? = null
    private val nsd get() = context.getSystemService(NsdManager::class.java)

    private class Scan(val call: PluginCall) {
        val excluded = call.getArray("excludeUrls")?.let { array -> (0 until array.length()).map { array.optString(it) }.toSet() } ?: emptySet()
        val urls = linkedSetOf<String>()
        val queue = ArrayDeque<NsdServiceInfo>()
        val seen = mutableSetOf<String>()
        var listener: NsdManager.DiscoveryListener? = null
        var resolver: NsdManager.ResolveListener? = null
        var modern: NsdManager.ServiceInfoCallback? = null
        var timeout: Runnable? = null
        var lock: WifiManager.MulticastLock? = null
        var done = false
        var resolving = false
    }

    @PluginMethod
    fun scan(call: PluginCall) {
        handler.post {
            active?.let(::finish)
            val scan = Scan(call)
            active = scan
            scan.timeout = Runnable { finish(scan) }
            scan.timeout?.let { handler.postDelayed(it, (call.getInt("timeoutMs") ?: 1800).coerceIn(250, 1800).toLong()) }
            try {
                val wifi = context.applicationContext.getSystemService(WifiManager::class.java)
                scan.lock = wifi?.createMulticastLock("LanternDiscovery")?.apply { setReferenceCounted(false); acquire() }
                val listener = object : NsdManager.DiscoveryListener {
                    override fun onDiscoveryStarted(type: String) = Unit
                    override fun onDiscoveryStopped(type: String) = Unit
                    override fun onStartDiscoveryFailed(type: String, error: Int) { handler.post { finish(scan) } }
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
            } catch (_: Exception) { finish(scan) }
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
        val url = "ws://" + host + ":" + service.port + "/ws"
        if (url in scan.excluded) return
        if (scan.urls.add(url)) notifyListeners("serverDiscovered", JSObject().put("url", url).put("name", service.serviceName))
        finish(scan)
    }

    private fun finish(scan: Scan) {
        if (scan.done) return
        scan.done = true
        if (active === scan) active = null
        scan.timeout?.let(handler::removeCallbacks)
        scan.listener?.let { runCatching { nsd?.stopServiceDiscovery(it) } }
        if (Build.VERSION.SDK_INT >= 34) scan.modern?.let { runCatching { nsd?.unregisterServiceInfoCallback(it) } }
        scan.modern = null
        scan.resolver = null
        scan.queue.clear()
        scan.lock?.let { runCatching { if (it.isHeld) it.release() } }
        scan.lock = null
        val urls = JSArray()
        scan.urls.forEach(urls::put)
        scan.call.resolve(JSObject().put("urls", urls))
    }

    override fun handleOnPause() { handler.post { active?.let(::finish) }; super.handleOnPause() }
    override fun handleOnDestroy() { handler.post { active?.let(::finish) }; super.handleOnDestroy() }
}
