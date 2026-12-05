# Capacitor plugins and embedded services/servers are loaded through reflection.
-keep class com.lantern.app.** { *; }
-keep class com.getcapacitor.** { *; }
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod
-keep @interface com.getcapacitor.annotation.CapacitorPlugin
-keep @interface com.getcapacitor.PluginMethod
-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keepclassmembers class * {
    @com.getcapacitor.PluginMethod <methods>;
    @android.webkit.JavascriptInterface <methods>;
}

# Preserve WebSocket classes and Android JSON APIs used by the native bridge.
-keep class org.java_websocket.** { *; }
-keep class org.json.** { *; }
-dontwarn org.slf4j.**
