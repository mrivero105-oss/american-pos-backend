import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const FRONTEND = path.join(ROOT, 'american-pos-frontend');
const BACKEND_PUBLIC = path.join(ROOT, 'american-pos-backend', 'public');
const DIST_MOBILE = path.join(FRONTEND, 'dist-mobile');
const APK_PATH = path.join(ROOT, 'dist_installers', 'Isaac-POS-Mobile.apk');
const LOCAL_OTA_DIR = process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Isaac POS', 'resources', 'mobile-ota')
  : '';

const require = createRequire(import.meta.url);
const AdmZip = require(path.join(FRONTEND, 'node_modules', 'adm-zip'));

const SKIP_BUILD_CHECKS = process.argv.includes('--artifacts-only');
const MAX_APK_MB = Number(process.env.MOBILE_MAX_APK_MB || 16);
const MAX_OTA_MB = Number(process.env.MOBILE_MAX_OTA_MB || 3.8);
// Incluye el chunk diferido (React.lazy) de CatalogImporter.jsx completo (~171 KB, 43 KB gzip) para paridad 1:1 con escritorio y escáner de impresora
const MAX_DIST_MOBILE_MB = Number(process.env.MOBILE_MAX_DIST_MB || 2.45);

function readGradleVersionCode() {
  const gradleSrc = fs.readFileSync(path.join(FRONTEND, 'android', 'app', 'build.gradle'), 'utf8');
  const m = gradleSrc.match(/\bversionCode\s+(\d+)/);
  return m ? Number(m[1]) : 0;
}

function getFolderSizeBytes(dirPath) {
  let total = 0;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) total += getFolderSizeBytes(full);
    else if (entry.isFile()) total += fs.statSync(full).size;
  }
  return total;
}

