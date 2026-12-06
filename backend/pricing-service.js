import { reconcileFirebaseProducts } from './reconciliation-service.js';
import { resolveNormalDeliveryFee } from './promo-engine.js';

const DEFAULT_PROMO_CODE_TTL_MS = 15 * 60 * 1000;
const CATALOG_CACHE_TTL_MS = 30 * 1000;

export function cleanText(value, fallback = '') {
  if (value === undefined || value === null) return fallback;
  const cleaned = String(value)
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
  return cleaned || fallback;
}

export function normalizePromoCode(value) {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
}

export function normalizeMatchKey(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function toArrayList(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && typeof parsed === 'object') return Object.values(parsed);
      return [trimmed];
    } catch {
      return [trimmed];
    }
  }
  if (value && typeof value === 'object') return Object.values(value);
  return [];
}

export function normalizeOptionList(rawList, basePrice = 0, fallbackToBasePrice = false) {
  return toArrayList(rawList)
    .map((entry, index) => {
      if (entry && typeof entry === 'object') {
        const name = cleanText(
          entry.name ?? entry.label ?? entry.value ?? entry.volume ?? entry.size ?? entry.color ?? '',
          `Variante ${index + 1}`
        );
        const rawPrice = entry.price ?? entry.amount;
        const parsedPrice = rawPrice !== undefined && rawPrice !== null && rawPrice !== '' ? Number(rawPrice) : NaN;
        const price = Number.isFinite(parsedPrice) && parsedPrice > 0
          ? Math.round(parsedPrice)
          : (fallbackToBasePrice ? Math.max(0, Math.round(Number(basePrice || 0))) : null);
        const rawStock = entry.stock;
        const stock = rawStock !== undefined && rawStock !== null && rawStock !== '' && Number.isFinite(Number(rawStock))
          ? Math.max(0, Math.floor(Number(rawStock)))
          : null;
        return { name, key: normalizeMatchKey(name), price, stock };
      }
      const text = cleanText(entry, '');
      if (!text) return null;
      const colonIdx = text.lastIndexOf(':');
      if (colonIdx > 0) {
        const label = cleanText(text.slice(0, colonIdx), '');
        const rhsRaw = text.slice(colonIdx + 1).replace(/[^0-9.-]/g, '');
        const parsedPrice = rhsRaw ? Number(rhsRaw) : NaN;
        if (label) {
          return {
            name: label,
            key: normalizeMatchKey(label),
            price: Number.isFinite(parsedPrice) && parsedPrice > 0
              ? Math.round(parsedPrice)
              : (fallbackToBasePrice ? Math.max(0, Math.round(Number(basePrice || 0))) : null),
            stock: null
          };
        }
      }
      return {
        name: text,
        key: normalizeMatchKey(text),
        price: fallbackToBasePrice ? Math.max(0, Math.round(Number(basePrice || 0))) : null,
        stock: null
      };
    })
    .filter(item => item && item.name);
}

export function normalizeProductVariants(product) {
  if (!product || typeof product !== 'object') return [];
  const basePrice = Math.max(0, Math.round(Number(product.price || 0)));
  const hasScopedVariantMap = product.variants && typeof product.variants === 'object' && !Array.isArray(product.variants) && (
    product.variants.pointures !== undefined ||
    product.variants.sizes !== undefined ||
    product.variants.colors !== undefined ||
    product.variants.volumes !== undefined
  );
  const raw = hasScopedVariantMap
    ? (toArrayList(product.variants.volumes).length ? product.variants.volumes : (toArrayList(product.volumes).length ? product.volumes : product.options))
    : (toArrayList(product.variants).length
      ? product.variants
      : (toArrayList(product.volumes).length ? product.volumes : product.options));
  return normalizeOptionList(raw, basePrice, true);
}

