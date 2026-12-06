const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const AdmZip = require('adm-zip');

function compareDotSemver(a, b) {
  const pa = String(a || '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

const pkgPath = path.resolve(__dirname, 'package.json');
let baseVersion = '24.4.0';
try {
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (pkg.version) {
    baseVersion = pkg.version.replace(/^(\d+)\.0*(\d+)/, '$1.$2');
  }
} catch (_) {}
try {
  const gradlePath = path.resolve(__dirname, 'android/app/build.gradle');
  if (fs.existsSync(gradlePath)) {
    const gradleSrc = fs.readFileSync(gradlePath, 'utf8');
    const m = gradleSrc.match(/\bversionName\s+["']([^"']+)["']/);
    if (m && compareDotSemver(m[1].trim(), baseVersion) > 0) {
      baseVersion = m[1].trim();
    }
  }
} catch (_) {}

const srcDir = path.resolve(__dirname, 'dist-mobile');
if (!fs.existsSync(srcDir)) {
  console.error('[MOBILE OTA SYNC] Error: No existe el directorio dist-mobile. Ejecute vite build --config vite.mobile.config.js primero.');
  process.exit(1);
}

// Reutilizar exactamente la misma versión incrustada en el bundle Vite (evita que el APK recién instalado descargue su propio OTA)
const buildTimestamp = Math.floor(Date.now() / 1000);
let fullVersion = `${baseVersion}.${buildTimestamp}`;
const buildMarkerPath = path.join(srcDir, '.build-version');
try {
  if (fs.existsSync(buildMarkerPath)) {
    const marker = JSON.parse(fs.readFileSync(buildMarkerPath, 'utf8'));
    if (marker && typeof marker.version === 'string' && marker.version.trim()) {
      fullVersion = marker.version.trim();
    }
  }
} catch (_) {}
const buildTimeIso = new Date().toISOString();

// 1. Actualizar versión de caché en dist-mobile/sw.js
try {
  const swPath = path.join(srcDir, 'sw.js');
  if (fs.existsSync(swPath)) {
    let swContent = fs.readFileSync(swPath, 'utf8');
    swContent = swContent.replace(/const CACHE_NAME = '[^']+';/, `const CACHE_NAME = 'isaac-pos-mobile-${fullVersion}';`);
    fs.writeFileSync(swPath, swContent, 'utf8');
  }
} catch (swErr) {
  console.warn('[MOBILE OTA SYNC] Aviso actualizando sw.js:', swErr.message);
}

// 2. Comprimir dist-mobile/ para paquete OTA (.zip) de forma 100% determinista
// (orden lexicográfico estable + timestamp fijo, excluyendo .apk, version.json y .build-version)
console.log('[MOBILE OTA SYNC] Empaquetando dist-mobile en dist.zip determinista para actualizaciones OTA...');
const DETERMINISTIC_ZIP_DATE = new Date('2026-01-01T00:00:00.000Z');
function collectDeterministicFiles(rootDir, currentDir = rootDir, acc = []) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const absPath = path.join(currentDir, entry.name);
    const relPosix = path.relative(rootDir, absPath).split(path.sep).join('/');
    if (entry.isDirectory()) {
      collectDeterministicFiles(rootDir, absPath, acc);
    } else if (entry.isFile()) {
      const lower = relPosix.toLowerCase();
      const base = path.basename(lower);
      if (
        !lower.endsWith('.apk') &&
        !lower.endsWith('.map') &&
        base !== 'sw.js' &&
        base !== 'version.json' &&
        base !== 'version-canary.json' &&
        base !== '.build-version'
      ) {
        acc.push({ absPath, relPosix });
      }
    }
  }
  return acc;
}
const zip = new AdmZip();
const deterministicFiles = collectDeterministicFiles(srcDir);
for (const fileInfo of deterministicFiles) {
  zip.addFile(fileInfo.relPosix, fs.readFileSync(fileInfo.absPath));
  const entry = zip.getEntry(fileInfo.relPosix);
  if (entry && entry.header) {
    entry.header.time = DETERMINISTIC_ZIP_DATE;
  }
}
const zipBuffer = zip.toBuffer();
const checksum = crypto.createHash('sha256').update(zipBuffer).digest('hex');

