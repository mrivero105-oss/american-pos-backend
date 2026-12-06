import { escapeHtml } from './escapeHtml';

/**
 * Imprime un documento HTML completo usando un <iframe> oculto en lugar de window.open('', '_blank'),
 * evitando el bloqueo de popups y setWindowOpenHandler en la app de escritorio Electron.
 *
 * @param {string} html Contenido HTML completo del documento a imprimir
 * @param {{ delayMs?: number }} [options]
 * @returns {Promise<void>}
 */
export function printHtmlDocument(html, { delayMs = 250 } = {}) {
    return new Promise((resolve) => {
        if (typeof document === 'undefined' || !document.body) {
            resolve();
            return;
        }

        const iframe = document.createElement('iframe');
        iframe.style.position = 'fixed';
        iframe.style.right = '0';
        iframe.style.bottom = '0';
        iframe.style.width = '0';
        iframe.style.height = '0';
        iframe.style.border = '0';
        iframe.style.visibility = 'hidden';
        iframe.setAttribute('aria-hidden', 'true');
        document.body.appendChild(iframe);

        let printed = false;
        let cleaned = false;

        const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            try {
                iframe.remove();
            } catch {
                // ignore DOM cleanup failure
            }
            resolve();
        };

        const safetyTimer = setTimeout(cleanup, 60000);

        const triggerPrint = () => {
            if (printed) return;
            printed = true;
            setTimeout(() => {
                try {
                    const win = iframe.contentWindow;
                    if (!win) {
                        clearTimeout(safetyTimer);
                        cleanup();
                        return;
                    }
                    win.addEventListener('afterprint', () => {
                        clearTimeout(safetyTimer);
                        cleanup();
                    }, { once: true });
                    win.focus();
                    win.print();
                    setTimeout(() => {
                        clearTimeout(safetyTimer);
                        cleanup();
                    }, 1500);
                } catch {
                    clearTimeout(safetyTimer);
                    cleanup();
                }
            }, Math.max(0, Number(delayMs) || 0));
        };

        iframe.onload = triggerPrint;

        try {
            const doc = iframe.contentDocument || iframe.contentWindow?.document;
            if (!doc) {
                clearTimeout(safetyTimer);
                cleanup();
                return;
            }
            doc.open();
            doc.write(String(html || ''));
            doc.close();
        } catch {
            clearTimeout(safetyTimer);
            cleanup();
            return;
        }

        // Fallback en caso de que el navegador no dispare onload tras document.close()
        setTimeout(triggerPrint, Math.max(250, Number(delayMs) || 0));
    });
}

/**
 * Imprime una URL de objeto/blob (PDF o imagen) mediante <iframe> oculto compatible con Electron.
 *
 * @param {string} url URL autenticada o blob: de la factura/documento
 * @param {{ isPdf?: boolean, title?: string }} [options]
 * @returns {Promise<void>}
 */
export function printBlobUrl(url, { isPdf = false, title = 'Imprimir Documento - Isaac POS' } = {}) {
    if (!url || typeof document === 'undefined' || !document.body) {
        return Promise.resolve();
    }

    if (isPdf) {
        return new Promise((resolve) => {
            const iframe = document.createElement('iframe');
            iframe.style.position = 'fixed';
            iframe.style.right = '0';
            iframe.style.bottom = '0';
            iframe.style.width = '0';
            iframe.style.height = '0';
            iframe.style.border = '0';
            iframe.style.visibility = 'hidden';
            iframe.setAttribute('aria-hidden', 'true');

            let cleaned = false;
            const cleanup = () => {
                if (cleaned) return;
                cleaned = true;
                try { iframe.remove(); } catch { /* noop */ }
                resolve();
            };

            const safetyTimer = setTimeout(cleanup, 60000);
            iframe.onload = () => {
                setTimeout(() => {
                    try {
                        const win = iframe.contentWindow;
                        if (win) {
                            win.addEventListener('afterprint', () => {
                                clearTimeout(safetyTimer);
                                cleanup();
                            }, { once: true });
                            win.focus();
                            win.print();
                        }
                    } catch {
                        // noop
                    } finally {
                        setTimeout(() => {
                            clearTimeout(safetyTimer);
                            cleanup();
                        }, 1500);
                    }
                }, 350);
            };
            iframe.onerror = () => {
                clearTimeout(safetyTimer);
                cleanup();
            };
            iframe.src = url;
            document.body.appendChild(iframe);
        });
    }

    const safeTitle = escapeHtml(title);
    const safeSrc = escapeHtml(String(url));
    const html = `<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8" />
    <title>${safeTitle}</title>
    <style>
        body { margin: 0; display: flex; align-items: center; justify-content: center; background: #fff; }
        img { max-width: 100%; max-height: 100vh; height: auto; object-fit: contain; }
        @page { margin: 5mm; }
    </style>
</head>
<body>
    <img src="${safeSrc}" alt="${safeTitle}" />
</body>
</html>`;
    return printHtmlDocument(html, { delayMs: 300 });
}
