/**
 * Universal Mobile Printer Service
 * Supports:
 *  1. Direct Native Android Bluetooth RFCOMM SPP (via PosNativeHardware)
 *  2. LAN / Wi-Fi Thermal Network Printers (TCP 9100 via /settings/print-network-raw)
 *  3. Web Bluetooth API (BLE GATT with proper writeWithoutResponse capability check)
 *  4. Android RawBT Intent Protocol (CP858 Base64)
 *  5. Silent Iframe Web Print (fallback without blank popup windows)
 */

import { Capacitor } from '@capacitor/core';
import { formatSaleToEscPos, encodeEscPosCp858, ESC_INIT_CP858, GS_CUT } from '../utils/escposFormatter';
import api, { PosNativeHardware } from './api';

const PRINT_QUEUE_STORAGE_KEY = 'pos_mobile_print_queue_v1';
const MAX_PERSISTED_PRINT_JOBS = 12;

class MobilePrinterService {
    constructor() {
        this.bluetoothDevice = null;
        this.characteristic = null;
        this.isBluetoothConnecting = false;
        this.printQueue = this.loadPersistedQueue();
        this.isProcessingQueue = false;
        this.queueListeners = new Set();
    }

    loadPersistedQueue() {
        try {
            if (typeof localStorage === 'undefined') return [];
            const raw = localStorage.getItem(PRINT_QUEUE_STORAGE_KEY);
            if (!raw) return [];
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed)) return [];
            return parsed
                .filter((j) => j && j.id && j.options)
                .slice(-MAX_PERSISTED_PRINT_JOBS)
                .map((j) => ({
                    ...j,
                    // Si la app se cerró mientras imprimía, marcar como fallido para reintento explícito sin duplicar papel automáticamente
                    status: j.status === 'printing' ? 'failed' : j.status,
                    error: j.status === 'printing' ? 'Interrumpido al cerrar la app (toca para reintentar)' : j.error
                }));
        } catch {
            return [];
        }
    }

    persistQueue() {
        try {
            if (typeof localStorage === 'undefined') return;
            const compact = this.printQueue.slice(-MAX_PERSISTED_PRINT_JOBS).map((j) => {
                const { htmlContent: _omitHtml, ...safeOptions } = j.options || {};
                return {
                    id: j.id,
                    invoiceNumber: j.invoiceNumber,
                    status: j.status,
                    retries: j.retries,
                    maxRetries: j.maxRetries,
                    createdAt: j.createdAt,
                    error: j.error,
                    options: safeOptions
                };
            });
            localStorage.setItem(PRINT_QUEUE_STORAGE_KEY, JSON.stringify(compact));
        } catch {
            // Quota o modo privado
        }
    }

    /**
     * Check if Web Bluetooth is supported in the current browser
     */
    isBluetoothSupported() {
        return typeof navigator !== 'undefined' && 'bluetooth' in navigator;
    }

    /**
     * Devuelve un resumen de la impresora activa configurada (Wi-Fi TCP 9100, Bluetooth o RawBT)
     * para reimpresión en 1 toque y feedback visual en el POS móvil.
     */
    getActivePrinterSummary() {
        try {
            let savedCfg = {};
            const rawCfg = typeof localStorage !== 'undefined' ? localStorage.getItem('pos_printer_config') : null;
            if (rawCfg) savedCfg = JSON.parse(rawCfg) || {};

            if (savedCfg.type === 'usb' && (savedCfg.usbDeviceName || savedCfg.usbVendorId)) {
                const usbLabel = String(savedCfg.usbName || savedCfg.usbDeviceName || 'Impresora USB-OTG').trim();
                return {
                    configured: true,
                    mode: 'usb',
                    label: `USB: ${usbLabel}`,
                    target: savedCfg.usbDeviceName || `${savedCfg.usbVendorId}:${savedCfg.usbProductId}`,
                    vendorId: Number(savedCfg.usbVendorId) || 0,
                    productId: Number(savedCfg.usbProductId) || 0
                };
            }

            if (savedCfg.type === 'network' && savedCfg.ip && String(savedCfg.ip).trim()) {
                const ip = String(savedCfg.ip).trim();
                const port = Number(savedCfg.port) || 9100;
                return {
                    configured: true,
                    mode: 'network',
                    label: `LAN: ${ip}:${port}`,
                    target: ip,
                    port
                };
            }

            const btAddress = String(
                savedCfg.btAddress ||
                (typeof localStorage !== 'undefined' ? (localStorage.getItem('pos_mobile_bt_printer') || localStorage.getItem('pos_mobile_bt_printer_last')) : '') ||
                ''
            ).trim();
            if (btAddress) {
                const btName = String(
                    savedCfg.btName ||
                    (typeof localStorage !== 'undefined' ? localStorage.getItem('pos_mobile_bt_printer_name') : '') ||
                    ''
                ).trim();
                return {
                    configured: true,
                    mode: 'bluetooth',
                    label: `BT: ${btName || btAddress}`,
                    target: btAddress,
                    name: btName || btAddress
                };
            }

            const mobileMode = typeof localStorage !== 'undefined' ? localStorage.getItem('pos_mobile_print_mode') : '';
            if (mobileMode === 'RAWBT') {
                return {
                    configured: true,
                    mode: 'rawbt',
                    label: 'RawBT Android',
                    target: 'rawbt'
                };
            }
        } catch {
            // Ignorar errores de parseo en localStorage restringido
        }
        return {
            configured: false,
            mode: null,
            label: 'Sin impresora configurada',
            target: null
        };
    }

    /**
     * Convert string or Uint8Array to raw CP858 Uint8Array bytes
     */
    toEscPosBytes(escPosData) {
        if (escPosData instanceof Uint8Array) {
            return escPosData;
        }
        if (typeof escPosData === 'string') {
            return encodeEscPosCp858(escPosData);
        }
        return new Uint8Array(escPosData || []);
    }

    /**
     * Connect to a Bluetooth ESC/POS printer (requires direct user gesture in browser)
     */
    async connectBluetooth() {
        if (!this.isBluetoothSupported()) {
            throw new Error('Web Bluetooth no está soportado en este navegador. Utiliza Google Chrome en Android.');
        }

        this.isBluetoothConnecting = true;
        try {
            const optionalServices = [
                '000018f0-0000-1000-8000-00805f9b34fb', // Standard Printer Service
                'e7810a71-73ae-499d-8c15-faa9aef0c3f2', // Pos-58/80
                '49535343-fe7d-4ae5-8fa9-9fafd205e455', // ISSC SPP
                '0000ff00-0000-1000-8000-00805f9b34fb',
                '0000fee7-0000-1000-8000-00805f9b34fb',
                '0000fff0-0000-1000-8000-00805f9b34fb'
            ];

            const device = await navigator.bluetooth.requestDevice({
                acceptAllDevices: true,
                optionalServices
            });

            this.bluetoothDevice = device;

            device.addEventListener('gattserverdisconnected', () => {
                console.log('[BluetoothPrinter] Dispositivo desconectado');
                this.characteristic = null;
            });

            const server = await device.gatt.connect();

            for (const serviceUuid of optionalServices) {
                try {
                    const service = await server.getPrimaryService(serviceUuid);
                    const characteristics = await service.getCharacteristics();
                    for (const char of characteristics) {
                        if (char.properties.write || char.properties.writeWithoutResponse) {
                            this.characteristic = char;
                            break;
                        }
                    }
                    if (this.characteristic) break;
                } catch { /* Servicio GATT opcional no presente en este dispositivo */ }
            }

            if (!this.characteristic) {
                const services = await server.getPrimaryServices().catch(() => []);
                for (const service of services) {
                    const characteristics = await service.getCharacteristics().catch(() => []);
                    for (const char of characteristics) {
                        if (char.properties.write || char.properties.writeWithoutResponse) {
                            this.characteristic = char;
                            break;
                        }
                    }
                    if (this.characteristic) break;
                }
            }

            if (!this.characteristic) {
                throw new Error('No se encontró un canal de escritura compatible en la impresora Bluetooth.');
            }

            return {
                name: device.name || 'Impresora Bluetooth',
                id: device.id,
                connected: true
            };
        } finally {
            this.isBluetoothConnecting = false;
        }
    }

    /**
     * Print binary ESC/POS data directly over Web Bluetooth (BLE)
     * Checks characteristic.properties.writeWithoutResponse before choosing write method.
     * Avoids calling requestDevice() without user gesture when invoked from background spooler.
     */
    async printBluetooth(escPosData, { allowConnectPrompt = true, chunkSize = null } = {}) {
        if (!this.characteristic || !this.bluetoothDevice?.gatt?.connected) {
            if (!allowConnectPrompt) {
                throw new Error('Impresora Web Bluetooth desconectada. Conéctala manualmente desde Configuración de Impresora.');
            }
            await this.connectBluetooth();
        }

        if (!this.characteristic) {
            throw new Error('Impresora Bluetooth no conectada');
        }

        const bytes = this.toEscPosBytes(escPosData);
        const supportsWriteWithoutResponse = Boolean(
            this.characteristic.properties?.writeWithoutResponse &&
            typeof this.characteristic.writeValueWithoutResponse === 'function'
        );
        const supportsWriteWithResponse = typeof this.characteristic.writeValueWithResponse === 'function';

        let configuredChunk = Number(chunkSize || 0);
        if (!configuredChunk && typeof localStorage !== 'undefined') {
            try {
                configuredChunk = Number(localStorage.getItem('pos_ble_chunk_size') || 0);
            } catch { /* noop */ }
        }
        // Default 20 bytes (MTU ATT 23 universal compatible con el 100% de impresoras térmicas BLE)
        const CHUNK_SIZE = Math.max(20, Math.min(244, configuredChunk || 20));
        for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
            const chunk = bytes.slice(i, i + CHUNK_SIZE);
            if (supportsWriteWithoutResponse) {
                await this.characteristic.writeValueWithoutResponse(chunk);
            } else if (supportsWriteWithResponse) {
                await this.characteristic.writeValueWithResponse(chunk);
            } else {
                await this.characteristic.writeValue(chunk);
            }
            await new Promise(resolve => setTimeout(resolve, 20));
        }

        return true;
    }

    getNativePlugin() {
        if (typeof window !== 'undefined' && window.Capacitor?.Plugins?.PosNativeHardware) {
            return window.Capacitor.Plugins.PosNativeHardware;
        }
        return PosNativeHardware;
    }

    /**
     * Print binary ESC/POS data to a LAN/Wi-Fi thermal printer (TCP 9100).
     * En Android nativo intenta primero socket TCP directo anti-SSRF (funciona incluso con la PC apagada)
     * y hace fallback transparente al relay backend /settings/print-network-raw.
     */
    async printNetwork(ip, port = 9100, escPosData) {
        const cleanIp = String(ip || '').trim();
        if (!cleanIp) {
            throw new Error('IP de impresora de red no configurada.');
        }
        const safePort = Number(port) || 9100;
        const bytes = this.toEscPosBytes(escPosData);
        const dataBase64 = this.toBase64(bytes);

        const nativePlugin = this.getNativePlugin();
        if (this.isNativePlatform() && typeof nativePlugin?.printNetworkTcp === 'function') {
            try {
                const nativeRes = await nativePlugin.printNetworkTcp({
                    ip: cleanIp,
                    port: safePort,
                    data: dataBase64
                });
                if (nativeRes?.success) {
                    return true;
                }
            } catch (tcpErr) {
                console.warn('[NativePrinter] TCP directo falló, intentando relay PC:', tcpErr?.message || tcpErr);
            }
        }

        const res = await api.post('/settings/print-network-raw', {
            ip: cleanIp,
            port: safePort,
            dataBase64
        }, { timeout: 6000 });
        if (!res.data?.success) {
            throw new Error(res.data?.error || 'La impresora de red no confirmó el trabajo.');
        }
        return true;
    }

    /**
     * Print via Android RawBT intent (solo en navegador web Android; bloqueado en Capacitor WebView
     * donde redirigir window.location.href a rawbt: rompe la pantalla con ERR_UNKNOWN_URL_SCHEME).
     */
    printRawBT(escPosData) {
        if (this.isNativePlatform()) {
            console.warn('[MobilePrinter] RawBT URI deshabilitado en Capacitor nativo para evitar ERR_UNKNOWN_URL_SCHEME.');
            return false;
        }
        const bytes = this.toEscPosBytes(escPosData);
        const base64 = this.toBase64(bytes);
        const rawbtUrl = `rawbt:data:base64,${base64}`;
        window.location.href = rawbtUrl;
        return true;
    }

    /**
     * Print plain formatted report/ticket text (e.g. X/Z report) using CP858 ESC/POS
     */
    async printRawEscPosText(plainText, options = {}) {
        const text = String(plainText || '');
        if (!text.trim()) {
            throw new Error('No hay contenido para imprimir.');
        }

        const escPosPayload = `${ESC_INIT_CP858}${text}\n\n\n${GS_CUT}`;
        const bytes = encodeEscPosCp858(escPosPayload);

        // 1. Verificar configuración de impresora de red local
        let printerCfg = {};
        try {
            printerCfg = JSON.parse(localStorage.getItem('pos_printer_config') || '{}');
        } catch { /* Sin config JSON previa */ }

        if (printerCfg.type === 'usb' && this.isNativePlatform()) {
            return await this.printUsb(bytes, {
                deviceName: printerCfg.usbDeviceName || '',
                vendorId: Number(printerCfg.usbVendorId) || 0,
                productId: Number(printerCfg.usbProductId) || 0
            });
        }

        if (printerCfg.type === 'network' && printerCfg.ip) {
            return await this.printNetwork(printerCfg.ip, printerCfg.port || 9100, bytes);
        }

        // 2. Nativo Capacitor Android (RFCOMM SPP + BLE GATT automático)
        if (this.isNativePlatform()) {
            const targetMac = options.address ||
                printerCfg.btAddress ||
                printerCfg.address ||
                localStorage.getItem('pos_mobile_bt_printer') ||
                localStorage.getItem('pos_mobile_bt_printer_last') || '';
            const rawTransport = String(options.transport || printerCfg.btTransport || localStorage.getItem('pos_mobile_bt_transport') || 'auto').toLowerCase();
            const transport = rawTransport === 'ble' ? 'ble' : (rawTransport === 'classic' ? 'classic' : 'auto');

            if (targetMac) {
                const res = await this.getNativePlugin().printBluetooth({
                    address: targetMac,
                    data: this.toBase64(bytes),
                    transport
                });
                if (res?.success) return true;
            }
        }

        // 3. Web Bluetooth si ya está emparejado o con permiso interactivo
        if (this.isBluetoothSupported() && (this.characteristic || options.allowConnectPrompt !== false)) {
            try {
                return await this.printBluetooth(bytes, { allowConnectPrompt: options.allowConnectPrompt !== false });
            } catch (btErr) {
                console.warn('[MobilePrinter] Error Web Bluetooth en printRawEscPosText:', btErr?.message);
            }
        }

        // 4. Android RawBT (solo fuera de Capacitor nativo)
        if (!this.isNativePlatform() && typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)) {
            return this.printRawBT(bytes);
        }

        if (this.isNativePlatform()) {
            throw new Error('No hay impresora térmica Bluetooth o de red configurada en Ajustes.');
        }

        // 5. Fallback silencioso por Iframe con texto monoespaciado
        const escapedHtml = text
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
        const html = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;padding:8px;font-family:monospace;font-size:12px;white-space:pre-wrap;}</style></head><body>${escapedHtml}</body></html>`;
        return await this.printIframe(html);
    }

    /**
     * Print HTML content invisibly via iframe
     */
    printIframe(htmlContent) {
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.printSilent === 'function') {
            const activePrinter = (typeof localStorage !== 'undefined' ? localStorage.getItem('pos_station_printer') : '') || '';
            return window.electronAPI.printSilent(htmlContent, activePrinter);
        }

        return new Promise((resolve) => {
            const iframe = document.createElement('iframe');
            iframe.setAttribute('sandbox', 'allow-modals allow-same-origin');
            iframe.style.position = 'fixed';
            iframe.style.top = '-9999px';
            iframe.style.left = '-9999px';
            iframe.style.width = '0px';
            iframe.style.height = '0px';
            iframe.style.border = '0';
            iframe.style.visibility = 'hidden';
            document.body.appendChild(iframe);

            const doc = iframe.contentWindow.document;
            doc.open();
            doc.write(htmlContent);
            doc.close();

            iframe.contentWindow.focus();
            setTimeout(() => {
                try {
                    iframe.contentWindow.print();
                } catch (e) {
                    console.error('[MobilePrinter] Error triggering print:', e);
                }
                setTimeout(() => {
                    try {
                        iframe.remove();
                    } catch { /* nodo ya desprendido */ }
                    resolve(true);
                }, 1000);
            }, 300);
        });
    }

    /**
     * Check if running inside Capacitor native mobile application
     */
    isNativePlatform() {
        return typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform();
    }

    /**
     * Get paired Bluetooth printers (Native Android)
     */
    async getPairedPrinters() {
        if (this.isNativePlatform()) {
            try {
                const res = await this.getNativePlugin().getPairedPrinters();
                return res?.printers || [];
            } catch (err) {
                console.warn('[NativePrinter] Error getting paired printers:', err);
                return [];
            }
        }
        return [];
    }

    /**
     * Lista impresoras térmicas conectadas por cable USB-OTG (Android Nativo UsbManager).
     */
    async listUsbPrinters() {
        if (!this.isNativePlatform()) return [];
        const nativePlugin = this.getNativePlugin();
        if (typeof nativePlugin?.listUsbPrinters === 'function') {
            const res = await nativePlugin.listUsbPrinters();
            return Array.isArray(res?.printers) ? res.printers : [];
        }
        return [];
    }

    /**
     * Imprime bytes ESC/POS directamente por cable USB-OTG (Bulk OUT).
     */
    async printUsb(escPosData, { deviceName = '', vendorId = 0, productId = 0 } = {}) {
        if (!this.isNativePlatform()) {
            throw new Error('La impresión USB-OTG directa solo está disponible en el APK nativo Android.');
        }
        const nativePlugin = this.getNativePlugin();
        if (typeof nativePlugin?.printUsb !== 'function') {
            throw new Error('Tu versión de APK no incluye el controlador USB-OTG; actualiza el APK.');
        }
        const bytes = this.toEscPosBytes(escPosData);
        const res = await nativePlugin.printUsb({
            deviceName: String(deviceName || ''),
            vendorId: Number(vendorId) || 0,
            productId: Number(productId) || 0,
            data: this.toBase64(bytes)
        });
        if (!res?.success) {
            throw new Error('La impresora USB-OTG no confirmó la impresión.');
        }
        return true;
    }

    /**
     * Active Bluetooth Classic + BLE Discovery (Android 12+ BLUETOOTH_SCAN sin GPS)
     */
    async discoverBluetoothPrinters({ durationMs = 4500 } = {}) {
        if (!this.isNativePlatform()) {
            return [];
        }
        const nativePlugin = this.getNativePlugin();
        if (typeof nativePlugin?.discoverBluetoothPrinters === 'function') {
            const res = await nativePlugin.discoverBluetoothPrinters({ durationMs });
            return res?.printers || [];
        }
        return await this.getPairedPrinters();
    }

    /**
     * Convert string (CP858-encoded) or Uint8Array to base64 preserving raw ESC/POS byte values
     */
    toBase64(data) {
        const bytes = this.toEscPosBytes(data);
        let binary = '';
        for (let i = 0; i < bytes.length; i++) {
            binary += String.fromCharCode(bytes[i]);
        }
        if (typeof window !== 'undefined' && typeof window.btoa === 'function') {
            return window.btoa(binary);
        }
        if (typeof btoa === 'function') {
            return btoa(binary);
        }
        return '';
    }

    /**
     * Complete Universal Print Dispatcher for Mobile
     */
    async printSaleMobile({ sale, businessSettings, exchangeRate, currencyMode, paymentMethods, htmlContent, _fromSpooler = false }) {
        // 1. If Electron environment, let Electron handle it
        if (window.electronAPI && businessSettings?.printerName) {
            return false; // Hand off to desktop driver
        }

        // 2. Generate ESC/POS commands
        const escPosContent = formatSaleToEscPos(
            sale,
            businessSettings,
            exchangeRate,
            currencyMode,
            paymentMethods
        );

        // 2.5. Si hay impresora USB-OTG o de red TCP configurada explícitamente, despachar por su transporte
        // y propagar errores reales (nunca ocultarlos cayendo en silencio a Bluetooth/return false).
        let configuredPrinterCfg = {};
        try {
            configuredPrinterCfg = JSON.parse(localStorage.getItem('pos_printer_config') || '{}') || {};
        } catch {
            configuredPrinterCfg = {};
        }
        if (configuredPrinterCfg.type === 'usb' && this.isNativePlatform()) {
            return await this.printUsb(escPosContent, {
                deviceName: configuredPrinterCfg.usbDeviceName || '',
                vendorId: Number(configuredPrinterCfg.usbVendorId) || 0,
                productId: Number(configuredPrinterCfg.usbProductId) || 0
            });
        }
        if (configuredPrinterCfg.type === 'network' && configuredPrinterCfg.ip) {
            return await this.printNetwork(configuredPrinterCfg.ip, configuredPrinterCfg.port || 9100, escPosContent);
        }

        // 3. Direct Native Capacitor Android Hardware Plugin (RFCOMM SPP + BLE GATT auto)
        if (this.isNativePlatform()) {
            try {
                let savedCfg = {};
                try {
                    savedCfg = JSON.parse(localStorage.getItem('pos_printer_config') || '{}');
                } catch { /* Sin config JSON previa */ }

                const targetMac = businessSettings?.printerMac ||
                    savedCfg.btAddress ||
                    localStorage.getItem('pos_mobile_bt_printer') ||
                    localStorage.getItem('pos_mobile_bt_printer_last') || '';
                const rawTransport = String(savedCfg.btTransport || localStorage.getItem('pos_mobile_bt_transport') || 'auto').toLowerCase();
                const transport = rawTransport === 'ble' ? 'ble' : (rawTransport === 'classic' ? 'classic' : 'auto');

                if (targetMac) {
                    const base64Data = this.toBase64(escPosContent);
                    console.log('[NativePrinter] Direct BT print to:', targetMac, 'transport:', transport);
                    const result = await this.getNativePlugin().printBluetooth({
                        address: targetMac,
                        data: base64Data,
                        transport
                    });
                    if (result?.success) {
                        localStorage.setItem('pos_mobile_bt_printer_last', targetMac);
                        return true;
                    }
                    throw new Error(result?.error || result?.message || 'Error de transmisión con impresora térmica Bluetooth');
                }
            } catch (nativeErr) {
                console.warn('[NativePrinter] Native socket printing failed:', nativeErr);
                // Propagar el error real cuando hay transporte nativo activo para habilitar los reintentos del spooler
                throw nativeErr;
            }
        }

        // 4. Check selected print mode
        const mobileMode = businessSettings?.mobilePrintMode || localStorage.getItem('pos_mobile_print_mode') || 'BLUETOOTH';

        if (mobileMode === 'RAWBT' && !this.isNativePlatform()) {
            return this.printRawBT(escPosContent);
        }

        if (mobileMode === 'BLUETOOTH' && this.isBluetoothSupported()) {
            try {
                return await this.printBluetooth(escPosContent, { allowConnectPrompt: !_fromSpooler });
            } catch (err) {
                console.warn('[MobilePrinter] Bluetooth print error:', err);
                if (!this.isNativePlatform() && /Android/i.test(navigator.userAgent)) {
                    return this.printRawBT(escPosContent);
                }
            }
        }

        // En Capacitor nativo sin impresora BT/LAN configurada, nunca abrir printIframe/rawbt destructivo
        if (this.isNativePlatform()) {
            return false;
        }

        // 5. Default Fallback: Silent Iframe
        if (!htmlContent) {
            return false;
        }
        return await this.printIframe(htmlContent);
    }

    /**
     * Asynchronous Background Spooler: Enqueue a sale to print in background without blocking UI
     */
    enqueueSalePrint(printJobOptions) {
        const jobId = `job_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
        const job = {
            id: jobId,
            options: { ...printJobOptions, _fromSpooler: true },
            invoiceNumber: printJobOptions?.sale?.invoiceNumber || 'Ticket',
            status: 'queued',
            retries: 0,
            maxRetries: 2,
            createdAt: Date.now(),
            error: null
        };

        this.printQueue.push(job);
        this.notifyQueueChange();

        setTimeout(() => {
            this.processQueue().catch(err => {
                console.warn('[PrintSpooler] Error en hilo de fondo:', err);
            });
        }, 10);

        return { queued: true, jobId };
    }

    /**
     * Asynchronous FIFO queue consumer
     */
    async processQueue() {
        if (this.isProcessingQueue) return;
        this.isProcessingQueue = true;
        this.notifyQueueChange();

        try {
            while (this.printQueue.some(j => j.status === 'queued')) {
                const job = this.printQueue.find(j => j.status === 'queued');
                if (!job) break;

                job.status = 'printing';
                this.notifyQueueChange();

                try {
                    console.log(`[PrintSpooler] Imprimiendo en segundo plano ticket #${job.invoiceNumber}...`);
                    const result = await this.printSaleMobile(job.options);
                    job.status = result !== false ? 'completed' : 'failed';
                    job.error = result === false ? 'No hay impresora conectada o configurada' : null;
                } catch (printErr) {
                    job.retries += 1;
                    console.warn(`[PrintSpooler] Reintento ${job.retries}/${job.maxRetries} para ticket #${job.invoiceNumber}:`, printErr.message);
                    if (job.retries <= job.maxRetries) {
                        job.status = 'queued';
                        await new Promise(r => setTimeout(r, 350));
                    } else {
                        job.status = 'failed';
                        job.error = printErr.message || 'Error de transmisión Bluetooth';
                    }
                }
                this.notifyQueueChange();
            }
        } finally {
            this.isProcessingQueue = false;
            if (this.printQueue.length > 8) {
                this.printQueue = this.printQueue.slice(-8);
            }
            this.notifyQueueChange();
        }
    }

    getQueueStatus() {
        const pendingCount = this.printQueue.filter(j => j.status === 'queued' || j.status === 'printing').length;
        const activeJob = this.printQueue.find(j => j.status === 'printing') || null;
        return {
            isProcessing: this.isProcessingQueue,
            pendingCount,
            activeJob,
            totalJobs: this.printQueue.length,
            recentJobs: [...this.printQueue]
        };
    }

    subscribeQueue(callback) {
        if (typeof callback !== 'function') return () => {};
        this.queueListeners.add(callback);
        return () => {
            this.queueListeners.delete(callback);
        };
    }

    async retryFailedJobs() {
        let count = 0;
        for (const job of this.printQueue) {
            if (job.status === 'failed') {
                job.status = 'queued';
                job.retries = 0;
                job.error = null;
                count += 1;
            }
        }
        if (count > 0) {
            this.notifyQueueChange();
            await this.processQueue();
        }
        return count;
    }

    notifyQueueChange() {
        this.persistQueue();
        const status = this.getQueueStatus();
        for (const listener of this.queueListeners) {
            try {
                listener(status);
            } catch (err) {
                console.warn('[PrinterSpooler] Error en listener de cola:', err?.message);
            }
        }
        if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('pos-printer-spooler-status', { detail: status }));
        }
    }
}

export const mobilePrinterService = new MobilePrinterService();
export default mobilePrinterService;