const minApkVersionCode = Number(process.env.OTA_MIN_APK_VERSION_CODE || 240408) || 240408;
const apiMajor = Number(process.env.ISAAC_API_MAJOR || 2) || 2;
const rawChannel = String(process.env.OTA_CHANNEL || 'stable').trim().toLowerCase();
const otaChannel = rawChannel === 'canary' ? 'canary' : 'stable';
const manifestFileName = otaChannel === 'canary' ? 'version-canary.json' : 'version.json';
const zipFileName = otaChannel === 'canary' ? 'dist-canary.zip' : 'dist.zip';

// 3. Firma digital RSA-SHA256 obligatoria (v1 retrocompatible + contrato v2 con minApkVersionCode/apiMajor/channel)
const defaultLocalKeyPath = path.join(os.homedir(), '.isaac-pos-secrets', 'ota_signing_private.pem');
const otaPrivKeyInline = process.env.OTA_SIGNING_PRIVATE_KEY_PEM;
const otaPrivKeyPath = process.env.OTA_SIGNING_PRIVATE_KEY_PATH || (fs.existsSync(defaultLocalKeyPath) ? defaultLocalKeyPath : null);
let otaPrivKeyPem = otaPrivKeyInline ? otaPrivKeyInline.replace(/\\n/g, '\n') : null;
if (!otaPrivKeyPem && otaPrivKeyPath && fs.existsSync(path.resolve(otaPrivKeyPath))) {
  otaPrivKeyPem = fs.readFileSync(path.resolve(otaPrivKeyPath), 'utf8');
}

let otaSignature = null;
let otaManifestSignature = null;
let otaManifestSignatureV2 = null;
if (otaPrivKeyPem) {
  otaSignature = crypto.sign('sha256', zipBuffer, otaPrivKeyPem).toString('base64');
  const manifestCanonicalV1 = `${fullVersion}|${checksum}|${buildTimeIso}`;
  otaManifestSignature = crypto.sign('sha256', Buffer.from(manifestCanonicalV1, 'utf8'), otaPrivKeyPem).toString('base64');
  const manifestCanonicalV2 = `${fullVersion}|${checksum}|${buildTimeIso}|${minApkVersionCode}|${apiMajor}|${otaChannel}`;
  otaManifestSignatureV2 = crypto.sign('sha256', Buffer.from(manifestCanonicalV2, 'utf8'), otaPrivKeyPem).toString('base64');
} else if (process.env.ALLOW_UNSIGNED_OTA_DEV !== 'true') {
  throw new Error(
    'OTA_SIGNING_PRIVATE_KEY_PEM / OTA_SIGNING_PRIVATE_KEY_PATH es obligatorio para publicar paquetes OTA firmados (o define ALLOW_UNSIGNED_OTA_DEV=true solo en desarrollo).'
  );
}

const versionPayload = {
  version: fullVersion,
  buildTime: buildTimeIso,
  bundleUrl: `/${zipFileName}`,
  checksum,
  minApkVersionCode,
  apiMajor,
  channel: otaChannel,
  otaManifestVersion: 2,
  ...(otaSignature ? { otaSignature, otaManifestSignature, otaManifestSignatureV2, otaSignatureAlg: 'RSA-SHA256' } : {}),
  apkUrl: '/Isaac-POS-Mobile.apk'
};

// Guardar manifiesto en dist-mobile (fuera del dist.zip) sin pisar version.json estable cuando se compila canary
fs.writeFileSync(path.join(srcDir, manifestFileName), JSON.stringify(versionPayload, null, 2), 'utf8');

console.log(
  `[MOBILE OTA SYNC] Paquete OTA móvil listo: v${fullVersion} [${otaChannel}] (${(zipBuffer.length / (1024 * 1024)).toFixed(2)} MB) | minAPK=${minApkVersionCode} | apiMajor=${apiMajor} | SHA-256: ${checksum.slice(0, 12)}... | Firmado RSA-SHA256 v2: ${otaManifestSignatureV2 ? 'SÍ' : 'NO'}`
);

