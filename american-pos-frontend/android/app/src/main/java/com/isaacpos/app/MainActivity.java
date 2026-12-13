package com.isaacpos.app;

import android.content.Intent;
import android.graphics.Rect;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.InputDevice;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewParent;
import android.view.ViewTreeObserver;
import android.view.WindowManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.widget.Toast;
import androidx.activity.OnBackPressedCallback;
import androidx.core.graphics.Insets;
import androidx.core.splashscreen.SplashScreen;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import java.util.Locale;

public class MainActivity extends BridgeActivity {
    private long lastBackPressTime = 0;
    private Toast exitToast = null;
    private ViewTreeObserver.OnGlobalLayoutListener keyboardLayoutListener = null;
    private int lastReportedKeyboardCssPx = -1;
    private boolean lastReportedKeyboardVisible = false;
    private final StringBuilder hidBuffer = new StringBuilder();
    private long hidLastKeyTimeMs = 0L;
    private long hidBurstStartMs = 0L;
    private static final long HID_MAX_INTER_KEY_MS = 95L;
    private static final long HID_MAX_AVG_CHAR_MS = 45L;
    private static final long HID_MAX_BURST_TOTAL_MS = 1800L;
    private static final int HID_MIN_BARCODE_LEN = 4;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        SplashScreen.installSplashScreen(this);
        NativeCrashTelemetryManager.installUncaughtHandlerOnce(this);
        registerPlugin(PosNativeHardwarePlugin.class);
        super.onCreate(savedInstanceState);

        // Mantener pantalla encendida durante la operación del terminal POS
        try {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        } catch (Exception ignored) {}