export function resolveProductItemSelection(product, rawItem = {}) {
  if (!product || typeof product !== 'object') {
    const err = new Error('Produit introuvable dans le catalogue officiel.');
    err.status = 400;
    err.code = 'product_not_found';
    throw err;
  }

  const productId = cleanText(product.id, '');
  const productName = cleanText(
    product.nameFR || product.title_fr || product.title || product.name || product.nameEN || productId,
    productId
  );

  if (product.active === false) {
    const err = new Error(`Le produit "${productName}" n'est plus disponible à la vente.`);
    err.status = 400;
    err.code = 'product_inactive';
    throw err;
  }

  const rawQty = rawItem.qty ?? rawItem.quantity ?? 1;
  const qty = Number(rawQty);
  if (!Number.isFinite(qty) || qty <= 0 || Math.floor(qty) !== qty || qty > 500) {
    const err = new Error(`Quantité invalide pour "${productName}".`);
    err.status = 400;
    err.code = 'invalid_quantity';
    throw err;
  }

  const basePrice = Math.max(0, Math.round(Number(product.price || 0)));
  const scopedVariants = product.variants && typeof product.variants === 'object' && !Array.isArray(product.variants)
    ? product.variants
    : null;
  const mergeOptionLists = (primaryRaw, overrideRaw) => {
    const baseOpts = normalizeOptionList(primaryRaw, basePrice, false);
    const overOpts = normalizeOptionList(overrideRaw, basePrice, false);
    if (!overOpts.length) return baseOpts;
    if (!baseOpts.length) return overOpts;
    const byKey = new Map(baseOpts.map(opt => [opt.key, { ...opt }]));
    for (const ov of overOpts) {
      const existing = byKey.get(ov.key);
      if (existing) {
        if (ov.price !== null) existing.price = ov.price;
        if (ov.stock !== null) existing.stock = ov.stock;
      } else {
        byKey.set(ov.key, { ...ov });
      }
    }
    return [...byKey.values()];
  };
  const variantList = normalizeProductVariants(product);
  const sizeList = mergeOptionLists(product.sizes, scopedVariants?.sizes);
  const colorList = mergeOptionLists(product.colors, scopedVariants?.colors);
  const pointureList = mergeOptionLists(product.pointures ?? product.shoeSizes, scopedVariants?.pointures);

  const nestedVariants = rawItem.variants && typeof rawItem.variants === 'object' ? rawItem.variants : {};
  const requestedVolume = cleanText(
    rawItem.volume ?? rawItem.variant ?? nestedVariants.volume ?? nestedVariants.variant ?? nestedVariants.contenance,
    ''
  );
  const requestedSize = cleanText(rawItem.size ?? nestedVariants.size ?? nestedVariants.taille, '');
  const requestedColor = cleanText(rawItem.color ?? nestedVariants.color ?? nestedVariants.couleur, '');
  const requestedPointure = cleanText(
    rawItem.pointure ?? rawItem.shoeSize ?? rawItem.shoe_size ?? nestedVariants.pointure ?? nestedVariants.shoeSize,
    ''
  );

  let matchedVariant = null;
  if (requestedVolume) {
    const reqKey = normalizeMatchKey(requestedVolume);
    if (variantList.length > 0) {
      matchedVariant = variantList.find(v => v.key === reqKey) || null;
      if (!matchedVariant) {
        const err = new Error(`Variante "${requestedVolume}" introuvable pour "${productName}".`);
        err.status = 400;
        err.code = 'invalid_variant';
        throw err;
      }
    } else if (product.volume && normalizeMatchKey(product.volume) !== reqKey) {
      const err = new Error(`Variante "${requestedVolume}" introuvable pour "${productName}".`);
      err.status = 400;
      err.code = 'invalid_variant';
      throw err;
    }
  }

  let matchedSize = null;
  if (requestedSize) {
    const sizeKey = normalizeMatchKey(requestedSize);
    if (sizeList.length > 0) {
      matchedSize = sizeList.find(s => s.key === sizeKey) || null;
      if (!matchedSize) {
        const err = new Error(`Taille "${requestedSize}" introuvable pour "${productName}".`);
        err.status = 400;
        err.code = 'invalid_variant';
        throw err;
      }
    }
  }

  let matchedColor = null;
  if (requestedColor) {
    const colorKey = normalizeMatchKey(requestedColor);
    if (colorList.length > 0) {
      matchedColor = colorList.find(c => c.key === colorKey) || null;
      if (!matchedColor) {
        const err = new Error(`Couleur "${requestedColor}" introuvable pour "${productName}".`);
        err.status = 400;
        err.code = 'invalid_variant';
        throw err;
      }
    }
  }

  let matchedPointure = null;
  if (requestedPointure) {
    const pointureKey = normalizeMatchKey(requestedPointure);
    if (pointureList.length > 0) {
      matchedPointure = pointureList.find(p => p.key === pointureKey) || null;
      if (!matchedPointure) {
        const err = new Error(`Pointure "${requestedPointure}" introuvable pour "${productName}".`);
        err.status = 400;
        err.code = 'invalid_variant';
        throw err;
      }
    }
  }

  let unitPrice = basePrice;
  if (matchedVariant && Number.isFinite(matchedVariant.price) && matchedVariant.price > 0) {
    unitPrice = matchedVariant.price;
  } else if (matchedSize && Number.isFinite(matchedSize.price) && matchedSize.price > 0) {
    unitPrice = matchedSize.price;
  } else if (matchedColor && Number.isFinite(matchedColor.price) && matchedColor.price > 0) {
    unitPrice = matchedColor.price;
  } else if (matchedPointure && Number.isFinite(matchedPointure.price) && matchedPointure.price > 0) {
    unitPrice = matchedPointure.price;
  }

  const productHasStock = product.stock !== undefined && product.stock !== null && product.stock !== '' && Number.isFinite(Number(product.stock));
  const productStock = productHasStock ? Math.max(0, Math.floor(Number(product.stock))) : null;
  const variantStock = matchedVariant && Number.isFinite(matchedVariant.stock) ? matchedVariant.stock : null;

  const resolvedSize = matchedSize ? matchedSize.name : (requestedSize || null);
  const resolvedColor = matchedColor ? matchedColor.name : (requestedColor || null);
  const resolvedVolume = matchedVariant ? matchedVariant.name : (requestedVolume || null);
  const resolvedPointure = matchedPointure ? matchedPointure.name : (requestedPointure || null);
  const lineKeyParts = [productId, resolvedSize || '', resolvedColor || '', resolvedVolume || ''];
  if (resolvedPointure) lineKeyParts.push(resolvedPointure);
  const lineKey = lineKeyParts.join('|');

  const clientSubmittedPrice = rawItem.price !== undefined && rawItem.price !== null && rawItem.price !== ''
    ? Math.round(Number(rawItem.price))
    : null;
  const priceTampered = clientSubmittedPrice !== null && Number.isFinite(clientSubmittedPrice) && clientSubmittedPrice !== unitPrice;

  return {
    productId,
    productName,
    qty,
    unitPrice,
    lineTotal: unitPrice * qty,
    size: resolvedSize,
    color: resolvedColor,
    volume: resolvedVolume,
    pointure: resolvedPointure,
    lineKey,
    isEssential: Boolean(product.isEssential ?? product.is_essential),
    productStock,
    variantStock,
    priceTampered,
    clientSubmittedPrice,
    product,
    rawItem
  };
}

export function calculateEssentialsPricing(resolvedLines = []) {
  let nonEssentialSubtotal = 0;
  let essentialNormalTotal = 0;
  const essentialUnitPrices = [];

  for (const line of resolvedLines) {
    if (line.isEssential) {
      essentialNormalTotal += line.unitPrice * line.qty;
      for (let i = 0; i < line.qty; i += 1) {
        essentialUnitPrices.push(line.unitPrice);
      }
    } else {
      nonEssentialSubtotal += line.unitPrice * line.qty;
    }
  }

  // Deterministic order-independent grouping: bundles of 3 cover the highest unit prices,
  // leaving the lowest remainder units priced individually.
  const sorted = [...essentialUnitPrices].sort((a, b) => a - b);
  const bundles = Math.floor(sorted.length / 3);
  const remainderCount = sorted.length % 3;
  const remainderTotal = sorted.slice(0, remainderCount).reduce((sum, val) => sum + val, 0);
  const essentialPromoTotal = bundles * 1000 + remainderTotal;
  const essentialsSavings = Math.max(0, essentialNormalTotal - essentialPromoTotal);

  return {
    itemsSubtotal: nonEssentialSubtotal + essentialPromoTotal,
    nonEssentialSubtotal,
    essentialCount: essentialUnitPrices.length,
    essentialBundles: bundles,
    essentialRemainderCount: remainderCount,
    essentialNormalTotal,
    essentialPromoTotal,
    essentialsSavings
  };
}

