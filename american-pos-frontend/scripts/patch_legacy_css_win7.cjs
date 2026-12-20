const fs = require('fs');
const path = require('path');

/**
 * Convierte un color hexadecimal (#rgb o #rrggbb) en tupla "r,g,b".
 */
function hexToRgbTuple(rawColor) {
    const clean = String(rawColor || '').trim().toLowerCase();
    if (clean === '#fff' || clean === 'white') return '255,255,255';
    if (clean === '#000' || clean === 'black') return '0,0,0';
    if (/^#[0-9a-f]{3}$/.test(clean)) {
        const r = parseInt(clean[1] + clean[1], 16);
        const g = parseInt(clean[2] + clean[2], 16);
        const b = parseInt(clean[3] + clean[3], 16);
        return `${r},${g},${b}`;
    }
    if (/^#[0-9a-f]{6}$/.test(clean)) {
        const r = parseInt(clean.slice(1, 3), 16);
        const g = parseInt(clean.slice(3, 5), 16);
        const b = parseInt(clean.slice(5, 7), 16);
        return `${r},${g},${b}`;
    }
    const rgbMatch = clean.match(/^rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})/);
    if (rgbMatch) {
        return `${rgbMatch[1]},${rgbMatch[2]},${rgbMatch[3]}`;
    }
    return null;
}

/**
 * Extrae el mapa de variables --color-* definidas en la hoja CSS.
 */
function extractCssColorMap(css) {
    const map = new Map([
        ['--color-white', '255,255,255'],
        ['--color-black', '0,0,0']
    ]);
    const varRegex = /(--color-[a-z0-9-]+)\s*:\s*([^;{}]+)/gi;
    let m;
    while ((m = varRegex.exec(css)) !== null) {
        const name = m[1].trim().toLowerCase();
        const val = m[2].trim();
        const tuple = hexToRgbTuple(val);
        if (tuple) {
            map.set(name, tuple);
        }
    }
    return map;
}

/**
 * Convierte expresiones color-mix(in oklab|lab|srgb, <color> <pct>%, transparent)
 * en rgba(r,g,b,alpha) o rgba(var(--app-primary-*-rgb),alpha) compatibles con Chromium 108 (Win 7/8).
 */