        applyImeAndSystemBarInsets();
        registerUniversalKeyboardObserver();
        configurePosWebView();
        registerPredictiveBackHandler();
    }

    @Override
    public void onResume() {
        super.onResume();
        try {
            PlayStoreUpdateBridge.resumePendingUpdate(this);
        } catch (Exception ignored) {}
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (event != null && event.getAction() == KeyEvent.ACTION_DOWN) {
            int deviceId = event.getDeviceId();
            boolean isExternalHardware = deviceId > 0
                && deviceId != KeyCharacterMap.VIRTUAL_KEYBOARD
                && (event.getSource() & InputDevice.SOURCE_KEYBOARD) == InputDevice.SOURCE_KEYBOARD;

            if (isExternalHardware) {
                long now = System.currentTimeMillis();
                int keyCode = event.getKeyCode();

                if (keyCode == KeyEvent.KEYCODE_ENTER || keyCode == KeyEvent.KEYCODE_NUMPAD_ENTER || keyCode == KeyEvent.KEYCODE_TAB) {
                    long burstSpan = now - hidBurstStartMs;
                    long timeSinceLastChar = hidLastKeyTimeMs > 0L ? (now - hidLastKeyTimeMs) : Long.MAX_VALUE;
                    String candidate = NativeHardwareUtils.normalizeHidBarcode(hidBuffer.toString());
                    hidBuffer.setLength(0);
                    hidLastKeyTimeMs = 0L;
                    hidBurstStartMs = 0L;

                    // Exigir ráfaga real de escáner HID (>=4 chars, ritmo promedio <=45ms/char y fin inmediato)
                    // para jamás interceptar la tecla Enter de un teclado físico Bluetooth/USB usado en formularios.
                    if (candidate != null
                            && candidate.length() >= HID_MIN_BARCODE_LEN
                            && burstSpan <= HID_MAX_BURST_TOTAL_MS
                            && timeSinceLastChar <= HID_MAX_INTER_KEY_MS) {
                        long avgMsPerChar = burstSpan / Math.max(1, candidate.length() - 1);
                        if (avgMsPerChar <= HID_MAX_AVG_CHAR_MS) {
                            emitHidBarcodeToWebView(candidate);
                            return true;
                        }
                    }
                } else {
                    int unicode = event.getUnicodeChar();
                    if (unicode >= 32 && unicode <= 126) {
                        if (hidBuffer.length() > 0 && (now - hidLastKeyTimeMs) > HID_MAX_INTER_KEY_MS) {
                            hidBuffer.setLength(0);
                            hidBurstStartMs = now;
                        }
                        if (hidBuffer.length() == 0) {
                            hidBurstStartMs = now;
                        }
                        if (hidBuffer.length() < 96) {
                            hidBuffer.append((char) unicode);
                        }
                        hidLastKeyTimeMs = now;
                    }
                }
            }
        }
        return super.dispatchKeyEvent(event);
    }

    private void emitHidBarcodeToWebView(final String barcode) {
        if (getBridge() == null || getBridge().getWebView() == null || barcode == null) {
            return;
        }
        final WebView webView = getBridge().getWebView();
        final String escaped = org.json.JSONObject.quote(barcode);
        final String js =
            "(function(){" +
            "var active=document.activeElement;" +
            "var tag=active&&active.tagName?active.tagName.toUpperCase():'';" +
            "var inInput=(tag==='INPUT'||tag==='TEXTAREA'||(active&&active.isContentEditable));" +
            "if(inInput){" +
            "  try{" +
            "    active.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true,cancelable:true}));" +
            "  }catch(_e){}" +
            "  return;" +
            "}" +
            "window.__isaacLastNativeHid={barcode:" + escaped + ",ts:Date.now()};" +
            "window.dispatchEvent(new CustomEvent('isaac-native-hid-barcode',{detail:{barcode:" + escaped + ",source:'native_hid'}}));" +
            "})();";
        webView.post(() -> {
            try {
                webView.evaluateJavascript(js, null);
            } catch (Exception ignored) {}
        });
    }

    @Override
    public void onDestroy() {
        try {
            View decorView = getWindow() != null ? getWindow().getDecorView() : null;
            if (decorView != null && keyboardLayoutListener != null) {
                decorView.getViewTreeObserver().removeOnGlobalLayoutListener(keyboardLayoutListener);
                keyboardLayoutListener = null;
            }
        } catch (Exception ignored) {}
        super.onDestroy();
    }

    private void applyImeAndSystemBarInsets() {
        // En Android 15+ (API 35+), Edge-to-Edge es obligatorio y adjustResize puede requerir padding IME;
        // respetar si SystemBars de Capacitor ya aplicó padding en DecorView para evitar doble desplazamiento.
        if (Build.VERSION.SDK_INT < 35) {
            return;
        }
        View contentView = findViewById(android.R.id.content);
        View decorView = getWindow() != null ? getWindow().getDecorView() : null;
        if (contentView == null) {
            return;
        }
        ViewCompat.setOnApplyWindowInsetsListener(contentView, (view, windowInsets) -> {
            boolean imeVisible = windowInsets.isVisible(WindowInsetsCompat.Type.ime());
            Insets sysBars = windowInsets.getInsets(WindowInsetsCompat.Type.systemBars());
            Insets imeInsets = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
            boolean decorAlreadyHandlesIme = decorView != null && decorView.getPaddingBottom() >= Math.max(0, imeInsets.bottom - sysBars.bottom) && imeInsets.bottom > 0;
            int extraImeBottom = (imeVisible && !decorAlreadyHandlesIme) ? Math.max(0, imeInsets.bottom - sysBars.bottom) : 0;
            view.setPadding(0, 0, 0, extraImeBottom);
            notifyKeyboardGeometryToWebView(windowInsets);
            return windowInsets;
        });
    }

    private void registerUniversalKeyboardObserver() {
        View decorView = getWindow() != null ? getWindow().getDecorView() : null;
        if (decorView == null) {
            return;
        }
        keyboardLayoutListener = () -> notifyKeyboardGeometryToWebView(ViewCompat.getRootWindowInsets(decorView));
        decorView.getViewTreeObserver().addOnGlobalLayoutListener(keyboardLayoutListener);
    }

    private void notifyKeyboardGeometryToWebView(WindowInsetsCompat rootInsets) {
        try {
            View decorView = getWindow() != null ? getWindow().getDecorView() : null;
            if (decorView == null || getBridge() == null || getBridge().getWebView() == null) {
                return;
            }
            Rect visibleRect = new Rect();
            decorView.getWindowVisibleDisplayFrame(visibleRect);

            int navBarBottomPx = 0;
            boolean hasExplicitImeInset = false;
            boolean imeInsetVisible = false;
            int imeInsetBottomPx = 0;

            if (rootInsets != null) {
                navBarBottomPx = rootInsets.getInsets(WindowInsetsCompat.Type.navigationBars()).bottom;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    hasExplicitImeInset = true;
                    imeInsetVisible = rootInsets.isVisible(WindowInsetsCompat.Type.ime());
                    imeInsetBottomPx = rootInsets.getInsets(WindowInsetsCompat.Type.ime()).bottom;
                }
            }

            float density = getResources().getDisplayMetrics().density;
            int keyboardCssPx = NativeHardwareUtils.computeKeyboardHeightCssPx(
                decorView.getHeight(),
                visibleRect.bottom,
                navBarBottomPx,
                imeInsetBottomPx,
                hasExplicitImeInset,
                imeInsetVisible,
                density
            );
            boolean visible = keyboardCssPx > 0;

            if (visible == lastReportedKeyboardVisible && Math.abs(keyboardCssPx - lastReportedKeyboardCssPx) < 4) {
                return;
            }
            lastReportedKeyboardVisible = visible;
            lastReportedKeyboardCssPx = keyboardCssPx;

            final WebView webView = getBridge().getWebView();
            final String js =
                "(function(){" +
                "var h=" + keyboardCssPx + ";" +
                "var v=" + (visible ? "true" : "false") + ";" +
                "document.documentElement.style.setProperty('--native-keyboard-height',h+'px');" +
                "window.__ISAAC_NATIVE_KEYBOARD__={visible:v,heightPx:h,updatedAt:Date.now()};" +
                "window.dispatchEvent(new CustomEvent('isaac-native-keyboard',{detail:{visible:v,heightPx:h}}));" +
                "})();";
            webView.post(() -> {
                try {
                    webView.evaluateJavascript(js, null);
                } catch (Exception ignored) {}
            });
        } catch (Exception ignored) {}
    }

    private void configurePosWebView() {
        try {
            if (getBridge() == null || getBridge().getWebView() == null) {
                return;
            }
            WebView webView = getBridge().getWebView();

            // Desactivar overscroll innecesario para fluidez en catálogo largo
            webView.setOverScrollMode(View.OVER_SCROLL_NEVER);

            WebSettings settings = webView.getSettings();

            // Pre-rasterizado fuera de pantalla (elimina cuadros blancos durante scroll rápido)
            settings.setOffscreenPreRaster(true);

            // Almacenamiento local DOM y caché estándar
            settings.setDomStorageEnabled(true);
            settings.setCacheMode(WebSettings.LOAD_DEFAULT);

            // Reproducción de cámara/escáner sin toque adicional
            settings.setMediaPlaybackRequiresUserGesture(false);

            // Endurecimiento WebView: bloquear acceso arbitrario a file://, content:// y geolocalización web
            settings.setAllowFileAccess(false);
            settings.setAllowContentAccess(false);
            settings.setGeolocationEnabled(false);

            // En distribución Play Store exigir HTTPS estricto (MIXED_CONTENT_NEVER_ALLOW);
            // en distribución enterpriseDirect permitir servidores LAN RFC1918 locales.
            settings.setMixedContentMode(
                BuildConfig.HTTPS_ONLY
                    ? WebSettings.MIXED_CONTENT_NEVER_ALLOW
                    : WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            );

            // SafeBrowsing activo (protección contra phishing/malware en navegación externa)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                settings.setSafeBrowsingEnabled(true);
            }

            // Recuperación limpia ante OOM/crash del proceso renderer WebView en dispositivos de baja RAM
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                webView.setWebViewClient(new BridgeWebViewClient(getBridge()) {
                    @Override
                    public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                        boolean didCrash = false;
                        int rendererPriority = -1;
                        try {
                            if (detail != null) {
                                didCrash = detail.didCrash();
                                rendererPriority = detail.rendererPriorityAtExit();
                            }
                        } catch (Exception ignored) {}

                        NativeCrashTelemetryManager.recordNonFatalEventSync(
                            MainActivity.this,
                            didCrash ? "WEBVIEW_RENDER_CRASH" : "WEBVIEW_RENDER_OOM",
                            "WebView render process gone (didCrash=" + didCrash + ", priority=" + rendererPriority + ")",
                            "MainActivity.onRenderProcessGone"
                        );

                        runOnUiThread(() -> {
                            try {
                                if (view != null) {
                                    ViewParent parent = view.getParent();
                                    if (parent instanceof ViewGroup) {
                                        ((ViewGroup) parent).removeView(view);
                                    }
                                    view.destroy();
                                }
                            } catch (Exception ignored) {}

                            if (isFinishing() || isDestroyed()) {
                                return;
                            }
                            Toast.makeText(
                                MainActivity.this,
                                "Recuperando pantalla POS tras liberación de memoria...",
                                Toast.LENGTH_SHORT
                            ).show();
                            recreate();
                        });
                        return true;
                    }
                });
            }

            // Descargas permitidas solo por HTTPS público o HTTP hacia LAN privada RFC1918;
            // en flavor playStore bloquear descargas directas de .apk (cumplimiento políticas Google Play)
            webView.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) -> {
                String lowerUrl = url != null ? url.toLowerCase(Locale.ROOT) : "";
                if (!BuildConfig.ALLOW_DIRECT_APK_DOWNLOAD && (lowerUrl.endsWith(".apk") || lowerUrl.contains(".apk?"))) {
                    Toast.makeText(
                        MainActivity.this,
                        "Actualiza Isaac POS directamente desde Google Play Store.",
                        Toast.LENGTH_SHORT
                    ).show();
                    return;
                }
                if (BuildConfig.HTTPS_ONLY && !lowerUrl.startsWith("https://")) {
                    Toast.makeText(
                        MainActivity.this,
                        "Descarga bloqueada: esta versión exige HTTPS obligatorio.",
                        Toast.LENGTH_SHORT
                    ).show();
                    return;
                }
                if (!NativeHardwareUtils.isAllowedDownloadOrExternalUrl(url)) {
                    Toast.makeText(
                        MainActivity.this,
                        "Descarga bloqueada: solo se permite HTTPS o servidor POS en red local.",
                        Toast.LENGTH_SHORT
                    ).show();
                    return;
                }
                try {
                    Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(intent);
                } catch (Exception ignored) {}
            });
        } catch (Exception e) {
            e.printStackTrace();
        }
    }

    private void registerPredictiveBackHandler() {
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (getBridge() == null || getBridge().getWebView() == null) {
                    finish();
                    return;
                }

                getBridge().getWebView().evaluateJavascript(
                    "(function() { " +
                    "  if (typeof window.__handleMobileBackButton === 'function') { " +
                    "    var res = window.__handleMobileBackButton(); " +
                    "    if (res === 'handled' || res === true) return 'handled'; " +
                    "  } " +
                    "  var escEvt = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }); " +
                    "  var defaultPrevented = !document.dispatchEvent(escEvt); " +
                    "  if (defaultPrevented) return 'handled'; " +
                    "  var modal = document.querySelector('.modal-solid, [role=\"dialog\"], .ticket-preview, #barcode-modal'); " +
                    "  var closeBtn = document.querySelector('[title*=\"Cerrar\"], [aria-label*=\"Cerrar\"], [title*=\"Esc\"]'); " +
                    "  if (closeBtn && modal) { closeBtn.click(); return 'handled'; } " +
                    "  return 'unhandled'; " +
                    "})()",
                    result -> {
                        if (NativeHardwareUtils.isJsBackHandled(result)) {
                            return;
                        }
                        runOnUiThread(() -> {
                            if (isFinishing() || isDestroyed()) {
                                return;
                            }
                            long currentTime = System.currentTimeMillis();
                            if (currentTime - lastBackPressTime < 2000) {
                                if (exitToast != null) exitToast.cancel();
                                finish();
                            } else {
                                lastBackPressTime = currentTime;
                                if (exitToast != null) exitToast.cancel();
                                exitToast = Toast.makeText(
                                    MainActivity.this,
                                    "Presiona Atrás otra vez para salir",
                                    Toast.LENGTH_SHORT
                                );
                                exitToast.show();
                            }
                        });
                    }
                );
            }
        });
    }
}
