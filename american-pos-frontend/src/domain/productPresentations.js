/**
 * Reglas canónicas compartidas de presentaciones mayoristas (Caja / Bulto, Media Caja y Presentations[])
 * para Móvil POS, Inventario Móvil y tarjetas del catálogo.
 * Evita duplicación de fórmulas, badges fantasma "Caja (1u)" y desincronización con product_presentaciones.
 */

export function getValidDynamicPresentations(product) {
  const raw = Array.isArray(product?.Presentations)
    ? product.Presentations
    : (Array.isArray(product?.presentations) ? product.presentations : []);

  return raw
    .filter((p) => p && typeof p === 'object')
    .map((p, idx) => ({
      id: p.id ? String(p.id) : `pres_${idx}`,
      name: String(p.name || '').trim(),
      factorConversion: Number(p.factorConversion) || 0,
      price: Number(p.price) || 0,
      priceBs: Number(p.priceBs) || 0,
      cost: Number(p.cost) || 0,
      barcode: typeof p.barcode === 'string' && p.barcode.trim() ? p.barcode.trim() : null,
      isDefaultPurchase: Boolean(p.isDefaultPurchase),
      isDefaultSale: Boolean(p.isDefaultSale),
      orderIndex: p.orderIndex !== undefined ? Number(p.orderIndex) : idx
    }))
    .filter((p) => p.factorConversion > 0 && Math.abs(p.factorConversion - 1) > 0.0001 && p.name.length > 0);
}

/**
 * Devuelve la lista unificada y SIN DUPLICADOS de presentaciones (dinámicas + legacy bulk/midBulk)
 * evitando que un mismo empaque guardado tanto en Presentations[] como en unitsPerBulk aparezca 2 veces.
 */
export function getDeduplicatedPresentations(product, unitPriceUSD = 0) {
  if (!product || typeof product !== 'object') return [];
  const dynamicList = getValidDynamicPresentations(product);
  const seenKeys = new Set();
  const result = [];

  const normKey = (name, factor) => `${String(name || '').trim().toLowerCase()}__${Number(factor).toFixed(4)}`;

  for (const p of dynamicList) {
    const key = normKey(p.name, p.factorConversion);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    result.push({
      ...p,
      key: `pres_${p.id}`,
      type: `pres_${p.id}`,
      source: 'dynamic',
      raw: p,
      priceUSD: p.price > 0 ? p.price : Number((unitPriceUSD * p.factorConversion).toFixed(4))
    });
  }

  const unitsPerBulk = Number(product.unitsPerBulk) || 0;
  if (unitsPerBulk > 1) {
    const bulkName = String(product.bulkUnitName || '').trim() || 'Bulto';
    const hasFactorMatch = result.some((r) => Math.abs(r.factorConversion - unitsPerBulk) < 0.0001);
    if (!hasFactorMatch) {
      const bulkPrice = Number(product.bulkPrice) || 0;
      result.push({
        id: 'legacy_bulk',
        key: 'bulk',
        type: 'bulk',
        source: 'bulk',
        raw: null,
        name: bulkName,
        factorConversion: unitsPerBulk,
        price: bulkPrice,
        priceBs: Number(product.bulkPriceBs) || 0,
        priceUSD: bulkPrice > 0 ? bulkPrice : Number((unitPriceUSD * unitsPerBulk).toFixed(4)),
        barcode: product.bulkBarcode || null
      });
    }
  }

  const unitsPerMid = Number(product.unitsPerMidBulk) || 0;
  if (unitsPerMid > 0 && Math.abs(unitsPerMid - 1) > 0.0001) {
    const midName = String(product.midBulkUnitName || '').trim() || 'Media Caja';
    const hasFactorMatch = result.some((r) => Math.abs(r.factorConversion - unitsPerMid) < 0.0001);
    if (!hasFactorMatch) {
      const midPrice = Number(product.midBulkPrice) || 0;
      result.push({
        id: 'legacy_mid',
        key: 'mid',
        type: 'mid',
        source: 'mid',
        raw: null,
        name: midName,
        factorConversion: unitsPerMid,
        price: midPrice,
        priceBs: Number(product.midBulkPriceBs) || 0,
        priceUSD: midPrice > 0 ? midPrice : Number((unitPriceUSD * unitsPerMid).toFixed(4)),
        barcode: product.midBulkBarcode || null
      });
    }
  }

  return result.sort((a, b) => a.factorConversion - b.factorConversion);
}

