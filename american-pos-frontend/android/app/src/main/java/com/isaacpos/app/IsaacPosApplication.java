package com.isaacpos.app;

import android.app.Application;

/**
 * Punto de entrada global del proceso Android de Isaac POS.
 * Instala el manejador global de excepciones no capturadas antes de que cargue MainActivity o WebView,
 * garantizando que incluso los crashes tempranos de arranque queden persistidos para telemetría peek/ack.
 */
public class IsaacPosApplication extends Application {
    @Override
    public void onCreate() {
        super.onCreate();
        NativeCrashTelemetryManager.installUncaughtHandlerOnce(this);
    }
}
