/**
 * safeExcelReader.js
 * Capa de endurecimiento defensivo antes de entregar cualquier archivo .xlsx a ExcelJS.
 *
 * Mitiga directamente las vulnerabilidades de librerías ZIP/XLSX (zip-bomb, cabeceras ZIP
 * falsificadas, Zip Slip / path traversal, exceso de entradas y XML DOCTYPE/ENTITY / Billion Laughs)
 * manteniendo lazy-loading de `exceljs` para no penalizar el arranque del servidor.
 */

const zlib = require('zlib');

const DEFAULT_LIMITS = Object.freeze({
    maxCompressedBytes: 15 * 1024 * 1024,        // 15 MB comprimido
    maxEntryUncompressedBytes: 40 * 1024 * 1024, // 40 MB por entrada XML
    maxTotalUncompressedBytes: 80 * 1024 * 1024, // 80 MB total descomprimido
    maxEntries: 500,                              // Máximo de entradas dentro del contenedor .xlsx
    maxCompressionRatio: 120,                     // Ratio máx. (aplicado a entradas > 256 KB descomprimidas)
    ratioCheckMinBytes: 256 * 1024                // Evita falsos positivos en XML pequeños (<256 KB)
});

class ExcelSecurityError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'ExcelSecurityError';
        this.code = code;
        this.statusCode = 400;
    }
}

function findEocdOffset(buf) {
    const minOffset = Math.max(0, buf.length - 65557);
    for (let i = buf.length - 22; i >= minOffset; i--) {
        if (
            buf[i] === 0x50 &&
            buf[i + 1] === 0x4b &&
            buf[i + 2] === 0x05 &&
            buf[i + 3] === 0x06
        ) {
            const commentLen = buf.readUInt16LE(i + 20);
            if (i + 22 + commentLen === buf.length) {
                return i;
            }
        }
    }
    return -1;
}

function assertSafeZipEntryName(name) {
    if (!name || typeof name !== 'string' || name.length > 260) {
        throw new ExcelSecurityError('ZIP_INVALID_ENTRY_NAME', 'El archivo Excel contiene un nombre de entrada interno inválido.');
    }
    if (
        name.includes('\0') ||
        name.includes('\\') ||
        name.startsWith('/') ||
        /^[a-zA-Z]:/.test(name) ||
        /[\x00-\x1f\x7f]/.test(name)
    ) {
        throw new ExcelSecurityError('ZIP_PATH_TRAVERSAL', `Ruta interna insegura bloqueada en archivo Excel: ${name}`);
    }
    const segments = name.split('/');
    if (segments.some((seg) => seg === '..')) {
        throw new ExcelSecurityError('ZIP_PATH_TRAVERSAL', `Intento de path traversal (..) bloqueado en archivo Excel: ${name}`);
    }
}

function assertNoXmlEntityBomb(entryName, dataBuf) {
    const lower = entryName.toLowerCase();
    if (!lower.endsWith('.xml') && !lower.endsWith('.rels')) return;
    // Revisar cabecera y primeros 64 KB del XML (donde XML permite DOCTYPE/ENTITY)
    const sample = dataBuf.subarray(0, Math.min(dataBuf.length, 65536)).toString('utf8');
    if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(sample)) {
        throw new ExcelSecurityError(
            'XXE_DISALLOWED',
            `El archivo Excel contiene declaraciones XML prohibidas (DOCTYPE/ENTITY) en ${entryName}.`
        );
    }
}

/**
 * Inspecciona estructuralmente y descomprime con tope C++ (`maxOutputLength`) un buffer .xlsx
 * antes de entregarlo a ExcelJS.
 */