/**
 * Determina si un producto tiene realmente al menos una presentación mayorista activa (>1 unidad).
 * Un bulkPrice residual con unitsPerBulk <= 1 NO cuenta como presentación válida.
 */
export function hasActiveProductPresentation(product) {
  if (!product || typeof product !== 'object') return false;
  const unitsPerBulk = Number(product.unitsPerBulk) || 0;
  const unitsPerMidBulk = Number(product.unitsPerMidBulk) || 0;
  if (unitsPerBulk > 1) return true;
  if (unitsPerMidBulk > 1) return true;
  return getValidDynamicPresentations(product).length > 0;
}

/**
 * Resuelve la presentación principal a mostrar en badges táctiles (tarjetas de catálogo POS).
 * Retorna null si el producto no tiene presentaciones válidas (>1 unidad).
 */
export function getPrimaryPresentationSummary(product, unitPriceUSD = 0) {
  if (!product || typeof product !== 'object') return null;

  const dynamicList = getValidDynamicPresentations(product);
  if (dynamicList.length > 0) {
    const preferred = dynamicList.find((p) => p.isDefaultSale)
      || dynamicList.find((p) => p.isDefaultPurchase)
      || dynamicList[0];
    const priceUSD = preferred.price > 0 ? preferred.price : (unitPriceUSD * preferred.factorConversion);
    return {
      name: preferred.name,
      units: preferred.factorConversion,
      priceUSD,
      extraCount: Math.max(0, dynamicList.length - 1),
      source: 'dynamic'
    };
  }

  const unitsPerBulk = Number(product.unitsPerBulk) || 0;
  if (unitsPerBulk > 1) {
    const bulkPrice = Number(product.bulkPrice) || 0;
    return {
      name: String(product.bulkUnitName || '').trim() || 'Caja',
      units: unitsPerBulk,
      priceUSD: bulkPrice > 0 ? bulkPrice : (unitPriceUSD * unitsPerBulk),
      extraCount: Number(product.unitsPerMidBulk) > 1 ? 1 : 0,
      source: 'bulk'
    };
  }

  const unitsPerMidBulk = Number(product.unitsPerMidBulk) || 0;
  if (unitsPerMidBulk > 1) {
    const midPrice = Number(product.midBulkPrice) || 0;
    return {
      name: String(product.midBulkUnitName || '').trim() || 'Media Caja',
      units: unitsPerMidBulk,
      priceUSD: midPrice > 0 ? midPrice : (unitPriceUSD * unitsPerMidBulk),
      extraCount: 0,
      source: 'mid'
    };
  }

  return null;
}

/**
 * Genera una firma compacta de las presentaciones de un producto para comparaciones memo().
 */
export function getProductPresentationsSignature(product) {
  const dyn = getValidDynamicPresentations(product);
  const dynSig = dyn.map((p) => `${p.id}:${p.name}:${p.factorConversion}:${p.price}:${p.barcode || ''}`).join('|');
  return [
    String(product?.bulkUnitName || ''),
    Number(product?.unitsPerBulk) || 0,
    Number(product?.bulkPrice) || 0,
    String(product?.bulkBarcode || ''),
    String(product?.midBulkUnitName || ''),
    Number(product?.unitsPerMidBulk) || 0,
    Number(product?.midBulkPrice) || 0,
    String(product?.midBulkBarcode || ''),
    dynSig
  ].join('::');
}

const sameNameNormalized = (a, b) =>
  String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

/**
 * Construye el estado inicial de campos de presentaciones para MobileQuickProductModal
 * a partir de un producto existente (o valores vacíos si es producto nuevo).
 */
