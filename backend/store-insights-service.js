import { normalizeLabel } from './promo-engine.js';

export const DEFAULT_INSIGHTS_CONFIG = Object.freeze({
  version: 1,
  badges: {
    enabled: true,
    bestseller: {
      enabled: true,
      labelFR: 'Best-seller',
      labelEN: 'Best Seller',
      color: '#C9A84C',
      minUnits: 3,
      maxBadgesPerStore: 12
    },
    mostOrdered: {
      enabled: true,
      labelFR: 'Le plus commandé',
      labelEN: 'Most Ordered',
      color: '#E8C97A',
      minOrders: 2
    },
    topRated: {
      enabled: true,
      labelFR: 'Mieux noté',
      labelEN: 'Top Rated',
      color: '#27AE60',
      minRating: 4.5,
      minReviews: 2
    }
  },
  reviews: {
    enabled: true,
    moderationRequired: true,
    requireVerificationForBadge: true,
    requirePurchaseToSubmit: false,
    autoApproveVerified: false,
    showVerifiedBadge: true,
    verifiedLabelFR: 'Achat vérifié',
    verifiedLabelEN: 'Verified Purchase',
    minCommentLength: 6,
    maxCommentLength: 1000,
    maxReviewsPerProductPerCustomer: 2,
    cooldownSeconds: 60,
    blockLinks: true
  },
  recommendations: {
    enabled: true,
    mode: 'mixed', // 'auto' | 'manual' | 'mixed'
    prioritizeManual: true,
    maxSuggestions: 3,
    minCoPurchaseCount: 1,
    excludeOutOfStock: true,
    showInProductModal: true,
    showInCartDrawer: true,
    showInCheckout: false,
    excludedProductIds: [],
    titleFR: 'Complétez votre signature',
    titleEN: 'Complete Your Look'
  }
});

function cleanText(value, fallback = '', maxLen = 200) {
  if (value === undefined || value === null) return fallback;
  const cleaned = String(value)
    .replace(/[\u0000-\u001F\u007F<>]/g, '')
    .trim();
  return (cleaned || fallback).slice(0, maxLen);
}

export function normalizePhoneDigits(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('00')) {
    const trimmed = digits.slice(2);
    return trimmed.length >= 9 ? trimmed.slice(-9) : trimmed;
  }
  if (digits.length >= 9) {
    return digits.slice(-9);
  }
  return digits;
}

