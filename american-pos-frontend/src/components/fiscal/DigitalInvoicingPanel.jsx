import { useState, useEffect, useCallback } from 'react';
import toast from 'react-hot-toast';
import {
    Cloud,
    Save,
    RefreshCw,
    CheckCircle2,
    AlertTriangle,
    Send,
    Download,
    Mail,
    Ban,
    FileMinus2,
    ExternalLink,
    Hash,
    KeyRound,
    FileCheck2,
    Loader2,
    Search,
    X
} from 'lucide-react';
import api from '../../services/api';

const STATUS_BADGES = {
    issued: {
        label: 'Emitida',
        cls: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/20'
    },
    pending: {
        label: 'Pendiente',
        cls: 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/20'
    },
    error: {
        label: 'Error',
        cls: 'bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/20'
    },
    annulled: {
        label: 'Anulada',
        cls: 'bg-slate-500/10 text-slate-600 dark:text-slate-300 border-slate-500/20'
    },
    none: {
        label: 'Sin emitir',
        cls: 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400 border-slate-200 dark:border-slate-700'
    }
};

function isSafeHttpsUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    try {
        const parsed = new URL(rawUrl);
        return parsed.protocol === 'https:';
    } catch (_) {
        return false;
    }
}

function triggerBase64Download(base64Content, fileName, mimeType = 'application/pdf') {
    const cleanB64 = String(base64Content || '').replace(/^data:[^;]+;base64,/, '');
    const binary = window.atob(cleanB64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function DigitalInvoicingPanel({ onRequestCreditNote = null }) {
    const [config, setConfig] = useState({
        environment: 'demo',
        baseUrl: 'https://demoemisionv2.thefactoryhka.com.ve',
        serie: '',
        enabled: false,
        autoNumber: true,
        defaultTaxRate: 16,
        hasCredentials: false,
        usuarioMasked: '',
        hasPassword: false,
        source: 'unconfigured'
    });
    const [usuarioInput, setUsuarioInput] = useState('');
    const [claveInput, setClaveInput] = useState('');
    const [loadingConfig, setLoadingConfig] = useState(true);
    const [savingConfig, setSavingConfig] = useState(false);
    const [testingConn, setTestingConn] = useState(false);
    const [loadingNums, setLoadingNums] = useState(false);
    const [numerationResult, setNumerationResult] = useState(null);
    const [lastDocResult, setLastDocResult] = useState(null);

    const [docView, setDocView] = useState('sales'); // 'sales' | 'credit_notes'
    const [sales, setSales] = useState([]);
    const [creditNotes, setCreditNotes] = useState([]);
    const [loadingDocs, setLoadingDocs] = useState(false);
    const [busyId, setBusyId] = useState(null);
    const [searchTerm, setSearchTerm] = useState('');

    // Acciones inline (cero window.prompt / window.confirm)
    const [annulTarget, setAnnulTarget] = useState(null);
    const [annulReason, setAnnulReason] = useState('');
    const [emailTarget, setEmailTarget] = useState(null);
    const [emailRecipient, setEmailRecipient] = useState('');

    const loadConfig = useCallback(async () => {
        try {
            setLoadingConfig(true);
            const res = await api.get('/fiscal/digital/config');
            if (res.data?.config) {
                setConfig(res.data.config);
            }
        } catch (err) {
            toast.error(err.response?.data?.error || 'Error al cargar configuración de Imprenta Digital');
        } finally {
            setLoadingConfig(false);
        }
    }, []);

    const loadDocuments = useCallback(async () => {
        try {
            setLoadingDocs(true);
            const [salesRes, cnRes] = await Promise.all([
                api.get('/sales', { params: { page: 1, limit: 100 } }),
                api.get('/fiscal/credit-notes')
            ]);
            const salesList = Array.isArray(salesRes.data?.data) ? salesRes.data.data : [];
            const cnList = Array.isArray(cnRes.data) ? cnRes.data : [];
            setSales(salesList);
            setCreditNotes(cnList);
        } catch (err) {
            toast.error(err.response?.data?.error || 'Error al cargar ventas/notas de crédito');
        } finally {
            setLoadingDocs(false);
        }
    }, []);

    useEffect(() => {
        loadConfig();
        loadDocuments();
    }, [loadConfig, loadDocuments]);

    const handleEnvironmentChange = (envValue) => {
        const nextUrl = envValue === 'production'
            ? 'https://emisionv2.thefactoryhka.com.ve'
            : 'https://demoemisionv2.thefactoryhka.com.ve';
        setConfig((prev) => ({ ...prev, environment: envValue, baseUrl: nextUrl }));
    };

    const handleSaveConfig = async (e) => {
        e.preventDefault();
        try {
            setSavingConfig(true);
            const payload = {
                environment: config.environment,
                baseUrl: config.baseUrl,
                serie: config.serie,
                enabled: Boolean(config.enabled),
                autoNumber: Boolean(config.autoNumber),
                defaultTaxRate: (config.defaultTaxRate !== '' && config.defaultTaxRate !== null && config.defaultTaxRate !== undefined && Number.isFinite(Number(config.defaultTaxRate)))
                    ? Number(config.defaultTaxRate)
                    : 16
            };
            if (usuarioInput.trim()) payload.usuario = usuarioInput.trim();
            if (claveInput.trim()) payload.clave = claveInput;

            const res = await api.put('/fiscal/digital/config', payload);
            if (res.data?.config) {
                setConfig(res.data.config);
                setUsuarioInput('');
                setClaveInput('');
                toast.success('Configuración cifrada guardada correctamente');
            }
        } catch (err) {
            toast.error(err.response?.data?.error || 'No se pudo guardar la configuración');
        } finally {
            setSavingConfig(false);
        }
    };

    const handleTestConnection = async () => {
        try {
            setTestingConn(true);
            const res = await api.post('/fiscal/digital/test-connection', {});
            if (res.data?.success) {
                toast.success(`Conexión exitosa (${res.data.environment.toUpperCase()})`);
            }
        } catch (err) {
            toast.error(err.response?.data?.error || 'Falló la autenticación con The Factory HKA');
        } finally {
            setTestingConn(false);
        }
    };

    const handleFetchNumerations = async () => {
        try {
            setLoadingNums(true);
            const [numRes, lastRes] = await Promise.all([
                api.post('/fiscal/digital/numerations', { serie: config.serie || '' }),
                api.post('/fiscal/digital/last-document', { serie: config.serie || '', tipoDocumento: '01' }).catch(() => null)
            ]);
            setNumerationResult(numRes.data?.data || null);
            setLastDocResult(lastRes?.data?.data || null);
            toast.success('Numeraciones actualizadas desde Imprenta Digital');
        } catch (err) {
            toast.error(err.response?.data?.error || 'Error consultando numeraciones');
        } finally {
            setLoadingNums(false);
        }
    };

    const handleEmitSale = async (sale) => {
        try {
            setBusyId(sale.id);
            const res = await api.post('/fiscal/digital/emit-sale', { saleId: sale.id });
            if (res.data?.alreadyIssued) {
                toast.success(`Factura ya emitida — Control: ${res.data.numeroControl || 'N/A'}`);
            } else {
                toast.success(`Factura emitida — Control: ${res.data?.numeroControl || 'N/A'}`);
            }
            await loadDocuments();
        } catch (err) {
            const detail = Array.isArray(err.response?.data?.validaciones) && err.response.data.validaciones.length > 0
                ? ` (${err.response.data.validaciones[0]})`
                : '';
            toast.error((err.response?.data?.error || 'Error emitiendo factura digital') + detail);
            await loadDocuments();
        } finally {
            setBusyId(null);
        }
    };

    const handleEmitCreditNote = async (cn) => {
        try {
            setBusyId(cn.id);
            const res = await api.post('/fiscal/digital/emit-credit-note', { creditNoteId: cn.id });
            toast.success(`Nota de Crédito emitida — Control: ${res.data?.numeroControl || 'N/A'}`);
            await loadDocuments();
        } catch (err) {
            toast.error(err.response?.data?.error || 'Error emitiendo Nota de Crédito digital');
            await loadDocuments();
        } finally {
            setBusyId(null);
        }
    };

    const handleCheckStatus = async (doc, tipoDocumento) => {
        try {
            setBusyId(doc.id);
            const res = await api.post('/fiscal/digital/status', {
                serie: doc.digitalSerie || config.serie || '',
                tipoDocumento,
                numeroDocumento: doc.digitalDocumentNumber || undefined,
                transaccionId: doc.digitalTransaccionId || undefined
            });
            const estado = res.data?.data?.estado?.estado || res.data?.data?.mensaje || 'Consultado';
            toast.success(`Estado TFHKA: ${estado}`);
        } catch (err) {
            toast.error(err.response?.data?.error || 'Error consultando estado del documento');
        } finally {
            setBusyId(null);
        }
    };

    const handleDownloadPdf = async (doc, tipoDocumento) => {
        try {
            setBusyId(doc.id);
            const res = await api.post('/fiscal/digital/download', {
                serie: doc.digitalSerie || config.serie || '',
                tipoDocumento,
                numeroDocumento: doc.digitalDocumentNumber,
                tipoArchivo: 'pdf'
            });
            if (res.data?.data?.archivo) {
                const prefix = tipoDocumento === '02' ? 'NC' : 'FAC';
                triggerBase64Download(res.data.data.archivo, `TFHKA_${prefix}_${doc.digitalDocumentNumber}.pdf`, 'application/pdf');
                toast.success('PDF descargado desde The Factory HKA');
            }
        } catch (err) {
            toast.error(err.response?.data?.error || 'No se pudo descargar el PDF');
        } finally {
            setBusyId(null);
        }
    };

    const handleConfirmAnnul = async (e) => {
        e.preventDefault();
        if (!annulTarget || annulReason.trim().length < 3) {
            toast.error('Indique el motivo de anulación (mínimo 3 caracteres)');
            return;
        }
        try {
            setBusyId(annulTarget.doc.id);
            await api.post('/fiscal/digital/annul', {
                serie: annulTarget.doc.digitalSerie || config.serie || '',
                tipoDocumento: annulTarget.tipoDocumento,
                numeroDocumento: annulTarget.doc.digitalDocumentNumber,
                motivoAnulacion: annulReason.trim(),
                saleId: annulTarget.tipoDocumento === '01' ? annulTarget.doc.id : null,
                creditNoteId: annulTarget.tipoDocumento === '02' ? annulTarget.doc.id : null
            });
            toast.success('Documento anulado en Imprenta Digital');
            setAnnulTarget(null);
            setAnnulReason('');
            await loadDocuments();
        } catch (err) {
            toast.error(err.response?.data?.error || 'Error anulando documento');
        } finally {
            setBusyId(null);
        }
    };

    const handleConfirmSendEmail = async (e) => {
        e.preventDefault();
        if (!emailTarget || !emailRecipient.trim().includes('@')) {
            toast.error('Ingrese un correo electrónico válido');
            return;
        }
        try {
            setBusyId(emailTarget.doc.id);
            await api.post('/fiscal/digital/send-email', {
                serie: emailTarget.doc.digitalSerie || config.serie || '',
                tipoDocumento: emailTarget.tipoDocumento,
                numeroDocumento: emailTarget.doc.digitalDocumentNumber,
                correos: [emailRecipient.trim()]
            });
            toast.success(`PDF enviado a ${emailRecipient.trim()}`);
            setEmailTarget(null);
            setEmailRecipient('');
        } catch (err) {
            toast.error(err.response?.data?.error || 'Error enviando correo desde TFHKA');
        } finally {
            setBusyId(null);
        }
    };

    const normalizedSearch = searchTerm.trim().toLowerCase();
    const visibleDocs = (docView === 'sales' ? sales : creditNotes).filter((item) => {
        if (!normalizedSearch) return true;
        const haystack = [
            item.documentNumber,
            item.creditNoteNumber,
            item.customerName,
            item.digitalControlNumber,
            item.digitalDocumentNumber,
            item.id
        ].filter(Boolean).join(' ').toLowerCase();
        return haystack.includes(normalizedSearch);
    });

    const numeracionesList = Array.isArray(numerationResult?.numeraciones)
        ? numerationResult.numeraciones
        : [];

    return (
        <div className="space-y-6">
            {/* Banner de Estado */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                <div className="flex items-start gap-3.5">
                    <div className="w-10 h-10 rounded-xl bg-blue-500/10 text-blue-600 dark:text-blue-400 border border-blue-500/20 flex items-center justify-center shrink-0">
                        <Cloud size={20} />
                    </div>
                    <div>
                        <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-base font-bold text-slate-900 dark:text-white">
                                Imprenta Digital — The Factory HKA (API REST v2)
                            </h3>
                            <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold border ${
                                config.environment === 'production'
                                    ? 'bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/20'
                                    : 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/20'
                            }`}>
                                {config.environment === 'production' ? 'PRODUCCIÓN (Valor Fiscal Real)' : 'DEMO (Pruebas sin valor fiscal)'}
                            </span>
                        </div>
                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                            Credenciales cifradas por empresa en <span className="font-mono">SecretVault</span>. Funciona desde PC y Android sin impresora fiscal RS232.
                        </p>
                    </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        onClick={handleTestConnection}
                        disabled={testingConn || !config.hasCredentials}
                        className="min-h-[40px] px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                        {testingConn ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
                        <span>Probar Conexión</span>
                    </button>
                    <button
                        type="button"
                        onClick={handleFetchNumerations}
                        disabled={loadingNums || !config.hasCredentials}
                        className="min-h-[40px] px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 text-xs font-bold flex items-center gap-1.5 border border-slate-200 dark:border-slate-700 cursor-pointer disabled:opacity-50"
                    >
                        {loadingNums ? <Loader2 size={14} className="animate-spin" /> : <Hash size={14} />}
                        <span>Ver Numeraciones</span>
                    </button>
                </div>
            </div>

            {/* Formulario de Configuración Segura */}
            <form
                onSubmit={handleSaveConfig}
                className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4"
            >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 dark:border-slate-800 pb-3">
                    <div className="flex items-center gap-2">
                        <KeyRound size={16} className="text-primary-600 dark:text-primary-400" />
                        <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                            Credenciales y Parámetros de esta Empresa
                        </h4>
                    </div>
                    {loadingConfig ? (
                        <span className="text-xs text-slate-400">Cargando...</span>
                    ) : config.hasCredentials ? (
                        <span className="text-xs font-semibold text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
                            <CheckCircle2 size={13} />
                            Configurada ({config.usuarioMasked || 'bóveda cifrada'}) · origen: {config.source}
                        </span>
                    ) : (
                        <span className="text-xs font-semibold text-amber-600 dark:text-amber-400 flex items-center gap-1">
                            <AlertTriangle size={13} />
                            Sin credenciales configuradas
                        </span>
                    )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                    <div>
                        <label htmlFor="tfhka-env" className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                            Ambiente
                        </label>
                        <select
                            id="tfhka-env"
                            value={config.environment}
                            onChange={(e) => handleEnvironmentChange(e.target.value)}
                            className="w-full px-3 py-2 text-xs rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white"
                        >
                            <option value="demo">Demo (demoemisionv2.thefactoryhka.com.ve)</option>
                            <option value="production">Producción (emisionv2.thefactoryhka.com.ve)</option>
                        </select>
                    </div>

                    <div>
                        <label htmlFor="tfhka-serie" className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                            Serie (vacío = serie principal)
                        </label>
                        <input
                            id="tfhka-serie"
                            type="text"
                            maxLength={20}
                            value={config.serie}
                            onChange={(e) => setConfig((prev) => ({ ...prev, serie: e.target.value }))}
                            placeholder='Ej: "" o A'
                            className="w-full px-3 py-2 text-xs font-mono rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white"
                        />
                    </div>

                    <div>
                        <label htmlFor="tfhka-tax" className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                            Alícuota IVA por defecto (%)
                        </label>
                        <input
                            id="tfhka-tax"
                            type="number"
                            min={0}
                            max={100}
                            step="0.01"
                            value={config.defaultTaxRate}
                            onChange={(e) => setConfig((prev) => ({ ...prev, defaultTaxRate: e.target.value }))}
                            className="w-full px-3 py-2 text-xs rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white"
                        />
                    </div>

                    <div>
                        <label htmlFor="tfhka-user" className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                            Usuario API {config.hasCredentials ? '(dejar vacío para conservar)' : ''}
                        </label>
                        <input
                            id="tfhka-user"
                            type="text"
                            autoComplete="off"
                            value={usuarioInput}
                            onChange={(e) => setUsuarioInput(e.target.value)}
                            placeholder={config.usuarioMasked || 'Usuario de integración TFHKA'}
                            className="w-full px-3 py-2 text-xs font-mono rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white"
                        />
                    </div>

                    <div>
                        <label htmlFor="tfhka-pass" className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                            Clave API {config.hasPassword ? '(guardada cifrada — dejar vacío para conservar)' : ''}
                        </label>
                        <input
                            id="tfhka-pass"
                            type="password"
                            autoComplete="new-password"
                            value={claveInput}
                            onChange={(e) => setClaveInput(e.target.value)}
                            placeholder={config.hasPassword ? '••••••••••••' : 'Clave API de The Factory HKA'}
                            className="w-full px-3 py-2 text-xs font-mono rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white"
                        />
                    </div>

                    <div className="flex flex-col justify-center gap-2 pt-2">
                        <label htmlFor="tfhka-enabled" className="flex items-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-300 cursor-pointer">
                            <input
                                id="tfhka-enabled"
                                type="checkbox"
                                checked={Boolean(config.enabled)}
                                onChange={(e) => setConfig((prev) => ({ ...prev, enabled: e.target.checked }))}
                                className="rounded border-slate-300"
                            />
                            Habilitar Imprenta Digital en esta empresa
                        </label>
                        <label htmlFor="tfhka-autonum" className="flex items-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-300 cursor-pointer">
                            <input
                                id="tfhka-autonum"
                                type="checkbox"
                                checked={Boolean(config.autoNumber)}
                                onChange={(e) => setConfig((prev) => ({ ...prev, autoNumber: e.target.checked }))}
                                className="rounded border-slate-300"
                            />
                            Numeración automática (transaccionId)
                        </label>
                    </div>
                </div>

                <div className="flex justify-end pt-2">
                    <button
                        type="submit"
                        disabled={savingConfig}
                        className="min-h-[40px] px-4 py-2 rounded-xl bg-primary-600 hover:bg-primary-500 text-white text-xs font-bold flex items-center gap-2 cursor-pointer disabled:opacity-50"
                    >
                        {savingConfig ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                        <span>Guardar Configuración</span>
                    </button>
                </div>
            </form>

            {/* Resultados de Numeraciones y Último Documento */}
            {(numerationResult || lastDocResult) && (
                <div className="bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-2">
                    <div className="flex items-center justify-between">
                        <h4 className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300">
                            Numeraciones Asignadas & Último Documento
                        </h4>
                        <button
                            type="button"
                            onClick={() => { setNumerationResult(null); setLastDocResult(null); }}
                            className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                            aria-label="Cerrar panel de numeraciones"
                        >
                            <X size={14} />
                        </button>
                    </div>
                    {(lastDocResult?.numeroDocumento !== undefined && lastDocResult?.numeroDocumento !== null) && (
                        <p className="text-xs text-slate-700 dark:text-slate-300">
                            Última factura emitida (01): <strong className="font-mono">{lastDocResult.numeroDocumento}</strong>
                        </p>
                    )}
                    {numeracionesList.length > 0 ? (
                        <div className="overflow-x-auto">
                            <table className="w-full text-xs text-left">
                                <thead>
                                    <tr className="text-slate-500 border-b border-slate-200 dark:border-slate-700">
                                        <th className="py-1.5 pr-3">Serie</th>
                                        <th className="py-1.5 pr-3">Tipo</th>
                                        <th className="py-1.5 pr-3">Prefijo</th>
                                        <th className="py-1.5 pr-3">Rango Control</th>
                                        <th className="py-1.5 pr-3">Último usado</th>
                                        <th className="py-1.5 pr-3">Estado</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {numeracionesList.map((n, idx) => (
                                        <tr key={idx} className="border-b border-slate-200/50 dark:border-slate-800">
                                            <td className="py-1.5 pr-3 font-mono">{n.serie || '(principal)'}</td>
                                            <td className="py-1.5 pr-3 font-mono">{n.tipoDocumento || '-'}</td>
                                            <td className="py-1.5 pr-3 font-mono">{n.prefijo || n.prefix || '-'}</td>
                                            <td className="py-1.5 pr-3 font-mono">
                                                {n.desde ?? n.numeroInicio ?? n.inicio ?? '-'} → {n.hasta ?? n.numeroFin ?? n.fin ?? '-'}
                                            </td>
                                            <td className="py-1.5 pr-3 font-mono">{n.correlativo ?? '-'}</td>
                                            <td className="py-1.5 pr-3">{String(n.estado ?? '').toLowerCase() === 'true' ? 'Activo' : (n.estado || '-')}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    ) : (
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                            Sin rangos devueltos en esta consulta.
                        </p>
                    )}
                </div>
            )}

            {/* Emisión y Seguimiento de Ventas / Notas de Crédito */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                        <button
                            type="button"
                            onClick={() => setDocView('sales')}
                            className={`px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer transition-colors ${
                                docView === 'sales'
                                    ? 'bg-primary-600 text-white'
                                    : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                            }`}
                        >
                            Ventas recientes ({sales.length})
                        </button>
                        <button
                            type="button"
                            onClick={() => setDocView('credit_notes')}
                            className={`px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer transition-colors ${
                                docView === 'credit_notes'
                                    ? 'bg-primary-600 text-white'
                                    : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                            }`}
                        >
                            Notas de Crédito ({creditNotes.length})
                        </button>
                    </div>

                    <div className="flex items-center gap-2">
                        <div className="relative flex-1 sm:w-60">
                            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                            <input
                                type="text"
                                value={searchTerm}
                                onChange={(e) => setSearchTerm(e.target.value)}
                                placeholder="Buscar doc, cliente o control..."
                                aria-label="Buscar documento digital"
                                className="w-full pl-8 pr-3 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white"
                            />
                        </div>
                        <button
                            type="button"
                            onClick={loadDocuments}
                            disabled={loadingDocs}
                            className="p-2 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                            aria-label="Actualizar documentos"
                        >
                            <RefreshCw size={14} className={loadingDocs ? 'animate-spin' : ''} />
                        </button>
                    </div>
                </div>

                {/* Modal inline de anulación */}
                {annulTarget && (
                    <form
                        onSubmit={handleConfirmAnnul}
                        className="p-3.5 rounded-xl bg-rose-500/5 border border-rose-500/20 space-y-2"
                    >
                        <p className="text-xs font-bold text-rose-700 dark:text-rose-300">
                            Anular documento digital #{annulTarget.doc.digitalDocumentNumber} (Control: {annulTarget.doc.digitalControlNumber})
                        </p>
                        <div className="flex flex-col sm:flex-row gap-2">
                            <input
                                type="text"
                                maxLength={255}
                                value={annulReason}
                                onChange={(e) => setAnnulReason(e.target.value)}
                                placeholder="Motivo de anulación obligatorio"
                                className="flex-1 px-3 py-1.5 text-xs rounded-lg border border-rose-300 dark:border-rose-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white"
                            />
                            <button
                                type="submit"
                                disabled={busyId === annulTarget.doc.id}
                                className="px-3 py-1.5 rounded-lg bg-rose-600 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                            >
                                Confirmar Anulación
                            </button>
                            <button
                                type="button"
                                onClick={() => { setAnnulTarget(null); setAnnulReason(''); }}
                                className="px-3 py-1.5 rounded-lg bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-bold cursor-pointer"
                            >
                                Cancelar
                            </button>
                        </div>
                    </form>
                )}

                {/* Modal inline de correo */}
                {emailTarget && (
                    <form
                        onSubmit={handleConfirmSendEmail}
                        className="p-3.5 rounded-xl bg-blue-500/5 border border-blue-500/20 space-y-2"
                    >
                        <p className="text-xs font-bold text-blue-700 dark:text-blue-300">
                            Enviar PDF oficial #{emailTarget.doc.digitalDocumentNumber} por correo (TFHKA)
                        </p>
                        <div className="flex flex-col sm:flex-row gap-2">
                            <input
                                type="email"
                                value={emailRecipient}
                                onChange={(e) => setEmailRecipient(e.target.value)}
                                placeholder="cliente@ejemplo.com"
                                className="flex-1 px-3 py-1.5 text-xs rounded-lg border border-blue-300 dark:border-blue-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-white"
                            />
                            <button
                                type="submit"
                                disabled={busyId === emailTarget.doc.id}
                                className="px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                            >
                                Enviar PDF
                            </button>
                            <button
                                type="button"
                                onClick={() => { setEmailTarget(null); setEmailRecipient(''); }}
                                className="px-3 py-1.5 rounded-lg bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-bold cursor-pointer"
                            >
                                Cancelar
                            </button>
                        </div>
                    </form>
                )}

                <div className="overflow-x-auto">
                    <table className="w-full text-xs text-left">
                        <thead>
                            <tr className="text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                                <th className="py-2 pr-3">Documento</th>
                                <th className="py-2 pr-3">Cliente</th>
                                <th className="py-2 pr-3">Monto</th>
                                <th className="py-2 pr-3">Estado Digital</th>
                                <th className="py-2 pr-3">N° Control</th>
                                <th className="py-2 text-right">Acciones</th>
                            </tr>
                        </thead>
                        <tbody>
                            {visibleDocs.length === 0 ? (
                                <tr>
                                    <td colSpan={6} className="py-8 text-center text-slate-400">
                                        {loadingDocs ? 'Cargando documentos...' : 'No hay documentos para mostrar.'}
                                    </td>
                                </tr>
                            ) : visibleDocs.map((doc) => {
                                const tipoDoc = docView === 'sales' ? '01' : '02';
                                const statusKey = doc.digitalStatus || 'none';
                                const badge = STATUS_BADGES[statusKey] || STATUS_BADGES.none;
                                const isBusy = busyId === doc.id;
                                const isIssued = statusKey === 'issued' && Boolean(doc.digitalDocumentNumber);
                                const safeUrl = isSafeHttpsUrl(doc.digitalUrlConsulta) ? doc.digitalUrlConsulta : null;

                                return (
                                    <tr key={doc.id} className="border-b border-slate-100 dark:border-slate-800/70 align-middle">
                                        <td className="py-2.5 pr-3 font-mono font-semibold text-slate-800 dark:text-slate-200">
                                            {doc.documentNumber || doc.creditNoteNumber || doc.id.slice(-6)}
                                            <span className="block text-[10px] text-slate-400 font-normal">
                                                {String(doc.date || '').slice(0, 10)}
                                            </span>
                                        </td>
                                        <td className="py-2.5 pr-3 text-slate-700 dark:text-slate-300">
                                            {doc.customerName || 'Consumidor Final'}
                                        </td>
                                        <td className="py-2.5 pr-3 font-mono font-semibold tabular-nums text-slate-800 dark:text-slate-200">
                                            {Number(doc.total ?? doc.totalAmount ?? 0).toFixed(2)}
                                        </td>
                                        <td className="py-2.5 pr-3">
                                            <span className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold border ${badge.cls}`}>
                                                {badge.label}
                                            </span>
                                            {doc.digitalError && statusKey === 'error' && (
                                                <span className="block text-[10px] text-rose-500 max-w-[200px] truncate mt-0.5" title={doc.digitalError}>
                                                    {doc.digitalError}
                                                </span>
                                            )}
                                        </td>
                                        <td className="py-2.5 pr-3 font-mono text-slate-700 dark:text-slate-300">
                                            {doc.digitalControlNumber || '—'}
                                            {safeUrl && (
                                                <a
                                                    href={safeUrl}
                                                    target="_blank"
                                                    rel="noopener noreferrer"
                                                    className="inline-flex items-center gap-0.5 ml-1.5 text-primary-600 dark:text-primary-400 hover:underline"
                                                    title="Abrir consulta pública en The Factory HKA"
                                                >
                                                    <ExternalLink size={11} />
                                                </a>
                                            )}
                                        </td>
                                        <td className="py-2.5 text-right whitespace-nowrap space-x-1">
                                            {!isIssued && statusKey !== 'annulled' && (
                                                <button
                                                    type="button"
                                                    disabled={isBusy || !config.hasCredentials}
                                                    onClick={() => (docView === 'sales' ? handleEmitSale(doc) : handleEmitCreditNote(doc))}
                                                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-primary-600 hover:bg-primary-500 text-white text-[11px] font-bold cursor-pointer disabled:opacity-40"
                                                >
                                                    {isBusy ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />}
                                                    <span>Emitir</span>
                                                </button>
                                            )}
                                            {(isIssued || doc.digitalTransaccionId) && (
                                                <button
                                                    type="button"
                                                    disabled={isBusy}
                                                    onClick={() => handleCheckStatus(doc, tipoDoc)}
                                                    className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-[11px] font-semibold cursor-pointer"
                                                    title="Consultar estado en TFHKA"
                                                >
                                                    <FileCheck2 size={12} />
                                                </button>
                                            )}
                                            {isIssued && (
                                                <>
                                                    <button
                                                        type="button"
                                                        disabled={isBusy}
                                                        onClick={() => handleDownloadPdf(doc, tipoDoc)}
                                                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/20 text-[11px] font-semibold cursor-pointer"
                                                        title="Descargar PDF oficial"
                                                    >
                                                        <Download size={12} />
                                                    </button>
                                                    <button
                                                        type="button"
                                                        disabled={isBusy}
                                                        onClick={() => { setEmailTarget({ doc, tipoDocumento: tipoDoc }); setEmailRecipient(''); }}
                                                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-blue-500/10 text-blue-700 dark:text-blue-300 border border-blue-500/20 text-[11px] font-semibold cursor-pointer"
                                                        title="Enviar PDF por correo"
                                                    >
                                                        <Mail size={12} />
                                                    </button>
                                                    {tipoDoc === '01' ? (
                                                        <button
                                                            type="button"
                                                            disabled={isBusy}
                                                            onClick={() => {
                                                                if (typeof onRequestCreditNote === 'function') {
                                                                    onRequestCreditNote(doc);
                                                                } else {
                                                                    setDocView('credit_notes');
                                                                    toast('Las facturas emitidas se reversan con Nota de Crédito (02).');
                                                                }
                                                            }}
                                                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/20 text-[11px] font-bold cursor-pointer"
                                                            title="Las facturas emitidas no se anulan (SENIAT): emitir Nota de Crédito (02)"
                                                        >
                                                            <FileMinus2 size={12} />
                                                            <span>NC</span>
                                                        </button>
                                                    ) : (
                                                        <button
                                                            type="button"
                                                            disabled={isBusy}
                                                            onClick={() => { setAnnulTarget({ doc, tipoDocumento: tipoDoc }); setAnnulReason(''); }}
                                                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-rose-500/10 text-rose-700 dark:text-rose-300 border border-rose-500/20 text-[11px] font-semibold cursor-pointer"
                                                            title="Anular documento fiscal"
                                                        >
                                                            <Ban size={12} />
                                                        </button>
                                                    )}
                                                </>
                                            )}
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            </div>
        </div>
    );
}
