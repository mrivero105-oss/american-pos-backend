const express = require('express');
const router = express.Router();
const { createIpRateLimiter, isPrivateLanClient, getEffectiveClientIp } = require('../utils/networkContext');
const { verifyToken } = require('../middleware/auth');
const { isSuperAdminRole } = require('../constants/roles');
const validate = require('../middleware/validate');
const { publicAiQuerySchema } = require('../schemas/miscRoutesSchema');
let AIServiceRef = null;
const getAIService = () => {
    if (!AIServiceRef) {
        AIServiceRef = require('../services/AIService');
    }
    return AIServiceRef;
};

// 🛡️ SEGURIDAD: Rate Limiting por IP real para evitar agotamiento de cuota de IA y DoS
const publicAiLimiter = createIpRateLimiter({
    windowMs: 15 * 60 * 1000, // 15 minutos
    max: 30, // Máximo 30 consultas por IP cada 15 minutos
    message: { error: 'Demasiadas consultas de IA desde esta dirección IP. Por favor, espere un momento antes de reintentar.' },
    skipDirectLoopback: false
});

const requireLanOrAuthForPublicAi = (req, res, next) => {
    if (isPrivateLanClient(req) || process.env.ALLOW_PUBLIC_EXTERNAL_AI === 'true') {
        return next();
    }
    return verifyToken(req, res, next);
};

// POST /
router.post('/', requireLanOrAuthForPublicAi, publicAiLimiter, validate(publicAiQuerySchema), async (req, res) => {
    try {
        const { companyId, query, history = [] } = req.body;
        const normalizedCompanyId = String(companyId || '').trim();
        if (req.user && !isSuperAdminRole(req.user.role) && String(req.user.companyId || '') !== normalizedCompanyId) {
            return res.status(403).json({ error: 'Acceso denegado al asistente de otro comercio.' });
        }
        const clientIp = getEffectiveClientIp(req) || req.ip || 'lan';
        const safeSessionKey = `pub:${normalizedCompanyId}:${String(clientIp).slice(0, 64)}`;

        const response = await getAIService().askCustomerBot(normalizedCompanyId, query, history, false, null, null, safeSessionKey);
        res.json({ response });
    } catch (error) {
        console.error('[AI_PUBLIC_ROUTE_ERROR]', error);
        res.status(500).json({ error: 'Error interno al procesar la IA.' });
    }
});

module.exports = router;