export function buildPresentationFormState(product = null, exchangeRate = 1) {
  const rate = Number(exchangeRate) > 0 ? Number(exchangeRate) : 1;

  if (!product) {
    return {
      enableBulk: false,
      bulkUnitName: '',
      unitsPerBulk: '',
      bulkPrice: '',
      bulkPriceBs: '',
      bulkBarcode: '',
      bulkCost: '',
      bulkPresentationId: null,
      enableMidBulk: false,
      midBulkUnitName: '',
      unitsPerMidBulk: '',
      midBulkPrice: '',
      midBulkPriceBs: '',
      midBulkBarcode: '',
      midBulkPresentationId: null,
      extraPresentations: []
    };
  }

  const dynamicList = getValidDynamicPresentations(product);
  const sortedDynamic = [...dynamicList].sort((a, b) => a.factorConversion - b.factorConversion);

  let upb = Number(product.unitsPerBulk) || 0;
  let bp = Number(product.bulkPrice) || 0;
  let bpBs = Number(product.bulkPriceBs) || 0;
  let bulkUnitName = String(product.bulkUnitName || '').trim();
  let bulkBarcode = String(product.bulkBarcode || '').trim();
  let bulkCost = Number(product.bulkCost) || 0;
  let bulkPresentationId = null;

  let upmb = Number(product.unitsPerMidBulk) || 0;
  let mbp = Number(product.midBulkPrice) || 0;
  let mbpBs = Number(product.midBulkPriceBs) || 0;
  let midBulkUnitName = String(product.midBulkUnitName || '').trim();
  let midBulkBarcode = String(product.midBulkBarcode || '').trim();
  let midBulkPresentationId = null;

  const consumedDynamicIds = new Set();

  // Enlazar la presentación principal con product_presentaciones si existe
  if (sortedDynamic.length > 0) {
    let matchedBulk = null;
    if (upb > 1) {
      matchedBulk = sortedDynamic.find(
        (p) => Math.abs(p.factorConversion - upb) < 0.0001 && (!bulkUnitName || sameNameNormalized(p.name, bulkUnitName))
      ) || sortedDynamic.find((p) => Math.abs(p.factorConversion - upb) < 0.0001);
    }
    if (!matchedBulk) {
      matchedBulk = sortedDynamic.find((p) => p.isDefaultPurchase) || sortedDynamic[sortedDynamic.length - 1];
      if (upb <= 1 && matchedBulk) {
        upb = matchedBulk.factorConversion;
        bp = matchedBulk.price;
        bpBs = matchedBulk.priceBs || (bp > 0 ? Number((bp * rate).toFixed(2)) : 0);
        bulkUnitName = matchedBulk.name;
        bulkBarcode = matchedBulk.barcode || '';
        bulkCost = matchedBulk.cost || bulkCost;
      }
    }
    if (matchedBulk) {
      bulkPresentationId = matchedBulk.id;
      consumedDynamicIds.add(matchedBulk.id);
    }

    const remainingAfterBulk = sortedDynamic.filter((p) => !consumedDynamicIds.has(p.id));
    if (remainingAfterBulk.length > 0) {
      let matchedMid = null;
      if (upmb > 1) {
        matchedMid = remainingAfterBulk.find(
          (p) => Math.abs(p.factorConversion - upmb) < 0.0001 && (!midBulkUnitName || sameNameNormalized(p.name, midBulkUnitName))
        ) || remainingAfterBulk.find((p) => Math.abs(p.factorConversion - upmb) < 0.0001);
      }
      if (!matchedMid && upmb <= 1) {
        matchedMid = remainingAfterBulk[remainingAfterBulk.length - 1];
        upmb = matchedMid.factorConversion;
        mbp = matchedMid.price;
        mbpBs = matchedMid.priceBs || (mbp > 0 ? Number((mbp * rate).toFixed(2)) : 0);
        midBulkUnitName = matchedMid.name;
        midBulkBarcode = matchedMid.barcode || '';
      }
      if (matchedMid) {
        midBulkPresentationId = matchedMid.id;
        consumedDynamicIds.add(matchedMid.id);
      }
    }
  }

  const enableBulk = upb > 1;
  const enableMidBulk = upmb > 1;

  const extraPresentations = sortedDynamic
    .filter((p) => !consumedDynamicIds.has(p.id))
    .map((p) => ({
      ...p,
      price: p.price > 0 ? String(p.price) : '',
      priceBs: p.priceBs > 0 ? String(p.priceBs) : (p.price > 0 ? String((p.price * rate).toFixed(2)) : ''),
      cost: p.cost > 0 ? String(p.cost) : '',
      barcode: p.barcode || ''
    }));

  return {
    enableBulk,
    bulkUnitName: enableBulk ? (bulkUnitName || 'Caja') : '',
    unitsPerBulk: enableBulk ? String(upb) : '',
    bulkPrice: enableBulk && bp > 0 ? String(bp) : '',
    bulkPriceBs: enableBulk ? (bpBs > 0 ? String(bpBs) : (bp > 0 ? String((bp * rate).toFixed(2)) : '')) : '',
    bulkBarcode: enableBulk ? bulkBarcode : '',
    bulkCost: enableBulk && bulkCost > 0 ? String(bulkCost) : '',
    bulkPresentationId: enableBulk ? bulkPresentationId : null,
    enableMidBulk,
    midBulkUnitName: enableMidBulk ? (midBulkUnitName || 'Media Caja') : '',
    unitsPerMidBulk: enableMidBulk ? String(upmb) : '',
    midBulkPrice: enableMidBulk && mbp > 0 ? String(mbp) : '',
    midBulkPriceBs: enableMidBulk ? (mbpBs > 0 ? String(mbpBs) : (mbp > 0 ? String((mbp * rate).toFixed(2)) : '')) : '',
    midBulkBarcode: enableMidBulk ? midBulkBarcode : '',
    midBulkPresentationId: enableMidBulk ? midBulkPresentationId : null,
    extraPresentations
  };
}

