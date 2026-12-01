package com.isaacpos.app;

import android.app.Activity;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import com.google.android.play.core.appupdate.AppUpdateInfo;
import com.google.android.play.core.appupdate.AppUpdateManager;
import com.google.android.play.core.appupdate.AppUpdateManagerFactory;
import com.google.android.play.core.appupdate.AppUpdateOptions;
import com.google.android.play.core.install.model.AppUpdateType;
import com.google.android.play.core.install.model.UpdateAvailability;

/**
 * Puente nativo de Google Play In-App Updates (solo compilado en flavor playStore).
 */
final class PlayStoreUpdateBridge {

    private static final int PLAY_UPDATE_REQUEST_CODE = 24091;

    private PlayStoreUpdateBridge() {}

    static void checkAndStartUpdate(Activity activity, PluginCall call) {
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
            call.reject("Actividad no disponible para verificar actualizaciones en Google Play");
            return;
        }
        final boolean immediate = Boolean.TRUE.equals(call.getBoolean("immediate", false));
        try {
            AppUpdateManager manager = AppUpdateManagerFactory.create(activity.getApplicationContext());
            manager.getAppUpdateInfo().addOnSuccessListener((AppUpdateInfo info) -> {
                boolean available = info.updateAvailability() == UpdateAvailability.UPDATE_AVAILABLE;
                int updateType = immediate ? AppUpdateType.IMMEDIATE : AppUpdateType.FLEXIBLE;
                boolean typeAllowed = available && info.isUpdateTypeAllowed(updateType);
                boolean started = false;

                if (typeAllowed) {
                    try {
                        started = manager.startUpdateFlowForResult(
                            info,
                            activity,
                            AppUpdateOptions.newBuilder(updateType).build(),
                            PLAY_UPDATE_REQUEST_CODE
                        );
                    } catch (Exception ignored) {
                        started = false;
                    }
                }

                JSObject res = new JSObject();
                res.put("supported", true);
                res.put("distribution", BuildConfig.DISTRIBUTION_CHANNEL);
                res.put("updateAvailable", available);
                res.put("availableVersionCode", info.availableVersionCode());
                res.put("started", started);
                res.put("mode", immediate ? "IMMEDIATE" : "FLEXIBLE");
                call.resolve(res);
            }).addOnFailureListener((Exception err) -> {
                JSObject res = new JSObject();
                res.put("supported", true);
                res.put("distribution", BuildConfig.DISTRIBUTION_CHANNEL);
                res.put("updateAvailable", false);
                res.put("started", false);
                res.put("error", err != null ? err.getMessage() : "Google Play no disponible");
                call.resolve(res);
            });
        } catch (Exception e) {
            JSObject res = new JSObject();
            res.put("supported", true);
            res.put("distribution", BuildConfig.DISTRIBUTION_CHANNEL);
            res.put("updateAvailable", false);
            res.put("started", false);
            res.put("error", e.getMessage());
            call.resolve(res);
        }
    }
}
