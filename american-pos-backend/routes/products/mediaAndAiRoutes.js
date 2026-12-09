const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const { verifyToken, requirePermission } = require('../../middleware/auth');
const validate = require('../../middleware/validate');
const ProductService = require('../../services/ProductService');
const { resolveRequestCompanyId } = require('../../utils/tenantScope');
const {
    publicSyncProductsSchema,
    productIdOnlySchema,
    searchImagesIaSchema,
    selectImageIaSchema,
    uploadBase64ImageSchema
} = require('../../schemas/productSchema');

const getProductImageUploadDir = () => {
    let userDataPath = process.env.USER_DATA_PATH;
    if (!userDataPath && process.platform === 'win32') {
        let appData = path.join(process.env.APPDATA, 'isaac-pos');
        if (!fs.existsSync(appData)) {
            if (fs.existsSync(path.join(process.env.APPDATA, 'Isaac POS'))) appData = path.join(process.env.APPDATA, 'Isaac POS');
            else if (fs.existsSync(path.join(process.env.APPDATA, 'isaacpos'))) appData = path.join(process.env.APPDATA, 'isaacpos');
            else if (fs.existsSync(path.join(process.env.APPDATA, 'americanpos'))) appData = path.join(process.env.APPDATA, 'americanpos');
            else if (fs.existsSync(path.join(process.env.APPDATA, 'american-pos-backend'))) appData = path.join(process.env.APPDATA, 'american-pos-backend');
        }
        if (fs.existsSync(appData)) {
            userDataPath = appData;
        }
    }
    const dir = userDataPath ? path.join(userDataPath, 'product_images') : path.join(__dirname, '..', '..', 'product_images');

    if (!fs.existsSync(dir)) {
        try { fs.mkdirSync(dir, { recursive: true }); } catch (_e) {}
    }
    return dir;
};

/**
 * GET /public-catalog - Lightweight catalog for mobile sync (Protected)
 */
router.get('/public-catalog', verifyToken, async (req, res) => {
    try {
        const { products } = await ProductService.getAllProducts(req.user, { minimal: 'true' });

        const mapped = products.map(p => ({
            ...p,
            stockQuantity: p.stockQuantity || p.stock || 0
        }));

        res.json(mapped);
    } catch (error) {
        console.error('Public catalog error:', error);
        res.status(500).json({ error: 'Error al obtener catálogo' });
    }
});

/**
 * POST /public-sync - Sync local mobile products to server (Protected + RBAC)
 */
router.post('/public-sync', verifyToken, requirePermission(['canCreateProducts', 'canManageInventory']), validate(publicSyncProductsSchema), async (req, res) => {
    try {
        const { products } = req.body;
        if (!Array.isArray(products)) return res.status(400).json({ error: 'Formato inválido' });

        const { Product } = require('../../database/models');
        const results = { success: [], errors: [] };

        for (const prodData of products) {
            try {
                let product = null;
                if (prodData.barcode) {
                    product = await Product.findOne({
                        where: { barcode: prodData.barcode, companyId: req.user.companyId }
                    });
                }

                if (!product && prodData.id && !prodData.id.toString().startsWith('local-')) {
                    product = await Product.findOne({
                        where: { id: prodData.id, companyId: req.user.companyId }
                    });
                }

                if (product) {
                    await ProductService.updateProduct(req.user, product.id, {
                        name: prodData.name,
                        price: prodData.price,
                        cost: prodData.cost,
                        stockQuantity: prodData.stock !== undefined ? prodData.stock : product.stockQuantity,
                        category: prodData.category,
                        barcode: prodData.barcode,
                        taxStatus: prodData.taxStatus,
                        supplierId: prodData.supplierId,
                        minStock: prodData.minStock,
                        stockUnit: prodData.stockUnit,
                        bulkUnitName: prodData.bulkUnitName,
                        unitsPerBulk: prodData.unitsPerBulk,
                        allowNegative: prodData.allowNegative !== undefined ? (prodData.allowNegative === true || prodData.allowNegative === 1 || prodData.allowNegative === 'true' || prodData.allowNegative === '1') : product.allowNegative,
                        isSoldByWeight: prodData.isSoldByWeight !== undefined ? (prodData.isSoldByWeight === true || prodData.isSoldByWeight === 1 || prodData.isSoldByWeight === 'true' || prodData.isSoldByWeight === '1') : product.isSoldByWeight
                    });
                    results.success.push({ id: prodData.id, action: 'updated' });
                } else {
                    const newId = prodData.id.toString().startsWith('local-') ? `MOB-${Date.now()}-${Math.floor(Math.random() * 1000)}` : prodData.id;
                    const newProd = await ProductService.createProduct(req.user, {
                        ...prodData,
                        id: newId,
                        stockQuantity: prodData.stock || 0
                    });
                    results.success.push({ id: prodData.id, action: 'created', newId: newProd.id });
                }
            } catch (err) {
                results.errors.push({ id: prodData.id, error: err.message });
            }
        }
        if (results.success.length > 0) {
            const io = req.app.get('io');
            if (io) io.to(req.user.companyId).emit('inventory_changed');
        }
        res.json({ success: true, results });
    } catch (error) {
        console.error('Product sync error:', error);
        res.status(500).json({ error: 'Error al sincronizar productos' });
    }
});

