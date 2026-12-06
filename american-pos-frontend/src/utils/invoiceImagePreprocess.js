/**
 * Utilidades ligeras de preprocesamiento de imágenes de facturas en <canvas> del cliente
 * (cero binarios nativos: 100% compatible con Desktop Electron, Web y Android Capacitor).
 *
 * - Evalúa nitidez (varianza del operador Laplaciano) y luminancia para advertir capturas borrosas/oscuras.
 * - Aplica mejora de contraste local suave + nitidez para facturas impresas con tinta tenue o papel térmico.
 * - Divide automáticamente fotos muy alargadas (tickets fiscales de 25+ filas) en franjas verticales
 *   solapadas para evitar pérdida de resolución decimal al enviarse al motor multimodal.
 */

export function computeVerticalTileRegions(width, height, options = {}) {
    const w = Number(width || 0);
    const h = Number(height || 0);
    const minAspectRatio = options.minAspectRatio ?? 2.05;
    const minHeightPx = options.minHeightPx ?? 1500;
    const maxTiles = Math.min(4, Math.max(2, options.maxTiles ?? 3));
    const overlapRatio = options.overlapRatio ?? 0.16;

    if (w <= 0 || h <= 0) return [];
    const aspect = h / w;
    if (aspect < minAspectRatio || h < minHeightPx) {
        return [{ x: 0, y: 0, width: w, height: h }];
    }

    const tileCount = Math.min(maxTiles, Math.max(2, Math.ceil(aspect / 1.35)));
    const step = h / tileCount;
    const overlapPx = Math.round(step * overlapRatio);
    const regions = [];

    for (let i = 0; i < tileCount; i++) {
        const rawTop = Math.floor(i * step) - (i > 0 ? overlapPx : 0);
        const rawBottom = Math.ceil((i + 1) * step) + (i < tileCount - 1 ? overlapPx : 0);
        const y = Math.max(0, rawTop);
        const bottom = Math.min(h, rawBottom);
        regions.push({
            x: 0,
            y,
            width: w,
            height: Math.max(1, bottom - y)
        });
    }

    return regions;
}

/**
 * Estima nitidez (varianza Laplaciana) y brillo medio sobre una muestra reducida del canvas.
 */
export function assessCanvasQuality(sourceCanvas) {
    try {
        if (!sourceCanvas || !sourceCanvas.width || !sourceCanvas.height) {
            return { sharpness: 100, brightness: 140, isBlurry: false, isTooDark: false };
        }
        const sampleW = Math.min(360, sourceCanvas.width);
        const sampleH = Math.max(1, Math.round((sourceCanvas.height / sourceCanvas.width) * sampleW));
        const tmp = document.createElement('canvas');
        tmp.width = sampleW;
        tmp.height = sampleH;
        const ctx = tmp.getContext('2d', { willReadFrequently: true });
        if (!ctx) return { sharpness: 100, brightness: 140, isBlurry: false, isTooDark: false };

        ctx.drawImage(sourceCanvas, 0, 0, sampleW, sampleH);
        const { data } = ctx.getImageData(0, 0, sampleW, sampleH);

        const gray = new Float32Array(sampleW * sampleH);
        let sumLum = 0;
        for (let i = 0, p = 0; i < data.length; i += 4, p++) {
            const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
            gray[p] = lum;
            sumLum += lum;
        }
        const brightness = sumLum / Math.max(1, gray.length);

        // Varianza de la respuesta Laplaciana en zona central (donde está la tabla de la factura)
        const x0 = Math.max(1, Math.floor(sampleW * 0.1));
        const x1 = Math.min(sampleW - 2, Math.floor(sampleW * 0.9));
        const y0 = Math.max(1, Math.floor(sampleH * 0.1));
        const y1 = Math.min(sampleH - 2, Math.floor(sampleH * 0.9));

        let count = 0;
        let sumLap = 0;
        let sumLapSq = 0;

        for (let y = y0; y <= y1; y++) {
            const row = y * sampleW;
            for (let x = x0; x <= x1; x++) {
                const idx = row + x;
                const lap = (
                    -4 * gray[idx]
                    + gray[idx - 1]
                    + gray[idx + 1]
                    + gray[idx - sampleW]
                    + gray[idx + sampleW]
                );
                sumLap += lap;
                sumLapSq += lap * lap;
                count++;
            }
        }

        const meanLap = sumLap / Math.max(1, count);
        const variance = Math.max(0, (sumLapSq / Math.max(1, count)) - (meanLap * meanLap));

        return {
            sharpness: Math.round(variance),
            brightness: Math.round(brightness),
            isBlurry: variance < 55,
            isTooDark: brightness < 65
        };
    } catch (_err) {
        return { sharpness: 100, brightness: 140, isBlurry: false, isTooDark: false };
    }
}

