package com.lantern.app

import android.content.Context
import android.net.wifi.WifiManager
import android.os.Build
import android.os.PowerManager
import java.io.Closeable
import java.util.concurrent.TimeUnit

// One owner per active HTTP operation; never held while awaiting consent.
class LanternTransferLocks(context: Context) : Closeable {
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private val safety = java.util.Timer("LanShare-lock-timeout", true)
    private val expiresAt = android.os.SystemClock.elapsedRealtime() + TimeUnit.MINUTES.toMillis(30)
    fun expired(): Boolean = android.os.SystemClock.elapsedRealtime() >= expiresAt

    init {
        try {
            val app = context.applicationContext
            val power = app.getSystemService(PowerManager::class.java) ?: error("Power manager unavailable")
            wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "${app.packageName}:LanShareHttp")
                .also { wakeLock = it; it.setReferenceCounted(true); it.acquire(TimeUnit.MINUTES.toMillis(30)) }
            val wifi = app.getSystemService(WifiManager::class.java) ?: error("Wi-Fi manager unavailable")
            @Suppress("DEPRECATION")
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) WifiManager.WIFI_MODE_FULL_LOW_LATENCY else WifiManager.WIFI_MODE_FULL_HIGH_PERF
            @Suppress("DEPRECATION")
            val lock = wifi.createWifiLock(mode, "${app.packageName}:LanShareHttpWifi")
            wifiLock = lock
            lock.setReferenceCounted(true)
            lock.acquire()
            safety.schedule(object : java.util.TimerTask() { override fun run() { this@LanternTransferLocks.close() } }, TimeUnit.MINUTES.toMillis(30))
        } catch (error: Exception) { close(); throw error }
    }

    @Synchronized override fun close() {
        safety.cancel()
        try {
            wifiLock?.let { if (it.isHeld) it.release() }
        } finally {
            wifiLock = null
            try { wakeLock?.let { if (it.isHeld) it.release() } } finally { wakeLock = null }
        }
    }
}
