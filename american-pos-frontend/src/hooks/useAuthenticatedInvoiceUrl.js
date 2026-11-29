import { useState, useEffect, useCallback } from 'react';
import api from '../services/api';
import { getInvoiceUrl } from '../utils/imageUtils';

function resolveInvoiceRequestTarget(rawUri) {
    const cleanUri = String(rawUri || '').trim();
    if (!cleanUri) {
        return { requestPath: '', directUrl: '', requiresAuth: false };
    }

    if (cleanUri.startsWith('data:') || cleanUri.startsWith('blob:')) {
        return { requestPath: '', directUrl: cleanUri, requiresAuth: false };
    }

    const fullUrl = getInvoiceUrl(cleanUri);
    if (!fullUrl) {
        return { requestPath: '', directUrl: '', requiresAuth: false };
    }

    // Si es una URL absoluta externa (no apunta a /invoices/), usarla directamente
    if (/^https?:\/\//i.test(cleanUri)) {
        try {
            const parsed = new URL(cleanUri);
            if (!parsed.pathname.startsWith('/invoices/')) {
                return { requestPath: '', directUrl: cleanUri, requiresAuth: false };
            }
            const baseOrigin = String(api?.defaults?.baseURL || '').replace(/\/api$/i, '').replace(/\/+$/, '');
            if (baseOrigin && parsed.origin === baseOrigin) {
                return {
                    requestPath: `${parsed.pathname}${parsed.search || ''}`,
                    directUrl: fullUrl,
                    requiresAuth: true
                };
            }
            return { requestPath: fullUrl, directUrl: fullUrl, requiresAuth: true };
        } catch {
            return { requestPath: '', directUrl: cleanUri, requiresAuth: false };
        }
    }

    const normalized = cleanUri.replace(/^\/+/, '');
    if (normalized.startsWith('uploads/')) {
        return { requestPath: '', directUrl: fullUrl, requiresAuth: false };
    }

    const relativeInvoicePath = normalized.startsWith('invoices/')
        ? `/${normalized}`
        : `/invoices/${normalized}`;

    return {
        requestPath: relativeInvoicePath,
        directUrl: fullUrl,
        requiresAuth: true
    };
}

export default function useAuthenticatedInvoiceUrl(invoiceUrl, enabled = true) {
    const [state, setState] = useState({
        resolvedUrl: '',
        loading: false,
        error: null,
        mimeType: ''
    });
    const [reloadTick, setReloadTick] = useState(0);

    const reload = useCallback(() => {
        setReloadTick((prev) => prev + 1);
    }, []);

    useEffect(() => {
        if (!enabled || !invoiceUrl) {
            setState({ resolvedUrl: '', loading: false, error: null, mimeType: '' });
            return undefined;
        }

        const { requestPath, directUrl, requiresAuth } = resolveInvoiceRequestTarget(invoiceUrl);
        if (!requiresAuth) {
            setState({
                resolvedUrl: directUrl,
                loading: false,
                error: directUrl ? null : 'URL de factura inválida',
                mimeType: ''
            });
            return undefined;
        }

        let cancelled = false;
        let createdObjectUrl = '';
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;

        setState({ resolvedUrl: '', loading: true, error: null, mimeType: '' });

        api.get(requestPath, {
            responseType: 'blob',
            signal: controller ? controller.signal : undefined
        })
            .then((res) => {
                if (cancelled) return;
                const blob = res?.data;
                if (!(blob instanceof Blob) || blob.size === 0) {
                    setState({
                        resolvedUrl: '',
                        loading: false,
                        error: 'Archivo de factura vacío o ilegible.',
                        mimeType: ''
                    });
                    return;
                }
                createdObjectUrl = URL.createObjectURL(blob);
                setState({
                    resolvedUrl: createdObjectUrl,
                    loading: false,
                    error: null,
                    mimeType: String(blob.type || '')
                });
            })
            .catch((err) => {
                if (cancelled || err?.code === 'ERR_CANCELED' || err?.name === 'CanceledError') {
                    return;
                }
                const status = err?.response?.status;
                let message = 'No se pudo cargar la factura desde el servidor.';
                if (status === 401) {
                    message = 'Sesión expirada o sin autorización para ver esta factura.';
                } else if (status === 403) {
                    message = 'No tienes permiso para acceder a esta factura.';
                } else if (status === 404) {
                    message = 'El archivo digital de la factura no se encontró en el servidor.';
                }
                setState({
                    resolvedUrl: '',
                    loading: false,
                    error: message,
                    mimeType: ''
                });
            });

        return () => {
            cancelled = true;
            if (controller) {
                try {
                    controller.abort();
                } catch {
                    // Abort ya completado
                }
            }
            if (createdObjectUrl) {
                URL.revokeObjectURL(createdObjectUrl);
            }
        };
    }, [invoiceUrl, enabled, reloadTick]);

    const lowerUri = String(invoiceUrl || '').toLowerCase();
    const isPdf = state.mimeType.toLowerCase().includes('pdf') || lowerUri.endsWith('.pdf') || lowerUri.includes('.pdf?');

    return {
        resolvedUrl: state.resolvedUrl,
        loading: state.loading,
        error: state.error,
        isPdf,
        reload
    };
}