function compareSemverParts(a, b) {
  const pa = String(a || '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

function readGradleVersionName() {
  const gradleSrc = fs.readFileSync(path.join(FRONTEND, 'android', 'app', 'build.gradle'), 'utf8');
  const m = gradleSrc.match(/\bversionName\s+["']([^"']+)["']/);
  return m ? m[1].trim() : '';
}

const results = [];

function pass(gate, detail) {
  results.push({ gate, status: 'PASS', detail });
  console.log(`✅ [${gate}] ${detail}`);
}

function fail(gate, detail) {
  results.push({ gate, status: 'FAIL', detail });
  console.error(`❌ [${gate}] ${detail}`);
}

function runShell(cmd, args, cwd, extraEnv = {}) {
  const res = spawnSync(cmd, args, {
    cwd,
    env: { ...process.env, ...extraEnv },
    shell: true,
    stdio: 'pipe',
    encoding: 'utf8'
  });
  if (res.status !== 0) {
    const tail = `${res.stdout || ''}\n${res.stderr || ''}`.trim().slice(-1200);
    throw new Error(`Exit ${res.status}: ${tail}`);
  }
  return res.stdout || '';
}

function checkElf16KbAlignment(elfBuf) {
  if (elfBuf.length < 64) return { ok: false, reason: 'ELF demasiado corto' };
  if (elfBuf[0] !== 0x7f || elfBuf[1] !== 0x45 || elfBuf[2] !== 0x4c || elfBuf[3] !== 0x46) {
    return { ok: false, reason: 'Magic ELF inválido' };
  }
  const elfClass = elfBuf[4];
  if (elfClass !== 2) return { ok: true, reason: 'No ELF64' };
  const ePhoff = Number(elfBuf.readBigUInt64LE(32));
  const ePhentsize = elfBuf.readUInt16LE(54);
  const ePhnum = elfBuf.readUInt16LE(56);
  let loadSegments = 0;
  for (let i = 0; i < ePhnum; i++) {
    const off = ePhoff + i * ePhentsize;
    if (off + 56 > elfBuf.length) break;
    const pType = elfBuf.readUInt32LE(off);
    if (pType === 1) { // PT_LOAD
      loadSegments++;
      const pAlign = Number(elfBuf.readBigUInt64LE(off + 48));
      if (pAlign < 16384) {
        return { ok: false, reason: `PT_LOAD p_align=${pAlign} < 16384` };
      }
    }
  }
  return { ok: true, loadSegments };
}

function findApkSigner() {
  const sdkCandidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk') : null,
    process.env.HOME ? path.join(process.env.HOME, 'Android', 'Sdk') : null,
    process.env.HOME ? path.join(process.env.HOME, 'Library', 'Android', 'sdk') : null
  ].filter(Boolean);

  for (const sdkBase of sdkCandidates) {
    const sdkRoot = path.join(sdkBase, 'build-tools');
    if (!fs.existsSync(sdkRoot)) continue;
    const dirs = fs.readdirSync(sdkRoot).sort().reverse();
    for (const d of dirs) {
      const preferred = process.platform === 'win32'
        ? [path.join(sdkRoot, d, 'apksigner.bat'), path.join(sdkRoot, d, 'apksigner')]
        : [path.join(sdkRoot, d, 'apksigner'), path.join(sdkRoot, d, 'apksigner.bat')];
      for (const candidate of preferred) {
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

async function main() {
  console.log('=== ISAAC POS MOBILE RELEASE GATE (8 COMPUERTAS) ===\n');

  // Gate 1: ESLint strict
  if (!SKIP_BUILD_CHECKS) {
    try {
      runShell('npx', ['eslint', '.', '--max-warnings=0'], FRONTEND);
      pass('Gate 1/8 ESLint', '0 errores, 0 warnings');
    } catch (err) {
      fail('Gate 1/8 ESLint', err.message);
    }

    // Gate 2: Vitest unit tests
    try {
      const out = runShell('npm', ['run', 'test:unit'], FRONTEND);
      const m = out.match(/Tests\s+([^\n]+)/);
      pass('Gate 2/8 Vitest', m ? m[1].trim() : 'Suite PASS');
    } catch (err) {
      fail('Gate 2/8 Vitest', err.message);
    }

    // Gate 3: Gradle JUnit + Lint Release (JDK 21 multiplataforma)
    try {
      const winJdk21 = 'C:\\Program Files\\Eclipse Adoptium\\jdk-21.0.13.10002-hotspot';
      const javaHome = (process.platform === 'win32' && fs.existsSync(winJdk21))
        ? winJdk21
        : process.env.JAVA_HOME;
      const envPatch = javaHome
        ? { JAVA_HOME: javaHome, PATH: `${path.join(javaHome, 'bin')}${path.delimiter}${process.env.PATH || ''}` }
        : {};
      const gradleCmd = process.platform === 'win32' ? '.\\gradlew.bat' : './gradlew';
      runShell(
        gradleCmd,
        ['testEnterpriseDirectDebugUnitTest', 'testPlayStoreDebugUnitTest', 'lintPlayStoreRelease', 'lintEnterpriseDirectRelease'],
        path.join(FRONTEND, 'android'),
        envPatch
      );
      pass('Gate 3/8 Gradle JUnit + Lint (Dual Flavor)', 'BUILD SUCCESSFUL (playStore + enterpriseDirect, 0 errores Lint)');
    } catch (err) {
      fail('Gate 3/8 Gradle JUnit + Lint (Dual Flavor)', err.message);
    }
  } else {
    pass('Gate 1-3/8 (modo --artifacts-only)', 'Omitidos en modo validación rápida de artefactos');
  }

  // Gate 4: capacitor.config.json sincronizado en ambos flavors (enterpriseDirect y playStore)
  try {
    const assetCfgPath = path.join(FRONTEND, 'android', 'app', 'src', 'main', 'assets', 'capacitor.config.json');
    const cfg = JSON.parse(fs.readFileSync(assetCfgPath, 'utf8'));
    const updater = cfg?.plugins?.CapacitorUpdater || {};
    if (updater.httpsOnly !== false || updater.statsUrl !== '' || updater.resetWhenUpdate !== true) {
      throw new Error(`Configuración inválida en main/assets/capacitor.config.json: ${JSON.stringify(updater)}`);
    }
    const playCfgPath = path.join(FRONTEND, 'android', 'app', 'src', 'playStore', 'assets', 'capacitor.config.json');
    const playCfg = JSON.parse(fs.readFileSync(playCfgPath, 'utf8'));
    if (
      playCfg?.server?.androidScheme !== 'https' ||
      playCfg?.server?.cleartext !== false ||
      playCfg?.android?.allowMixedContent !== false ||
      playCfg?.plugins?.CapacitorUpdater?.httpsOnly !== true
    ) {
      throw new Error(`Configuración playStore insegura en playStore/assets/capacitor.config.json: ${JSON.stringify(playCfg)}`);
    }
    pass('Gate 4/8 Capacitor Config (Dual Flavor)', 'enterpriseDirect (LAN) + playStore (HTTPS estricto) verificados');
  } catch (err) {
    fail('Gate 4/8 Capacitor Config (Dual Flavor)', err.message);
  }

  // Gate 5: Alineación 16 KB ELF64 en arm64-v8a dentro del APK
  try {
    if (!fs.existsSync(APK_PATH)) throw new Error(`No existe APK en ${APK_PATH}`);
    const apkZip = new AdmZip(APK_PATH);
    const arm64Libs = apkZip.getEntries().filter((e) => e.entryName.startsWith('lib/arm64-v8a/') && e.entryName.endsWith('.so'));
    const badLibs = [];
    for (const entry of arm64Libs) {
      const check = checkElf16KbAlignment(entry.getData());
      if (!check.ok) badLibs.push(`${entry.entryName} (${check.reason})`);
    }
    if (badLibs.length > 0) {
      throw new Error(`Librerías sin alineación 16 KB: ${badLibs.join(', ')}`);
    }
    pass('Gate 5/8 ELF64 16 KB', `${arm64Libs.length}/${arm64Libs.length} librerías arm64-v8a alineadas a >=16 KB`);
  } catch (err) {
    fail('Gate 5/8 ELF64 16 KB', err.message);
  }

  // Gate 6: Paridad estricta VITE_MOBILE_BUILD_VERSION === version.json.version === APK assets/public/version.json + Contrato v2
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(DIST_MOBILE, '.build-version'), 'utf8'));
    const backendManifest = JSON.parse(fs.readFileSync(path.join(BACKEND_PUBLIC, 'version.json'), 'utf8'));
    const gradleVersionName = readGradleVersionName();
    const gradleVersionCode = readGradleVersionCode();
    if (!marker.version || marker.version !== backendManifest.version) {
      throw new Error(`Desfase: .build-version=${marker.version} vs backend version.json=${backendManifest.version}`);
    }
    if (gradleVersionName && compareSemverParts(marker.version, gradleVersionName) < 0) {
      throw new Error(`Desfase OTA/APK: build OTA (${marker.version}) es menor que versionName del APK (${gradleVersionName}); el APK bloquearía futuras OTAs como downgrade`);
    }
    if (Number(backendManifest.otaManifestVersion) !== 2 || !Number(backendManifest.minApkVersionCode) || !Number(backendManifest.apiMajor)) {
      throw new Error(`Contrato OTA v2 incompleto en backend/public/version.json: ${JSON.stringify(backendManifest)}`);
    }
    if (gradleVersionCode > 0 && Number(backendManifest.minApkVersionCode) > gradleVersionCode) {
      throw new Error(`minApkVersionCode (${backendManifest.minApkVersionCode}) supera el versionCode actual (${gradleVersionCode})`);
    }
    const apkZip = new AdmZip(APK_PATH);
    const apkVerEntry = apkZip.getEntry('assets/public/version.json');
    if (!apkVerEntry) {
      throw new Error('Falta assets/public/version.json dentro del APK');
    }
    const apkManifest = JSON.parse(apkVerEntry.getData().toString('utf8'));
    if (apkManifest.version !== backendManifest.version || apkManifest.checksum !== backendManifest.checksum) {
      throw new Error(`Desfase APK interno vs backend: apk=${apkManifest.version}/${apkManifest.checksum?.slice(0,8)} vs backend=${backendManifest.version}/${backendManifest.checksum?.slice(0,8)}`);
    }
    if (LOCAL_OTA_DIR && fs.existsSync(path.join(LOCAL_OTA_DIR, 'version.json'))) {
      const localManifest = JSON.parse(fs.readFileSync(path.join(LOCAL_OTA_DIR, 'version.json'), 'utf8'));
      if (localManifest.version !== marker.version) {
        throw new Error(`Desfase con PC local: local=${localManifest.version} vs build=${marker.version}`);
      }
    }
    pass('Gate 6/8 Paridad Build/OTA/APK + Contrato v2', `v${marker.version} | minAPK=${backendManifest.minApkVersionCode} | apiMajor=${backendManifest.apiMajor} | APK interno sincronizado`);
  } catch (err) {
    fail('Gate 6/8 Paridad Build/OTA/APK + Contrato v2', err.message);
  }

  // Gate 7: Firma RSA-SHA256 (ZIP + Manifiesto v1 + Contrato v2) y firma APK v2+v3 con apksigner
  try {
    const { OTA_PUBLIC_KEY_PEM } = await import(new URL('../american-pos-frontend/src/config/otaPublicKey.js', import.meta.url));
    const publicKeyPem = process.env.OTA_PUBLIC_KEY_PEM_OVERRIDE
      ? process.env.OTA_PUBLIC_KEY_PEM_OVERRIDE.replace(/\\n/g, '\n')
      : OTA_PUBLIC_KEY_PEM;
    const dirsToVerify = [BACKEND_PUBLIC, ...(LOCAL_OTA_DIR && fs.existsSync(path.join(LOCAL_OTA_DIR, 'version.json')) ? [LOCAL_OTA_DIR] : [])];
    for (const dir of dirsToVerify) {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'version.json'), 'utf8'));
      const zipBuf = fs.readFileSync(path.join(dir, 'dist.zip'));
      const actualSha = crypto.createHash('sha256').update(zipBuf).digest('hex');
      if (actualSha !== manifest.checksum) throw new Error(`SHA-256 inválido en ${dir}`);
      const zipSigOk = crypto.verify('RSA-SHA256', zipBuf, publicKeyPem, Buffer.from(manifest.otaSignature, 'base64'));
      const canonicalV1 = `${manifest.version}|${manifest.checksum}|${manifest.buildTime}`;
      const manSigOk = crypto.verify('RSA-SHA256', Buffer.from(canonicalV1, 'utf8'), publicKeyPem, Buffer.from(manifest.otaManifestSignature, 'base64'));
      const canonicalV2 = `${manifest.version}|${manifest.checksum}|${manifest.buildTime}|${manifest.minApkVersionCode}|${manifest.apiMajor}|${manifest.channel || 'stable'}`;
      const manSigV2Ok = Boolean(manifest.otaManifestSignatureV2) && crypto.verify('RSA-SHA256', Buffer.from(canonicalV2, 'utf8'), publicKeyPem, Buffer.from(manifest.otaManifestSignatureV2, 'base64'));
      if (!zipSigOk || !manSigOk || !manSigV2Ok) throw new Error(`Firma RSA-SHA256 v1/v2 inválida en ${dir} (zip=${zipSigOk}, v1=${manSigOk}, v2=${manSigV2Ok})`);
    }
    const apksigner = findApkSigner();
    if (!apksigner) throw new Error('apksigner no encontrado en Android SDK build-tools');
    if (process.platform === 'win32') {
      const cmdLine = `""${apksigner}" verify --print-certs "${APK_PATH}""`;
      const res = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmdLine], {
        stdio: 'pipe',
        encoding: 'utf8',
        windowsVerbatimArguments: true
      });
      if (res.status !== 0) {
        throw new Error(`apksigner falló (${res.status}): ${(res.stderr || res.stdout || '').trim()}`);
      }
    } else {
      execFileSync(apksigner, ['verify', '--print-certs', APK_PATH], { stdio: 'pipe' });
    }
    pass('Gate 7/8 Criptografía OTA v2 + APK', `RSA-SHA256 (ZIP + v1 + v2) verificado en ${dirsToVerify.length} destino(s) y apksigner OK`);
  } catch (err) {
    fail('Gate 7/8 Criptografía OTA v2 + APK', err.message);
  }

  // Gate 8: Presupuesto de tamaño (APK, OTA, dist-mobile), preload limpio y archivo mapping.txt R8
  try {
    const apkMB = fs.statSync(APK_PATH).size / 1048576;
    const otaMB = fs.statSync(path.join(BACKEND_PUBLIC, 'dist.zip')).size / 1048576;
    const distMobileMB = getFolderSizeBytes(DIST_MOBILE) / 1048576;
    const html = fs.readFileSync(path.join(DIST_MOBILE, 'index.html'), 'utf8');
    const preloads = html.match(/<link[^>]+rel="modulepreload"[^>]*>/g) || [];
    const forbiddenPreloads = preloads.filter((tag) => /vendor-charts|vendor-zxing|vendor-docs/i.test(tag));
    if (forbiddenPreloads.length > 0) {
      throw new Error(`Chunks pesados precargados en arranque: ${forbiddenPreloads.join(', ')}`);
    }
    if (apkMB > MAX_APK_MB) {
      throw new Error(`APK excede presupuesto: ${apkMB.toFixed(2)} MB > ${MAX_APK_MB} MB`);
    }
    if (otaMB > MAX_OTA_MB) {
      throw new Error(`OTA dist.zip excede presupuesto: ${otaMB.toFixed(2)} MB > ${MAX_OTA_MB} MB`);
    }
    if (distMobileMB > MAX_DIST_MOBILE_MB) {
      throw new Error(`dist-mobile excede presupuesto: ${distMobileMB.toFixed(2)} MB > ${MAX_DIST_MOBILE_MB} MB`);
    }
    const vCode = readGradleVersionCode();
    const mappingPath = path.join(ROOT, 'dist_installers', 'mappings', `mapping-enterpriseDirect-v${vCode}.txt`);
    const hasMapping = fs.existsSync(mappingPath);
    if (!hasMapping) {
      throw new Error(`Falta mapping.txt R8 archivado en ${mappingPath}`);
    }
    pass('Gate 8/8 Presupuesto, Preload & R8 Mapping', `APK=${apkMB.toFixed(2)} MB | OTA=${otaMB.toFixed(2)} MB | dist-mobile=${distMobileMB.toFixed(2)} MB | mapping-v${vCode}.txt OK`);
  } catch (err) {
    fail('Gate 8/8 Presupuesto, Preload & R8 Mapping', err.message);
  }

  const failed = results.filter((r) => r.status === 'FAIL');
  console.log(`\n=== RESUMEN GATE: ${results.length - failed.length}/${results.length} PASS ===`);
  if (failed.length > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Error fatal en verify_mobile_release:', err);
  process.exit(1);
});
