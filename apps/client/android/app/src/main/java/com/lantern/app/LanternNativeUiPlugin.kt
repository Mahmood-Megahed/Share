package com.lantern.app

import android.app.Activity
import android.os.Build
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.WindowManager
import androidx.appcompat.app.AlertDialog
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name = "LanternNativeUi")
class LanternNativeUiPlugin : Plugin() {
    override fun load() {
        instance = this
    }

    override fun handleOnDestroy() {
        if (instance === this) instance = null
        backHandlerEnabled = false
        activity.runOnUiThread { activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) }
        super.handleOnDestroy()
    }

    @PluginMethod
    fun setBackHandlerEnabled(call: PluginCall) {
        backHandlerEnabled = call.getBoolean("enabled") ?: false
        call.resolve()
    }

    @PluginMethod
    fun haptic(call: PluginCall) {
        activity.runOnUiThread {
            val feedback = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) HapticFeedbackConstants.CONFIRM else HapticFeedbackConstants.VIRTUAL_KEY
            activity.window.decorView.performHapticFeedback(feedback)
        }
        call.resolve()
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
                        .setMessage("Keep Lantern open until the transfer finishes, or continue in the background.")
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
        fun setTransferActive(activity: Activity, active: Boolean) {
            transferActive = active
            activity.runOnUiThread {
                if (active) activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                else activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            }
        }
    }
}
