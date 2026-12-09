/**
 * generate_app_icon.cjs
 * Genera el icono oficial multi-resolución de Isaac POS (Windows 10/11 + Legacy + Favicon + PWA)
 * usando @napi-rs/canvas (Skia) con alto contraste sobre barra de tareas oscura y clara.
 */

const fs = require('fs');
const path = require('path');
const { createCanvas, loadImage } = require('@napi-rs/canvas');

/**
 * Dibuja un squircle suave (esquinas redondeadas modernas estilo Windows 11 / macOS)
 */
function traceRoundedRect(ctx, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.lineTo(x + w - rad, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
    ctx.lineTo(x + w, y + h - rad);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
    ctx.lineTo(x + rad, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
    ctx.lineTo(x, y + rad);
    ctx.quadraticCurveTo(x, y, x + rad, y);
    ctx.closePath();
}

/**
 * Renderiza el icono oficial de Isaac POS a un tamaño objetivo (con supersampling 2x para máxima nitidez)
 */
function renderIconCanvas(targetSize) {
    const superScale = targetSize <= 64 ? 4 : 2;
    const S = targetSize * superScale;
    const hi = createCanvas(S, S);
    const ctx = hi.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    const isSmall = targetSize <= 32;
    const pad = S * (isSmall ? 0.03 : 0.045);
    const box = S - pad * 2;
    const radius = box * 0.235;

    // 1. Sombra exterior muy sutil (solo en tamaños grandes para no achicar presencia en taskbar)
    ctx.save();
    if (!isSmall) {
        ctx.shadowColor = 'rgba(0, 12, 40, 0.35)';
        ctx.shadowBlur = S * 0.045;
        ctx.shadowOffsetY = S * 0.015;
    }

    // 2. Fondo principal: degradado cian eléctrico saturado -> azul vibrante -> azul cobalto profundo
    traceRoundedRect(ctx, pad, pad, box, box, radius);
    const bgGrad = ctx.createLinearGradient(pad, pad, pad + box, pad + box);
    bgGrad.addColorStop(0.0, '#00D4FF');   // Cian eléctrico vibrante arriba-izq
    bgGrad.addColorStop(0.48, '#0078FF');  // Azul eléctrico saturado centro (máximo contraste con blanco)
    bgGrad.addColorStop(1.0, '#0A35D6');   // Azul real intenso abajo-der
    ctx.fillStyle = bgGrad;
    ctx.fill();
    ctx.restore();

    // 3. Clip al squircle para brillos internos y detalles geométricos
    ctx.save();
    traceRoundedRect(ctx, pad, pad, box, box, radius);
    ctx.clip();

    // Halo radial luminoso superior sutil (Fluent Design sin lavar el contraste del blanco)
    const topGlow = ctx.createRadialGradient(
        S * 0.28, S * 0.14, S * 0.02,
        S * 0.34, S * 0.24, S * 0.62
    );
    topGlow.addColorStop(0.0, 'rgba(255, 255, 255, 0.28)');
    topGlow.addColorStop(0.45, 'rgba(110, 238, 255, 0.12)');
    topGlow.addColorStop(1.0, 'rgba(0, 120, 255, 0.0)');
    ctx.fillStyle = topGlow;
    ctx.fillRect(0, 0, S, S);

    // Resplandor inferior cian-turquesa para profundidad luminosa
    const botGlow = ctx.createRadialGradient(
        S * 0.82, S * 0.88, S * 0.03,
        S * 0.78, S * 0.85, S * 0.52
    );
    botGlow.addColorStop(0.0, 'rgba(0, 245, 212, 0.30)');
    botGlow.addColorStop(1.0, 'rgba(0, 245, 212, 0.0)');
    ctx.fillStyle = botGlow;
    ctx.fillRect(0, 0, S, S);

    // Aro circular translúcido de identidad Isaac POS (enmarca el gráfico limpiamente)
    ctx.beginPath();
    ctx.arc(S * 0.5, S * 0.5, box * 0.425, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.20)';
    ctx.lineWidth = Math.max(2, S * (isSmall ? 0.022 : 0.016));
    ctx.stroke();

    // 4. Emblema principal Isaac POS: 4 barras ascendentes + flecha alcista en blanco puro ultra-nítido
    const baseY = S * 0.785;
    const barW = S * (isSmall ? 0.122 : 0.108);
    const barGap = S * (isSmall ? 0.046 : 0.050);
    const totalBarsW = barW * 4 + barGap * 3;
    const startX = (S - totalBarsW) / 2;
    const barHeights = [S * 0.155, S * 0.265, S * 0.215, S * 0.360];
    const barCorner = barW * 0.28;

    // Sombra proyectada azul profunda detrás de las barras y la flecha para contraste 3D
    ctx.save();
    ctx.shadowColor = 'rgba(3, 20, 90, 0.48)';
    ctx.shadowBlur = S * 0.045;
    ctx.shadowOffsetY = S * 0.022;

    // Línea base limpia debajo de las barras (alineada al ancho del gráfico)
    const baseLineH = S * (isSmall ? 0.046 : 0.036);
    const baseLineX = startX - S * 0.02;
    const baseLineW = totalBarsW + S * 0.04;
    traceRoundedRect(ctx, baseLineX, baseY - baseLineH * 0.25, baseLineW, baseLineH, baseLineH / 2);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();

    // Dibujar las 4 barras ascendentes
    for (let i = 0; i < 4; i++) {
        const bx = startX + i * (barW + barGap);
        const bh = barHeights[i];
        const by = baseY - bh;

        const barGrad = ctx.createLinearGradient(bx, by, bx, baseY);
        if (i === 3) {
            barGrad.addColorStop(0.0, '#FFFFFF');
            barGrad.addColorStop(0.75, '#EBFFFF');
            barGrad.addColorStop(1.0, '#C4F7FF');
        } else {
            barGrad.addColorStop(0.0, '#FFFFFF');
            barGrad.addColorStop(1.0, '#E2F6FF');
        }
        traceRoundedRect(ctx, bx, by, barW, bh, barCorner);
        ctx.fillStyle = barGrad;
        ctx.fill();
    }

    // Flecha alcista en zigzag sobre las barras (símbolo exacto del logo Isaac POS)
    const p1 = { x: startX + barW * 0.48, y: baseY - barHeights[0] - S * 0.105 };
    const p2 = { x: startX + (barW + barGap) * 1 + barW * 0.48, y: baseY - barHeights[1] - S * 0.140 };
    const p3 = { x: startX + (barW + barGap) * 2 + barW * 0.48, y: baseY - barHeights[2] - S * 0.105 };
    const p4 = { x: startX + (barW + barGap) * 3 + barW * 0.56, y: S * 0.235 };

    // Trazo principal de la flecha
    const strokeW = S * (isSmall ? 0.072 : 0.058);
    ctx.beginPath();
    ctx.moveTo(p1.x, p1.y);
    ctx.lineTo(p2.x, p2.y);
    ctx.lineTo(p3.x, p3.y);
    // Acortamos ligeramente la línea antes de la punta para que la cabeza de flecha quede afilada
    const dx = p4.x - p3.x;
    const dy = p4.y - p3.y;
    const dist = Math.hypot(dx, dy);
    const ux = dx / dist;
    const uy = dy / dist;
    const headLen = S * (isSmall ? 0.155 : 0.135);
    ctx.lineTo(p4.x - ux * (headLen * 0.55), p4.y - uy * (headLen * 0.55));
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = strokeW;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();

    // Cabeza de flecha geométrica sólida y nítida (acento blanco-menta brillante)
    const angle = Math.atan2(dy, dx);
    const spread = Math.PI * 0.24;
    ctx.beginPath();
    ctx.moveTo(p4.x + ux * (S * 0.02), p4.y + uy * (S * 0.02));
    ctx.lineTo(
        p4.x - headLen * Math.cos(angle - spread),
        p4.y - headLen * Math.sin(angle - spread)
    );
    ctx.lineTo(
        p4.x - headLen * Math.cos(angle + spread),
        p4.y - headLen * Math.sin(angle + spread)
    );
    ctx.closePath();
    const headGrad = ctx.createLinearGradient(p3.x, p3.y, p4.x, p4.y);
    headGrad.addColorStop(0.0, '#FFFFFF');
    headGrad.addColorStop(1.0, '#A6FFF2');
    ctx.fillStyle = headGrad;
    ctx.fill();

    ctx.restore();
    ctx.restore();

    // 5. Borde interior luminoso (rim light) que garantiza recorte ultra-nítido sobre barras oscuras y claras
    ctx.save();
    const borderW = Math.max(2, S * (isSmall ? 0.032 : 0.022));
    traceRoundedRect(ctx, pad + borderW / 2, pad + borderW / 2, box - borderW, box - borderW, radius - borderW / 2);
    const rimGrad = ctx.createLinearGradient(pad, pad, pad + box, pad + box);
    rimGrad.addColorStop(0.0, 'rgba(255, 255, 255, 0.78)');
    rimGrad.addColorStop(0.5, 'rgba(130, 244, 255, 0.45)');
    rimGrad.addColorStop(1.0, 'rgba(90, 175, 255, 0.55)');
    ctx.strokeStyle = rimGrad;
    ctx.lineWidth = borderW;
    ctx.stroke();
    ctx.restore();

    // Downscale limpio desde el canvas supersampleado al tamaño final
    const out = createCanvas(targetSize, targetSize);
    const outCtx = out.getContext('2d');
    outCtx.imageSmoothingEnabled = true;
    outCtx.imageSmoothingQuality = 'high';
    outCtx.drawImage(hi, 0, 0, targetSize, targetSize);
    return out;
}

/**
 * Empaqueta múltiples PNGs en un archivo .ico estándar Windows (PNG-in-ICO, compatible Win7/8/10/11)
 */
function buildIcoBuffer(sizes = [256, 128, 64, 48, 32, 24, 16]) {
    const images = sizes.map((size) => {
        const canvas = renderIconCanvas(size);
        const png = canvas.toBuffer('image/png');
        return { size, png };
    });

    const header = Buffer.alloc(6);
    header.writeUInt16LE(0, 0);             // Reserved
    header.writeUInt16LE(1, 2);             // Type 1 = ICO
    header.writeUInt16LE(images.length, 4); // Image count

    const dirEntries = [];
    let dataOffset = 6 + images.length * 16;

    for (const img of images) {
        const entry = Buffer.alloc(16);
        entry[0] = img.size >= 256 ? 0 : img.size;
        entry[1] = img.size >= 256 ? 0 : img.size;
        entry[2] = 0; // Color palette
        entry[3] = 0; // Reserved
        entry.writeUInt16LE(1, 4);  // Color planes
        entry.writeUInt16LE(32, 6); // Bits per pixel
        entry.writeUInt32LE(img.png.length, 8);
        entry.writeUInt32LE(dataOffset, 12);
        dirEntries.push(entry);
        dataOffset += img.png.length;
    }

    return Buffer.concat([header, ...dirEntries, ...images.map((i) => i.png)]);
}

async function generateComparisonPreview(oldPngPath, outPreviewPath) {
    const W = 900;
    const H = 440;
    const c = createCanvas(W, H);
    const ctx = c.getContext('2d');

    // Fondo neutro
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, W, H);

    // Panel superior: simulación barra de tareas OSCURA Windows 11
    ctx.fillStyle = '#1c1f26';
    ctx.fillRect(30, 30, 840, 92);
    ctx.strokeStyle = '#334155';
    ctx.strokeRect(30, 30, 840, 92);

    ctx.fillStyle = '#94a3b8';
    ctx.font = 'bold 14px sans-serif';
    ctx.fillText('SIMULACION BARRA DE TAREAS OSCURA (Windows 11 - 24px / 32px / 48px)', 48, 56);

    const oldImg = fs.existsSync(oldPngPath) ? await loadImage(oldPngPath) : null;

    // Antes (izquierda)
    ctx.fillStyle = '#f87171';
    ctx.fillText('ANTES:', 48, 96);
    if (oldImg) {
        ctx.drawImage(oldImg, 120, 76, 24, 24);
        ctx.drawImage(oldImg, 165, 72, 32, 32);
        ctx.drawImage(oldImg, 220, 64, 48, 48);
    }

    // Después (derecha)
    ctx.fillStyle = '#34d399';
    ctx.fillText('DESPUES:', 420, 96);
    ctx.drawImage(renderIconCanvas(24), 515, 76, 24, 24);
    ctx.drawImage(renderIconCanvas(32), 560, 72, 32, 32);
    ctx.drawImage(renderIconCanvas(48), 615, 64, 48, 48);

    // Panel medio: simulación barra de tareas CLARA Windows 11
    ctx.fillStyle = '#e8edf5';
    ctx.fillRect(30, 140, 840, 92);
    ctx.strokeStyle = '#cbd5e1';
    ctx.strokeRect(30, 140, 840, 92);

    ctx.fillStyle = '#334155';
    ctx.fillText('SIMULACION BARRA DE TAREAS CLARA (Windows 11 - 24px / 32px / 48px)', 48, 166);

    ctx.fillStyle = '#dc2626';
    ctx.fillText('ANTES:', 48, 206);
    if (oldImg) {
        ctx.drawImage(oldImg, 120, 186, 24, 24);
        ctx.drawImage(oldImg, 165, 182, 32, 32);
        ctx.drawImage(oldImg, 220, 174, 48, 48);
    }

    ctx.fillStyle = '#059669';
    ctx.fillText('DESPUES:', 420, 206);
    ctx.drawImage(renderIconCanvas(24), 515, 186, 24, 24);
    ctx.drawImage(renderIconCanvas(32), 560, 182, 32, 32);
    ctx.drawImage(renderIconCanvas(48), 615, 174, 48, 48);

    // Panel inferior: vista ampliada 160x160 (Antes vs Después)
    ctx.fillStyle = '#94a3b8';
    ctx.fillText('VISTA AMPLIADA 160x160', 48, 265);
    if (oldImg) {
        ctx.drawImage(oldImg, 120, 272, 148, 148);
    }
    ctx.drawImage(renderIconCanvas(256), 515, 272, 148, 148);

    fs.writeFileSync(outPreviewPath, c.toBuffer('image/png'));
}

async function run() {
    const args = process.argv.slice(2);
    const previewOnly = args.includes('--preview');
    const backendDir = path.resolve(__dirname, '..');
    const repoRoot = path.resolve(backendDir, '..');
    const frontendPublic = path.join(repoRoot, 'american-pos-frontend', 'public');
    const backendPublic = path.join(backendDir, 'public');

    if (previewOnly) {
        const oldPng = args[args.indexOf('--old') + 1] || '';
        const outPreview = args[args.indexOf('--out') + 1] || path.join(backendDir, 'icon_preview.png');
        await generateComparisonPreview(oldPng, outPreview);
        console.log('PREVIEW_GENERATED:', outPreview);
        return;
    }

    const icoBuf = buildIcoBuffer([256, 128, 64, 48, 32, 24, 16]);
    const png512 = renderIconCanvas(512).toBuffer('image/png');
    const png256 = renderIconCanvas(256).toBuffer('image/png');
    const png192 = renderIconCanvas(192).toBuffer('image/png');

    // 1. Iconos principales de Desktop / Electron / NSIS / Favicon
    const icoTargets = [
        path.join(backendDir, 'build', 'icon.ico'),
        path.join(backendPublic, 'favicon.ico'),
        path.join(frontendPublic, 'favicon.ico')
    ];
    for (const target of icoTargets) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, icoBuf);
        console.log('WROTE ICO:', path.relative(repoRoot, target), `(${icoBuf.length} bytes)`);
    }

    // 2. Iconos PNG de app/PWA/splash/instalador PostgreSQL (sin tocar logos horizontales)
    const pngTargets = [
        [path.join(backendPublic, 'icon-512x512.png'), png512],
        [path.join(backendPublic, 'icon-192x192.png'), png192],
        [path.join(frontendPublic, 'icon-192x192.png'), png192],
        [path.join(backendPublic, 'assets', 'icon.png'), png256],
        [path.join(frontendPublic, 'assets', 'icon.png'), png256],
        [path.join(backendPublic, 'isaac-emblem.png'), png256],
        [path.join(frontendPublic, 'isaac-emblem.png'), png256],
        [path.join(backendPublic, 'isaac-emblem-dark.png'), png256],
        [path.join(frontendPublic, 'isaac-emblem-dark.png'), png256]
    ];
    for (const [target, buf] of pngTargets) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, buf);
        console.log('WROTE PNG:', path.relative(repoRoot, target), `(${buf.length} bytes)`);
    }
}

run().catch((err) => {
    console.error('Icon generation failed:', err);
    process.exit(1);
});