export function normalizeInsightsConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const b = src.badges && typeof src.badges === 'object' ? src.badges : {};
  const r = src.reviews && typeof src.reviews === 'object' ? src.reviews : {};
  const rec = src.recommendations && typeof src.recommendations === 'object' ? src.recommendations : {};

  const bs = b.bestseller && typeof b.bestseller === 'object' ? b.bestseller : {};
  const mo = b.mostOrdered && typeof b.mostOrdered === 'object' ? b.mostOrdered : {};
  const tr = b.topRated && typeof b.topRated === 'object' ? b.topRated : {};

  const rawMode = cleanText(rec.mode, DEFAULT_INSIGHTS_CONFIG.recommendations.mode).toLowerCase();
  const mode = ['auto', 'manual', 'mixed'].includes(rawMode) ? rawMode : 'mixed';

  const excludedRaw = Array.isArray(rec.excludedProductIds)
    ? rec.excludedProductIds
    : String(rec.excludedProductIds || '').split(',').map(v => v.trim());

  return {
    version: Math.max(1, Math.round(Number(src.version || 1) || 1)),
    updatedAt: typeof src.updatedAt === 'string' && src.updatedAt.trim() ? src.updatedAt.trim() : null,
    updatedBy: typeof src.updatedBy === 'string' && src.updatedBy.trim() ? src.updatedBy.trim() : 'system',
    badges: {
      enabled: b.enabled !== false,
      bestseller: {
        enabled: bs.enabled !== false,
        labelFR: cleanText(bs.labelFR, DEFAULT_INSIGHTS_CONFIG.badges.bestseller.labelFR, 60),
        labelEN: cleanText(bs.labelEN, DEFAULT_INSIGHTS_CONFIG.badges.bestseller.labelEN, 60),
        color: /^#[0-9a-fA-F]{3,8}$/.test(String(bs.color || '').trim()) ? String(bs.color).trim() : DEFAULT_INSIGHTS_CONFIG.badges.bestseller.color,
        minUnits: Math.max(1, Math.round(Number(bs.minUnits ?? DEFAULT_INSIGHTS_CONFIG.badges.bestseller.minUnits) || 1)),
        maxBadgesPerStore: Math.max(1, Math.min(50, Math.round(Number(bs.maxBadgesPerStore ?? DEFAULT_INSIGHTS_CONFIG.badges.bestseller.maxBadgesPerStore) || 12)))
      },
      mostOrdered: {
        enabled: mo.enabled !== false,
        labelFR: cleanText(mo.labelFR, DEFAULT_INSIGHTS_CONFIG.badges.mostOrdered.labelFR, 60),
        labelEN: cleanText(mo.labelEN, DEFAULT_INSIGHTS_CONFIG.badges.mostOrdered.labelEN, 60),
        color: /^#[0-9a-fA-F]{3,8}$/.test(String(mo.color || '').trim()) ? String(mo.color).trim() : DEFAULT_INSIGHTS_CONFIG.badges.mostOrdered.color,
        minOrders: Math.max(1, Math.round(Number(mo.minOrders ?? DEFAULT_INSIGHTS_CONFIG.badges.mostOrdered.minOrders) || 1))
      },
      topRated: {
        enabled: tr.enabled !== false,
        labelFR: cleanText(tr.labelFR, DEFAULT_INSIGHTS_CONFIG.badges.topRated.labelFR, 60),
        labelEN: cleanText(tr.labelEN, DEFAULT_INSIGHTS_CONFIG.badges.topRated.labelEN, 60),
        color: /^#[0-9a-fA-F]{3,8}$/.test(String(tr.color || '').trim()) ? String(tr.color).trim() : DEFAULT_INSIGHTS_CONFIG.badges.topRated.color,
        minRating: Math.max(1, Math.min(5, Number(tr.minRating ?? DEFAULT_INSIGHTS_CONFIG.badges.topRated.minRating) || 4.5)),
        minReviews: Math.max(1, Math.round(Number(tr.minReviews ?? DEFAULT_INSIGHTS_CONFIG.badges.topRated.minReviews) || 2))
      }
    },
    reviews: {
      enabled: r.enabled !== false,
      moderationRequired: r.moderationRequired !== false,
      requireVerificationForBadge: r.requireVerificationForBadge !== false,
      requirePurchaseToSubmit: Boolean(r.requirePurchaseToSubmit),
      autoApproveVerified: Boolean(r.autoApproveVerified),
      showVerifiedBadge: r.showVerifiedBadge !== false,
      verifiedLabelFR: cleanText(r.verifiedLabelFR, DEFAULT_INSIGHTS_CONFIG.reviews.verifiedLabelFR, 50),
      verifiedLabelEN: cleanText(r.verifiedLabelEN, DEFAULT_INSIGHTS_CONFIG.reviews.verifiedLabelEN, 50),
      minCommentLength: Math.max(2, Math.min(200, Math.round(Number(r.minCommentLength ?? DEFAULT_INSIGHTS_CONFIG.reviews.minCommentLength) || 6))),
      maxCommentLength: Math.max(50, Math.min(3000, Math.round(Number(r.maxCommentLength ?? DEFAULT_INSIGHTS_CONFIG.reviews.maxCommentLength) || 1000))),
      maxReviewsPerProductPerCustomer: Math.max(1, Math.min(20, Math.round(Number(r.maxReviewsPerProductPerCustomer ?? DEFAULT_INSIGHTS_CONFIG.reviews.maxReviewsPerProductPerCustomer) || 2))),
      cooldownSeconds: Math.max(0, Math.min(86400, Math.round(Number(r.cooldownSeconds ?? DEFAULT_INSIGHTS_CONFIG.reviews.cooldownSeconds) || 0))),
      blockLinks: r.blockLinks !== false
    },
    recommendations: {
      enabled: rec.enabled !== false,
      mode,
      prioritizeManual: rec.prioritizeManual !== false,
      maxSuggestions: Math.max(1, Math.min(8, Math.round(Number(rec.maxSuggestions ?? DEFAULT_INSIGHTS_CONFIG.recommendations.maxSuggestions) || 3))),
      minCoPurchaseCount: Math.max(1, Math.min(50, Math.round(Number(rec.minCoPurchaseCount ?? DEFAULT_INSIGHTS_CONFIG.recommendations.minCoPurchaseCount) || 1))),
      excludeOutOfStock: rec.excludeOutOfStock !== false,
      showInProductModal: rec.showInProductModal !== false,
      showInCartDrawer: rec.showInCartDrawer !== false,
      showInCheckout: Boolean(rec.showInCheckout),
      excludedProductIds: [...new Set(excludedRaw.map(v => cleanText(v, '', 80)).filter(Boolean))],
      titleFR: cleanText(rec.titleFR, DEFAULT_INSIGHTS_CONFIG.recommendations.titleFR, 80),
      titleEN: cleanText(rec.titleEN, DEFAULT_INSIGHTS_CONFIG.recommendations.titleEN, 80)
    }
  };
}