export function resolveEngravingsPricing({ resolvedLines = [], rawEngravings = null } = {}) {
  const isMap = Boolean(rawEngravings && typeof rawEngravings === 'object' && !Array.isArray(rawEngravings));
  const arrayEntries = Array.isArray(rawEngravings)
    ? rawEngravings.filter(e => e && typeof e === 'object')
    : [];

  const consumedProductFallback = new Set();
  const breakdown = [];
  let engravingsTotal = 0;
  let clientEngravingTampered = false;

  for (const line of resolvedLines) {
    const product = line.product;
    const rawItem = line.rawItem || {};

    let rawEntry = null;
    let source = null;

    const inlineText = cleanText(rawItem.engravingText ?? rawItem.engraving?.text, '');
    if (inlineText) {
      rawEntry = {
        text: inlineText,
        price: rawItem.engraving?.price ?? rawItem.engravingPrice,
        qty: rawItem.engravingQty
      };
      source = 'item';
    } else if (isMap && rawEngravings[line.lineKey] !== undefined && rawEngravings[line.lineKey] !== null) {
      rawEntry = rawEngravings[line.lineKey];
      source = 'lineKey';
    } else if (arrayEntries.length) {
      const matchArr = arrayEntries.find(e =>
        (e.lineKey && String(e.lineKey) === line.lineKey) ||
        (!e.lineKey && e.productId && String(e.productId) === line.productId && !consumedProductFallback.has(line.productId))
      );
      if (matchArr) {
        rawEntry = matchArr;
        if (!matchArr.lineKey) consumedProductFallback.add(line.productId);
        source = 'array';
      }
    } else if (
      isMap &&
      rawEngravings[line.productId] !== undefined &&
      rawEngravings[line.productId] !== null &&
      !consumedProductFallback.has(line.productId)
    ) {
      rawEntry = rawEngravings[line.productId];
      consumedProductFallback.add(line.productId);
      source = 'productId';
    }

    if (!rawEntry) continue;

    const text = typeof rawEntry === 'string'
      ? cleanText(rawEntry, '')
      : cleanText(rawEntry.text ?? rawEntry.label ?? '', '');
    if (!text) continue;

    const engCfg = product?.engraving && typeof product.engraving === 'object' ? product.engraving : {};
    if (engCfg.enabled !== true) {
      const err = new Error(`La gravure personnalisée n'est pas activée pour "${line.productName}".`);
      err.status = 400;
      err.code = 'engraving_disabled';
      throw err;
    }

    const maxChars = Math.max(1, Math.floor(Number(engCfg.maxChars || 20)));
    if (text.length > maxChars) {
      const err = new Error(`Le texte de gravure pour "${line.productName}" dépasse ${maxChars} caractères.`);
      err.status = 400;
      err.code = 'engraving_too_long';
      throw err;
    }

    const unitEngravingPrice = Math.max(0, Math.round(Number(engCfg.price || 0)));
    const clientSentEngPrice = typeof rawEntry === 'object' && rawEntry.price !== undefined && rawEntry.price !== null
      ? Math.round(Number(rawEntry.price))
      : null;
    if (clientSentEngPrice !== null && Number.isFinite(clientSentEngPrice) && clientSentEngPrice !== unitEngravingPrice) {
      clientEngravingTampered = true;
    }

    const reqEngQty = typeof rawEntry === 'object' && rawEntry.qty !== undefined && rawEntry.qty !== null
      ? Number(rawEntry.qty)
      : line.qty;
    const engQty = Number.isFinite(reqEngQty) && reqEngQty >= 1
      ? Math.min(line.qty, Math.floor(reqEngQty))
      : line.qty;

    const total = unitEngravingPrice * engQty;
    engravingsTotal += total;
    breakdown.push({
      productId: line.productId,
      lineKey: line.lineKey,
      productName: line.productName,
      text,
      unitPrice: unitEngravingPrice,
      qty: engQty,
      total,
      source
    });
  }

  return {
    engravingsTotal,
    breakdown,
    clientEngravingTampered
  };
}

export function resolveGiftPricing({ input = {}, giftSettings = null, ftMap = null, isCatalogMode = true } = {}) {
  const gsRaw = giftSettings && typeof giftSettings === 'object' && !Array.isArray(giftSettings) ? giftSettings : null;
  const gsConfigured = gsRaw && (
    gsRaw.enabled !== undefined ||
    gsRaw.price !== undefined ||
    gsRaw.labelFR !== undefined ||
    gsRaw.titleFR !== undefined
  ) ? gsRaw : null;
  const ft = ftMap && typeof ftMap === 'object' && !Array.isArray(ftMap) ? ftMap : null;

  const ftToggleRaw = ft ? (ft['ft_ft-gift-enabled'] ?? ft['ft-gift-enabled']) : undefined;
  const explicitGiftDisabled =
    (ftToggleRaw === false && gsConfigured?.enabled !== true) ||
    (gsConfigured && gsConfigured.enabled === false && ftToggleRaw !== true);

  const clientGiftFeeRaw = input.giftFee ?? input.giftPrice;
  const clientGiftFee = clientGiftFeeRaw !== undefined && clientGiftFeeRaw !== null && clientGiftFeeRaw !== ''
    ? Math.max(0, Math.round(Number(clientGiftFeeRaw) || 0))
    : null;
  const cleanGiftMsg = cleanText(input.giftMessage, '');
  const wantsGift = Boolean(
    input.giftSelected === true ||
    input.gift === true ||
    cleanGiftMsg ||
    (clientGiftFee !== null && clientGiftFee > 0)
  );

  if (!wantsGift) {
    return {
      giftSelected: false,
      giftFee: 0,
      giftMessage: null,
      giftTampered: false
    };
  }

  if (explicitGiftDisabled) {
    return {
      giftSelected: false,
      giftFee: 0,
      giftMessage: null,
      giftTampered: Boolean(clientGiftFee !== null && clientGiftFee > 0)
    };
  }

  if (gsConfigured) {
    const officialPrice = Math.max(0, Math.round(Number(gsConfigured.price || 0)));
    const tampered = clientGiftFee !== null && clientGiftFee !== officialPrice;
    return {
      giftSelected: true,
      giftFee: officialPrice,
      giftMessage: cleanGiftMsg || null,
      giftTampered: tampered
    };
  }

  if (isCatalogMode) {
    return {
      giftSelected: true,
      giftFee: 0,
      giftMessage: cleanGiftMsg || null,
      giftTampered: Boolean(clientGiftFee !== null && clientGiftFee > 0)
    };
  }

  return {
    giftSelected: true,
    giftFee: clientGiftFee ?? 0,
    giftMessage: cleanGiftMsg || null,
    giftTampered: false
  };
}

export function normalizeProductRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const legacy = raw.legacy_data && typeof raw.legacy_data === 'object' ? raw.legacy_data : {};
  const id = cleanText(raw.id ?? legacy.id, '');
  if (!id) return null;
  return {
    ...legacy,
    ...raw,
    id,
    nameFR: raw.nameFR ?? raw.title_fr ?? raw.title ?? raw.name_fr ?? legacy.nameFR ?? '',
    nameEN: raw.nameEN ?? raw.title_en ?? raw.name_en ?? legacy.nameEN ?? '',
    price: Number(raw.price ?? legacy.price ?? 0),
    stock: raw.stock !== undefined && raw.stock !== null ? raw.stock : legacy.stock,
    variants: raw.variants ?? legacy.variants,
    volumes: raw.volumes ?? legacy.volumes,
    options: raw.options ?? legacy.options,
    sizes: raw.sizes ?? legacy.sizes,
    pointures: raw.pointures ?? raw.shoeSizes ?? legacy.pointures ?? legacy.shoeSizes,
    colors: raw.colors ?? legacy.colors,
    engraving: (raw.engraving && typeof raw.engraving === 'object' && Object.keys(raw.engraving).length)
      ? raw.engraving
      : (legacy.engraving && typeof legacy.engraving === 'object' ? legacy.engraving : {}),
    isEssential: Boolean(raw.isEssential ?? raw.is_essential ?? legacy.isEssential ?? legacy.is_essential),
    active: raw.active !== undefined ? raw.active !== false : legacy.active !== false
  };
}

