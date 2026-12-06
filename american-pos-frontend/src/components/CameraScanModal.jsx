import { useState, useEffect, useRef, useCallback } from 'react';
import { Camera, X, AlertCircle, Plus, Trash2, Sparkles, RotateCcw, CheckCircle2 } from 'lucide-react';
import { assessCanvasQuality, enhanceDocumentCanvas } from '../utils/invoiceImagePreprocess';
import BaseModal from './BaseModal';

export default function CameraScanModal({
    isOpen,
    onClose,
    onCapture,
    onCaptureMultiple,
    allowMultiCapture = false,
    title = 'Escáner de Factura por Cámara',
    subtitle = 'Coloca la factura o documento fiscal frente a la cámara'
}) {
    const videoRef = useRef(null);
    const canvasRef = useRef(null);
    const streamRef = useRef(null);
    const [cameraError, setCameraError] = useState('');
    const [orientation, setOrientation] = useState('portrait'); // 'portrait' (3:4 facturas) | 'landscape' (16:9)
    const [enhanceMode, setEnhanceMode] = useState(true);
    const [capturedPages, setCapturedPages] = useState([]); // [{ id, file, previewUrl, quality }]
    const [lastQualityWarning, setLastQualityWarning] = useState('');

    const clearCapturedPreviews = useCallback((pages) => {
        pages.forEach((p) => {
            if (p?.previewUrl) {
                try {
                    URL.revokeObjectURL(p.previewUrl);
                } catch (err) {
                    console.debug('[CameraScanModal] Aviso revocando previewUrl:', err);
                }
            }
        });
    }, []);

    const stopCamera = useCallback(() => {
        if (streamRef.current) {
            streamRef.current.getTracks().forEach(track => {
                try {
                    track.stop();
                } catch (err) {
                    console.debug('[CameraScanModal] Aviso deteniendo track:', err);
                }
            });
            streamRef.current = null;
        }
        if (videoRef.current && videoRef.current.srcObject) {
            try {
                const tracks = videoRef.current.srcObject.getTracks?.() || [];
                tracks.forEach(t => t.stop());
            } catch (err) {
                console.debug('[CameraScanModal] Aviso limpiando video srcObject:', err);
            }
            videoRef.current.srcObject = null;
        }
    }, []);

    const startCamera = useCallback(async () => {
        setCameraError('');
        stopCamera();
        try {
            if (typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.() && window.Capacitor?.Plugins?.PosNativeHardware?.ensureCameraPermission) {
                const perm = await window.Capacitor.Plugins.PosNativeHardware.ensureCameraPermission();
                if (!perm?.granted) {
                    setCameraError('Permiso de cámara denegado en Android. Habilita el acceso a cámara en los ajustes de la aplicación.');
                    return;
                }
            }
            let mediaStream;
            try {
                mediaStream = await navigator.mediaDevices.getUserMedia({
                    video: {
                        facingMode: { ideal: 'environment' },
                        width: { ideal: 2560 },
                        height: { ideal: 1920 }
                    }
                });
            } catch (_hiErr) {
                try {
                    mediaStream = await navigator.mediaDevices.getUserMedia({
                        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }
                    });
                } catch (_firstErr) {
                    mediaStream = await navigator.mediaDevices.getUserMedia({ video: true });
                }
            }
            streamRef.current = mediaStream;
            if (videoRef.current) {
                videoRef.current.srcObject = mediaStream;
            }
        } catch (err) {
            console.error('Camera error:', err);
            setCameraError('No se pudo acceder a la cámara. Verifica que tengas una cámara/webcam conectada y permisos habilitados.');
        }
    }, [stopCamera]);

    useEffect(() => {
        if (isOpen) {
            setLastQualityWarning('');
            startCamera();
        } else {
            stopCamera();
            setCapturedPages((prev) => {
                clearCapturedPreviews(prev);
                return [];
            });
        }
        return () => stopCamera();
    }, [isOpen, startCamera, stopCamera, clearCapturedPreviews]);

    const captureFrameToFile = () => new Promise((resolve) => {
        if (!videoRef.current || !canvasRef.current) {
            resolve(null);
            return;
        }
        const video = videoRef.current;
        const canvas = canvasRef.current;
        const vw = video.videoWidth || 1280;
        const vh = video.videoHeight || 720;

        // Recortar al encuadre visible si el usuario eligió modo vertical 3:4 y la cámara entrega 16:9
        let sx = 0;
        let sy = 0;
        let sw = vw;
        let sh = vh;
        if (orientation === 'portrait' && vw > vh) {
            const targetW = Math.min(vw, Math.round(vh * 0.78));
            sx = Math.floor((vw - targetW) / 2);
            sw = targetW;
        }

        canvas.width = sw;
        canvas.height = sh;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(video, sx, sy, sw, sh, 0, 0, sw, sh);

        const quality = assessCanvasQuality(canvas);
        const finalCanvas = enhanceMode
            ? enhanceDocumentCanvas(canvas, { contrast: 1.16, brightness: 1.04 })
            : canvas;

        finalCanvas.toBlob((blob) => {
            if (!blob) {
                resolve(null);
                return;
            }
            const file = new File([blob], `factura_scan_${Date.now()}.jpg`, { type: 'image/jpeg' });
            resolve({ file, quality });
        }, 'image/jpeg', 0.94);
    });

    const handleTakeSnapshot = async () => {
        const shot = await captureFrameToFile();
        if (!shot?.file) return;

        if (shot.quality.isBlurry) {
            setLastQualityWarning('La captura salió ligeramente borrosa. Si los números pequeños no se distinguen bien, repite la toma con mejor enfoque.');
        } else if (shot.quality.isTooDark) {
            setLastQualityWarning('Poca iluminación detectada. Acerca una fuente de luz para máxima precisión decimal.');
        } else {
            setLastQualityWarning('');
        }

        if (allowMultiCapture) {
            const previewUrl = URL.createObjectURL(shot.file);
            setCapturedPages((prev) => [
                ...prev.slice(0, 5),
                { id: `cap_${Date.now()}_${prev.length}`, file: shot.file, previewUrl, quality: shot.quality }
            ]);
            return;
        }

        stopCamera();
        onCapture?.(shot.file);
        onClose();
    };

    const handleRemovePage = (pageId) => {
        setCapturedPages((prev) => {
            const target = prev.find((p) => p.id === pageId);
            if (target?.previewUrl) {
                try {
                    URL.revokeObjectURL(target.previewUrl);
                } catch (err) {
                    console.debug('[CameraScanModal] Aviso revocando previewUrl al eliminar página:', err);
                }
            }
            return prev.filter((p) => p.id !== pageId);
        });
    };

    const handleFinishMultiCapture = () => {
        if (capturedPages.length === 0) return;
        const files = capturedPages.map((p) => p.file);
        stopCamera();
        if (typeof onCaptureMultiple === 'function') {
            onCaptureMultiple(files);
        } else if (files.length === 1) {
            onCapture?.(files[0]);
        } else {
            onCapture?.(files);
        }
        onClose();
    };

    const handleSafeClose = () => {
        stopCamera();
        onClose();
    };

    return (
        <BaseModal
            isOpen={isOpen}
            onClose={handleSafeClose}
            maxWidth="max-w-2xl"
            zIndex="z-[100020]"
            backdropStyle="bg-slate-950/85"
            ariaLabel={title}
            className="!bg-slate-900 !border-slate-800 p-4 sm:p-6 overflow-y-auto space-y-4 custom-scrollbar"
        >
                <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                    <div className="flex items-center gap-3">
                        <div className="p-2.5 rounded-lg bg-purple-500/10 text-purple-400">
                            <Camera size={22} />
                        </div>
                        <div>
                            <h3 className="text-sm sm:text-base font-bold text-white uppercase tracking-wider">{title}</h3>
                            <p className="text-[11px] sm:text-xs text-slate-400">
                                {allowMultiCapture
                                    ? 'Para tickets o facturas largas, toma 2 o 3 fotos por tramos (arriba, medio, abajo)'
                                    : subtitle}
                            </p>
                        </div>
                    </div>
                    <button
                        type="button"
                        data-modal-close="true"
                        onClick={handleSafeClose}
                        className="min-w-[44px] min-h-[44px] text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 flex items-center justify-center cursor-pointer transition-colors"
                        aria-label="Cerrar"
                    >
                        <X size={18} />
                    </button>
                </div>

                {/* Controles de encuadre y realce */}
                {!cameraError && (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                        <div className="inline-flex rounded-lg bg-slate-800 p-0.5 border border-slate-700">
                            <button
                                type="button"
                                onClick={() => setOrientation('portrait')}
                                className={`px-2.5 py-1 rounded-md font-semibold transition-colors cursor-pointer ${
                                    orientation === 'portrait'
                                        ? 'bg-purple-600 text-white'
                                        : 'text-slate-400 hover:text-white'
                                }`}
                            >
                                Vertical (Factura)
                            </button>
                            <button
                                type="button"
                                onClick={() => setOrientation('landscape')}
                                className={`px-2.5 py-1 rounded-md font-semibold transition-colors cursor-pointer ${
                                    orientation === 'landscape'
                                        ? 'bg-purple-600 text-white'
                                        : 'text-slate-400 hover:text-white'
                                }`}
                            >
                                Horizontal (16:9)
                            </button>
                        </div>

                        <button
                            type="button"
                            onClick={() => setEnhanceMode((prev) => !prev)}
                            className={`px-2.5 py-1 rounded-lg border font-semibold flex items-center gap-1.5 transition-colors cursor-pointer ${
                                enhanceMode
                                    ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                                    : 'bg-slate-800 border-slate-700 text-slate-400 hover:text-white'
                            }`}
                            title="Mejora contraste y claridad de dígitos pequeños antes de enviar a la IA"
                        >
                            <Sparkles size={13} />
                            <span>Realce Documento: {enhanceMode ? 'ON' : 'OFF'}</span>
                        </button>
                    </div>
                )}

                {cameraError ? (
                    <div className="p-6 bg-rose-500/10 border border-rose-500/20 rounded-xl text-center space-y-3">
                        <AlertCircle size={36} className="text-rose-400 mx-auto" />
                        <p className="text-xs text-rose-300 font-medium">{cameraError}</p>
                    </div>
                ) : (
                    <div className={`relative rounded-xl overflow-hidden bg-black border border-slate-800 mx-auto ${
                        orientation === 'portrait' ? 'aspect-[3/4] max-h-[50dvh]' : 'aspect-video w-full'
                    }`}>
                        <video ref={videoRef} autoPlay playsInline className="w-full h-full object-cover" />
                        <canvas ref={canvasRef} className="hidden" />
                        <div className="absolute inset-0 border-2 border-dashed border-purple-400/50 pointer-events-none m-3 rounded-lg flex flex-col justify-between p-2">
                            <span className="self-center bg-black/75 px-3 py-1 rounded text-[10px] font-bold uppercase text-purple-200 tracking-wider text-center">
                                {allowMultiCapture && capturedPages.length > 0
                                    ? `Tramo / Página ${capturedPages.length + 1} (solapa 2 líneas con la anterior)`
                                    : 'Alinea los bordes de la factura dentro del marco'}
                            </span>
                        </div>
                    </div>
                )}

                {lastQualityWarning && (
                    <div className="px-3 py-2 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-300 text-[11px] flex items-center gap-2">
                        <AlertCircle size={14} className="shrink-0" />
                        <span>{lastQualityWarning}</span>
                    </div>
                )}

                {/* Tira de miniaturas en modo Multi-Foto */}
                {allowMultiCapture && capturedPages.length > 0 && (
                    <div className="p-3 rounded-xl bg-slate-950/60 border border-slate-800 space-y-2">
                        <div className="flex items-center justify-between text-[11px]">
                            <span className="font-bold text-slate-300 uppercase tracking-wider">
                                Capturas listas ({capturedPages.length}/6)
                            </span>
                            <button
                                type="button"
                                onClick={() => {
                                    clearCapturedPreviews(capturedPages);
                                    setCapturedPages([]);
                                    setLastQualityWarning('');
                                }}
                                className="text-slate-400 hover:text-rose-400 flex items-center gap-1 cursor-pointer"
                            >
                                <RotateCcw size={12} />
                                <span>Limpiar todo</span>
                            </button>
                        </div>
                        <div className="flex items-center gap-2.5 overflow-x-auto pb-1">
                            {capturedPages.map((p, idx) => (
                                <div key={p.id} className="relative shrink-0 w-16 h-20 rounded-lg overflow-hidden border border-slate-700 bg-black group">
                                    <img src={p.previewUrl} alt={`Página ${idx + 1}`} className="w-full h-full object-cover" />
                                    <span className="absolute top-1 left-1 px-1.5 py-0.5 rounded bg-black/80 text-[9px] font-black text-white">
                                        #{idx + 1}
                                    </span>
                                    {p.quality?.isBlurry && (
                                        <span
                                            className="absolute bottom-1 left-1 px-1 rounded bg-amber-500/90 text-[8px] font-black text-slate-950"
                                            title="Imagen algo borrosa"
                                        >
                                            Borrosa
                                        </span>
                                    )}
                                    <button
                                        type="button"
                                        onClick={() => handleRemovePage(p.id)}
                                        className="absolute top-1 right-1 p-1 rounded bg-rose-600/90 text-white hover:bg-rose-500 cursor-pointer"
                                        title="Eliminar captura"
                                    >
                                        <Trash2 size={10} />
                                    </button>
                                </div>
                            ))}
                        </div>
                    </div>
                )}

                <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center sm:justify-end gap-2 sm:gap-3 pt-2">
                    <button
                        type="button"
                        onClick={() => {
                            stopCamera();
                            onClose();
                        }}
                        className="h-10 px-4 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold text-xs border border-slate-700 flex items-center justify-center cursor-pointer transition-colors"
                    >
                        Cancelar
                    </button>

                    {!cameraError && allowMultiCapture ? (
                        <>
                            <button
                                type="button"
                                onClick={handleTakeSnapshot}
                                disabled={capturedPages.length >= 6}
                                className="h-10 px-4 rounded-lg bg-purple-600 hover:bg-purple-700 text-white font-semibold text-xs flex items-center justify-center gap-2 shadow-sm cursor-pointer disabled:opacity-50 transition-colors"
                            >
                                {capturedPages.length > 0 ? <Plus size={15} /> : <Camera size={16} />}
                                <span>{capturedPages.length > 0 ? 'Agregar Otra Foto / Tramo' : 'Tomar Foto #1'}</span>
                            </button>
                            {capturedPages.length > 0 && (
                                <button
                                    type="button"
                                    onClick={handleFinishMultiCapture}
                                    className="h-10 px-5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs flex items-center justify-center gap-2 shadow-sm cursor-pointer transition-colors"
                                >
                                    <CheckCircle2 size={16} />
                                    <span>Usar {capturedPages.length === 1 ? '1 Foto' : `${capturedPages.length} Fotos`}</span>
                                </button>
                            )}
                        </>
                    ) : !cameraError ? (
                        <button
                            type="button"
                            onClick={handleTakeSnapshot}
                            className="h-10 px-5 rounded-lg bg-purple-600 hover:bg-purple-700 text-white font-semibold text-xs flex items-center justify-center gap-2 shadow-sm cursor-pointer transition-colors"
                        >
                            <Camera size={16} />
                            <span>Capturar y Procesar Factura</span>
                        </button>
                    ) : null}
                </div>
        </BaseModal>
    );
}
