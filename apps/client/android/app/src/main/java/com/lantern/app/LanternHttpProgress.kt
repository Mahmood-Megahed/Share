package com.lantern.app

import android.content.Context
import android.content.Intent
import android.os.SystemClock
import java.io.Closeable
import java.util.concurrent.ConcurrentHashMap

class LanternHttpProgress(
    private val context: Context,
    private val name: String,
    private val total: Long,
    private val cancel: () -> Unit,
    private val report: (Long) -> Unit = {},
) : Closeable {
    private var lastAt = 0L
    private var lastBytes = 0L
    init { cancellations.add(cancel) }

    fun update(bytes: Long) {
        val now = SystemClock.elapsedRealtime()
        if (lastAt != 0L && now - lastAt < 500L) return
        val speed = if (lastAt == 0L) 0.0 else (bytes - lastBytes).coerceAtLeast(0).toDouble() * 1000.0 / (now - lastAt).coerceAtLeast(1)
        lastAt = now; lastBytes = bytes
        val intent = Intent(context, LanternTransferService::class.java).setAction(LanternTransferService.ACTION_PROGRESS)
            .putExtra(LanternTransferService.EXTRA_TRANSFERRED, bytes.toString())
            .putExtra(LanternTransferService.EXTRA_TOTAL, total.toString())
            .putExtra(LanternTransferService.EXTRA_SPEED, speed)
            .putExtra(LanternTransferService.EXTRA_NAME, name.take(180))
        if (LanternTransferService.isActive()) runCatching { context.startService(intent) }
        report(bytes)
    }

    override fun close() { cancellations.remove(cancel) }

    companion object {
        private val cancellations = ConcurrentHashMap.newKeySet<() -> Unit>()
        fun cancelAll() { cancellations.toList().forEach { runCatching { it() } } }
    }
}
