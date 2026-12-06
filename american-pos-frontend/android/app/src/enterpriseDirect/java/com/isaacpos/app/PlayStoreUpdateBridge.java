package com.isaacpos.app;

import android.app.Activity;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;

/**
 * Stub de PlayStoreUpdateBridge para distribución directa enterpriseDirect (sin dependencia Google Play Core).
 */
final class PlayStoreUpdateBridge {

    private PlayStoreUpdateBridge() {}

    static void checkAndStartUpdate(Activity activity, PluginCall call) {
        JSObject res = new JSObject();
        res.put("supported", false);
        res.put("distribution", BuildConfig.DISTRIBUTION_CHANNEL);
        res.put("updateAvailable", false);
        res.put("started", false);
        call.resolve(res);
    }

    static void resumePendingUpdate(Activity activity) {
        // Sin operación en flavor enterpriseDirect
    }
}
