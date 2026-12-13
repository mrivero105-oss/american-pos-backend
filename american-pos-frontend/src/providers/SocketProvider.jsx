import { useEffect, useMemo, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { SocketContext } from '../hooks/SocketContext';
import { useAuth } from '../hooks/AuthContext';
import api, { formatServerUrl, getBaseUrl } from '../services/api';
import secureMobileStorage from '../utils/secureMobileStorage';
import { setRuntimeCloudConfig } from '../config/supabaseConfig';
import lanSyncService from '../services/lanSyncService';

export const SocketProvider = ({ children }) => {
    const { user, refreshUser } = useAuth();
    const [socket, setSocket] = useState(null);
    const [isConnected, setIsConnected] = useState(false);
    const [serverRevision, setServerRevision] = useState(0);
    const refreshUserRef = useRef(refreshUser);
    const activeConnectionSigRef = useRef('');
    const socketRef = useRef(null);
    refreshUserRef.current = refreshUser;
    const userId = user?.id;
    const companyId = user?.companyId;

    // Anunciar síncronamente durante render que SocketProvider gobierna el socket único
    // para evitar la carrera child-to-parent donde lanSyncService.init() abre un segundo socket transitorio.
    if (userId && companyId && typeof lanSyncService?.setExternalSocketManaged === 'function') {
        lanSyncService.setExternalSocketManaged(true);
    }

    useEffect(() => {
        let revTimer = null;
        const handleServerUrlChanged = () => {
            // Coalesce api-base-url-changed + server-discovered emitidos en el mismo tick (evita doble reconexión)
            if (revTimer) clearTimeout(revTimer);
            revTimer = setTimeout(() => {
                revTimer = null;
                setServerRevision((prev) => prev + 1);
            }, 150);
        };
        window.addEventListener('server-discovered', handleServerUrlChanged);
        window.addEventListener('api-base-url-changed', handleServerUrlChanged);
        window.addEventListener('auth-token-updated', handleServerUrlChanged);
        return () => {
            if (revTimer) clearTimeout(revTimer);
            window.removeEventListener('server-discovered', handleServerUrlChanged);
            window.removeEventListener('api-base-url-changed', handleServerUrlChanged);
            window.removeEventListener('auth-token-updated', handleServerUrlChanged);
        };
    }, []);

    useEffect(() => {
        if (!userId || !companyId) return;

        const isLocalDev =
            typeof window !== 'undefined' &&
            (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') &&
            localStorage.getItem('isaac_pos_node_role') !== 'client';
        const savedIp = !isLocalDev
            ? localStorage.getItem('isaac_pos_server_ip') || localStorage.getItem('american_pos_server_ip')
            : '';
        let socketUrl = '';
        if (savedIp) {
            socketUrl = formatServerUrl(savedIp);
        } else if (
            typeof window !== 'undefined' &&
            ((window.Capacitor?.isNativePlatform && window.Capacitor.isNativePlatform()) ||
                window.location.protocol === 'capacitor:')
        ) {
            socketUrl = api.defaults.baseURL || '';
        } else if (isLocalDev) {
            const localHost =
                typeof window !== 'undefined' && window.location.hostname === 'localhost'
                    ? 'localhost'
                    : '127.0.0.1';
            const currentPort = typeof window !== 'undefined' ? window.location.port : '';
            const devPorts = ['5173', '5174', '5175'];
            const targetPort = devPorts.includes(currentPort) || !currentPort ? '3005' : currentPort;
            socketUrl = `http://${localHost}:${targetPort}`;
        } else {
            const currentPort = window.location.port;
            const devPorts = ['5173', '5174', '5175'];
            const targetPort = devPorts.includes(currentPort) ? '3005' : currentPort || '3005';
            const protocol =
                window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
                    ? 'http:'
                    : window.location.protocol;
            socketUrl = `${protocol}//${window.location.hostname}:${targetPort}`;
        }

        if (!socketUrl) return;
        const authToken = secureMobileStorage.getToken();
        const isCloudOnlyWithoutPcToken =
            typeof localStorage !== 'undefined' &&
            localStorage.getItem('isaac_pos_is_cloud_mode') === 'true' &&
            !authToken;
        // Sin JWT válido del servidor PC (o en operación 4G nube pura), no abrir Socket.IO infinito (ahorro de batería y cero 401 en bucle)
        if (!authToken || isCloudOnlyWithoutPcToken) {
            if (typeof lanSyncService?.setExternalSocketManaged === 'function') {
                lanSyncService.setExternalSocketManaged(false);
            }
            if (socketRef.current) {
                lanSyncService.detachExternalSocket(socketRef.current);
                socketRef.current.disconnect();
                socketRef.current = null;
            }
            activeConnectionSigRef.current = '';
            setSocket(null);
            setIsConnected(false);
            return;
        }

        const nextSig = `${userId}|${companyId}|${socketUrl}|${authToken}`;
        if (activeConnectionSigRef.current === nextSig && socketRef.current) {
            // Misma URL y mismo token tras evento redundante: conservar conexión activa sin reconectar
            if (!socketRef.current.connected && !socketRef.current.active) {
                socketRef.current.connect();
            }
            return;
        }

        // Cerrar conexión anterior únicamente si cambió URL, token o sesión
        if (socketRef.current) {
            lanSyncService.detachExternalSocket(socketRef.current);
            socketRef.current.disconnect();
            socketRef.current = null;
        }
        activeConnectionSigRef.current = nextSig;

        const newSocket = io(socketUrl, {
            auth: { token: authToken },
            reconnection: true,
            reconnectionAttempts: Infinity,
            reconnectionDelay: 2000,
            reconnectionDelayMax: 10000,
            timeout: 10000,
            transports: ['polling', 'websocket'],
            upgrade: true
        });

        newSocket.on('connect', () => {
            console.log('🔗 Connected to realtime server:', newSocket.id);
            setIsConnected(true);
            newSocket.emit('join_company', companyId);
        });

        newSocket.on('user_updated', (data) => {
            console.log('🔄 user_updated recibido vía socket:', data);
            if (!data || !data.userId || data.userId === userId) {
                if (typeof refreshUserRef.current === 'function') refreshUserRef.current();
            }
        });

        newSocket.on('users_changed', () => {
            console.log('🔄 users_changed recibido vía socket');
            if (typeof refreshUserRef.current === 'function') refreshUserRef.current();
        });

        newSocket.on('remote_barcode_scan', (data) => {
            try {
                if (!data || !data.barcode) return;
                if (data.senderSocketId && newSocket.id && data.senderSocketId === newSocket.id) return;
                const lastLocalScan = window.__ISAAC_LAST_LOCAL_SCAN__;
                if (
                    lastLocalScan &&
                    lastLocalScan.barcode === String(data.barcode).trim() &&
                    Date.now() - lastLocalScan.ts < 1200
                ) {
                    return;
                }
                window.dispatchEvent(new CustomEvent('remote-barcode-scan', { detail: data }));
            } catch (err) {
                console.warn('[SocketProvider] Error procesando remote_barcode_scan:', err?.message);
            }
        });

        const handleForcedDisconnect = (payload) => {
            console.warn('🔒 Sesión revocada por el servidor vía WebSocket:', payload?.reason || payload);
            try {
                secureMobileStorage.removeToken();
                secureMobileStorage.setSessionActive(false);
                if (typeof localStorage !== 'undefined') {
                    localStorage.setItem('isaac_pos_session_revoked', 'true');
                }
            } catch {
                // Ignorar error de storage restringido
            }
            try {
                newSocket.disconnect();
            } catch {
                // Socket ya cerrado
            }
            window.dispatchEvent(new CustomEvent('auth-unauthorized', {
                detail: { forced: true, reason: payload?.reason || 'Sesión revocada por el administrador' }
            }));
        };

        const handleCloudConfigUpdated = (payload) => {
            if (payload && typeof payload === 'object') {
                setRuntimeCloudConfig(payload, api?.defaults?.baseURL || getBaseUrl(), payload.serverFingerprint || '');
            }
        };

        newSocket.on('force_logout', handleForcedDisconnect);
        newSocket.on('session_revoked', handleForcedDisconnect);
        newSocket.on('cloud_config_updated', handleCloudConfigUpdated);

        // Unificar transporte P2P LAN sobre este único Socket.IO (evita doble conexión WebSocket)
        lanSyncService.attachExternalSocket(newSocket, { baseUrl: socketUrl, authToken });

        newSocket.on('disconnect', (reason) => {
            if (reason === 'io client disconnect') {
                console.log('🔄 Sesión actualizada: Reconectando en tiempo real...');
            } else {
                console.log('📡 Enlace en tiempo real en espera:', reason);
            }
            setIsConnected(false);
        });

        socketRef.current = newSocket;
        setSocket(newSocket);
    }, [userId, companyId, serverRevision]);

    // Reconexión reactiva ligada siempre a socketRef.current (no se pierde ni duplica al cambiar serverRevision)
    useEffect(() => {
        const handleVisibilityChange = () => {
            const cur = socketRef.current;
            if (document.visibilityState === 'visible' && cur && !cur.connected) {
                cur.connect();
            }
        };
        const handleOnline = () => {
            const cur = socketRef.current;
            if (cur && !cur.connected) {
                cur.connect();
            }
        };
        document.addEventListener('visibilitychange', handleVisibilityChange);
        window.addEventListener('online', handleOnline);
        return () => {
            document.removeEventListener('visibilitychange', handleVisibilityChange);
            window.removeEventListener('online', handleOnline);
        };
    }, []);

    // Cleanup garantizado al cerrar sesión o desmontar SocketProvider
    useEffect(() => {
        if (!userId || !companyId) {
            if (socketRef.current) {
                lanSyncService.detachExternalSocket(socketRef.current);
                socketRef.current.disconnect();
                socketRef.current = null;
            }
            activeConnectionSigRef.current = '';
            setSocket(null);
            setIsConnected(false);
            if (typeof lanSyncService?.setExternalSocketManaged === 'function') {
                lanSyncService.setExternalSocketManaged(false);
            }
        }
        return () => {};
    }, [userId, companyId]);

    useEffect(() => {
        return () => {
            if (socketRef.current) {
                lanSyncService.detachExternalSocket(socketRef.current);
                socketRef.current.disconnect();
                socketRef.current = null;
            }
            activeConnectionSigRef.current = '';
            if (typeof lanSyncService?.setExternalSocketManaged === 'function') {
                lanSyncService.setExternalSocketManaged(false);
            }
        };
    }, []);

    const contextValue = useMemo(() => ({ socket, isConnected }), [socket, isConnected]);

    return (
        <SocketContext.Provider value={contextValue}>
            {children}
        </SocketContext.Provider>
    );
};