/**
 * POST /upload-image - Upload a product image from a base64 string (con validación estricta de magic bytes)
 */
router.post('/upload-image', requirePermission('canCreateProducts'), validate(uploadBase64ImageSchema), async (req, res) => {
    try {
        const { base64 } = req.body;
        if (!base64) return res.status(400).json({ error: 'No se proporcionaron datos de imagen' });

        const matches = base64.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
        if (!matches || matches.length !== 3) {
            return res.status(400).json({ error: 'Formato de imagen inválido' });
        }

        const type = matches[1];
        if (!type.startsWith('image/')) {
            return res.status(403).json({ error: 'Solo se permiten imágenes.' });
        }

        const data = Buffer.from(matches[2], 'base64');
        const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
        if (!data || data.length < 12 || data.length > MAX_IMAGE_BYTES) {
            return res.status(400).json({ error: 'Tamaño de imagen inválido (máximo 10 MB).' });
        }

        const isJpeg = data[0] === 0xFF && data[1] === 0xD8 && data[2] === 0xFF;
        const isPng = data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4E && data[3] === 0x47
            && data[4] === 0x0D && data[5] === 0x0A && data[6] === 0x1A && data[7] === 0x0A;
        const isGif = data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38
            && (data[4] === 0x37 || data[4] === 0x39) && data[5] === 0x61;
        const isWebp = data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46
            && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50;

        let extension = null;
        if (isJpeg) extension = 'jpg';
        else if (isPng) extension = 'png';
        else if (isWebp) extension = 'webp';
        else if (isGif) extension = 'gif';

        if (!extension) {
            return res.status(403).json({ error: 'Contenido binario de imagen inválido o no permitido (magic bytes rechazados).' });
        }

        const filename = `product_${Date.now()}_${Math.floor(Math.random() * 1000)}.${extension}`;
        const uploadDir = getProductImageUploadDir();
        const filePath = path.join(uploadDir, filename);

        fs.writeFileSync(filePath, data);

        const replicationDirs = [
            path.join(__dirname, '..', '..', 'product_images'),
            process.env.APPDATA ? path.join(process.env.APPDATA, 'isaac-pos', 'product_images') : null,
            process.env.APPDATA ? path.join(process.env.APPDATA, 'americanpos', 'product_images') : null,
            process.env.APPDATA ? path.join(process.env.APPDATA, 'Isaac POS', 'product_images') : null
        ].filter(Boolean);
        replicationDirs.forEach(dir => {
            try {
                if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
                fs.writeFileSync(path.join(dir, filename), data);
            } catch (_e) {}
        });

        try {
            const { uploadProductImageToSupabase } = require('../../services/CloudStorageService');
            uploadProductImageToSupabase(filename, data);
        } catch (e) {
            console.warn('[UPLOAD-IMAGE] No se pudo invocar CloudStorageService:', e.message);
        }

        const publicImageUri = `/product_images/${filename}`;
        res.json({ imageUri: publicImageUri, filename: publicImageUri });
    } catch (error) {
        console.error('Upload product image error:', error);
        res.status(500).json({ error: 'Error al procesar la imagen' });
    }
});