export function createPricingService({
  readStoreValue,
  writeStoreValue,
  getFbDb,
  getFirebaseAdminDb,
  getSupa,
  getSupabaseClient,
  promoEngine,
  resolvePricingConfig,
  getPricingOverrides,
  isRecordDeleted,
  databaseUrl = String(process.env.FIREBASE_DATABASE_URL || process.env.FIREBASE_DB_URL || '').trim() || 'https://lempreinte-d-emil-default-rtdb.europe-west1.firebasedatabase.app',
  disableExternalNetwork = false,
  isIsolatedTestEnv = false,
  promoReservationTtlMs = DEFAULT_PROMO_CODE_TTL_MS,
  persistProductStock = null,
  onStockAdjusted = null,
  getNow = () => Date.now()
} = {}) {
  const resolveFbDbFn = typeof getFbDb === 'function' ? getFbDb : getFirebaseAdminDb;
  const resolveSupaFn = typeof getSupa === 'function' ? getSupa : getSupabaseClient;
  const resolvePricingCfgFn = typeof resolvePricingConfig === 'function' ? resolvePricingConfig : getPricingOverrides;
  const isDeletedProduct = (id) => typeof isRecordDeleted === 'function' && Boolean(isRecordDeleted('products', id));

  let promoCodeMutex = Promise.resolve();
  function withPromoCodeLock(fn) {
    const run = promoCodeMutex.then(() => fn());
    promoCodeMutex = run.catch(() => {});
    return run;
  }

  let stockMutex = Promise.resolve();
  function withStockLock(fn) {
    const run = stockMutex.then(() => fn());
    stockMutex = run.catch(() => {});
    return run;
  }

  let catalogCache = { items: [], expiresAt: 0 };
  function invalidateCatalogCache() {
    catalogCache = { items: [], expiresAt: 0 };
  }

  async function loadOfficialProductsCatalog() {
    const byId = new Map();

    // 1. Firebase Admin RTDB (authoritative source of truth when configured)
    const fbDb = typeof resolveFbDbFn === 'function' ? resolveFbDbFn() : null;
    if (fbDb) {
      try {
        const snap = await fbDb.ref('storedData/products').once('value');
        const rawFb = snap.val();
        if (rawFb) {
          const reconciled = reconcileFirebaseProducts(rawFb);
          for (const item of reconciled.canonicalProducts || []) {
            const norm = normalizeProductRecord(item);
            if (norm && !isDeletedProduct(norm.id)) byId.set(norm.id, norm);
          }
        }
      } catch {
        // Continue to local store / Supabase mirror
      }
    }

    // 2. Local / store_data('products') (tests & fallback persistence)
    try {
      const storeVal = await readStoreValue('products');
      const list = Array.isArray(storeVal)
        ? storeVal
        : (storeVal && typeof storeVal === 'object' ? Object.values(storeVal) : []);
      for (const item of list) {
        const norm = normalizeProductRecord(item);
        if (norm && !byId.has(norm.id) && !isDeletedProduct(norm.id)) {
          byId.set(norm.id, norm);
        }
      }
    } catch {
      // Ignore store read error
    }

    // 3. Supabase products table (gap fill for non-deleted records)
    const supa = typeof resolveSupaFn === 'function' ? resolveSupaFn() : null;
    if (supa) {
      try {
        const { data, error } = await supa.from('products').select('*');
        if (!error && Array.isArray(data)) {
          for (const row of data) {
            const norm = normalizeProductRecord(row);
            if (norm && !byId.has(norm.id) && !isDeletedProduct(norm.id)) {
              byId.set(norm.id, norm);
            }
          }
        }
      } catch {
        // Ignore Supabase error
      }
    }

    // 4. Read-only public Firebase RTDB REST fallback when DB credentials are not locally mounted
    // Never hit external network in isolated/temp test servers.
    const skipNetwork = Boolean(disableExternalNetwork) || Boolean(isIsolatedTestEnv) || process.env.NODE_ENV === 'test';

    if (byId.size === 0 && !skipNetwork && databaseUrl) {
      const now = getNow();
      if (catalogCache.items.length > 0 && catalogCache.expiresAt > now) {
        return catalogCache.items.filter(item => item && !isDeletedProduct(item.id));
      }
      try {
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = ctrl ? setTimeout(() => ctrl.abort(), 3000) : null;
        const resp = await fetch(`${databaseUrl}/storedData/products.json`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          ...(ctrl ? { signal: ctrl.signal } : {})
        });
        if (timer) clearTimeout(timer);
        if (resp.ok) {
          const rawJson = await resp.json().catch(() => null);
          if (rawJson) {
            const reconciled = reconcileFirebaseProducts(rawJson);
            for (const item of reconciled.canonicalProducts || []) {
              const norm = normalizeProductRecord(item);
              if (norm && !byId.has(norm.id) && !isDeletedProduct(norm.id)) byId.set(norm.id, norm);
            }
            const loaded = [...byId.values()];
            if (loaded.length > 0) {
              catalogCache = { items: loaded, expiresAt: now + CATALOG_CACHE_TTL_MS };
            }
          }
        }
      } catch {
        // Return empty catalog safely
      }
    }

    return [...byId.values()];
  }

  async function readPromoCodesList() {
    const raw = await readStoreValue('promoCodes').catch(() => []);
    return (Array.isArray(raw) ? raw : Object.values(raw || {})).filter(c => c && typeof c === 'object');
  }

  function sweepExpiredPromoReservation(entry, nowMs) {
    if (!entry || entry.used) return entry;
    if (entry.reservedForOrderId && entry.reservedExpiresAt) {
      const expMs = Date.parse(entry.reservedExpiresAt);
      if (Number.isFinite(expMs) && nowMs > expMs) {
        const cleaned = { ...entry };
        delete cleaned.reservedForOrderId;
        delete cleaned.reservedAt;
        delete cleaned.reservedExpiresAt;
        return cleaned;
      }
    }
    return entry;
  }

  async function evaluatePromoCodeReadOnly({ code, discountBase = 0, orderId = '' } = {}) {
    const normalized = normalizePromoCode(code);
    if (!normalized) {
      return { provided: false, valid: false, code: null, discountPercent: 0, discountAmount: 0, reason: null };
    }
    const list = await readPromoCodesList();
    const nowMs = getNow();
    const rawMatch = list.find(c => normalizePromoCode(c.code) === normalized);
    if (!rawMatch) {
      return { provided: true, valid: false, code: normalized, discountPercent: 0, discountAmount: 0, reason: 'not_found' };
    }
    const entry = sweepExpiredPromoReservation(rawMatch, nowMs);
    if (entry.used) {
      if (orderId && entry.usedByOrderId && String(entry.usedByOrderId) === String(orderId)) {
        const pct = Math.max(0, Math.min(100, Number(entry.discount ?? 10)));
        const amount = Math.min(Math.max(0, Math.round(discountBase)), Math.round(discountBase * pct / 100));
        return { provided: true, valid: true, code: normalized, discountPercent: pct, discountAmount: amount, reason: 'already_applied_to_order' };
      }
      return { provided: true, valid: false, code: normalized, discountPercent: 0, discountAmount: 0, reason: 'already_used' };
    }
    if (entry.reservedForOrderId && String(entry.reservedForOrderId) !== String(orderId || '')) {
      return { provided: true, valid: false, code: normalized, discountPercent: 0, discountAmount: 0, reason: 'already_reserved' };
    }
    const pct = Math.max(0, Math.min(100, Number(entry.discount ?? 10)));
    const amount = Math.min(Math.max(0, Math.round(discountBase)), Math.round(discountBase * pct / 100));
    return {
      provided: true,
      valid: true,
      code: normalized,
      discountPercent: pct,
      discountAmount: amount,
      reason: 'valid'
    };
  }

  async function reservePromoCodeForOrder({ code, orderId, discountBase = 0 } = {}) {
    const normalized = normalizePromoCode(code);
    if (!normalized) {
      return { ok: true, code: null, discountPercent: 0, discountAmount: 0, reserved: false };
    }
    return withPromoCodeLock(async () => {
      const list = await readPromoCodesList();
      const nowMs = getNow();
      const nowIso = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + promoReservationTtlMs).toISOString();

      let changed = false;
      const cleanedList = list.map(entry => {
        const swept = sweepExpiredPromoReservation(entry, nowMs);
        if (swept !== entry) changed = true;
        return swept;
      });

      const idx = cleanedList.findIndex(c => normalizePromoCode(c.code) === normalized);
      if (idx < 0) {
        const err = new Error('Code promo invalide ou introuvable.');
        err.status = 400;
        err.code = 'promo_code_not_found';
        throw err;
      }

      const target = cleanedList[idx];
      if (target.used) {
        if (orderId && target.usedByOrderId && String(target.usedByOrderId) === String(orderId)) {
          const pct = Math.max(0, Math.min(100, Number(target.discount ?? 10)));
          const amount = Math.min(Math.max(0, Math.round(discountBase)), Math.round(discountBase * pct / 100));
          return { ok: true, code: normalized, discountPercent: pct, discountAmount: amount, reserved: true, idempotent: true };
        }
        const err = new Error('Ce code promo a déjà été utilisé.');
        err.status = 400;
        err.code = 'promo_code_used';
        throw err;
      }

      if (target.reservedForOrderId && String(target.reservedForOrderId) !== String(orderId)) {
        const err = new Error('Ce code promo est déjà réservé sur une autre commande en cours.');
        err.status = 400;
        err.code = 'promo_code_reserved';
        throw err;
      }

      const pct = Math.max(0, Math.min(100, Number(target.discount ?? 10)));
      const amount = Math.min(Math.max(0, Math.round(discountBase)), Math.round(discountBase * pct / 100));

      cleanedList[idx] = {
        ...target,
        reservedForOrderId: String(orderId),
        reservedAt: target.reservedForOrderId === String(orderId) ? (target.reservedAt || nowIso) : nowIso,
        reservedExpiresAt: expiresAt
      };
      changed = true;

      if (changed) {
        await writeStoreValue('promoCodes', cleanedList, 'set');
      }

      return {
        ok: true,
        code: normalized,
        discountPercent: pct,
        discountAmount: amount,
        reserved: true,
        expiresAt
      };
    });
  }

  async function finalizePromoCodeConsumption({ orderId, promoCode = null } = {}) {
    const cleanOrderId = cleanText(orderId, '');
    const cleanCode = normalizePromoCode(promoCode);
    if (!cleanOrderId && !cleanCode) return { updated: false };

    return withPromoCodeLock(async () => {
      const list = await readPromoCodesList();
      if (!list.length) return { updated: false };
      const nowIso = new Date(getNow()).toISOString();
      let updated = false;
      let consumedCode = null;

      const nextList = list.map(entry => {
        const entryCode = normalizePromoCode(entry.code);
        const matchesOrder = cleanOrderId && entry.reservedForOrderId && String(entry.reservedForOrderId) === cleanOrderId;
        const matchesCode = cleanCode && entryCode === cleanCode && (!entry.used || entry.usedByOrderId === cleanOrderId);
        if (matchesOrder || matchesCode) {
          if (entry.reservedForOrderId && cleanOrderId && String(entry.reservedForOrderId) !== cleanOrderId) {
            return entry;
          }
          updated = true;
          consumedCode = entryCode;
          const next = {
            ...entry,
            used: true,
            usedAt: entry.usedAt || nowIso,
            usedByOrderId: cleanOrderId || entry.usedByOrderId || null
          };
          delete next.reservedForOrderId;
          delete next.reservedAt;
          delete next.reservedExpiresAt;
          return next;
        }
        return entry;
      });

      if (updated) {
        await writeStoreValue('promoCodes', nextList, 'set');
      }
      return { updated, code: consumedCode };
    });
  }

  async function releasePromoCodeReservation({ orderId, promoCode = null } = {}) {
    const cleanOrderId = cleanText(orderId, '');
    const cleanCode = normalizePromoCode(promoCode);
    if (!cleanOrderId && !cleanCode) return { released: false };

    return withPromoCodeLock(async () => {
      const list = await readPromoCodesList();
      if (!list.length) return { released: false };
      let released = false;
      let releasedCode = null;

      const nextList = list.map(entry => {
        if (entry.used) return entry;
        const entryCode = normalizePromoCode(entry.code);
        const matchesOrder = cleanOrderId && entry.reservedForOrderId && String(entry.reservedForOrderId) === cleanOrderId;
        const matchesCode = cleanCode && entryCode === cleanCode && (!entry.reservedForOrderId || String(entry.reservedForOrderId) === cleanOrderId);
        if ((matchesOrder || matchesCode) && entry.reservedForOrderId) {
          released = true;
          releasedCode = entryCode;
          const next = { ...entry };
          delete next.reservedForOrderId;
          delete next.reservedAt;
          delete next.reservedExpiresAt;
          return next;
        }
        return entry;
      });

      if (released) {
        await writeStoreValue('promoCodes', nextList, 'set');
      }
      return { released, code: releasedCode };
    });
  }

  async function consumePromoCodeLegacy(rawCode) {
    const normalized = normalizePromoCode(rawCode);
    if (!normalized) return { ok: true, discount: 0 };

    return withPromoCodeLock(async () => {
      const list = await readPromoCodesList();
      const nowMs = getNow();
      const nowIso = new Date(nowMs).toISOString();
      const cleanedList = list.map(entry => sweepExpiredPromoReservation(entry, nowMs));
      const idx = cleanedList.findIndex(c => normalizePromoCode(c.code) === normalized);
      if (idx < 0 || cleanedList[idx].used || cleanedList[idx].reservedForOrderId) {
        return { ok: false, discount: 0, error: 'Code promo invalide, réservé ou déjà utilisé.' };
      }
      const discount = Number(cleanedList[idx].discount || 10);
      cleanedList[idx] = { ...cleanedList[idx], used: true, usedAt: nowIso };
      await writeStoreValue('promoCodes', cleanedList, 'set');
      return { ok: true, discount, code: normalized };
    });
  }

  async function calculateOrderQuote(input = {}, options = {}) {
    const mutatePromoReservation = Boolean((options.reservePromoCode || input.mutatePromoReservation) && input.promoCode);
    const orderId = cleanText(input.orderId || input.id || input.reference, '');
    const city = cleanText(input.city || input.rawCity, 'Douala') || 'Douala';
    const quartier = cleanText(input.quartier, '');

    const rawItems = Array.isArray(input.items) ? input.items : [];
    const hasItems = rawItems.length > 0;

    const [catalog, giftSettings, ftMap, pricingCfg, promoStatus] = await Promise.all([
      hasItems ? loadOfficialProductsCatalog() : Promise.resolve([]),
      readStoreValue('giftSettings').catch(() => null),
      readStoreValue('ft_').catch(() => null),
      typeof resolvePricingCfgFn === 'function' ? resolvePricingCfgFn().catch(() => null) : Promise.resolve(null),
      promoEngine ? promoEngine.getStatus().catch(() => null) : Promise.resolve(null)
    ]);

    const tamperFlags = [];
    const productsById = new Map(catalog.map(p => [p.id, p]));
    const isCatalogMode = hasItems && productsById.size > 0;

    let validatedItems = [];
    let itemsSubtotal = 0;
    let essentialsSavings = 0;
    let essentialBundles = 0;
    let engravingsTotal = 0;
    let engravingsBreakdown = [];

    if (isCatalogMode) {
      const resolvedLines = [];
      const qtyByProduct = new Map();
      const qtyByVariant = new Map();

      for (const rawItem of rawItems) {
        const pid = cleanText(rawItem?.id ?? rawItem?.productId, '');
        if (!pid) {
          const err = new Error('Identifiant produit manquant dans le panier.');
          err.status = 400;
          err.code = 'product_id_missing';
          throw err;
        }
        const product = productsById.get(pid);
        const resolved = resolveProductItemSelection(product, rawItem);

        const nextProdQty = (qtyByProduct.get(resolved.productId) || 0) + resolved.qty;
        qtyByProduct.set(resolved.productId, nextProdQty);
        if (resolved.productStock !== null && nextProdQty > resolved.productStock) {
          const err = new Error(`Stock insuffisant pour "${resolved.productName}" (disponible : ${resolved.productStock}).`);
          err.status = 400;
          err.code = 'insufficient_stock';
          throw err;
        }

        if (resolved.variantStock !== null) {
          const vKey = `${resolved.productId}::${resolved.volume || ''}`;
          const nextVarQty = (qtyByVariant.get(vKey) || 0) + resolved.qty;
          qtyByVariant.set(vKey, nextVarQty);
          if (nextVarQty > resolved.variantStock) {
            const err = new Error(`Stock insuffisant pour "${resolved.productName}" (${resolved.volume}) — disponible : ${resolved.variantStock}.`);
            err.status = 400;
            err.code = 'insufficient_stock';
            throw err;
          }
        }

        if (resolved.priceTampered) {
          tamperFlags.push({
            type: 'item_price_tamper',
            productId: resolved.productId,
            clientPrice: resolved.clientSubmittedPrice,
            officialPrice: resolved.unitPrice
          });
        }

        resolvedLines.push(resolved);
      }

      const ess = calculateEssentialsPricing(resolvedLines);
      itemsSubtotal = ess.itemsSubtotal;
      essentialsSavings = ess.essentialsSavings;
      essentialBundles = ess.essentialBundles;

      const eng = resolveEngravingsPricing({
        resolvedLines,
        rawEngravings: input.engravings
      });
      engravingsTotal = eng.engravingsTotal;
      engravingsBreakdown = eng.breakdown;
      if (eng.clientEngravingTampered) {
        tamperFlags.push({ type: 'engraving_price_tamper' });
      }

      validatedItems = resolvedLines.map(line => {
        const lineEng = engravingsBreakdown.find(b => b.lineKey === line.lineKey);
        return {
          id: line.productId,
          productId: line.productId,
          name: line.productName,
          qty: line.qty,
          price: line.unitPrice,
          unitPrice: line.unitPrice,
          lineTotal: line.lineTotal,
          size: line.size,
          color: line.color,
          volume: line.volume,
          pointure: line.pointure || null,
          lineKey: line.lineKey,
          isEssential: line.isEssential,
          engravingText: lineEng?.text || null,
          engravingPrice: lineEng?.total || 0
        };
      });
    } else if (hasItems) {
      // Catalog unavailable / not seeded locally: sanitize item quantities & compute subtotal server-side
      const fallbackLines = [];
      for (const rawItem of rawItems) {
        const pid = cleanText(rawItem?.id ?? rawItem?.productId, '');
        const qty = Number(rawItem?.qty ?? rawItem?.quantity ?? 1);
        const unitPrice = Number(rawItem?.price ?? rawItem?.unitPrice ?? 0);
        if (!pid || !Number.isFinite(qty) || qty <= 0 || Math.floor(qty) !== qty || !Number.isFinite(unitPrice) || unitPrice < 0) {
          const err = new Error('Article de commande invalide.');
          err.status = 400;
          err.code = 'invalid_item';
          throw err;
        }
        const cleanUnit = Math.round(unitPrice);
        fallbackLines.push({
          productId: pid,
          productName: cleanText(rawItem?.name ?? rawItem?.nameFR, pid),
          qty,
          unitPrice: cleanUnit,
          lineTotal: cleanUnit * qty,
          size: cleanText(rawItem?.size, '') || null,
          color: cleanText(rawItem?.color, '') || null,
          volume: cleanText(rawItem?.volume, '') || null,
          lineKey: [pid, rawItem?.size || '', rawItem?.color || '', rawItem?.volume || ''].join('|'),
          isEssential: Boolean(rawItem?.isEssential)
        });
      }
      const ess = calculateEssentialsPricing(fallbackLines);
      itemsSubtotal = ess.itemsSubtotal;
      essentialsSavings = ess.essentialsSavings;
      essentialBundles = ess.essentialBundles;
      validatedItems = fallbackLines;
    } else {
      // Legacy order payloads supplying only subtotal (no items array)
      itemsSubtotal = Math.max(0, Math.round(Number(input.subtotal || 0)));
    }

    const subtotal = Math.max(0, itemsSubtotal + engravingsTotal);
    const clientSubtotal = input.subtotal !== undefined && input.subtotal !== null ? Math.round(Number(input.subtotal)) : null;
    if (isCatalogMode && clientSubtotal !== null && Number.isFinite(clientSubtotal) && clientSubtotal !== itemsSubtotal && clientSubtotal !== subtotal) {
      tamperFlags.push({
        type: 'subtotal_tamper',
        clientSubtotal,
        officialItemsSubtotal: itemsSubtotal,
        officialSubtotal: subtotal
      });
    }

    const giftResult = resolveGiftPricing({
      input,
      giftSettings,
      ftMap,
      isCatalogMode: isCatalogMode || hasItems
    });
    if (giftResult.giftTampered) {
      tamperFlags.push({
        type: 'gift_fee_tamper',
        clientGiftFee: input.giftFee ?? input.giftPrice ?? null,
        officialGiftFee: giftResult.giftFee
      });
    }

    let promoCodeResult = {
      provided: false,
      valid: false,
      code: null,
      discountPercent: 0,
      discountAmount: 0,
      reason: null
    };
    let promoDiscount = 0;
    const rawPromoCode = cleanText(input.promoCode, '');
    const clientPromoDiscount = input.promoDiscount !== undefined && input.promoDiscount !== null
      ? Math.max(0, Math.round(Number(input.promoDiscount) || 0))
      : 0;

    if (rawPromoCode) {
      if (mutatePromoReservation) {
        const resv = await reservePromoCodeForOrder({
          code: rawPromoCode,
          orderId,
          discountBase: subtotal
        });
        promoCodeResult = {
          provided: true,
          valid: true,
          code: resv.code,
          discountPercent: resv.discountPercent,
          discountAmount: resv.discountAmount,
          reason: resv.idempotent ? 'already_reserved_for_order' : 'reserved'
        };
        promoDiscount = resv.discountAmount;
      } else {
        promoCodeResult = await evaluatePromoCodeReadOnly({
          code: rawPromoCode,
          discountBase: subtotal,
          orderId
        });
        promoDiscount = promoCodeResult.valid ? promoCodeResult.discountAmount : 0;
      }
      if (clientPromoDiscount > 0 && clientPromoDiscount !== promoDiscount) {
        tamperFlags.push({
          type: 'promo_discount_tamper',
          clientPromoDiscount,
          officialPromoDiscount: promoDiscount,
          code: normalizePromoCode(rawPromoCode)
        });
      }
    } else if (isCatalogMode || hasItems) {
      // Strictly reject client-forged discounts when no promoCode is presented
      promoDiscount = 0;
      if (clientPromoDiscount > 0) {
        tamperFlags.push({
          type: 'promo_discount_without_code',
          clientPromoDiscount,
          officialPromoDiscount: 0
        });
      }
    } else {
      // Legacy bare-subtotal mode compatibility (e.g. existing Test 9)
      promoDiscount = Math.min(subtotal, clientPromoDiscount);
    }

    const normalDeliveryFee = resolveNormalDeliveryFee({
      city,
      quartier,
      customQuartiers: pricingCfg?.quartiers,
      customDeliveryFees: pricingCfg?.deliveryFees
    });

    let freeDeliveryEligible = Boolean(promoStatus?.eligibleNow);
    let freeDeliveryReason = promoStatus?.status || 'unavailable';
    if (promoEngine && typeof promoEngine.evaluateEligibility === 'function') {
      const ruleEval = await promoEngine.evaluateEligibility({
        subtotal,
        city,
        quartier,
        customQuartiers: pricingCfg?.quartiers
      }).catch(() => null);
      if (ruleEval) {
        freeDeliveryEligible = Boolean(ruleEval.eligible);
        freeDeliveryReason = ruleEval.reason || freeDeliveryReason;
      }
    }
    const deliveryFee = freeDeliveryEligible ? 0 : normalDeliveryFee;
    const deliverySavings = freeDeliveryEligible ? normalDeliveryFee : 0;
    const totalSavings = essentialsSavings + promoDiscount + deliverySavings;
    const total = Math.max(0, subtotal - promoDiscount + giftResult.giftFee + deliveryFee);

    return {
      ok: true,
      pricingMode: isCatalogMode ? 'catalog' : (hasItems ? 'items_fallback' : 'legacy_subtotal'),
      city,
      quartier,
      itemsSubtotal,
      essentialsSavings,
      essentialBundles,
      engravingsTotal,
      engravingsBreakdown,
      subtotal,
      giftSelected: giftResult.giftSelected,
      giftFee: giftResult.giftFee,
      giftMessage: giftResult.giftMessage,
      promoCode: promoCodeResult.code,
      promoValid: promoCodeResult.valid,
      promoReason: promoCodeResult.reason,
      promoPercent: promoCodeResult.discountPercent,
      promoDiscount,
      normalDeliveryFee,
      deliveryFee,
      deliverySavings,
      totalSavings,
      promoFreeDelivery: freeDeliveryEligible,
      freeDeliveryStatus: freeDeliveryReason,
      remainingFreeSlots: Number(promoStatus?.remainingSlots ?? 0),
      total,
      validatedItems,
      tamperCorrected: tamperFlags.length > 0,
      tamperFlags
    };
  }

  async function loadRawProductRecordById(productId) {
    const targetId = cleanText(productId, '');
    if (!targetId || isDeletedProduct(targetId)) return null;

    const fbDb = typeof resolveFbDbFn === 'function' ? resolveFbDbFn() : null;
    if (fbDb) {
      try {
        const snap = await fbDb.ref('storedData/products').once('value');
        const rawFb = snap.val();
        const fbList = Array.isArray(rawFb)
          ? rawFb
          : (rawFb && typeof rawFb === 'object' ? Object.values(rawFb) : []);
        const match = fbList.find(item => item && String(item.id ?? item.product_id ?? '') === targetId);
        if (match) return { ...match, id: targetId };
      } catch {
        // Fallback below
      }
    }

    try {
      const storeVal = await readStoreValue('products');
      const list = Array.isArray(storeVal)
        ? storeVal
        : (storeVal && typeof storeVal === 'object' ? Object.values(storeVal) : []);
      const match = list.find(item => item && String(item.id ?? item.product_id ?? '') === targetId);
      if (match) return { ...match, id: targetId };
    } catch {
      // Fallback below
    }

    const supa = typeof resolveSupaFn === 'function' ? resolveSupaFn() : null;
    if (supa) {
      try {
        const { data, error } = await supa.from('products').select('*').eq('id', targetId).maybeSingle();
        if (!error && data) {
          const legacy = data.legacy_data && typeof data.legacy_data === 'object' ? data.legacy_data : {};
          return {
            ...legacy,
            ...data,
            id: targetId,
            imgs: Array.isArray(legacy.imgs) ? legacy.imgs : (Array.isArray(data.images) ? data.images : [])
          };
        }
      } catch {
        // Ignore
      }
    }

    return null;
  }

  async function saveRawProductStockUpdate(updatedProduct, meta = {}) {
    if (!updatedProduct || !updatedProduct.id) return false;
    if (typeof persistProductStock === 'function') {
      return persistProductStock(updatedProduct, meta);
    }

    const fbDb = typeof resolveFbDbFn === 'function' ? resolveFbDbFn() : null;
    const supa = typeof resolveSupaFn === 'function' ? resolveSupaFn() : null;
    let savedAny = false;

    if (fbDb) {
      try {
        const snap = await fbDb.ref('storedData/products').once('value');
        const raw = snap.val() || {};
        const matchKey = Object.keys(raw).find(k => raw[k] && String(raw[k].id) === String(updatedProduct.id));
        if (matchKey !== undefined) {
          await fbDb.ref(`storedData/products/${matchKey}`).set(updatedProduct);
          savedAny = true;
        }
      } catch {
        // Continue
      }
    }

    if (supa) {
      try {
        const { error } = await supa
          .from('products')
          .update({
            stock: Math.max(0, Math.round(Number(updatedProduct.stock || 0))),
            volumes: Array.isArray(updatedProduct.volumes) ? updatedProduct.volumes : [],
            variants: Array.isArray(updatedProduct.variants) ? updatedProduct.variants : [],
            options: Array.isArray(updatedProduct.options) ? updatedProduct.options : [],
            legacy_data: updatedProduct,
            updated_at: updatedProduct.updatedAt || new Date().toISOString()
          })
          .eq('id', String(updatedProduct.id));
        if (!error) savedAny = true;
      } catch {
        // Continue
      }
    }

    if (!fbDb && !supa) {
      try {
        const storeVal = await readStoreValue('products');
        const list = Array.isArray(storeVal)
          ? storeVal
          : (storeVal && typeof storeVal === 'object' ? Object.values(storeVal) : []);
        if (list.length) {
          const nextList = list.map(item =>
            item && String(item.id) === String(updatedProduct.id) ? updatedProduct : item
          );
          await writeStoreValue('products', nextList, 'set');
          savedAny = true;
        }
      } catch {
        // Ignore
      }
    }

    return savedAny;
  }

  function adjustVariantOptionArray(listRaw, requestedVolume, deltaQty) {
    if (!Array.isArray(listRaw) || !requestedVolume) {
      return { changed: false, list: listRaw, deltaVariantStock: 0 };
    }
    const reqKey = normalizeMatchKey(requestedVolume);
    let changed = false;
    let deltaVariantStock = 0;
    const nextList = listRaw.map(entry => {
      if (!entry || typeof entry !== 'object') return entry;
      const entryName = cleanText(entry.name ?? entry.label ?? entry.value ?? entry.volume ?? '', '');
      if (!entryName || normalizeMatchKey(entryName) !== reqKey) return entry;
      if (entry.stock === undefined || entry.stock === null || entry.stock === '' || !Number.isFinite(Number(entry.stock))) {
        return entry;
      }
      const curVStock = Math.max(0, Math.floor(Number(entry.stock)));
      const nextVStock = Math.max(0, curVStock + deltaQty);
      deltaVariantStock = nextVStock - curVStock;
      changed = true;
      return { ...entry, stock: nextVStock };
    });
    return { changed, list: nextList, deltaVariantStock };
  }

  async function applyOrderStockAdjustment({ order, direction = 'deduct', actor = 'order-stock' } = {}) {
    const orderId = cleanText(order?.id || order?.reference || order?.orderId, '');
    if (!orderId) {
      return { ok: false, skipped: true, reason: 'missing_order_id', changes: [] };
    }
    const dir = direction === 'restore' ? 'restore' : 'deduct';

    return withStockLock(async () => {
      const ledgerRaw = await readStoreValue('_stockAdjustments').catch(() => ({}));
      const ledger = ledgerRaw && typeof ledgerRaw === 'object' && !Array.isArray(ledgerRaw) ? { ...ledgerRaw } : {};
      const existingEntry = ledger[orderId] && typeof ledger[orderId] === 'object' ? ledger[orderId] : null;
      const isCurrentlyDeducted = Boolean(existingEntry ? existingEntry.deducted : order?.stockDeducted);

      if (dir === 'deduct' && isCurrentlyDeducted) {
        return {
          ok: true,
          idempotent: true,
          stockDeducted: true,
          orderId,
          changes: []
        };
      }
      if (dir === 'restore' && !isCurrentlyDeducted) {
        return {
          ok: true,
          idempotent: true,
          stockDeducted: false,
          orderId,
          changes: []
        };
      }

      const rawItems = dir === 'restore' && Array.isArray(existingEntry?.deductedItems) && existingEntry.deductedItems.length
        ? existingEntry.deductedItems
        : (Array.isArray(order?.items) ? order.items : []);

      const nowIso = new Date(getNow()).toISOString();
      const changes = [];
      const deductedItems = [];

      // Group raw items if deducting; restore uses the recorded per-line exact deltas when available.
      for (const item of rawItems) {
        if (!item || typeof item !== 'object') continue;
        const pid = cleanText(item.productId ?? item.id, '');
        const qty = Math.max(0, Math.floor(Number(item.qty ?? item.quantity ?? 1) || 0));
        if (!pid || qty <= 0) continue;

        const product = await loadRawProductRecordById(pid);
        if (!product) continue;

        const requestedVolume = cleanText(item.volume ?? item.variant ?? '', '');
        const signedQty = dir === 'deduct' ? -qty : qty;

        let deltaStock = 0;
        let nextProductStock = product.stock;
        const hasNumericStock =
          product.stock !== undefined &&
          product.stock !== null &&
          product.stock !== '' &&
          Number.isFinite(Number(product.stock));

        if (hasNumericStock) {
          const curStock = Math.max(0, Math.floor(Number(product.stock)));
          const restoreAmount = dir === 'restore' && Number.isFinite(Number(item.deltaStock))
            ? Math.max(0, Math.floor(Number(item.deltaStock)))
            : qty;
          nextProductStock = dir === 'deduct'
            ? Math.max(0, curStock - qty)
            : Math.max(0, curStock + restoreAmount);
          deltaStock = Math.abs(nextProductStock - curStock);
        }

        let nextVolumes = product.volumes;
        let nextVariants = product.variants;
        let nextOptions = product.options;
        let deltaVariantStock = 0;

        if (requestedVolume) {
          const restoreVarAmt = dir === 'restore' && Number.isFinite(Number(item.deltaVariantStock))
            ? Math.max(0, Math.floor(Number(item.deltaVariantStock)))
            : qty;
          const varDelta = dir === 'deduct' ? signedQty : restoreVarAmt;
          const vRes = adjustVariantOptionArray(product.volumes, requestedVolume, varDelta);
          if (vRes.changed) {
            nextVolumes = vRes.list;
            deltaVariantStock = Math.abs(vRes.deltaVariantStock);
          }
          if (Array.isArray(product.variants)) {
            const vrRes = adjustVariantOptionArray(product.variants, requestedVolume, varDelta);
            if (vrRes.changed) {
              nextVariants = vrRes.list;
              if (!deltaVariantStock) deltaVariantStock = Math.abs(vrRes.deltaVariantStock);
            }
          }
          if (Array.isArray(product.options)) {
            const opRes = adjustVariantOptionArray(product.options, requestedVolume, varDelta);
            if (opRes.changed) {
              nextOptions = opRes.list;
              if (!deltaVariantStock) deltaVariantStock = Math.abs(opRes.deltaVariantStock);
            }
          }
        }

        const updatedProduct = {
          ...product,
          id: pid,
          ...(hasNumericStock ? { stock: nextProductStock } : {}),
          ...(nextVolumes !== undefined ? { volumes: nextVolumes } : {}),
          ...(nextVariants !== undefined ? { variants: nextVariants } : {}),
          ...(nextOptions !== undefined ? { options: nextOptions } : {}),
          updatedAt: nowIso
        };

        await saveRawProductStockUpdate(updatedProduct, { actor, orderId, direction: dir });

        const changeRec = {
          productId: pid,
          volume: requestedVolume || null,
          qty,
          deltaStock,
          deltaVariantStock,
          newStock: hasNumericStock ? nextProductStock : null
        };
        changes.push(changeRec);
        if (dir === 'deduct') {
          deductedItems.push(changeRec);
        }
      }

      ledger[orderId] = {
        orderId,
        deducted: dir === 'deduct',
        direction: dir,
        deductedItems: dir === 'deduct' ? deductedItems : [],
        updatedAt: nowIso
      };

      // Bound ledger size to latest 1000 entries to prevent unbounded growth
      const ledgerKeys = Object.keys(ledger);
      if (ledgerKeys.length > 1000) {
        ledgerKeys
          .sort((a, b) => Date.parse(ledger[a]?.updatedAt || 0) - Date.parse(ledger[b]?.updatedAt || 0))
          .slice(0, ledgerKeys.length - 1000)
          .forEach(oldKey => delete ledger[oldKey]);
      }

      await writeStoreValue('_stockAdjustments', ledger, 'set', { actor }).catch(() => {});
      invalidateCatalogCache();

      if (changes.length > 0 && typeof onStockAdjusted === 'function') {
        try {
          onStockAdjusted({ orderId, direction: dir, changes });
        } catch {
          // Ignore callback error
        }
      }

      return {
        ok: true,
        idempotent: false,
        stockDeducted: dir === 'deduct',
        orderId,
        changes,
        deductedItems
      };
    });
  }

  return {
    loadOfficialProductsCatalog,
    invalidateCatalogCache,
    evaluatePromoCodeReadOnly,
    reservePromoCodeForOrder,
    finalizePromoCodeConsumption,
    releasePromoCodeReservation,
    consumePromoCodeLegacy,
    calculateOrderQuote,
    applyOrderStockAdjustment
  };
}
