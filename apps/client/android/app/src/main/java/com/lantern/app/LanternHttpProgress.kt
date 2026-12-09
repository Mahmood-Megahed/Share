package com.lantern.app

import android.content.Context
import android.content.Intent
import android.os.SystemClock
import java.io.Closeable
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.exp

class LanternHttpProgress(
    private val context: Context,
    private val name: String,
    private val total: Long,
    private val cancel: () -> Unit,
    private val operationId: String = java.util.UUID.randomUUID().toString(),
    private val batchId: String = operationId,
    batchTotal: Long = total,
    batchFiles: Int = 1,
    private val report: (Long) -> Unit = {},
) : Closeable {
    private class Batch(val total: Long, val files: Int) {
        val bytes = mutableMapOf<String, Long>()
        val completed = mutableSetOf<String>()
        var lastAt = 0L
        var lastBytes = 0L
        var speed = 0.0
    }
    private val batch = batches.computeIfAbsent(batchId) { Batch(batchTotal, batchFiles) }
    private var lastReportAt = 0L
    private var completed = false
    init { cancellations.add(cancel) }

    @Synchronized fun update(bytes: Long) = update(bytes, false)

    @Synchronized fun complete() {
        if (completed) return
        completed = true
        update(total, true)
    }

    private fun update(bytes: Long, final: Boolean) {
        val now = SystemClock.elapsedRealtime()
        if (final || lastReportAt == 0L || now - lastReportAt >= 250L) {
            lastReportAt = now
            report(bytes)
        }
        val intent = synchronized(batch) {
            batch.bytes[operationId] = maxOf(batch.bytes[operationId] ?: 0L, bytes.coerceIn(0L, total))
            if (final) batch.completed.add(operationId)
            val finished = batch.completed.size == batch.files
            if (!finished && batch.lastAt != 0L && now - batch.lastAt < 500L) return
            val transferred = batch.bytes.values.sum().coerceAtMost(batch.total)
            val elapsed = (now - batch.lastAt).coerceAtLeast(1)
            val sample = (transferred - batch.lastBytes).coerceAtLeast(0).toDouble() * 1000.0 / elapsed
            if (batch.lastAt != 0L) batch.speed = if (batch.speed == 0.0) sample else batch.speed + (1 - exp(-elapsed.toDouble() / 3000.0)) * (sample - batch.speed)
            batch.lastAt = now; batch.lastBytes = transferred
            Intent(context, LanternTransferService::class.java).setAction(LanternTransferService.ACTION_PROGRESS)
                .putExtra(LanternTransferService.EXTRA_TRANSFERRED, transferred.toString())
                .putExtra(LanternTransferService.EXTRA_TOTAL, batch.total.toString())
                .putExtra(LanternTransferService.EXTRA_SPEED, batch.speed)
                .putExtra(LanternTransferService.EXTRA_NAME, name.take(180))
        }
        if (LanternTransferService.isActive()) runCatching { context.startService(intent) }
    }

    override fun close() {
        cancellations.remove(cancel)
        synchronized(batch) {
            if (!completed || batch.completed.size == batch.files) batches.remove(batchId, batch)
        }
    }

    companion object {
        private val batches = ConcurrentHashMap<String, Batch>()
        private val cancellations = ConcurrentHashMap.newKeySet<() -> Unit>()
        fun cancelAll() { cancellations.toList().forEach { runCatching { it() } } }
    }
}
