package com.lantern.app

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.Build
import android.view.HapticFeedbackConstants
import android.view.WindowManager
import androidx.appcompat.app.AlertDialog
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name = "LanternNativeUi")
class LanternNativeUiPlugin : Plugin() {
    private val networkHandler = Handler(Looper.getMainLooper())
    @Volatile private var networkDestroyed = false
    private var networkRegistered = false
    private val refreshNetwork = Runnable { if (!networkDestroyed) notifyListeners("networkChanged", JSObject()) }
    private fun networkChanged() {
        if (networkDestroyed) return
        networkHandler.removeCallbacks(refreshNetwork)
        networkHandler.postDelayed(refreshNetwork, 750)
    }
    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = networkChanged()
        override fun onLost(network: Network) = networkChanged()
        override fun onLinkPropertiesChanged(network: Network, properties: LinkProperties) = networkChanged()
    }
    private val hotspotReceiver = object : android.content.BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) = networkChanged()
    }
    private var hotspotRegistered = false

    override fun load() {
        instance = this
        try {
            val manager = context.getSystemService(ConnectivityManager::class.java)
            // Include Wi-Fi without Internet; LAN transfers and hotspots work offline.
            val request = NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI).build()
            manager?.registerNetworkCallback(request, networkCallback)
            networkRegistered = manager != null
        } catch (_: Exception) { /* Resume and manual rescan remain available. */ }
        try {
            val filter = android.content.IntentFilter("android.net.wifi.WIFI_AP_STATE_CHANGED")
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) context.registerReceiver(hotspotReceiver, filter, Context.RECEIVER_EXPORTED)
            else context.registerReceiver(hotspotReceiver, filter)
            hotspotRegistered = true
        } catch (_: Exception) { /* Some OEMs do not expose hotspot broadcasts. */ }
    }

    override fun handleOnResume() {
        super.handleOnResume()
        notifyListeners("resume", JSObject())
    }

    override fun handleOnDestroy() {
        networkDestroyed = true
        networkHandler.removeCallbacks(refreshNetwork)
        if (networkRegistered) runCatching { context.getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(networkCallback) }
        networkRegistered = false
        if (hotspotRegistered) runCatching { context.unregisterReceiver(hotspotReceiver) }
        hotspotRegistered = false
        if (instance === this) instance = null
        backHandlerEnabled = false
        transferActive = false
        activity.runOnUiThread { activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) }
        super.handleOnDestroy()
    }

    @PluginMethod
    fun copyText(call: PluginCall) {
        val text = call.getString("text") ?: return call.reject("Missing text")
        if (text.isEmpty() || text.toByteArray(Charsets.UTF_8).size > 65536) return call.reject("Invalid text")
        activity.runOnUiThread {
            try {
                val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                clipboard.setPrimaryClip(ClipData.newPlainText("LanShare", text))
                call.resolve()
            } catch (error: Exception) { call.reject("Could not copy text", error) }
        }
    }

    @PluginMethod
    fun openLink(call: PluginCall) {
        val value = call.getString("url") ?: return call.reject("Missing URL")
        val url = runCatching { java.net.URI(value) }.getOrNull()
        if (url == null || url.scheme !in setOf("http", "https") || url.host.isNullOrBlank() || url.rawUserInfo != null ||
            value.any { Character.isISOControl(it) || Character.isWhitespace(it) || Character.getType(it) == Character.FORMAT.toInt() }) return call.reject("Only HTTP(S) links are allowed")
        activity.runOnUiThread {
            try { activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(value)).addCategory(Intent.CATEGORY_BROWSABLE)); call.resolve() }
            catch (error: Exception) { call.reject("Could not open link", error) }
        }
    }

    @PluginMethod
    fun getDeviceName(call: PluginCall) {
        val words = listOfNotNull(Build.MANUFACTURER, Build.MODEL).joinToString(" ")
            .filterNot { Character.isISOControl(it) || Character.getType(it) == Character.FORMAT.toInt() }
            .trim().split(Regex("\\s+"))
        val seen = mutableSetOf<String>()
        val name = words.filter { it.isNotBlank() && seen.add(it.lowercase(java.util.Locale.ROOT)) }
            .joinToString(" ").take(48).trim().ifBlank { "Android device" }
        call.resolve(JSObject().put("name", name))
    }

    @PluginMethod
    fun setBackHandlerEnabled(call: PluginCall) {
        backHandlerEnabled = call.getBoolean("enabled") ?: false
        call.resolve()
    }

    @PluginMethod
    fun haptic(call: PluginCall) {
        activity.runOnUiThread {
            val kind = call.getString("kind") ?: "tap"
            val feedback = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                when (kind) {
                    "offer" -> HapticFeedbackConstants.GESTURE_START
                    "complete" -> HapticFeedbackConstants.CONFIRM
                    "error" -> HapticFeedbackConstants.REJECT
                    else -> HapticFeedbackConstants.CLOCK_TICK
                }
            } else {
                when (kind) {
                    "offer" -> HapticFeedbackConstants.LONG_PRESS
                    "complete" -> HapticFeedbackConstants.CONTEXT_CLICK
                    "error" -> HapticFeedbackConstants.KEYBOARD_TAP
                    else -> HapticFeedbackConstants.CLOCK_TICK
                }
            }
            activity.window.decorView.performHapticFeedback(feedback)
        }
        call.resolve()
    }

    private fun clearKeepScreenOn() {
        activity.runOnUiThread { activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) }
    }

    companion object {
        @Volatile private var instance: LanternNativeUiPlugin? = null
        @Volatile private var backHandlerEnabled = false
        @Volatile private var transferActive = false
        private var transferPromptVisible = false

        @JvmStatic
        fun handleBack(activity: Activity): Boolean {
            if (backHandlerEnabled) {
                instance?.notifyListeners("backButton", JSObject())
            } else if (transferActive) {
                if (!transferPromptVisible) {
                    transferPromptVisible = true
                    AlertDialog.Builder(activity)
                        .setTitle("Transfer in progress")
                        .setMessage("Keep LanShare open until the transfer finishes, or continue in the background.")
                        .setNegativeButton("Stay") { dialog, _ -> dialog.dismiss() }
                        .setPositiveButton("Continue in background") { dialog, _ -> dialog.dismiss(); activity.moveTaskToBack(true) }
                        .setOnDismissListener { transferPromptVisible = false }
                        .show()
                }
            } else {
                activity.moveTaskToBack(true)
            }
            return true
        }

        @JvmStatic
        fun clearTransferActive() {
            transferActive = false
            instance?.let { plugin -> runCatching { plugin.clearKeepScreenOn() } }
        }

        @JvmStatic
        fun setTransferActive(activity: Activity, active: Boolean) {
            transferActive = active
            activity.runOnUiThread {
                if (active) activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                else activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            }
        }
    }
}
