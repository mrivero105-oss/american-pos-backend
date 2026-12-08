/**
 * Fuente única de verdad para versión del sistema y canales de soporte comercial.
 * La versión se inyecta en tiempo de build desde package.json (VITE_APP_VERSION)
 * y los canales de soporte pueden sobreescribirse vía variables de entorno para marca blanca.
 */

export const APP_VERSION = String(import.meta.env.VITE_APP_VERSION || '24.5.2').trim();

export const APP_SERIES = APP_VERSION.split('.').slice(0, 2).join('.') || APP_VERSION;

export const SUPPORT_CONFIG = Object.freeze({
    developerName: String(import.meta.env.VITE_DEVELOPER_NAME || 'Manuel Rivero').trim(),
    supportEmail: String(import.meta.env.VITE_SUPPORT_EMAIL || 'mrivero105@gmail.com').trim(),
    supportWhatsAppNumber: String(import.meta.env.VITE_SUPPORT_WHATSAPP || '584248302226').replace(/\D/g, '') || '584248302226'
});

export function buildSupportWhatsAppUrl(message = '') {
    const base = `https://wa.me/${SUPPORT_CONFIG.supportWhatsAppNumber}`;
    return message ? `${base}?text=${encodeURIComponent(message)}` : base;
}