const EXCLUDED_STATUS_KEYS = new Set([
  'pending', 'en attente', 'en_attente', 'waiting',
  'cancelled', 'canceled', 'annule', 'annulee',
  'failed', 'echoue', 'echouee', 'error', 'declined', 'rejected',
  'expired', 'expire', 'expiree', 'released', 'libere', 'liberee', 'abandoned'
]);

const CONFIRMED_STATUS_KEYS = new Set([
  'confirmed', 'confirme', 'confirmee', 'valide', 'validee', 'valid',
  'paid', 'paye', 'payee', 'complete', 'completed', 'succeeded',
  'processing', 'en preparation', 'shipped', 'expedie', 'expediee',
  'delivered', 'livre', 'livree', 'en cours de livraison'
]);

export function isOrderConfirmedForInsights(order, statusMap = {}) {
  if (!order || typeof order !== 'object') return false;
  if (order.isTest === true || order.test === true || String(order.environment || '').toLowerCase() === 'test') {
    return false;
  }
  const id = String(order.id || order.reference || '').trim();
  const mappedStatus = id && statusMap && typeof statusMap === 'object'
    ? normalizeLabel(statusMap[id] || '')
    : '';
  const payStatus = normalizeLabel(order.paymentStatus || order.payment_status || '');
  const status = normalizeLabel(order.status || '');

  if (mappedStatus) {
    if (EXCLUDED_STATUS_KEYS.has(mappedStatus)) return false;
    if (CONFIRMED_STATUS_KEYS.has(mappedStatus)) return true;
  }

  if (EXCLUDED_STATUS_KEYS.has(payStatus)) return false;
  if (EXCLUDED_STATUS_KEYS.has(status)) return false;

  if (CONFIRMED_STATUS_KEYS.has(payStatus)) return true;
  if (CONFIRMED_STATUS_KEYS.has(status)) return true;

  return false;
}

export function deduplicateOrders(rawLists = [], statusMap = {}) {
  const byId = new Map();
  const list = rawLists.flat().filter(Boolean);
  for (const raw of list) {
    const id = String(raw.id || raw.reference || '').trim();
    if (!id) continue;
    const prev = byId.get(id) || {};
    const mergedItems = Array.isArray(raw.items) && raw.items.length
      ? raw.items
      : (Array.isArray(prev.items) ? prev.items : []);
    const merged = {
      ...prev,
      ...raw,
      id,
      reference: String(raw.reference || prev.reference || id),
      items: mergedItems,
      phone: String(raw.phone || raw.customerPhone || raw.customer_phone || prev.phone || '').trim(),
      status: (statusMap && statusMap[id]) ? statusMap[id] : (raw.status || prev.status || ''),
      paymentStatus: raw.paymentStatus || raw.payment_status || prev.paymentStatus || ''
    };
    byId.set(id, merged);
  }
  return [...byId.values()];
}

