#!/usr/bin/env node
/**
 * Firma criptográficamente (RSA-2048 + SHA-512) un manifiesto modern.yml / legacy.yml / latest.yml
 * para habilitar auto-actualizaciones gratuitas verificadas en GitHub Releases sin requerir certificado pago.
 *
 * Uso:
 *   node scripts/sign_desktop_release.cjs <ruta-al-yml> [ruta-al-exe]
 *
 * La clave privada se lee únicamente de process.env.LICENSE_PRIVATE_KEY_PEM o SecretVault (DPAPI).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const SecretVault = require('../config/secretVault');
const {
    parseDesktopYmlMetadata,
    signDesktopUpdateManifest,
    verifyDesktopUpdateSignature
} = require('../utils/desktopUpdateVerifier');

function resolvePrivateKey() {
    const candidates = [
        process.env.LICENSE_PRIVATE_KEY_PEM,
        process.env.OTA_PRIVATE_KEY_PEM,
        SecretVault.getSecret('LICENSE_PRIVATE_KEY_PEM'),
        SecretVault.getSecret('OTA_PRIVATE_KEY_PEM')
    ];
    for (const c of candidates) {
        if (typeof c === 'string' && c.includes('PRIVATE KEY')) {
            return c.replace(/\\n/g, '\n').trim();
        }
    }
    return null;
}

function main() {
    const ymlPath = process.argv[2];
    const exePathArg = process.argv[3] || '';
    if (!ymlPath || !fs.existsSync(ymlPath)) {
        console.error('Uso: node scripts/sign_desktop_release.cjs <ruta-al-yml> [ruta-al-exe]');
        process.exit(1);
    }

    const privateKeyPem = resolvePrivateKey();
    if (!privateKeyPem) {
        console.error('ERROR: No se encontró clave privada RSA en LICENSE_PRIVATE_KEY_PEM ni en SecretVault (DPAPI).');
        process.exit(1);
    }

    let ymlText = fs.readFileSync(ymlPath, 'utf8');
    const parsed = parseDesktopYmlMetadata(ymlText);
    let sha512 = parsed.sha512;

    if (!sha512 && exePathArg && fs.existsSync(exePathArg)) {
        sha512 = crypto.createHash('sha512').update(fs.readFileSync(exePathArg)).digest('base64');
    }

    if (!parsed.version || !parsed.fileName || !sha512) {
        console.error('ERROR: El manifiesto YML no contiene version, path y sha512 válidos.');
        process.exit(1);
    }

    const kid = String(process.env.LICENSE_KEY_ID || 'v2-primary').trim();
    const rsaSignature = signDesktopUpdateManifest({
        version: parsed.version,
        fileName: parsed.fileName,
        sha512
    }, privateKeyPem);

    const check = verifyDesktopUpdateSignature({
        version: parsed.version,
        fileName: parsed.fileName,
        sha512,
        rsaSignature,
        rsaKeyId: kid
    });
    if (!check.valid) {
        console.error('ERROR: La firma generada no coincide con la clave pública embebida (utils/keys/public.pem).');
        process.exit(1);
    }

    // Reemplazar o anexar rsaKeyId y rsaSignature al final del YML sin corromper otros campos
    ymlText = ymlText
        .replace(/^rsaSignature:.*(?:\r?\n)?/gm, '')
        .replace(/^rsaKeyId:.*(?:\r?\n)?/gm, '')
        .trimEnd();
    ymlText += `\nrsaKeyId: ${kid}\nrsaSignature: ${rsaSignature}\n`;

    fs.writeFileSync(ymlPath, ymlText, 'utf8');
    console.log(`✅ Manifiesto firmado con RSA-2048 (${kid}): ${path.basename(ymlPath)} (v${parsed.version} • ${parsed.fileName})`);
}

main();
