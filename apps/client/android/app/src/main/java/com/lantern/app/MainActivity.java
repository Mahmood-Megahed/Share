package com.lantern.app;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(LanternDiscoveryPlugin.class);
        registerPlugin(LanternLocalHostPlugin.class);
        registerPlugin(LanternStoragePlugin.class);
        registerPlugin(LanternTransferServicePlugin.class);
        registerPlugin(LanternSharePlugin.class);
        registerPlugin(LanternNativeUiPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        LanternSharePlugin.captureIntent(this, getIntent());
    }

    @Override
    protected void onNewIntent(android.content.Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        LanternSharePlugin.captureIntent(this, intent);
    }

    @Override
    public void onBackPressed() {
        LanternNativeUiPlugin.handleBack(this);
    }
}