export function verifyCustomerPurchase({
  productId = 'general',
  phone = '',
  orderId = '',
  orders = [],
  orderStatuses = {}
} = {}) {
  const targetPid = cleanText(productId, 'general');
  const normPhone = normalizePhoneDigits(phone);
  const targetOrderId = cleanText(orderId, '');
  if (!normPhone && !targetOrderId) {
    return { verified: false, matchedOrderId: null, reason: 'missing_verification_credentials' };
  }

  const normalizedOrders = deduplicateOrders([orders], orderStatuses)
    .filter(o => isOrderConfirmedForInsights(o, orderStatuses));

  for (const order of normalizedOrders) {
    const oid = String(order.id || order.reference || '').trim();
    const orderPhone = normalizePhoneDigits(order.phone || order.customerPhone || '');

    if (targetOrderId) {
      const idMatch = oid.toLowerCase() === targetOrderId.toLowerCase() ||
        String(order.reference || '').trim().toLowerCase() === targetOrderId.toLowerCase();
      if (!idMatch) continue;
      if (normPhone && orderPhone && orderPhone !== normPhone) continue;
    } else if (!orderPhone || orderPhone !== normPhone) {
      continue;
    }

    if (targetPid === 'general') {
      return { verified: true, matchedOrderId: oid, reason: 'confirmed_order_match' };
    }

    const items = Array.isArray(order.items) ? order.items : [];
    const containsProduct = items.some(it => String(it?.id || it?.productId || '').trim() === targetPid);
    if (containsProduct) {
      return { verified: true, matchedOrderId: oid, reason: 'confirmed_product_purchase' };
    }
  }

  return { verified: false, matchedOrderId: null, reason: 'no_confirmed_matching_order' };
}

