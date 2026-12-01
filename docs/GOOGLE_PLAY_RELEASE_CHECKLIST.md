# Google Play Store & Enterprise Distribution Checklist — Isaac POS Mobile

## 1. Arquitectura Dual de Distribución (Product Flavors)

| Flavor | Artefacto | Transporte | Actualizaciones | Uso |
| :--- | :--- | :--- | :--- | :--- |
| **`playStore`** | `.aab` (`bundlePlayStoreRelease`) | **HTTPS estricto** (`cleartextTrafficPermitted="false"`, `androidScheme: "https"`, `MIXED_CONTENT_NEVER_ALLOW`, `httpsOnly: true`) | Google Play In-App Updates (`PlayStoreUpdateBridge`) + OTA firmada solo HTTPS; descarga directa `.apk` **bloqueada** | Publicación oficial en Google Play Console |
| **`enterpriseDirect`** | `.apk` (`assembleEnterpriseDirectRelease`, firma v2+v3) | LAN RFC1918 + Tailscale Funnel HTTPS (`ts.net` HTTPS-only) | OTA firmada RSA-SHA256 v2 (`minApkVersionCode` + `apiMajor` + canales `stable`/`canary`) + APK directo | Despliegue en tiendas con PC servidor LAN sin Play Store |

## 2. Comandos de Compilación Oficiales

```powershell
# 1. Compilar bundle móvil y generar OTA determinista firmada v2
cd american-pos-frontend
npm run build:mobile
npx cap sync android

# 2. Compilar APK Enterprise Direct + AAB Google Play Store (con archivado automático de mapping.txt)
cd android
.\gradlew.bat testEnterpriseDirectDebugUnitTest lintPlayStoreRelease lintEnterpriseDirectRelease assembleEnterpriseDirectRelease bundlePlayStoreRelease --no-daemon
```

Los artefactos resultantes se archivan en:
- `dist_installers/Isaac-POS-Mobile.apk` (flavor `enterpriseDirect`, firma v2+v3)
- `dist_installers/Isaac-POS-Mobile.aab` (flavor `playStore`, listo para Play Console)
- `dist_installers/mappings/mapping-playStore-v<versionCode>.txt` (subir a Play Console → **App Bundle Explorer → Downloads → ReTrace mapping file**)
- `dist_installers/mappings/mapping-enterpriseDirect-v<versionCode>.txt` (usar con `node scripts/deobfuscate_stacktrace.mjs --mapping <file> --trace <stack.txt>`)

## 3. Cumplimiento de Políticas Google Play Console

### Permisos y Justificación (Declaración en Play Console)
- `CAMERA`: Escaneo nativo de códigos de barras de productos y código QR de emparejamiento PC→Móvil (`CameraX` + ML Kit en dispositivo, sin subir fotos de cámara a terceros).
- `BLUETOOTH_CONNECT` / `BLUETOOTH_SCAN` (`neverForLocation`) / `ACCESS_FINE_LOCATION` (`maxSdkVersion="30"`): Detección e impresión en impresoras térmicas ESC/POS Bluetooth Classic/BLE. Nunca se recolecta ni transmite ubicación GPS.
- `RECORD_AUDIO`: Búsqueda por voz opcional de productos en catálogo (solo al pulsar el botón de micrófono).
- `USE_BIOMETRIC`: Autenticación biométrica fuerte hardware-backed (`ECDSA P-256` + `CryptoObject` en `AndroidKeyStore`/StrongBox).
- `android.hardware.usb.host` (`required="false"`): Impresoras térmicas USB-OTG y lectores HID.
- `android:allowBackup="false"`, `android:fullBackupContent="false"`, `data_extraction_rules.xml`: Datos financieros locales cifrados en reposo con DEK AES-256-GCM en `AndroidKeyStore` y excluidos de copias en la nube de Google.

### Formulario Data Safety (Seguridad de los Datos)
- **Recolección de datos:**
  - *App info and performance → Crash logs & Diagnostics:* sí, **opcional/técnico** para estabilidad de flota (`POST /telemetry/mobile-events`, `POST /telemetry/ota-stats`), **sin PII** (scrubbing automático de tokens, correos, teléfonos, RIF/cédula).
  - *Financial info / Transacciones POS:* almacenadas únicamente en el servidor propio del comercio (PC local / Tailscale Funnel / Supabase propio del cliente); nunca compartidas con terceros ni usadas para publicidad.
- **Cifrado en tránsito:** sí (HTTPS obligatorio en flavor `playStore`).
- **Cifrado en reposo:** sí (`AndroidKeyStore` AES-256-GCM para SQLite local y bóveda de credenciales).
- **Anuncios / Tracking:** No contiene SDKs publicitarios ni Advertising ID.

### Requisitos Previos a Producción en Play Console
1. Activar **Play App Signing** y subir el Upload Keystore al registrar el primer `.aab`.
2. Subir `mapping-playStore-v<versionCode>.txt` en cada release para desofuscación automática en Android Vitals.
3. Publicar URL pública HTTPS de Política de Privacidad en el ficha de Play Store.
4. Ejecutar primero un track **Internal Testing → Closed Testing (12 testers / 14 días si cuenta personal nueva)** antes de promover a Production.
5. Verificar que `node scripts/verify_mobile_release.mjs` reporte **8/8 PASS** y `lintPlayStoreRelease` reporte **0 errores**.