/**
 * Realce sutil de contraste y claridad de texto para documentos fiscales (preserva color).
 */
export function enhanceDocumentCanvas(sourceCanvas, { contrast = 1.16, brightness = 1.04 } = {}) {
    if (!sourceCanvas || !sourceCanvas.width || !sourceCanvas.height) return sourceCanvas;
    const out = document.createElement('canvas');
    out.width = sourceCanvas.width;
    out.height = sourceCanvas.height;
    const ctx = out.getContext('2d');
    if (!ctx) return sourceCanvas;

    try {
        ctx.filter = `contrast(${contrast}) brightness(${brightness})`;
        ctx.drawImage(sourceCanvas, 0, 0, out.width, out.height);
        ctx.filter = 'none';
        return out;
    } catch (_err) {
        ctx.drawImage(sourceCanvas, 0, 0, out.width, out.height);
        return out;
    }
}

function canvasToJpegFile(canvas, filename, quality = 0.93) {
    return new Promise((resolve, reject) => {
        canvas.toBlob((blob) => {
            if (!blob) {
                reject(new Error('No se pudo generar la imagen procesada'));
                return;
            }
            resolve(new File([blob], filename, { type: 'image/jpeg' }));
        }, 'image/jpeg', quality);
    });
}

function loadImageFromFile(file) {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => {
            URL.revokeObjectURL(url);
            resolve(img);
        };
        img.onerror = (err) => {
            URL.revokeObjectURL(url);
            reject(err);
        };
        img.src = url;
    });
}

/**
 * Prepara 1 o más archivos para envío al endpoint /products/import-catalog:
 * - Si hay PDFs o múltiples archivos seleccionados/capturados manualmente, los envía tal cual (hasta 6).
 * - Si es una única imagen muy alargada (ej. ticket largo o factura vertical de 30+ filas),
 *   conserva el original primero (para respaldo visual en "Ver Documento") y adjunta 2-3 franjas
 *   verticales solapadas en alta nitidez (`splitOriginalFirst: true`) para máxima legibilidad OCR.
 */
export async function prepareInvoiceFilesForUpload(rawFiles) {
    const files = (Array.isArray(rawFiles) ? rawFiles : [rawFiles]).filter(Boolean);
    if (files.length === 0) {
        return { files: [], splitOriginalFirst: false, tiledCount: 0 };
    }

    // Múltiples archivos o PDFs: preservar intactos (en PDFs se preserva el texto vectorial nativo)
    if (files.length > 1) {
        return { files: files.slice(0, 6), splitOriginalFirst: false, tiledCount: 0 };
    }

    const single = files[0];
    const isImage = Boolean(single.type?.startsWith('image/'))
        || /\.(png|jpe?g|webp)$/i.test(single.name || '');

    if (!isImage || typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
        return { files: [single], splitOriginalFirst: false, tiledCount: 0 };
    }

    try {
        const img = await loadImageFromFile(single);
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        const regions = computeVerticalTileRegions(w, h);

        if (regions.length <= 1) {
            return { files: [single], splitOriginalFirst: false, tiledCount: 0 };
        }

        const baseName = (single.name || 'factura').replace(/\.[^.]+$/, '');
        const tileFiles = [];

        for (let i = 0; i < regions.length; i++) {
            const r = regions[i];
            const maxDim = 2200;
            const scale = Math.min(1, maxDim / Math.max(r.width, r.height));
            const outW = Math.max(1, Math.round(r.width * scale));
            const outH = Math.max(1, Math.round(r.height * scale));

            const tileCanvas = document.createElement('canvas');
            tileCanvas.width = outW;
            tileCanvas.height = outH;
            const ctx = tileCanvas.getContext('2d');
            if (!ctx) continue;
            ctx.drawImage(img, r.x, r.y, r.width, r.height, 0, 0, outW, outH);

            const enhanced = enhanceDocumentCanvas(tileCanvas, { contrast: 1.12, brightness: 1.02 });
            const tileFile = await canvasToJpegFile(enhanced, `${baseName}_tramo_${i + 1}.jpg`, 0.93);
            tileFiles.push(tileFile);
        }

        if (tileFiles.length >= 2) {
            return {
                files: [single, ...tileFiles].slice(0, 6),
                splitOriginalFirst: true,
                tiledCount: tileFiles.length
            };
        }
    } catch (err) {
        console.warn('[invoiceImagePreprocess] Tiling omitido, enviando imagen original:', err?.message || err);
    }

    return { files: [single], splitOriginalFirst: false, tiledCount: 0 };
}