function replaceInlineColorMix(cssChunk, colorMap) {
    let replacements = 0;
    const out = cssChunk.replace(
        /color-mix\(\s*in\s+(?:oklab|lab|srgb|lch|oklch)\s*,\s*(var\(\s*--color-[a-z0-9-]+\s*\)|#[0-9a-f]{3,6}|rgba?\([^)]+\)|white|black)\s+([0-9.]+)%\s*,\s*transparent\s*\)/gi,
        (full, colorToken, pctStr) => {
            const pct = parseFloat(pctStr);
            if (!Number.isFinite(pct)) return full;
            const alpha = Number((Math.max(0, Math.min(100, pct)) / 100).toFixed(4));
            const token = String(colorToken || '').trim();

            // 1. Variable de color primario dinámico del tema (--color-primary-500 -> var(--app-primary-500-rgb))
            const primaryVarMatch = token.match(/^var\(\s*--color-primary-(\d+)\s*\)$/i);
            if (primaryVarMatch) {
                replacements += 1;
                return `rgba(var(--app-primary-${primaryVarMatch[1]}-rgb),${alpha})`;
            }

            // 2. Variable Tailwind estática (--color-slate-900, --color-white, etc.)
            const stdVarMatch = token.match(/^var\(\s*(--color-[a-z0-9-]+)\s*\)$/i);
            if (stdVarMatch) {
                const key = stdVarMatch[1].toLowerCase();
                const tuple = colorMap.get(key);
                if (tuple) {
                    replacements += 1;
                    return `rgba(${tuple},${alpha})`;
                }
            }

            // 3. Literal hex / rgb / white / black
            const literalTuple = hexToRgbTuple(token);
            if (literalTuple) {
                replacements += 1;
                return `rgba(${literalTuple},${alpha})`;
            }

            return full;
        }
    );

    // 4. Desenvolver color-mix anidado de sombras Tailwind v4 (soporta rgba con var(...) interno):
    //    color-mix(in oklab, rgba(...) var(--tw-shadow-alpha), transparent) -> rgba(...)
    const flattenedShadows = out.replace(
        /color-mix\(\s*in\s+(?:oklab|lab|srgb)\s*,\s*(rgba\((?:[^()]+|\([^)]*\))+\))\s+var\(--tw-shadow-alpha\)\s*,\s*transparent\s*\)/gi,
        (_full, innerRgba) => {
            replacements += 1;
            return innerRgba;
        }
    );

    return { css: flattenedShadows, replacements };
}

/**
 * Desenvuelve bloques `@supports (color: color-mix(...)) { ... }` una vez que sus reglas
 * han sido convertidas a `rgba(...)` para que Chromium 108 aplique las opacidades reales.
 * Usa un escaneo de llaves balanceadas para manejar bloques anidados con total seguridad.
 */
function unwrapConvertedSupportsBlocks(css, colorMap) {
    const markerRegex = /@supports\s*\(\s*color\s*:\s*color-mix\([^)]*\)\s*\)\s*\{/gi;
    let cursor = 0;
    let result = '';
    let unwrappedBlocks = 0;
    let totalReplacements = 0;

    while (cursor < css.length) {
        markerRegex.lastIndex = cursor;
        const match = markerRegex.exec(css);
        if (!match) {
            result += css.slice(cursor);
            break;
        }

        const startIdx = match.index;
        const bodyStart = startIdx + match[0].length;

        // Buscar llave de cierre balanceada correspondiente al bloque @supports
        let depth = 1;
        let idx = bodyStart;
        while (idx < css.length && depth > 0) {
            const ch = css[idx];
            if (ch === '{') depth += 1;
            else if (ch === '}') depth -= 1;
            idx += 1;
        }

        if (depth !== 0) {
            // Bloque malformado; conservar sin romper la hoja
            result += css.slice(cursor);
            break;
        }

        const innerCss = css.slice(bodyStart, idx - 1);
        const converted = replaceInlineColorMix(innerCss, colorMap);
        totalReplacements += converted.replacements;

        result += css.slice(cursor, startIdx);

        // Si ya no queda ningún color-mix() sin resolver dentro del bloque, quitar el @supports
        // para que Chromium 108 (que evalúa @supports color-mix como false) aplique las reglas rgba()
        if (converted.replacements > 0 && !/color-mix\(/i.test(converted.css)) {
            result += converted.css;
            unwrappedBlocks += 1;
        } else {
            // Conservar @supports original (p.ej. ::placeholder con currentcolor) sin romper CSS
            result += css.slice(startIdx, idx);
        }

        cursor = idx;
    }

    return { css: result, unwrappedBlocks, totalReplacements };
}

/**
 * Inyecta fallback `vh` inmediatamente antes de declaraciones `(min-|max-)?height` con `dvh`
 * para WebViews Android < 108 (minSdkVersion=24) y Electron 22 / Chromium 108.
 */
function addDvhFallbacks(css) {
    let dvhFallbacksAdded = 0;
    const out = css.replace(
        /(^|[;{])\s*((?:min-|max-)?height)\s*:\s*([^;{}]*?\d+(?:\.\d+)?dvh[^;{}]*)/gi,
        (full, sep, prop, val) => {
            const vhVal = val.replace(/(\d+(?:\.\d+)?)dvh\b/gi, '$1vh');
            if (vhVal === val) return full;
            dvhFallbacksAdded += 1;
            return `${sep}${prop}:${vhVal};${prop}:${val}`;
        }
    );
    return { css: out, dvhFallbacksAdded };
}

/**
 * Post-procesa una hoja CSS completa de Tailwind v4 para máxima compatibilidad visual en
 * Electron 22 / Chromium 108 (Windows 7 / 8 / 8.1) y Android WebView API 24+.
 */
function patchLegacyCssForChromium108(css) {
    const colorMap = extractCssColorMap(css);
    const beforeCount = (css.match(/color-mix\(/gi) || []).length;

    const unwrapped = unwrapConvertedSupportsBlocks(css, colorMap);
    const inlinePass = replaceInlineColorMix(unwrapped.css, colorMap);
    const dvhPass = addDvhFallbacks(inlinePass.css);
    const afterCount = (dvhPass.css.match(/color-mix\(/gi) || []).length;

    return {
        css: dvhPass.css,
        stats: {
            colorVarsIndexed: colorMap.size,
            colorMixBefore: beforeCount,
            colorMixAfter: afterCount,
            unwrappedSupportsBlocks: unwrapped.unwrappedBlocks,
            inlineReplacements: unwrapped.totalReplacements + inlinePass.replacements,
            dvhFallbacksAdded: dvhPass.dvhFallbacksAdded
        }
    };
}

function patchCssDirectory(assetsDir) {
    const resolvedDir = path.resolve(assetsDir);
    if (!fs.existsSync(resolvedDir)) {
        throw new Error(`Directorio CSS no encontrado: ${resolvedDir}`);
    }
    const files = fs.readdirSync(resolvedDir).filter((f) => f.endsWith('.css'));
    const summary = [];
    for (const file of files) {
        const fullPath = path.join(resolvedDir, file);
        const raw = fs.readFileSync(fullPath, 'utf8');
        const { css, stats } = patchLegacyCssForChromium108(raw);
        if (css !== raw) {
            fs.writeFileSync(fullPath, css, 'utf8');
        }
        summary.push({ file, ...stats });
    }
    return summary;
}

if (require.main === module) {
    const targetDir = process.argv[2];
    if (!targetDir) {
        console.error('Uso: node patch_legacy_css_win7.cjs <directorio-assets-css>');
        process.exit(1);
    }
    const summary = patchCssDirectory(targetDir);
    for (const row of summary) {
        console.log(
            `[Legacy Win7 CSS] ${row.file}: color-mix ${row.colorMixBefore} -> ${row.colorMixAfter} ` +
            `(unwrapped @supports: ${row.unwrappedSupportsBlocks}, rgba replacements: ${row.inlineReplacements})`
        );
    }
}

module.exports = {
    hexToRgbTuple,
    extractCssColorMap,
    addDvhFallbacks,
    patchLegacyCssForChromium108,
    patchCssDirectory
};