/**
 * Construye el bloque exacto de campos mayoristas + `presentations` para guardar en API/PostgreSQL y SQLite local.
 * Cuando una presentación se desactiva o elimina, limpia todos sus campos legacy a 0/vacío/null y emite
 * `presentations` actualizado (incluyendo `[]` si no queda ninguna), para que PostgreSQL borre `product_presentaciones`.
 */
export function buildPresentationPayload(formData = {}, { price = 0, cost = 0, exchangeRate = 1, includeCosts = true } = {}) {
  const rate = Number(exchangeRate) > 0 ? Number(exchangeRate) : 1;
  const safePrice = Number.isFinite(Number(price)) ? Number(price) : 0;
  const safeCost = Number.isFinite(Number(cost)) ? Number(cost) : 0;

  const rawUnitsBulk = parseFloat(formData.unitsPerBulk) || 0;
  const isBulkActive = Boolean(formData.enableBulk !== false) && rawUnitsBulk > 1;
  const unitsPerBulk = isBulkActive ? rawUnitsBulk : 1;
  const rawBulkPrice = isBulkActive ? (parseFloat(formData.bulkPrice) || 0) : 0;
  const bulkPrice = isBulkActive
    ? (rawBulkPrice > 0 ? rawBulkPrice : (safePrice > 0 ? Number((safePrice * unitsPerBulk).toFixed(2)) : 0))
    : 0;
  const bulkPriceBs = isBulkActive && bulkPrice > 0 ? Number((bulkPrice * rate).toFixed(2)) : 0;
  const bulkUnitName = isBulkActive ? (String(formData.bulkUnitName || '').trim() || 'Caja') : '';
  const bulkBarcode = isBulkActive && String(formData.bulkBarcode || '').trim()
    ? String(formData.bulkBarcode).trim()
    : null;
  const bulkCost = isBulkActive
    ? (parseFloat(formData.bulkCost) || Number((safeCost * unitsPerBulk).toFixed(4)))
    : 0;

  const rawUnitsMid = parseFloat(formData.unitsPerMidBulk) || 0;
  const isMidActive = Boolean(formData.enableMidBulk) && rawUnitsMid > 1;
  const unitsPerMidBulk = isMidActive ? rawUnitsMid : 0;
  const rawMidPrice = isMidActive ? (parseFloat(formData.midBulkPrice) || 0) : 0;
  const midBulkPrice = isMidActive
    ? (rawMidPrice > 0 ? rawMidPrice : (safePrice > 0 ? Number((safePrice * unitsPerMidBulk).toFixed(2)) : 0))
    : 0;
  const midBulkPriceBs = isMidActive && midBulkPrice > 0 ? Number((midBulkPrice * rate).toFixed(2)) : 0;
  const midBulkUnitName = isMidActive ? (String(formData.midBulkUnitName || '').trim() || 'Media Caja') : '';
  const midBulkBarcode = isMidActive && String(formData.midBulkBarcode || '').trim()
    ? String(formData.midBulkBarcode).trim()
    : null;
  const midBulkCost = isMidActive ? Number((safeCost * unitsPerMidBulk).toFixed(4)) : 0;

  // Construir arreglo `presentations` coherente con product_presentaciones
  const presentations = [];
  const rawExtras = Array.isArray(formData.extraPresentations) ? formData.extraPresentations : [];

  for (const extra of rawExtras) {
    if (!extra || typeof extra !== 'object') continue;
    const factor = parseFloat(extra.factorConversion) || 0;
    const name = String(extra.name || '').trim();
    if (factor <= 0 || Math.abs(factor - 1) < 0.0001 || !name) continue;
    const ePrice = parseFloat(extra.price) || (safePrice > 0 ? Number((safePrice * factor).toFixed(2)) : 0);
    const eCost = parseFloat(extra.cost) || Number((safeCost * factor).toFixed(4));
    presentations.push({
      ...(extra.id ? { id: String(extra.id) } : {}),
      name,
      factorConversion: factor,
      price: ePrice,
      cost: includeCosts ? eCost : 0,
      barcode: String(extra.barcode || '').trim() || null,
      isDefaultPurchase: Boolean(extra.isDefaultPurchase),
      isDefaultSale: Boolean(extra.isDefaultSale),
      orderIndex: presentations.length
    });
  }

  if (isMidActive) {
    presentations.push({
      ...(formData.midBulkPresentationId ? { id: String(formData.midBulkPresentationId) } : {}),
      name: midBulkUnitName,
      factorConversion: unitsPerMidBulk,
      price: midBulkPrice,
      cost: includeCosts ? midBulkCost : 0,
      barcode: midBulkBarcode,
      isDefaultPurchase: false,
      isDefaultSale: false,
      orderIndex: presentations.length
    });
  }

  if (isBulkActive) {
    presentations.push({
      ...(formData.bulkPresentationId ? { id: String(formData.bulkPresentationId) } : {}),
      name: bulkUnitName,
      factorConversion: unitsPerBulk,
      price: bulkPrice,
      cost: includeCosts ? bulkCost : 0,
      barcode: bulkBarcode,
      isDefaultPurchase: true,
      isDefaultSale: false,
      orderIndex: presentations.length
    });
  }

  // Ordenar de menor a mayor factor y asignar orderIndex limpio
  presentations.sort((a, b) => a.factorConversion - b.factorConversion);
  presentations.forEach((p, idx) => {
    p.orderIndex = idx;
  });

  // Si solo quedaron extraPresentations (sin caja principal), promover la mayor a los campos legacy
  // para mantener paridad total con ProductPricingDetail de Desktop
  let finalBulkUnitName = bulkUnitName;
  let finalUnitsPerBulk = unitsPerBulk;
  let finalBulkPrice = bulkPrice;
  let finalBulkPriceBs = bulkPriceBs;
  let finalBulkBarcode = bulkBarcode;
  let finalBulkCost = bulkCost;

  if (!isBulkActive && presentations.length > 0) {
    const highest = presentations.find((p) => p.isDefaultPurchase) || presentations[presentations.length - 1];
    finalBulkUnitName = highest.name;
    finalUnitsPerBulk = highest.factorConversion;
    finalBulkPrice = highest.price;
    finalBulkPriceBs = highest.price > 0 ? Number((highest.price * rate).toFixed(2)) : 0;
    finalBulkBarcode = highest.barcode || null;
    finalBulkCost = highest.cost || 0;
  }

  return {
    bulkUnitName: finalBulkUnitName,
    unitsPerBulk: finalUnitsPerBulk,
    bulkPrice: finalBulkPrice,
    bulkPriceBs: finalBulkPriceBs,
    bulkBarcode: finalBulkBarcode,
    ...(includeCosts ? { bulkCost: finalBulkCost } : {}),
    midBulkUnitName,
    unitsPerMidBulk,
    midBulkPrice,
    midBulkPriceBs,
    midBulkBarcode,
    ...(includeCosts ? { midBulkCost } : {}),
    presentations
  };
}
