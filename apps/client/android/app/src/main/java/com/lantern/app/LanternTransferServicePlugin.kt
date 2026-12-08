package com.lantern.app

import android.Manifest
import android.content.Intent
import android.os.Build
import androidx.core.content.ContextCompat
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission

@CapacitorPlugin(
    name = "LanternTransferService",
    permissions = [Permission(alias = "notifications", strings = [Manifest.permission.POST_NOTIFICATIONS])],
)
class LanternTransferServicePlugin : Plugin() {
    private val cancelListener: () -> Unit = {
        activity.runOnUiThread { notifyListeners("cancel", JSObject()) }
    }

    override fun load() {
        LanternTransferService.cancelAction = cancelListener
    }

    override fun handleOnDestroy() {
        LanternNativeUiPlugin.clearTransferActive()
        if (LanternTransferService.cancelAction === cancelListener) LanternTransferService.cancelAction = null
        super.handleOnDestroy()
    }

    @PluginMethod
    fun requestNotificationPermission(call: PluginCall) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "notificationPermissionResult")
        } else call.resolve()
    }

    @PluginMethod
    fun start(call: PluginCall) {
        try {
            val intent = Intent(context, LanternTransferService::class.java).setAction(LanternTransferService.ACTION_START)
            ContextCompat.startForegroundService(context, intent)
            LanternNativeUiPlugin.setTransferActive(activity, true)
            call.resolve()
        } catch (error: Exception) { call.reject("Could not start transfer service", error) }
    }

    @PluginMethod
    fun progress(call: PluginCall) {
        val transferred = call.getString("transferred") ?: "0"
        val total = call.getString("total") ?: "0"
        val speed = call.getDouble("speedBytesPerSec") ?: 0.0
        val intent = Intent(context, LanternTransferService::class.java).setAction(LanternTransferService.ACTION_PROGRESS)
            .putExtra(LanternTransferService.EXTRA_TRANSFERRED, transferred)
            .putExtra(LanternTransferService.EXTRA_TOTAL, total)
            .putExtra(LanternTransferService.EXTRA_SPEED, speed)
            .putExtra(LanternTransferService.EXTRA_NAME, call.getString("name")?.take(180))
        runCatching { context.startService(intent) }
        call.resolve()
    }

    @PluginMethod
    fun complete(call: PluginCall) {
        val count = call.getInt("fileCount") ?: 0
        val name = call.getString("name")?.take(180) ?: ""
        val intent = Intent(context, LanternTransferService::class.java).setAction(LanternTransferService.ACTION_COMPLETE)
            .putExtra("fileCount", count).putExtra("name", name)
        runCatching { context.startService(intent) }
        call.resolve()
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        try {
            if (LanternTransferService.isActive()) context.startService(Intent(context, LanternTransferService::class.java).setAction(LanternTransferService.ACTION_STOP))
            call.resolve()
        } catch (error: Exception) { call.reject("Could not stop transfer service", error) }
        finally { LanternNativeUiPlugin.clearTransferActive() }
    }

    @com.getcapacitor.annotation.PermissionCallback
    private fun notificationPermissionResult(call: PluginCall) {
        call.resolve(JSObject().put("granted", getPermissionState("notifications") == PermissionState.GRANTED))
    }
}
