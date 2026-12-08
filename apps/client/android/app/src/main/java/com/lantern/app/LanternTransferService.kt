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
import android.os.Build
import android.os.SystemClock
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import java.util.Locale

class LanternTransferService : Service() {
    private var running = false
    private var filename = ""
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
                releaseTransferState(); stopForeground(STOP_FOREGROUND_REMOVE); stopSelf(startId)
            }
            ACTION_CANCEL -> {
                LanternHttpProgress.cancelAll()
                runCatching { cancelAction?.invoke() }
                releaseTransferState()
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf(startId)
            }
            ACTION_STOP -> {
                releaseTransferState()
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf(startId)
            }
            ACTION_PROGRESS -> {
                if (!running) { stopSelf(startId); return START_NOT_STICKY }
                filename = intent.getStringExtra(EXTRA_NAME)?.take(180) ?: filename
                transferred = intent.getStringExtra(EXTRA_TRANSFERRED)?.toLongOrNull() ?: transferred
                total = intent.getStringExtra(EXTRA_TOTAL)?.toLongOrNull() ?: total
                speedBytesPerSecond = intent.getDoubleExtra(EXTRA_SPEED, speedBytesPerSecond)
                if (transferred >= total || SystemClock.elapsedRealtime() - lastNotificationAt >= NOTIFICATION_INTERVAL_MS) updateNotification()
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
            releaseTransferState()
            stopSelf()
            return
        }
        running = true; foregroundActive = true
        lastNotificationAt = SystemClock.elapsedRealtime()
    }

    private fun updateNotification() {
        val manager = getSystemService(NotificationManager::class.java)
        val permitted = Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        if (permitted) runCatching { manager?.notify(NOTIFICATION_ID, buildNotification()) }
        lastNotificationAt = SystemClock.elapsedRealtime()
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
            .setContentTitle(filename.ifBlank { "LanShare transfer / نقل الملفات" })
            .setContentText(content)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setProgress(100, percent, total <= 0)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Cancel / إلغاء", cancelPendingIntent)
            .build()
    }

    private fun releaseTransferState() {
        running = false; foregroundActive = false
        LanternNativeUiPlugin.clearTransferActive()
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
        LanternHttpProgress.cancelAll()
        runCatching { cancelAction?.invoke() }
        releaseTransferState()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf(startId)
    }

    override fun onDestroy() {
        if (running) LanternHttpProgress.cancelAll()
        releaseTransferState()
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        @Volatile private var foregroundActive = false
        fun isActive(): Boolean = foregroundActive
        const val ACTION_COMPLETE = "com.lantern.app.action.TRANSFER_COMPLETE"
        const val ACTION_START = "com.lantern.app.action.START_TRANSFER"
        const val ACTION_CANCEL = "com.lantern.app.action.CANCEL_TRANSFER"
        const val ACTION_PROGRESS = "com.lantern.app.action.TRANSFER_PROGRESS"
        const val ACTION_STOP = "com.lantern.app.action.STOP_TRANSFER"
        const val EXTRA_TRANSFERRED = "transferred"
        const val EXTRA_TOTAL = "total"
        const val EXTRA_NAME = "name"
        const val EXTRA_SPEED = "speed"
        private const val CHANNEL_ID = "lantern_transfer"
        private const val NOTIFICATION_ID = 5081
        private const val CANCEL_REQUEST_CODE = 5082
        private const val NOTIFICATION_INTERVAL_MS = 500L
        @Volatile var cancelAction: (() -> Unit)? = null
    }
}
