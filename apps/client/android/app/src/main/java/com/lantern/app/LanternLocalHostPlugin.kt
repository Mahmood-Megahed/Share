package com.lantern.app

import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.net.Inet4Address
import java.net.NetworkInterface
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

@CapacitorPlugin(name = "LanternLocalHost")
class LanternLocalHostPlugin : Plugin() {
    private val worker = Executors.newSingleThreadExecutor()
    private var server: LanternLocalSignalingServer? = null
    private var registration: NsdManager.RegistrationListener? = null
    @Volatile private var destroyed = false
    @Volatile private var hubId = ""
    private val nsd get() = context.getSystemService(NsdManager::class.java)

    @PluginMethod
    fun startLocalHost(call: PluginCall) {
        worker.execute {
            if (destroyed) { call.reject("Local host has been destroyed"); return@execute }
            val requestedHubId = call.getString("deviceId").orEmpty()
            hubId = requestedHubId.takeIf { it.matches(Regex("[0-9a-fA-F-]{36}")) } ?: java.util.UUID.randomUUID().toString()
            try {
                if (server == null) {
                    val running = try { launch(8787) } catch (_: Exception) { launch(0) }
                    server = running
                    val address = lanAddress() ?: error("Connect to Wi-Fi or enable a phone hotspot first")
                    running.advertisedUrl = "ws://$address:${running.port}/ws"
                    advertise(running.port)
                }
                call.resolve(status())
            } catch (error: Exception) {
                stop()
                call.reject("Could not start offline room: ${error.message}")
            }
        }
    }

    @PluginMethod
    fun stopLocalHost(call: PluginCall) {
        worker.execute { stop(); call.resolve(status()) }
    }

    @PluginMethod
    fun getLocalHostStatus(call: PluginCall) {
        worker.execute { call.resolve(status()) }
    }

    private fun launch(port: Int): LanternLocalSignalingServer {
        val candidate = LanternLocalSignalingServer(context, port, context.cacheDir)
        try {
            candidate.start()
            check(candidate.awaitReady(4, TimeUnit.SECONDS)) { "WebSocket bind timed out" }
            candidate.startupError?.let { throw it }
            check(candidate.port > 0) { "WebSocket did not bind" }
            return candidate
        } catch (error: Exception) {
            runCatching { candidate.stop(1000) }
            throw error
        }
    }

    private fun advertise(port: Int) {
        val ready = CountDownLatch(1)
        var failure: String? = null
        val listener = object : NsdManager.RegistrationListener {
            override fun onServiceRegistered(info: NsdServiceInfo) { ready.countDown() }
            override fun onRegistrationFailed(info: NsdServiceInfo, errorCode: Int) {
                failure = "NSD registration failed ($errorCode)"
                ready.countDown()
            }
            override fun onServiceUnregistered(info: NsdServiceInfo) = Unit
            override fun onUnregistrationFailed(info: NsdServiceInfo, errorCode: Int) = Unit
        }
        registration = listener
        val service = NsdServiceInfo().apply {
            serviceName = "LanShare Android"
            serviceType = "_lantern._tcp."
            setPort(port)
            setAttribute("path", "/ws")
            setAttribute("hostRole", "android")
            setAttribute("hubId", hubId)
            setAttribute("protocolVersion", "1")
        }
        val manager = nsd ?: error("NSD is unavailable")
        manager.registerService(service, NsdManager.PROTOCOL_DNS_SD, listener)
        check(ready.await(5, TimeUnit.SECONDS)) { "NSD registration timed out" }
        failure?.let { error(it) }
        check(!destroyed) { "Local host has been destroyed" }
    }

    private fun lanAddress(): String? = runCatching {
        val interfaces = NetworkInterface.getNetworkInterfaces() ?: return@runCatching null
        Collections.list(interfaces)
            .filter { network ->
                val name = network.name.orEmpty()
                network.isUp && !network.isLoopback &&
                    listOf("rmnet", "ccmni", "pdp", "tun", "ppp", "lo").none { name.startsWith(it, true) } &&
                    listOf("wlan", "swlan", "ap", "softap", "wifi", "p2p").any { name.startsWith(it, true) }
            }
            .flatMap { Collections.list(it.inetAddresses) }
            .filterIsInstance<Inet4Address>()
            .firstOrNull { !it.isLoopbackAddress && !it.isLinkLocalAddress && it.isSiteLocalAddress }
            ?.hostAddress
    }.getOrNull()

    private fun status(): JSObject {
        val result = JSObject().put("running", server != null)
        result.put("addresses", JSArray(listOfNotNull(lanAddress())))
        server?.let {
            result.put("url", "ws://127.0.0.1:${it.port}/ws")
            result.put("port", it.port)
            lanAddress()?.let { address ->
                val url = "ws://$address:${it.port}/ws"
                it.advertisedUrl = url
                result.put("lanUrl", url)
            }
        }
        return result
    }

    private fun stop() {
        registration?.let { listener -> nsd?.let { manager -> runCatching { manager.unregisterService(listener) } } }
        registration = null
        server?.let { runCatching { it.stop(1000) } }
        server = null
    }

    override fun handleOnDestroy() {
        destroyed = true
        worker.execute { stop(); worker.shutdown() }
        super.handleOnDestroy()
    }
}
