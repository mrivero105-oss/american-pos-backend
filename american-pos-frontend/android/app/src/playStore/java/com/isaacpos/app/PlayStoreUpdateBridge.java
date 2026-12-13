package com.isaacpos.app;

import android.app.Activity;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;
import com.google.android.play.core.appupdate.AppUpdateInfo;
import com.google.android.play.core.appupdate.AppUpdateManager;
import com.google.android.play.core.appupdate.AppUpdateManagerFactory;
import com.google.android.play.core.appupdate.AppUpdateOptions;
import com.google.android.play.core.install.InstallStateUpdatedListener;
import com.google.android.play.core.install.model.AppUpdateType;
import com.google.android.play.core.install.model.InstallStatus;
import com.google.android.play.core.install.model.UpdateAvailability;

/**
 * Puente nativo de Google Play In-App Updates (solo compilado en flavor playStore).
 * Soporta ciclo completo FLEXIBLE (InstallStateUpdatedListener -> completeUpdate)
 * e IMMEDIATE (reanudación automática en onResume).
 */
final class PlayStoreUpdateBridge {

    private static final int PLAY_UPDATE_REQUEST_CODE = 24091;
    private static volatile AppUpdateManager activeManager;
    private static volatile InstallStateUpdatedListener activeListener;

    private PlayStoreUpdateBridge() {}

    static void checkAndStartUpdate(Activity activity, PluginCall call) {
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
            call.reject("Actividad no disponible para verificar actualizaciones en Google Play");
            return;
        }
        final boolean immediate = Boolean.TRUE.equals(call.getBoolean("immediate", false));
        try {
            AppUpdateManager manager = AppUpdateManagerFactory.create(activity.getApplicationContext());
            activeManager = manager;
            manager.getAppUpdateInfo().addOnSuccessListener((AppUpdateInfo info) -> {
                if (info.installStatus() == InstallStatus.DOWNLOADED) {
                    try { manager.completeUpdate(); } catch (Exception ignored) {}
                }
                boolean available = info.updateAvailability() == UpdateAvailability.UPDATE_AVAILABLE;
                int updateType = immediate ? AppUpdateType.IMMEDIATE : AppUpdateType.FLEXIBLE;
                boolean typeAllowed = available && info.isUpdateTypeAllowed(updateType);
                boolean started = false;

                if (typeAllowed) {
                    if (!immediate) {
                        registerFlexibleListener(manager);
                    }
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

    private static volatile boolean pendingDownloadedUpdate = false;

    private static synchronized void registerFlexibleListener(AppUpdateManager manager) {
        if (activeListener != null) {
            try { manager.unregisterListener(activeListener); } catch (Exception ignored) {}
        }
        activeListener = state -> {
            if (state != null && state.installStatus() == InstallStatus.DOWNLOADED) {
                // Jamás invocar completeUpdate() en caliente durante un cobro activo;
                // marcar pendiente para aplicarlo limpiamente al reanudar / reiniciar la app.
                pendingDownloadedUpdate = true;
                try {
                    manager.unregisterListener(activeListener);
                } catch (Exception ignored) {}
                activeListener = null;
            }
        };
        try {
            manager.registerListener(activeListener);
        } catch (Exception ignored) {}
    }

    static void resumePendingUpdate(Activity activity) {
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) return;
        try {
            AppUpdateManager manager = activeManager != null
                ? activeManager
                : AppUpdateManagerFactory.create(activity.getApplicationContext());
            manager.getAppUpdateInfo().addOnSuccessListener((AppUpdateInfo info) -> {
                if (info.installStatus() == InstallStatus.DOWNLOADED && pendingDownloadedUpdate) {
                    pendingDownloadedUpdate = false;
                    try { manager.completeUpdate(); } catch (Exception ignored) {}
                    return;
                }
                if (info.updateAvailability() == UpdateAvailability.DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS) {
                    try {
                        manager.startUpdateFlowForResult(
                            info,
                            activity,
                            AppUpdateOptions.newBuilder(AppUpdateType.IMMEDIATE).build(),
                            PLAY_UPDATE_REQUEST_CODE
                        );
                    } catch (Exception ignored) {}
                }
            });
        } catch (Exception ignored) {}
    }
}