function validateXlsxBuffer(buffer, customLimits = {}) {
    const limits = { ...DEFAULT_LIMITS, ...customLimits };

    if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
        throw new ExcelSecurityError('INVALID_XLSX_BUFFER', 'El archivo Excel está vacío o corrupto.');
    }
    if (buffer.length > limits.maxCompressedBytes) {
        throw new ExcelSecurityError(
            'XLSX_TOO_LARGE',
            `El archivo Excel excede el tamaño máximo permitido (${Math.round(limits.maxCompressedBytes / (1024 * 1024))} MB).`
        );
    }
    // Magic bytes PK\x03\x04
    if (buffer[0] !== 0x50 || buffer[1] !== 0x4b || buffer[2] !== 0x03 || buffer[3] !== 0x04) {
        throw new ExcelSecurityError('INVALID_ZIP_SIGNATURE', 'El archivo no corresponde a un libro Excel (.xlsx) válido.');
    }

    const eocdOffset = findEocdOffset(buffer);
    if (eocdOffset < 0) {
        throw new ExcelSecurityError('INVALID_ZIP_EOCD', 'Estructura ZIP corrupta o truncada en el archivo Excel.');
    }

    const diskNumber = buffer.readUInt16LE(eocdOffset + 4);
    const cdStartDisk = buffer.readUInt16LE(eocdOffset + 6);
    const entryCountDisk = buffer.readUInt16LE(eocdOffset + 8);
    const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
    const cdSize = buffer.readUInt32LE(eocdOffset + 12);
    const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

    if (diskNumber !== 0 || cdStartDisk !== 0 || entryCountDisk !== totalEntries) {
        throw new ExcelSecurityError('UNSUPPORTED_MULTIDISK_ZIP', 'Los archivos Excel multi-volumen no están permitidos.');
    }
    if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
        throw new ExcelSecurityError('UNSUPPORTED_ZIP64', 'Los archivos Excel en formato ZIP64 no están permitidos por seguridad.');
    }
    if (totalEntries === 0 || totalEntries > limits.maxEntries) {
        throw new ExcelSecurityError(
            'ZIP_TOO_MANY_ENTRIES',
            `El archivo Excel contiene demasiadas entradas internas (${totalEntries}, máximo ${limits.maxEntries}).`
        );
    }
    if (cdOffset + cdSize > eocdOffset) {
        throw new ExcelSecurityError('INVALID_ZIP_CENTRAL_DIR', 'Directorio central ZIP inválido en el archivo Excel.');
    }

    let cursor = cdOffset;
    let totalActualUncompressed = 0;
    let hasContentTypes = false;
    const seenNames = new Set();

    for (let idx = 0; idx < totalEntries; idx++) {
        if (cursor + 46 > cdOffset + cdSize) {
            throw new ExcelSecurityError('INVALID_ZIP_CENTRAL_DIR', 'Entrada truncada en directorio central del archivo Excel.');
        }
        const sig = buffer.readUInt32LE(cursor);
        if (sig !== 0x02014b50) {
            throw new ExcelSecurityError('INVALID_ZIP_CENTRAL_DIR', 'Firma inválida en directorio central del archivo Excel.');
        }

        const flags = buffer.readUInt16LE(cursor + 8);
        const compressionMethod = buffer.readUInt16LE(cursor + 10);
        const compressedSize = buffer.readUInt32LE(cursor + 20);
        const declaredUncompressed = buffer.readUInt32LE(cursor + 24);
        const fileNameLen = buffer.readUInt16LE(cursor + 28);
        const extraLen = buffer.readUInt16LE(cursor + 30);
        const commentLen = buffer.readUInt16LE(cursor + 32);
        const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

        const nextCursor = cursor + 46 + fileNameLen + extraLen + commentLen;
        if (nextCursor > cdOffset + cdSize) {
            throw new ExcelSecurityError('INVALID_ZIP_CENTRAL_DIR', 'Entrada fuera de límites en el archivo Excel.');
        }

        const entryName = buffer.toString('utf8', cursor + 46, cursor + 46 + fileNameLen);
        cursor = nextCursor;

        assertSafeZipEntryName(entryName);

        if (seenNames.has(entryName)) {
            throw new ExcelSecurityError('ZIP_DUPLICATE_ENTRY', `Entrada duplicada sospechosa en archivo Excel: ${entryName}`);
        }
        seenNames.add(entryName);
        if (entryName === '[Content_Types].xml') {
            hasContentTypes = true;
        }

        if ((flags & 0x01) !== 0) {
            throw new ExcelSecurityError('ENCRYPTED_XLSX_NOT_SUPPORTED', 'Los archivos Excel protegidos o cifrados no están soportados.');
        }
        if (compressionMethod !== 0 && compressionMethod !== 8) {
            throw new ExcelSecurityError('UNSUPPORTED_COMPRESSION', `Método de compresión ZIP no soportado (${compressionMethod}).`);
        }
        if (compressedSize === 0xffffffff || declaredUncompressed === 0xffffffff || localHeaderOffset === 0xffffffff) {
            throw new ExcelSecurityError('UNSUPPORTED_ZIP64', 'Entradas ZIP64 no permitidas por seguridad.');
        }
        if (declaredUncompressed > limits.maxEntryUncompressedBytes) {
            throw new ExcelSecurityError('ZIP_BOMB_DETECTED', `Entrada demasiado grande en archivo Excel (${entryName}).`);
        }
        if (declaredUncompressed >= limits.ratioCheckMinBytes) {
            const declaredRatio = declaredUncompressed / Math.max(compressedSize, 1);
            if (declaredRatio > limits.maxCompressionRatio) {
                throw new ExcelSecurityError('ZIP_BOMB_DETECTED', `Ratio de compresión anómalo (posible zip-bomb) en ${entryName}.`);
            }
        }

        // Verificar Local File Header y extraer slice comprimido real
        if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
            throw new ExcelSecurityError('INVALID_LOCAL_HEADER', `Cabecera local ZIP inválida para ${entryName}.`);
        }
        const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
        const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
        const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
        const dataEnd = dataStart + compressedSize;
        if (dataEnd > buffer.length) {
            throw new ExcelSecurityError('INVALID_LOCAL_HEADER', `Datos comprimidos fuera de rango para ${entryName}.`);
        }
        const localName = buffer.toString('utf8', localHeaderOffset + 30, localHeaderOffset + 30 + localNameLen);
        if (localName !== entryName) {
            throw new ExcelSecurityError('ZIP_HEADER_MISMATCH', `Inconsistencia de nombres ZIP entre cabeceras (${entryName}).`);
        }

        // Descompresión real acotada en C++ para neutralizar cabeceras con uncompressedSize falsificado
        const remainingBudget = limits.maxTotalUncompressedBytes - totalActualUncompressed;
        const maxAllowedForEntry = Math.min(limits.maxEntryUncompressedBytes, remainingBudget);
        if (maxAllowedForEntry < 0) {
            throw new ExcelSecurityError('ZIP_BOMB_DETECTED', 'El tamaño total descomprimido del archivo Excel supera el límite seguro.');
        }

        const rawSlice = buffer.subarray(dataStart, dataEnd);
        let inflatedBuf;
        if (compressionMethod === 0) {
            if (rawSlice.length > maxAllowedForEntry) {
                throw new ExcelSecurityError('ZIP_BOMB_DETECTED', `Entrada excede el límite máximo descomprimido (${entryName}).`);
            }
            inflatedBuf = rawSlice;
        } else {
            try {
                inflatedBuf = zlib.inflateRawSync(rawSlice, { maxOutputLength: maxAllowedForEntry });
            } catch (inflateErr) {
                if (
                    inflateErr &&
                    (inflateErr.code === 'ERR_BUFFER_TOO_LARGE' ||
                        /exceeded maxOutputLength|maxOutputLength/i.test(String(inflateErr.message || '')))
                ) {
                    throw new ExcelSecurityError(
                        'ZIP_BOMB_DETECTED',
                        `Posible zip-bomb detectado al descomprimir ${entryName} (excede límite seguro de memoria).`
                    );
                }
                throw new ExcelSecurityError('CORRUPT_XLSX_STREAM', `Flujo comprimido corrupto en ${entryName}.`);
            }
        }

        const actualSize = inflatedBuf.length;
        totalActualUncompressed += actualSize;
        if (totalActualUncompressed > limits.maxTotalUncompressedBytes) {
            throw new ExcelSecurityError('ZIP_BOMB_DETECTED', 'El tamaño total descomprimido del archivo Excel supera el límite seguro.');
        }
        if (actualSize >= limits.ratioCheckMinBytes) {
            const actualRatio = actualSize / Math.max(compressedSize, 1);
            if (actualRatio > limits.maxCompressionRatio) {
                throw new ExcelSecurityError(
                    'ZIP_BOMB_DETECTED',
                    `Ratio real de descompresión anómalo (${actualRatio.toFixed(1)}x) detectado en ${entryName}.`
                );
            }
        }

        assertNoXmlEntityBomb(entryName, inflatedBuf);
    }

    if (!hasContentTypes) {
        throw new ExcelSecurityError(
            'INVALID_XLSX_STRUCTURE',
            'El archivo ZIP no contiene [Content_Types].xml y no es un libro Excel (.xlsx) válido.'
        );
    }

    return {
        valid: true,
        entriesCount: totalEntries,
        compressedBytes: buffer.length,
        uncompressedBytes: totalActualUncompressed
    };
}

let ExcelJSRef = null;
function getLazyExcelJS() {
    if (!ExcelJSRef) {
        ExcelJSRef = require('exceljs');
    }
    return ExcelJSRef;
}

/**
 * Valida defensivamente un buffer .xlsx y devuelve el Workbook cargado con ExcelJS (lazy-loaded).
 */
async function loadWorkbookSafely(buffer, limits = {}) {
    validateXlsxBuffer(buffer, limits);
    const ExcelJS = getLazyExcelJS();
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    return workbook;
}

module.exports = {
    DEFAULT_LIMITS,
    ExcelSecurityError,
    validateXlsxBuffer,
    loadWorkbookSafely
};