export function validateReviewSubmission({
  input = {},
  existingReviews = [],
  orders = [],
  orderStatuses = {},
  config = DEFAULT_INSIGHTS_CONFIG,
  nowMs = Date.now()
} = {}) {
  const cfg = normalizeInsightsConfig(config).reviews;
  const name = cleanText(input.name || input.authorName, '', 80);
  const comment = cleanText(input.comment || input.textFR || input.text, '', cfg.maxCommentLength);
  const textEN = cleanText(input.textEN || '', '', cfg.maxCommentLength);
  const rating = Math.round(Number(input.rating ?? input.stars ?? 0));
  const productId = cleanText(input.productId || 'general', 'general', 80);
  const phone = cleanText(input.phone || input.customerPhone || '', '', 30);
  const orderId = cleanText(input.orderId || input.order_id || '', '', 80);

  if (!name || !comment || !Number.isFinite(rating) || rating < 1 || rating > 5) {
    const err = new Error('Nom, note (1-5) et commentaire obligatoires.');
    err.status = 400;
    err.code = 'invalid_review_fields';
    throw err;
  }

  if (comment.length < cfg.minCommentLength) {
    const err = new Error(`Le commentaire doit contenir au moins ${cfg.minCommentLength} caractères.`);
    err.status = 400;
    err.code = 'review_too_short';
    throw err;
  }

  if (cfg.blockLinks && /(https?:\/\/|www\.|[a-z0-9-]+\.(com|net|org|cm|fr|io)\b)/i.test(comment)) {
    const err = new Error('Les liens externes ne sont pas autorisés dans les avis.');
    err.status = 400;
    err.code = 'links_not_allowed';
    throw err;
  }

  const purchaseCheck = verifyCustomerPurchase({
    productId,
    phone,
    orderId,
    orders,
    orderStatuses
  });

  if (cfg.requirePurchaseToSubmit && !purchaseCheck.verified) {
    const err = new Error('Seuls les clients ayant une commande confirmée pour ce produit peuvent déposer un avis (renseignez votre téléphone ou numéro de commande).');
    err.status = 403;
    err.code = 'purchase_verification_required';
    throw err;
  }

  const normPhone = normalizePhoneDigits(phone);
  const normName = normalizeLabel(name);
  const normComment = normalizeLabel(comment);

  const matchingAuthorReviews = (Array.isArray(existingReviews) ? existingReviews : []).filter(r => {
    if (!r || String(r.status || '').toLowerCase() === 'rejected') return false;
    const samePhone = normPhone && normalizePhoneDigits(r.customerPhone || r.phone || '') === normPhone;
    const sameName = normName && normalizeLabel(r.name || r.authorName || '') === normName;
    return samePhone || sameName;
  });

  // Duplicate comment guard on same product
  const duplicate = matchingAuthorReviews.find(
    r => String(r.productId || 'general') === productId && normalizeLabel(r.comment || r.textFR || '') === normComment
  );
  if (duplicate) {
    const err = new Error('Cet avis a déjà été soumis pour ce produit.');
    err.status = 409;
    err.code = 'duplicate_review';
    throw err;
  }

  // Max reviews per product per customer
  const sameProductCount = matchingAuthorReviews.filter(r => String(r.productId || 'general') === productId).length;
  if ((normPhone || normName) && sameProductCount >= cfg.maxReviewsPerProductPerCustomer) {
    const err = new Error('Nombre maximal d’avis atteint pour ce produit.');
    err.status = 429;
    err.code = 'review_limit_reached';
    throw err;
  }

  // Cooldown guard
  if (cfg.cooldownSeconds > 0 && normPhone) {
    const recent = matchingAuthorReviews.find(r => {
      const created = new Date(r.created_at || r.date || 0).getTime();
      return Number.isFinite(created) && (nowMs - created) < cfg.cooldownSeconds * 1000;
    });
    if (recent) {
      const err = new Error(`Veuillez patienter ${cfg.cooldownSeconds} secondes avant d’envoyer un autre avis.`);
      err.status = 429;
      err.code = 'review_cooldown';
      throw err;
    }
  }

  // Server strictly controls verification & approval status — never trust client flags
  const isVerified = Boolean(purchaseCheck.verified);
  const autoApprove = Boolean(isVerified && cfg.autoApproveVerified);
  const nowIso = new Date(nowMs).toISOString();

  return {
    id: cleanText(input.id, `rv_${nowMs}_${Math.random().toString(36).slice(2, 7)}`, 80),
    name,
    authorName: name,
    productId,
    stars: rating,
    rating,
    textFR: cleanText(input.textFR || comment, comment, cfg.maxCommentLength),
    textEN,
    comment,
    imageUrl: input.imageUrl || input.photoUrl || null,
    photoUrl: input.imageUrl || input.photoUrl || null,
    date: nowIso,
    created_at: nowIso,
    status: autoApprove ? 'approved' : 'pending',
    approved: autoApprove,
    pending: !autoApprove,
    verified: isVerified,
    verifiedOrderId: purchaseCheck.matchedOrderId || null,
    customerPhone: normPhone ? `***${normPhone.slice(-4)}` : null,
    phoneHash: normPhone || null
  };
}

