const express = require('express');
const router = express.Router();
const { z } = require('zod');
const { createIpRateLimiter, isPrivateLanClient } = require('../utils/networkContext');
const { verifyToken } = require('../middleware/auth');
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

// Schema de validación
const aiQuerySchema = z.object({
    companyId: z.string().min(1, "El ID de compañía es requerido"),
    query: z.string().min(1, "El query no puede estar vacío").max(1000, "El query es demasiado largo"),
    history: z.array(z.object({
        role: z.enum(['user', 'model']),
        content: z.string()
    })).optional().default([])
});

// POST /
router.post('/', requireLanOrAuthForPublicAi, publicAiLimiter, async (req, res) => {
    try {
        // Validación estricta con Zod
        const validatedData = aiQuerySchema.parse(req.body);
        const { companyId, query, history } = validatedData;

        const response = await getAIService().askCustomerBot(companyId, query, history);
        res.json({ response });
    } catch (error) {
        if (error instanceof z.ZodError) {
            return res.status(400).json({ 
                error: 'Datos de entrada inválidos', 
                details: error.errors.map(e => `${e.path.join('.')}: ${e.message}`) 
            });
        }
        
        console.error('[AI_PUBLIC_ROUTE_ERROR]', error);
        res.status(500).json({ error: 'Error interno al procesar la IA.' });
    }
});

module.exports = router;
