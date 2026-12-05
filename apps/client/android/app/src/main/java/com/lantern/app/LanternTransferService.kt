package com.lantern.app

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import java.util.Locale

class LanternTransferService : Service() {
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var transferred = 0L
    private var total = 0L
    private var speedBytesPerSecond = 0.0
    private var lastNotificationAt = 0L

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_COMPLETE -> {
                val permitted = Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
                    ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
                if (permitted) {
                    val count = intent.getIntExtra("fileCount", 0)
                    val name = intent.getStringExtra("name") ?: ""
                    val notification = NotificationCompat.Builder(this, CHANNEL_ID)
                        .setSmallIcon(android.R.drawable.stat_sys_download_done)
                        .setContentTitle("Transfer complete / اكتمل النقل")
                        .setContentText("$count files / ملفات • $name")
                        .setAutoCancel(true).setTimeoutAfter(8000).build()
                    runCatching { getSystemService(NotificationManager::class.java)?.notify(NOTIFICATION_ID + 1, notification) }
                }
                releaseLocks(); stopForeground(STOP_FOREGROUND_REMOVE); stopSelf(startId)
            }
            ACTION_CANCEL -> {
                runCatching { cancelAction?.invoke() }
                releaseLocks()
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf(startId)
            }
            ACTION_STOP -> {
                releaseLocks()
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf(startId)
            }
            ACTION_PROGRESS -> {
                transferred = intent.getStringExtra(EXTRA_TRANSFERRED)?.toLongOrNull() ?: transferred
                total = intent.getStringExtra(EXTRA_TOTAL)?.toLongOrNull() ?: total
                speedBytesPerSecond = intent.getDoubleExtra(EXTRA_SPEED, speedBytesPerSecond)
                if (System.currentTimeMillis() - lastNotificationAt >= NOTIFICATION_INTERVAL_MS || transferred >= total) updateNotification()
            }
            else -> startTransfer()
        }
        return START_NOT_STICKY
    }

    private fun startTransfer() {
        val notification = buildNotification()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
        } catch (_: RuntimeException) {
            releaseLocks()
            stopSelf()
            return
        }
        acquireLocks()
        lastNotificationAt = System.currentTimeMillis()
    }

    private fun updateNotification() {
        val manager = getSystemService(NotificationManager::class.java)
        val permitted = Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        if (permitted) runCatching { manager?.notify(NOTIFICATION_ID, buildNotification()) }
        lastNotificationAt = System.currentTimeMillis()
    }

    private fun buildNotification(): Notification {
        val percent = if (total > 0) ((transferred.toDouble() * 100) / total).toInt().coerceIn(0, 100) else 0
        val content = "${formatBytes(transferred)} / ${formatBytes(total)} · $percent% · ${formatSpeed(speedBytesPerSecond)}"
        val cancelIntent = Intent(this, LanternTransferService::class.java).setAction(ACTION_CANCEL)
        val cancelPendingIntent = PendingIntent.getService(
            this, CANCEL_REQUEST_CODE, cancelIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle("LanShare transfer")
            .setContentText(content)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setProgress(100, percent, total <= 0)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Cancel", cancelPendingIntent)
            .build()
    }

    private fun acquireLocks() {
        if (wakeLock?.isHeld != true) {
            wakeLock = getSystemService(PowerManager::class.java)
                ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "$packageName:LanternTransfer")?.also { it.acquire() }
        }
        if (wifiLock?.isHeld != true) {
            val manager = applicationContext.getSystemService(WifiManager::class.java) ?: return
            @Suppress("DEPRECATION")
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) WifiManager.WIFI_MODE_FULL_LOW_LATENCY else WifiManager.WIFI_MODE_FULL_HIGH_PERF
            @Suppress("DEPRECATION")
            wifiLock = manager.createWifiLock(mode, "$packageName:LanternTransferWifi").also { it.acquire() }
        }
    }

    private fun releaseLocks() {
        LanternNativeUiPlugin.clearTransferActive()
        runCatching { if (wakeLock?.isHeld == true) wakeLock?.release() }
        runCatching { if (wifiLock?.isHeld == true) wifiLock?.release() }
        wakeLock = null
        wifiLock = null
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(CHANNEL_ID, "LanShare transfers", NotificationManager.IMPORTANCE_LOW)
                .apply { description = "Progress and cancellation for active LanShare transfers" }
            getSystemService(NotificationManager::class.java)?.createNotificationChannel(channel)
        }
    }

    private fun formatBytes(value: Long): String {
        if (value < 1000) return "$value B"
        val units = arrayOf("KB", "MB", "GB", "TB")
        var amount = value.toDouble()
        var index = -1
        do { amount /= 1000.0; index++ } while (amount >= 1000.0 && index < units.lastIndex)
        return String.format(Locale.ROOT, "%.1f %s", amount, units[index])
    }

    private fun formatSpeed(value: Double): String = String.format(Locale.ROOT, "%.2f MB/s", value / 1_000_000.0)

    override fun onTimeout(startId: Int, foregroundServiceType: Int) {
        releaseLocks()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf(startId)
    }

    override fun onDestroy() {
        releaseLocks()
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        const val ACTION_COMPLETE = "com.lantern.app.action.TRANSFER_COMPLETE"
        const val ACTION_START = "com.lantern.app.action.START_TRANSFER"
        const val ACTION_CANCEL = "com.lantern.app.action.CANCEL_TRANSFER"
        const val ACTION_PROGRESS = "com.lantern.app.action.TRANSFER_PROGRESS"
        const val ACTION_STOP = "com.lantern.app.action.STOP_TRANSFER"
        const val EXTRA_TRANSFERRED = "transferred"
        const val EXTRA_TOTAL = "total"
        const val EXTRA_SPEED = "speed"
        private const val CHANNEL_ID = "lantern_transfer"
        private const val NOTIFICATION_ID = 5081
        private const val CANCEL_REQUEST_CODE = 5082
        private const val NOTIFICATION_INTERVAL_MS = 900L
        @Volatile var cancelAction: (() -> Unit)? = null
    }
}