export function computeStoreInsights({
  products = [],
  orders = [],
  orderStatuses = {},
  reviews = [],
  bundleRelations = [],
  config = DEFAULT_INSIGHTS_CONFIG
} = {}) {
  const cfg = normalizeInsightsConfig(config);
  const cleanProducts = (Array.isArray(products) ? products : []).filter(p => p && p.id);
  const confirmedOrders = deduplicateOrders([orders], orderStatuses)
    .filter(o => isOrderConfirmedForInsights(o, orderStatuses));

  const productMetrics = {};
  const ensureMetric = pid => {
    const key = String(pid);
    if (!productMetrics[key]) {
      productMetrics[key] = {
        productId: key,
        unitsSold: 0,
        confirmedOrdersCount: 0,
        revenue: 0,
        approvedReviewsCount: 0,
        verifiedReviewsCount: 0,
        ratingSum: 0,
        averageRating: 0,
        badges: [],
        coPurchases: {}
      };
    }
    return productMetrics[key];
  };

  cleanProducts.forEach(p => ensureMetric(p.id));

  // Co-purchase & popularity calculation strictly from confirmed orders
  const customerProductSets = new Map();
  for (const order of confirmedOrders) {
    const items = Array.isArray(order.items) ? order.items : [];
    const distinctIdsInOrder = new Set();
    const orderCustomerPhone = normalizePhoneDigits(order.phone || order.customerPhone || '');

    for (const item of items) {
      const pid = String(item?.id || item?.productId || '').trim();
      if (!pid) continue;
      const qty = Math.max(1, Math.round(Number(item?.qty ?? item?.quantity ?? 1) || 1));
      const unit = Math.max(0, Number(item?.price ?? item?.unitPrice ?? 0) || 0);
      const metric = ensureMetric(pid);
      metric.unitsSold += qty;
      metric.revenue += unit * qty;
      distinctIdsInOrder.add(pid);

      if (orderCustomerPhone) {
        if (!customerProductSets.has(orderCustomerPhone)) {
          customerProductSets.set(orderCustomerPhone, new Set());
        }
        customerProductSets.get(orderCustomerPhone).add(pid);
      }
    }

    const orderIdsArr = [...distinctIdsInOrder];
    for (const pid of orderIdsArr) {
      ensureMetric(pid).confirmedOrdersCount += 1;
      for (const otherId of orderIdsArr) {
        if (pid === otherId) continue;
        ensureMetric(pid).coPurchases[otherId] = (ensureMetric(pid).coPurchases[otherId] || 0) + 1;
      }
    }
  }

  // Also include lighter weight (+0.5) for cross-order co-purchases by same confirmed buyer
  for (const pidSet of customerProductSets.values()) {
    const arr = [...pidSet];
    if (arr.length < 2) continue;
    for (const pid of arr) {
      for (const otherId of arr) {
        if (pid === otherId) continue;
        if (!ensureMetric(pid).coPurchases[otherId]) {
          ensureMetric(pid).coPurchases[otherId] = 1;
        }
      }
    }
  }

  // Approved reviews stats
  const cleanReviews = Array.isArray(reviews) ? reviews : [];
  for (const r of cleanReviews) {
    if (!r || typeof r !== 'object') continue;
    const status = String(r.status || '').toLowerCase();
    const isApproved = r.approved !== false && r.pending !== true && status !== 'pending' && status !== 'rejected';
    if (!isApproved) continue;
    const pid = String(r.productId || 'general').trim();
    if (!pid || pid === 'general') continue;
    const stars = Math.max(1, Math.min(5, Number(r.stars ?? r.rating ?? 5) || 5));
    const metric = ensureMetric(pid);
    metric.approvedReviewsCount += 1;
    metric.ratingSum += stars;
    if (r.verified === true) metric.verifiedReviewsCount += 1;
  }

  // Finalize averages & assign configurable badges
  const allMetrics = Object.values(productMetrics);
  allMetrics.forEach(m => {
    m.averageRating = m.approvedReviewsCount > 0
      ? Math.round((m.ratingSum / m.approvedReviewsCount) * 10) / 10
      : 0;
  });

  // Determine top bestseller and top most-ordered candidates respecting configured thresholds
  if (cfg.badges.enabled) {
    const byUnits = [...allMetrics]
      .filter(m => m.unitsSold >= cfg.badges.bestseller.minUnits)
      .sort((a, b) => b.unitsSold - a.unitsSold || b.confirmedOrdersCount - a.confirmedOrdersCount)
      .slice(0, cfg.badges.bestseller.maxBadgesPerStore);
    const bsSet = new Set(byUnits.map(m => m.productId));

    const maxOrdersCount = Math.max(
      0,
      ...allMetrics
        .filter(m => m.confirmedOrdersCount >= cfg.badges.mostOrdered.minOrders)
        .map(m => m.confirmedOrdersCount)
    );

    allMetrics.forEach(m => {
      const badges = [];
      if (cfg.badges.bestseller.enabled && bsSet.has(m.productId)) {
        badges.push({
          key: 'bestseller',
          labelFR: cfg.badges.bestseller.labelFR,
          labelEN: cfg.badges.bestseller.labelEN,
          color: cfg.badges.bestseller.color
        });
      }
      if (
        cfg.badges.mostOrdered.enabled &&
        maxOrdersCount > 0 &&
        m.confirmedOrdersCount === maxOrdersCount &&
        m.confirmedOrdersCount >= cfg.badges.mostOrdered.minOrders
      ) {
        badges.push({
          key: 'most_ordered',
          labelFR: cfg.badges.mostOrdered.labelFR,
          labelEN: cfg.badges.mostOrdered.labelEN,
          color: cfg.badges.mostOrdered.color
        });
      }
      if (
        cfg.badges.topRated.enabled &&
        m.approvedReviewsCount >= cfg.badges.topRated.minReviews &&
        m.averageRating >= cfg.badges.topRated.minRating
      ) {
        badges.push({
          key: 'top_rated',
          labelFR: cfg.badges.topRated.labelFR,
          labelEN: cfg.badges.topRated.labelEN,
          color: cfg.badges.topRated.color
        });
      }
      m.badges = badges;
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    confirmedOrdersCount: confirmedOrders.length,
    config: cfg,
    products: productMetrics,
    bundleRelationsCount: Array.isArray(bundleRelations) ? bundleRelations.length : 0
  };
}

function productNeedsVariantSelection(product) {
  if (!product || typeof product !== 'object') return false;
  const hasList = v => {
    if (Array.isArray(v)) return v.length > 0;
    if (v && typeof v === 'object') return Object.keys(v).length > 0;
    return false;
  };
  return Boolean(
    hasList(product.variants) ||
    hasList(product.volumes) ||
    hasList(product.sizes) ||
    hasList(product.colors) ||
    hasList(product.pointures)
  );
}

export function getComplementaryRecommendations({
  sourceProductIds = [],
  cartProductIds = [],
  products = [],
  orders = [],
  orderStatuses = {},
  reviews = [],
  bundleRelations = [],
  config = DEFAULT_INSIGHTS_CONFIG,
  insights = null
} = {}) {
  const cfg = normalizeInsightsConfig(config);
  const recCfg = cfg.recommendations;
  if (!recCfg.enabled) return [];

  const sourceSet = new Set((Array.isArray(sourceProductIds) ? sourceProductIds : [sourceProductIds]).map(id => String(id || '').trim()).filter(Boolean));
  const excludeSet = new Set([
    ...sourceSet,
    ...(Array.isArray(cartProductIds) ? cartProductIds : []).map(id => String(id || '').trim()).filter(Boolean),
    ...(recCfg.excludedProductIds || []).map(id => String(id || '').trim()).filter(Boolean)
  ]);

  const prodMap = new Map();
  const cleanProducts = (Array.isArray(products) ? products : []).filter(p => p && p.id);
  cleanProducts.forEach(p => prodMap.set(String(p.id), p));

  const computed = insights || computeStoreInsights({
    products: cleanProducts,
    orders,
    orderStatuses,
    reviews,
    bundleRelations,
    config: cfg
  });

  const isEligibleCandidate = p => {
    if (!p || p.active === false) return false;
    if (excludeSet.has(String(p.id))) return false;
    if (recCfg.excludeOutOfStock && Number(p.stock ?? 0) <= 0) return false;
    return true;
  };

  const candidateScores = new Map(); // pid -> { product, score, manual, coPurchaseCount, discountPercent, reason }
  const upsertCandidate = (pid, patch) => {
    const p = prodMap.get(String(pid));
    if (!isEligibleCandidate(p)) return;
    const prev = candidateScores.get(String(pid)) || {
      productId: String(p.id),
      product: p,
      score: 0,
      manual: false,
      coPurchaseCount: 0,
      discountPercent: 0,
      reason: patch.reason || 'auto'
    };
    const next = {
      ...prev,
      ...patch,
      score: prev.score + (patch.scoreDelta || 0),
      manual: prev.manual || Boolean(patch.manual),
      coPurchaseCount: Math.max(prev.coPurchaseCount, Number(patch.coPurchaseCount || 0)),
      discountPercent: Math.max(prev.discountPercent, Number(patch.discountPercent || 0))
    };
    if (prev.manual && !patch.manual) next.reason = prev.reason;
    candidateScores.set(String(pid), next);
  };

  // 1. Manual relations (from bundleRelations)
  if (recCfg.mode === 'manual' || recCfg.mode === 'mixed') {
    const rels = Array.isArray(bundleRelations) ? bundleRelations : Object.values(bundleRelations || {});
    for (const rel of rels) {
      if (!rel || !sourceSet.has(String(rel.fromId))) continue;
      const toId = String(rel.toId || '').trim();
      if (!toId) continue;
      upsertCandidate(toId, {
        manual: true,
        discountPercent: Math.max(0, Number(rel.discount || 0)),
        reason: 'manual',
        scoreDelta: recCfg.prioritizeManual ? 10000 : 100
      });
    }
  }

  // 2. Automatic co-purchases from confirmed orders
  if (recCfg.mode === 'auto' || recCfg.mode === 'mixed') {
    for (const srcId of sourceSet) {
      const metric = computed.products?.[srcId];
      if (!metric || !metric.coPurchases) continue;
      for (const [otherId, count] of Object.entries(metric.coPurchases)) {
        if (count < recCfg.minCoPurchaseCount) continue;
        upsertCandidate(otherId, {
          coPurchaseCount: count,
          reason: 'co_purchase',
          scoreDelta: count * 50
        });
      }
    }

    // 3. Fallback if fewer than maxSuggestions: same category active in-stock popular products
    if (candidateScores.size < recCfg.maxSuggestions) {
      const sourceCats = new Set([...sourceSet].map(id => prodMap.get(id)?.catId).filter(Boolean));
      const sameCatSorted = cleanProducts
        .filter(p => isEligibleCandidate(p) && (sourceCats.size === 0 || sourceCats.has(p.catId)))
        .sort((a, b) => {
          const mA = computed.products?.[String(a.id)]?.unitsSold || 0;
          const mB = computed.products?.[String(b.id)]?.unitsSold || 0;
          return mB - mA || (Number(b.stock || 0) - Number(a.stock || 0));
        });
      for (const p of sameCatSorted) {
        if (candidateScores.size >= recCfg.maxSuggestions) break;
        if (candidateScores.has(String(p.id))) continue;
        upsertCandidate(p.id, {
          reason: 'category_match',
          scoreDelta: 5 + (computed.products?.[String(p.id)]?.unitsSold || 0)
        });
      }
    }
  }

  return [...candidateScores.values()]
    .sort((a, b) => {
      if (recCfg.prioritizeManual && a.manual !== b.manual) return a.manual ? -1 : 1;
      return b.score - a.score;
    })
    .slice(0, recCfg.maxSuggestions)
    .map(entry => ({
      id: entry.productId,
      productId: entry.productId,
      nameFR: entry.product.nameFR || entry.product.name || '',
      nameEN: entry.product.nameEN || entry.product.nameFR || '',
      price: Number(entry.product.price || 0),
      stock: Number(entry.product.stock ?? 0),
      catId: entry.product.catId || '',
      image: Array.isArray(entry.product.images) ? (entry.product.images[0] || entry.product.image || '') : (entry.product.image || ''),
      requiresSelection: productNeedsVariantSelection(entry.product),
      requiresVariantSelection: productNeedsVariantSelection(entry.product),
      manual: entry.manual,
      coPurchaseCount: entry.coPurchaseCount,
      discountPercent: entry.discountPercent,
      reason: entry.reason,
      badges: computed.products?.[entry.productId]?.badges || []
    }));
}