/**
 * POST /:id/generate-image - Generate a product image using AI
 */
router.post('/:id/generate-image', requirePermission('canCreateProducts'), validate(productIdOnlySchema), async (req, res) => {
    try {
        const result = await ProductService.generateImageIA(req.params.id, req.user);
        const io = req.app.get('io');
        if (io) io.to(req.user.companyId).emit('inventory_changed');
        res.json(result);
    } catch (error) {
        console.error('IA Image generation error:', error);
        res.status(500).json({ error: error.message });
    }
});

/**
 * POST /:id/search-images-ia - Busca imágenes candidatas con IA
 */
router.post('/:id/search-images-ia', requirePermission('canCreateProducts'), validate(searchImagesIaSchema), async (req, res) => {
    try {
        const { name, category } = req.body || {};
        const result = await ProductService.searchImagesIA(req.params.id, name, category, req.user);
        res.json(result);
    } catch (error) {
        console.warn('[IA IMAGE SEARCH] Aviso:', error.message);
        res.json({ images: [], error: error.message });
    }
});

/**
 * POST /:id/select-image-ia - Descarga y asocia la imagen seleccionada
 */
router.post('/:id/select-image-ia', requirePermission('canCreateProducts'), validate(selectImageIaSchema), async (req, res) => {
    try {
        const { imageUrl, name, category } = req.body || {};
        if (!imageUrl) return res.status(400).json({ error: 'Falta la URL de la imagen' });

        const result = await ProductService.downloadAndSetImage(req.params.id, imageUrl, name, category, req.user);
        const io = req.app.get('io');
        if (io && req.user?.companyId) io.to(req.user.companyId).emit('inventory_changed');
        res.json(result);
    } catch (error) {
        console.error('IA Image download error:', error);
        res.status(500).json({ error: error.message });
    }
});

const generateBarcodeHandler = async (req, res) => {
    try {
        const result = await ProductService.updateBarcodeIA(req.params.id, req.user);
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
};

router.post('/:id/generate-barcode', requirePermission('canCreateProducts'), validate(productIdOnlySchema), generateBarcodeHandler);
router.post('/:id/generate_barcode', requirePermission('canCreateProducts'), validate(productIdOnlySchema), generateBarcodeHandler);

/**
 * GET /semantic-search - Búsqueda semántica híbrida con IA y Trigramas (PostgreSQL 16)
 */
router.get('/semantic-search', async (req, res) => {
    try {
        const query = req.query.q || req.query.query || req.query.search;
        const companyId = resolveRequestCompanyId(req);
        const limit = parseInt(req.query.limit, 10) || 15;
        const SemanticSearchService = require('../../services/SemanticSearchService');
        const results = await SemanticSearchService.searchProducts(query, companyId, limit);
        res.json({ success: true, count: results.length, data: results });
    } catch (error) {
        console.error('Semantic search error:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

/**
 * GET /search-for-link - Quick search for linking products
 */
router.get('/search-for-link', async (req, res) => {
    try {
        const { search } = req.query;
        const products = await ProductService.searchProductsForLink(req.user, search);
        res.json(products);
    } catch (error) {
        console.error('Search for link error:', error);
        res.status(500).json({ error: 'Error al buscar productos' });
    }
});

module.exports = router;