// 4. Publicar dist.zip, version.json y APK en el servidor backend
const targetDirs = [
  path.resolve(__dirname, '../american-pos-backend/public'),
  ...(process.env.ISAAC_EXTRA_PUBLIC_DIR ? [path.resolve(process.env.ISAAC_EXTRA_PUBLIC_DIR)] : [])
];

const apkReleasePath = path.resolve(__dirname, 'android/app/build/outputs/apk/enterpriseDirect/release/app-enterpriseDirect-release.apk');

for (const targetDir of targetDirs) {
  if (!fs.existsSync(targetDir)) {
    try {
      fs.mkdirSync(targetDir, { recursive: true });
    } catch (_) {}
  }
  if (fs.existsSync(targetDir)) {
    fs.writeFileSync(path.join(targetDir, zipFileName), zipBuffer);
    fs.writeFileSync(path.join(targetDir, manifestFileName), JSON.stringify(versionPayload, null, 2), 'utf8');
    if (manifestFileName === 'version.json') {
      // Mantener copia de versión estable
    }
    if (fs.existsSync(apkReleasePath)) {
      fs.copyFileSync(apkReleasePath, path.join(targetDir, 'Isaac-POS-Mobile.apk'));
    }
    const backendIndexHtml = path.resolve(__dirname, '../american-pos-backend/public/index.html');
    if (fs.existsSync(backendIndexHtml) && !fs.existsSync(path.join(targetDir, 'index.html'))) {
      try {
        fs.copyFileSync(backendIndexHtml, path.join(targetDir, 'index.html'));
      } catch (_) {}
    }
    console.log(`[MOBILE OTA SYNC] Actualizado ${zipFileName} + ${manifestFileName} + APK en: ${targetDir}`);
  }
}

// 5. Publicación automática en Supabase Storage usando fetch nativo (Node 20+/24)
(async () => {
  const dns = require('dns');
  if (dns.setDefaultResultOrder) {
    try { dns.setDefaultResultOrder('ipv4first'); } catch (_) {}
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;
  if (!supabaseUrl || !supabaseKey) {
    if (process.env.REQUIRE_OTA_CLOUD_PUBLISH === 'true') {
      throw new Error('SUPABASE_URL y SUPABASE_SERVICE_KEY deben definirse cuando REQUIRE_OTA_CLOUD_PUBLISH=true.');
    }
    console.log('[MOBILE OTA SYNC] ℹ️ Paquete OTA local generado. Subida a Supabase Storage omitida (define SUPABASE_URL y SUPABASE_SERVICE_KEY para publicar en nube).');
    return;
  }

  try {
    console.log(`[MOBILE OTA SYNC] ☁️ Publicando ${zipFileName} y ${manifestFileName} en Supabase Storage (Internet 24/7)...`);

    const zipUploadRes = await fetch(`${supabaseUrl}/storage/v1/object/app-updates/${zipFileName}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${supabaseKey}`,
        apikey: supabaseKey,
        'Content-Type': 'application/zip',
        'x-upsert': 'true'
      },
      body: zipBuffer
    });
    if (!zipUploadRes.ok) {
      throw new Error(`HTTP ${zipUploadRes.status} subiendo ${zipFileName}: ${await zipUploadRes.text()}`);
    }

    const cloudVersionPayload = {
      ...versionPayload,
      bundleUrl: `${supabaseUrl}/storage/v1/object/public/app-updates/${zipFileName}`
    };
    const verUploadRes = await fetch(`${supabaseUrl}/storage/v1/object/app-updates/${manifestFileName}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${supabaseKey}`,
        apikey: supabaseKey,
        'Content-Type': 'application/json',
        'x-upsert': 'true'
      },
      body: JSON.stringify(cloudVersionPayload, null, 2)
    });
    if (!verUploadRes.ok) {
      throw new Error(`HTTP ${verUploadRes.status} subiendo ${manifestFileName}: ${await verUploadRes.text()}`);
    }

    console.log('[MOBILE OTA SYNC] ✅ ¡dist.zip y version.json firmados publicados en Supabase Storage!');
  } catch (cloudErr) {
    console.warn('[MOBILE OTA SYNC] ⚠️ No se pudo subir a Supabase Storage:', cloudErr.message);
    if (process.env.REQUIRE_OTA_CLOUD_PUBLISH === 'true') {
      process.exit(1);
    }
  }
})();
