const crypto = require('crypto');
const cryptoService = require('./crypto-service');

function buildCanonicalUpdatePayload({ version, fileName, sha512 }) {
    const cleanVer = String(version || '').trim();
    const cleanFile = String(fileName || '').trim();
    const cleanSha = String(sha512 || '').trim();
    return `ISAAC-DESKTOP-UPDATE-v1|${cleanVer}|${cleanFile}|${cleanSha}`;
}

function parseDesktopYmlMetadata(ymlText, preferredFileName = '') {
    const raw = String(ymlText || '');
    const versionMatch = raw.match(/^version:\s*['"]?([^\s'"\r\n]+)['"]?/m);
    const pathMatch = raw.match(/^path:\s*['"]?([^\r\n'"]+)['"]?/m);
    const rsaSigMatch = raw.match(/^rsaSignature:\s*['"]?([A-Za-z0-9+/=]{64,})['"]?/m);
    const kidMatch = raw.match(/^rsaKeyId:\s*['"]?([A-Za-z0-9_-]{1,64})['"]?/m);

    const fileName = preferredFileName || (pathMatch ? pathMatch[1].trim() : '');
    let sha512 = null;
    if (fileName) {
        const escaped = fileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const fileBlock = raw.match(new RegExp(`url:\\s*['"]?${escaped}['"]?[\\s\\S]{0,300}?sha512:\\s*['"]?([A-Za-z0-9+/=]{64,})['"]?`, 'm'));
        if (fileBlock && fileBlock[1]) {
            sha512 = fileBlock[1].trim();
        }
    }
    if (!sha512) {
        const globalMatch = raw.match(/^sha512:\s*['"]?([A-Za-z0-9+/=]{64,})['"]?/m);
        if (globalMatch && globalMatch[1]) {
            sha512 = globalMatch[1].trim();
        }
    }

    return {
        version: versionMatch ? versionMatch[1].trim() : null,
        fileName: fileName || null,
        sha512,
        rsaSignature: rsaSigMatch ? rsaSigMatch[1].trim() : null,
        rsaKeyId: kidMatch ? kidMatch[1].trim() : null
    };
}

function signDesktopUpdateManifest({ version, fileName, sha512 }, privateKeyPem) {
    if (!privateKeyPem || typeof privateKeyPem !== 'string') {
        throw new Error('Clave privada RSA-2048 requerida para firmar manifiesto desktop.');
    }
    const payload = buildCanonicalUpdatePayload({ version, fileName, sha512 });
    return crypto.sign('RSA-SHA256', Buffer.from(payload, 'utf8'), privateKeyPem).toString('base64');
}

function verifyDesktopUpdateSignature({ version, fileName, sha512, rsaSignature, rsaKeyId = null }) {
    if (!rsaSignature) {
        return { present: false, valid: false, reason: 'Sin firma RSA-2048 en el manifiesto.' };
    }
    if (!version || !fileName || !sha512) {
        return { present: true, valid: false, reason: 'Metadatos incompletos para verificar firma RSA-2048.' };
    }
    const payload = buildCanonicalUpdatePayload({ version, fileName, sha512 });
    const res = cryptoService.verifyLicenseSignature(payload, rsaSignature, 2, rsaKeyId);
    return {
        present: true,
        valid: Boolean(res?.isValid),
        reason: res?.isValid ? 'Firma criptográfica RSA-2048 oficial verificada.' : 'Firma RSA-2048 inválida o manipulada.'
    };
}

module.exports = {
    buildCanonicalUpdatePayload,
    parseDesktopYmlMetadata,
    signDesktopUpdateManifest,
    verifyDesktopUpdateSignature
};
