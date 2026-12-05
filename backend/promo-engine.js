import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const CAMPAIGN_ID = 'free-delivery-2027';
export const CAMPAIGN_TIMEZONE = 'Africa/Douala';
export const DEFAULT_MAX_SLOTS = Math.max(0, Number(process.env.FREE_DELIVERY_MAX_SLOTS || 10));
export const DEFAULT_DEADLINE_ISO = String(
  process.env.FREE_DELIVERY_DEADLINE || '2027-01-02T23:59:59+01:00'
).trim();
export const DEFAULT_RESERVATION_TTL_MS = Math.max(
  60_000,
  Number(process.env.PROMO_RESERVATION_TTL_MINUTES || 15) * 60_000
);

export const DEFAULT_PENDING_RESERVATION_TTL_MS = Math.max(
  60_000,
  Number(process.env.WA_PENDING_TTL_MINUTES || 60) * 60_000
);

export const DEFAULT_QUARTIERS = [
  { name: 'P4-12', zone: 'A', fee: 500, distKm: 0 },
  { name: 'PK12', zone: 'A', fee: 500, distKm: 1 },
  { name: 'PK13', zone: 'A', fee: 500, distKm: 2 },
  { name: 'PK14', zone: 'A', fee: 500, distKm: 2.5 },
  { name: 'PK10', zone: 'A', fee: 500, distKm: 2.5 },
  { name: 'Logbessou', zone: 'B', fee: 700, distKm: 4 },
  { name: 'Makepe', zone: 'B', fee: 700, distKm: 5 },
  { name: 'Kotto', zone: 'B', fee: 700, distKm: 5 },
  { name: 'Ndokotti', zone: 'B', fee: 700, distKm: 6 },
  { name: 'Ndog-Passi', zone: 'B', fee: 700, distKm: 6 },
  { name: 'Bépanda', zone: 'B', fee: 700, distKm: 6.5 },
  { name: 'PK8', zone: 'B', fee: 700, distKm: 5 },
  { name: 'Bonabéri', zone: 'C', fee: 1000, distKm: 9 },
  { name: 'Deido', zone: 'C', fee: 1000, distKm: 8 },
  { name: 'Bonanjo', zone: 'C', fee: 1000, distKm: 10 },
  { name: 'Akwa', zone: 'C', fee: 1000, distKm: 10 },
  { name: 'Bali', zone: 'C', fee: 1000, distKm: 10 },
  { name: 'Nkongmondo', zone: 'C', fee: 1000, distKm: 11 },
  { name: 'New Bell', zone: 'C', fee: 1000, distKm: 9 },
  { name: 'Mboppi', zone: 'C', fee: 1000, distKm: 8.5 },
  { name: 'Nyalla', zone: 'C', fee: 1000, distKm: 12 },
  { name: 'Youpwe', zone: 'C', fee: 1000, distKm: 9 },
  { name: 'Bonapriso', zone: 'D', fee: 1500, distKm: 14 },
  { name: 'Bonamoussadi', zone: 'D', fee: 1500, distKm: 14 },
  { name: 'Kotto Bridge', zone: 'D', fee: 1500, distKm: 15 },
  { name: 'Cité des Palmiers', zone: 'D', fee: 1500, distKm: 16 },
  { name: 'Logpom', zone: 'D', fee: 1500, distKm: 15 },
  { name: 'Koumassi', zone: 'D', fee: 1500, distKm: 13 },
  { name: 'Village', zone: 'D', fee: 1500, distKm: 14 },
  { name: 'Mbanga Bakoko', zone: 'D', fee: 1500, distKm: 18 },
  { name: 'Sodiko', zone: 'D', fee: 1500, distKm: 17 },
  { name: 'Ngodi Bakoko', zone: 'E', fee: 2000, distKm: 22 },
  { name: 'Yassa', zone: 'E', fee: 2000, distKm: 23 },
  { name: 'Japoma', zone: 'E', fee: 2000, distKm: 24 },
  { name: 'Manoka', zone: 'E', fee: 2000, distKm: 26 },
  { name: 'Dibamba', zone: 'E', fee: 2000, distKm: 28 },
  { name: 'Autre quartier', zone: 'E', fee: 2000, distKm: 25 }
];

export const DEFAULT_DELIVERY_FEES = [
  { city: 'Douala', fee: 500, delay: '< 24h' },
  { city: 'Yaoundé', fee: 1500, delay: '24h–48h' },
  { city: 'Bafoussam', fee: 2000, delay: '48h–72h' },
  { city: 'Buea', fee: 1500, delay: '24h–48h' },
  { city: 'Limbe', fee: 1500, delay: '24h–48h' },
  { city: 'Bamenda', fee: 2500, delay: '48h–72h' },
  { city: 'Ngaoundéré', fee: 3000, delay: '48h–72h' },
  { city: 'Garoua', fee: 3000, delay: '48h–72h' },
  { city: 'Autre', fee: 2000, delay: '48h–72h' }
];

export function normalizeLabel(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
}

export function resolveNormalDeliveryFee({
  city = 'Douala',
  quartier = '',
  customQuartiers = null,
  customDeliveryFees = null
} = {}) {
  const quartiersList = Array.isArray(customQuartiers) && customQuartiers.length
    ? customQuartiers
    : DEFAULT_QUARTIERS;
  const feesList = Array.isArray(customDeliveryFees) && customDeliveryFees.length
    ? customDeliveryFees
    : DEFAULT_DELIVERY_FEES;

  const normCity = normalizeLabel(city);
  const normQuartier = normalizeLabel(quartier);

  if (!normCity || normCity === 'douala' || normCity.startsWith('douala ·') || normCity.startsWith('douala (')) {
    let extractedQuartier = normQuartier;
    if (!extractedQuartier && normCity.includes('·')) {
      extractedQuartier = normalizeLabel(city.split('·')[1]?.split('(')[0] || '');
    }
    if (extractedQuartier) {
      const qMatch = quartiersList.find(q => normalizeLabel(q.name) === extractedQuartier);
      if (qMatch && Number.isFinite(Number(qMatch.fee))) {
        return Math.max(0, Math.round(Number(qMatch.fee)));
      }
    }
    return 500;
  }

  const cityMatch = feesList.find(c => normalizeLabel(c.city) === normCity);
  if (cityMatch && Number.isFinite(Number(cityMatch.fee))) {
    return Math.max(0, Math.round(Number(cityMatch.fee)));
  }
  const autreMatch = feesList.find(c => normalizeLabel(c.city) === 'autre');
  return autreMatch && Number.isFinite(Number(autreMatch.fee))
    ? Math.max(0, Math.round(Number(autreMatch.fee)))
    : 2000;
}

export function resolveDeliveryZone({
  city = 'Douala',
  quartier = '',
  customQuartiers = null
} = {}) {
  const normCity = normalizeLabel(city);
  if (!normCity || normCity === 'douala' || normCity.startsWith('douala ·') || normCity.startsWith('douala (')) {
    const quartiersList = Array.isArray(customQuartiers) && customQuartiers.length
      ? customQuartiers
      : DEFAULT_QUARTIERS;
    let extractedQuartier = normalizeLabel(quartier);
    if (!extractedQuartier && normCity.includes('·')) {
      extractedQuartier = normalizeLabel(city.split('·')[1]?.split('(')[0] || '');
    }
    if (extractedQuartier) {
      const qMatch = quartiersList.find(q => normalizeLabel(q.name) === extractedQuartier);
      if (qMatch && qMatch.zone) {
        return String(qMatch.zone).trim().toUpperCase();
      }
    }
    return 'A';
  }
  return '';
}

export function normalizeStringList(rawList, { uppercase = false } = {}) {
  const arr = Array.isArray(rawList)
    ? rawList
    : String(rawList || '')
        .split(',')
        .map(v => v.trim());
  const cleaned = arr
    .map(v => String(v || '').trim())
    .filter(Boolean)
    .map(v => (uppercase ? v.toUpperCase() : v));
  return [...new Set(cleaned)];
}

export function evaluateCampaignEligibility({
  campaign = {},
  subtotal = 0,
  city = 'Douala',
  quartier = '',
  zone = '',
  customQuartiers = null,
  nowMs = Date.now()
} = {}) {
  if (campaign.enabled === false) {
    return { eligible: false, reason: 'disabled', resolvedZone: '' };
  }
  if (campaign.startAt) {
    const startMs = new Date(campaign.startAt).getTime();
    if (Number.isFinite(startMs) && nowMs < startMs) {
      return { eligible: false, reason: 'not_started', resolvedZone: '' };
    }
  }
  if (campaign.deadlineAt) {
    const deadlineMs = new Date(campaign.deadlineAt).getTime();
    if (Number.isFinite(deadlineMs) && nowMs > deadlineMs) {
      return { eligible: false, reason: 'expired', resolvedZone: '' };
    }
  }
  const minOrderAmount = Math.max(0, Math.round(Number(campaign.minOrderAmount || 0)));
  if (minOrderAmount > 0 && Number(subtotal || 0) < minOrderAmount) {
    return { eligible: false, reason: 'below_min_amount', resolvedZone: '' };
  }
  const rawCityName = String(city || 'Douala').split('·')[0].split('(')[0].trim() || 'Douala';
  const eligibleCities = normalizeStringList(campaign.eligibleCities);
  if (eligibleCities.length > 0) {
    const cityNorm = normalizeLabel(rawCityName);
    const allowed = eligibleCities.some(c => normalizeLabel(c) === cityNorm);
    if (!allowed) {
      return { eligible: false, reason: 'city_not_eligible', resolvedZone: '' };
    }
  }
  const resolvedZone = String(zone || resolveDeliveryZone({ city, quartier, customQuartiers }) || '').trim().toUpperCase();
  const eligibleZones = normalizeStringList(campaign.eligibleZones, { uppercase: true });
  if (eligibleZones.length > 0) {
    if (!resolvedZone || !eligibleZones.includes(resolvedZone)) {
      return { eligible: false, reason: 'zone_not_eligible', resolvedZone };
    }
  }
  return { eligible: true, reason: 'eligible', resolvedZone };
}

function defaultState() {
  return {
    campaign: {
      id: CAMPAIGN_ID,
      slug: CAMPAIGN_ID,
      name: 'Livraison offerte',
      version: 1,
      enabled: true,
      maxSlots: DEFAULT_MAX_SLOTS,
      startAt: null,
      deadlineAt: DEFAULT_DEADLINE_ISO,
      minOrderAmount: 0,
      eligibleCities: [],
      eligibleZones: [],
      timezone: CAMPAIGN_TIMEZONE,
      updatedAt: new Date().toISOString(),
      updatedBy: 'system'
    },
    reservations: [],
    orders: [],
    auditLogs: [],
    consumedReleaseTokens: {},
    adminAuth: {
      passwordHash: null,
      tokenSecret: crypto.randomBytes(32).toString('hex')
    }
  };
}

function hashPasswordScrypt(password, salt = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPasswordScrypt(password, storedHash) {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const candidate = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

function signToken(payload, secret) {
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const bodyB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${headerB64}.${bodyB64}`)
    .digest('base64url');
  return `${headerB64}.${bodyB64}.${sig}`;
}

function verifyToken(token, secret, nowMs = Date.now()) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const [headerB64, bodyB64, sigB64] = parts;
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`${headerB64}.${bodyB64}`)
    .digest('base64url');
  const sigBuf = Buffer.from(sigB64);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const decoded = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8'));
    if (!decoded || typeof decoded.exp !== 'number' || decoded.exp < nowMs) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

export function createPromoEngine({
  stateFile = path.resolve(process.cwd(), 'backend', 'data', 'promo-state.json'),
  getSupabaseClient = () => null,
  getFirebaseAdminDb = () => null,
  getPricingOverrides = null,
  getNow = () => Date.now(),
  reservationTtlMs = DEFAULT_RESERVATION_TTL_MS,
  pendingReservationTtlMs = null
} = {}) {
  const effectivePendingTtlMs = pendingReservationTtlMs !== null && pendingReservationTtlMs !== undefined
    ? Math.max(10, Number(pendingReservationTtlMs))
    : (reservationTtlMs !== DEFAULT_RESERVATION_TTL_MS
      ? Math.max(10, Number(reservationTtlMs))
      : DEFAULT_PENDING_RESERVATION_TTL_MS);
  let state = null;
  let mutex = Promise.resolve();
  let supabaseSchemaReady = null; // null = unknown, true/false cached briefly

  function withLock(fn) {
    const run = mutex.then(() => fn());
    mutex = run.catch(() => {});
    return run;
  }

  function hydrateNormalizedState(parsed, base) {
    const next = {
      ...base,
      ...(parsed && typeof parsed === 'object' ? parsed : {}),
      campaign: {
        ...base.campaign,
        ...(parsed?.campaign || {}),
        version: Math.max(1, Number(parsed?.campaign?.version || 1))
      },
      reservations: Array.isArray(parsed?.reservations) ? parsed.reservations : [],
      orders: Array.isArray(parsed?.orders) ? parsed.orders : [],
      auditLogs: Array.isArray(parsed?.auditLogs) ? parsed.auditLogs : [],
      consumedReleaseTokens: parsed?.consumedReleaseTokens && typeof parsed.consumedReleaseTokens === 'object' && !Array.isArray(parsed.consumedReleaseTokens)
        ? { ...parsed.consumedReleaseTokens }
        : {},
      adminAuth: {
        ...base.adminAuth,
        ...(parsed?.adminAuth || {})
      }
    };
    if (!next.adminAuth.tokenSecret) {
      next.adminAuth.tokenSecret = base.adminAuth.tokenSecret;
    }
    return next;
  }

  const SUPABASE_STORE_TABLE = String(process.env.SUPABASE_TABLE || 'store_data').trim() || 'store_data';
  const INTERNAL_ADMIN_AUTH_KEY = '_serverAdminAuth';

  async function readSupabaseAdminAuthFallback() {
    const client = getSupabaseClient?.();
    if (!client || typeof client.from !== 'function') return null;
    try {
      const selectRes = client.from(SUPABASE_STORE_TABLE)?.select?.('value');
      if (!selectRes || typeof selectRes.eq !== 'function') return null;
      const { data, error } = await selectRes.eq('key', INTERNAL_ADMIN_AUTH_KEY).maybeSingle();
      if (error || !data?.value || typeof data.value !== 'object') return null;
      return data.value;
    } catch {
      return null;
    }
  }

  async function writeSupabaseAdminAuthFallback(adminAuth) {
    const client = getSupabaseClient?.();
    if (!client || typeof client.from !== 'function' || !adminAuth || typeof adminAuth !== 'object') return false;
    try {
      const tableApi = client.from(SUPABASE_STORE_TABLE);
      if (!tableApi || typeof tableApi.upsert !== 'function') return false;
      const { error } = await tableApi.upsert(
        {
          key: INTERNAL_ADMIN_AUTH_KEY,
          value: {
            ...(adminAuth.passwordHash ? { passwordHash: adminAuth.passwordHash } : {}),
            ...(adminAuth.tokenSecret ? { tokenSecret: adminAuth.tokenSecret } : {}),
            updatedAt: new Date(getNow()).toISOString()
          },
          updated_at: new Date(getNow()).toISOString()
        },
        { onConflict: 'key' }
      );
      return !error;
    } catch {
      return false;
    }
  }

  async function persistAdminAuthMirrors(adminAuth) {
    if (!adminAuth || typeof adminAuth !== 'object') return;
    const tasks = [];
    const fbDb = getFirebaseAdminDb?.();
    if (fbDb && typeof fbDb.ref === 'function') {
      tasks.push(fbDb.ref('promoEngine/adminAuth').set(adminAuth).catch(() => {}));
    }
    tasks.push(writeSupabaseAdminAuthFallback(adminAuth).catch(() => false));
    if (tasks.length) {
      await Promise.all(tasks).catch(() => {});
    }
  }

  async function ensureLoaded() {
    if (state) return state;
    const base = defaultState();
    let localParsed = null;
    if (stateFile) {
      try {
        const raw = await fs.readFile(stateFile, 'utf8');
        localParsed = JSON.parse(raw);
      } catch (err) {
        if (err && err.code !== 'ENOENT') {
          console.warn('[PromoEngine] State read warning, checking Firebase/defaults:', err.message);
        }
      }
    }

    let fbAuth = null;
    const fbDb = getFirebaseAdminDb?.();
    if (fbDb && typeof fbDb.ref === 'function') {
      try {
        const [fbStateSnap, fbAuthSnap] = await Promise.all([
          fbDb.ref('promoEngine/state').once('value').catch(() => null),
          fbDb.ref('promoEngine/adminAuth').once('value').catch(() => null)
        ]);
        const fbState = fbStateSnap?.val?.();
        fbAuth = fbAuthSnap?.val?.();
        if (!localParsed && fbState && typeof fbState === 'object') {
          localParsed = fbState;
        }
        if (fbAuth && typeof fbAuth === 'object') {
          localParsed = localParsed || {};
          localParsed.adminAuth = {
            ...(localParsed.adminAuth || {}),
            ...(fbAuth.passwordHash && !localParsed.adminAuth?.passwordHash ? { passwordHash: fbAuth.passwordHash } : {}),
            ...(fbAuth.tokenSecret && !localParsed.adminAuth?.tokenSecret ? { tokenSecret: fbAuth.tokenSecret } : {})
          };
        }
      } catch {
        // Non-blocking fallback
      }
    }

    let sbAuth = null;
    if (!localParsed?.adminAuth?.tokenSecret || !localParsed?.adminAuth?.passwordHash) {
      sbAuth = await readSupabaseAdminAuthFallback();
      if (sbAuth && typeof sbAuth === 'object') {
        localParsed = localParsed || {};
        localParsed.adminAuth = {
          ...(localParsed.adminAuth || {}),
          ...(sbAuth.passwordHash && !localParsed.adminAuth?.passwordHash ? { passwordHash: sbAuth.passwordHash } : {}),
          ...(sbAuth.tokenSecret && !localParsed.adminAuth?.tokenSecret ? { tokenSecret: sbAuth.tokenSecret } : {})
        };
      }
    }

    const hadSavedTokenSecret = Boolean(localParsed?.adminAuth?.tokenSecret);
    if (localParsed) {
      state = hydrateNormalizedState(localParsed, base);
    } else {
      state = base;
    }

    if (!hadSavedTokenSecret && !String(process.env.ADMIN_TOKEN_SECRET || '').trim()) {
      await persistAdminAuthMirrors(state.adminAuth);
    }
    return state;
  }

  async function persistState() {
    if (!state) return;
    // Prune expired consumed release tokens
    const nowMs = getNow();
    if (state.consumedReleaseTokens && typeof state.consumedReleaseTokens === 'object') {
      for (const [jti, expMs] of Object.entries(state.consumedReleaseTokens)) {
        if (Number(expMs || 0) < nowMs - 3600_000) {
          delete state.consumedReleaseTokens[jti];
        }
      }
    }
    if (stateFile) {
      const dir = path.dirname(stateFile);
      await fs.mkdir(dir, { recursive: true });
      const tmpFile = `${stateFile}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmpFile, JSON.stringify(state, null, 2), 'utf8');
      await fs.rename(tmpFile, stateFile);
    }
    const fbDb = getFirebaseAdminDb?.();
    const mirrorTasks = [writeSupabaseAdminAuthFallback(state.adminAuth).catch(() => false)];
    if (fbDb && typeof fbDb.ref === 'function') {
      mirrorTasks.push(
        fbDb.ref('promoEngine/state').set(state).catch(() => {}),
        fbDb.ref('promoEngine/adminAuth').set(state.adminAuth).catch(() => {})
      );
    }
    await Promise.all(mirrorTasks).catch(() => {});
  }

  function appendAudit(action, actor, details = {}) {
    state.auditLogs.unshift({
      id: state.auditLogs.length + 1,
      campaignId: state.campaign.id,
      action,
      actor: String(actor || 'system'),
      details,
      createdAt: new Date(getNow()).toISOString()
    });
    if (state.auditLogs.length > 250) {
      state.auditLogs.length = 250;
    }
  }

  function sweepExpiredLocked() {
    const nowMs = getNow();
    const nowIso = new Date(nowMs).toISOString();
    let changed = false;
    state.reservations.forEach(r => {
      if (r.status === 'reserved' && new Date(r.expiresAt).getTime() <= nowMs) {
        r.status = 'expired';
        r.releasedAt = nowIso;
        r.releaseReason = 'ttl_expired';
        const pendingOrder = state.orders.find(o => o.id === r.orderId && o.paymentStatus !== 'complete');
        if (pendingOrder) {
          const restoredFee = pendingOrder.normalDeliveryFee ?? r.normalDeliveryFee ?? pendingOrder.deliveryFee ?? 0;
          pendingOrder.promoFreeDelivery = false;
          pendingOrder.promoCampaignId = null;
          pendingOrder.promoReason = 'ttl_expired';
          pendingOrder.delivery = restoredFee;
          pendingOrder.deliveryFee = restoredFee;
          pendingOrder.total = Math.max(
            0,
            Number(pendingOrder.subtotal || 0) - Number(pendingOrder.promoDiscount || 0) + Number(pendingOrder.giftFee || 0) + Number(restoredFee || 0)
          );
          pendingOrder.updatedAt = nowIso;
        }
        appendAudit('slot_expired', 'system-ttl', { orderId: r.orderId, reservationId: r.id });
        changed = true;
      }
    });
    return changed;
  }

  function computeStatusLocked() {
    const nowMs = getNow();
    const c = state.campaign;
    const startMs = c.startAt ? new Date(c.startAt).getTime() : NaN;
    const isNotStarted = Number.isFinite(startMs) ? nowMs < startMs : false;
    const deadlineMs = new Date(c.deadlineAt).getTime();
    const isExpired = Number.isFinite(deadlineMs) ? nowMs > deadlineMs : false;

    let confirmedCount = 0;
    let reservedCount = 0;
    let releasedCount = 0;
    let expiredCount = 0;
    let manualReleasedCount = 0;
    state.reservations.forEach(r => {
      if (r.status === 'confirmed') confirmedCount += 1;
      else if (r.status === 'reserved' && new Date(r.expiresAt).getTime() > nowMs) reservedCount += 1;
      else if (r.status === 'expired') {
        expiredCount += 1;
        releasedCount += 1;
      } else if (r.status === 'released' || r.status === 'failed' || r.status === 'cancelled') {
        manualReleasedCount += 1;
        releasedCount += 1;
      }
    });

    const maxSlots = Math.max(0, Number(c.maxSlots ?? DEFAULT_MAX_SLOTS));
    const remainingSlots = Math.max(0, maxSlots - confirmedCount - reservedCount);
    const confirmedRemaining = Math.max(0, maxSlots - confirmedCount);

    let status = 'active';
    if (!c.enabled) status = 'disabled';
    else if (isNotStarted) status = 'not_started';
    else if (isExpired) status = 'expired';
    else if (confirmedCount >= maxSlots) status = 'sold_out';
    else if (remainingSlots === 0) status = 'held_full';

    const eligibleNow = Boolean(c.enabled && !isNotStarted && !isExpired && remainingSlots > 0);
    const minOrderAmount = Math.max(0, Math.round(Number(c.minOrderAmount || 0)));
    const eligibleCities = normalizeStringList(c.eligibleCities);
    const eligibleZones = normalizeStringList(c.eligibleZones, { uppercase: true });

    return {
      campaignId: c.id,
      name: c.name,
      version: Math.max(1, Number(c.version || 1)),
      enabled: Boolean(c.enabled),
      status,
      eligibleNow,
      maxSlots,
      confirmedCount,
      reservedCount,
      releasedCount,
      expiredCount,
      manualReleasedCount,
      remainingSlots,
      confirmedRemaining,
      startAt: c.startAt || null,
      deadlineAt: c.deadlineAt,
      minOrderAmount,
      eligibleCities,
      eligibleZones,
      timezone: c.timezone || CAMPAIGN_TIMEZONE,
      updatedAt: c.updatedAt || null,
      serverNow: new Date(nowMs).toISOString()
    };
  }

  async function ensureSupabaseSchema(client) {
    if (!client) return false;
    if (supabaseSchemaReady === false) return false;
    if (supabaseSchemaReady === true) return true;
    try {
      const { data, error } = await client
        .from('promo_campaigns')
        .select('id')
        .eq('id', CAMPAIGN_ID)
        .maybeSingle();
      if (error) {
        if (String(error.code || '').startsWith('PGRST') || /relation .* does not exist/i.test(error.message || '')) {
          supabaseSchemaReady = false;
        }
        return false;
      }
      if (!data) return false;
      supabaseSchemaReady = true;
      return true;
    } catch {
      return false;
    }
  }

  async function trySupabaseStatus() {
    const client = getSupabaseClient?.();
    if (!(await ensureSupabaseSchema(client))) return null;
    try {
      const { data: camp, error: cErr } = await client
        .from('promo_campaigns')
        .select('*')
        .eq('id', CAMPAIGN_ID)
        .maybeSingle();
      if (cErr || !camp) return null;
      const { data: rows, error: rErr } = await client
        .from('promo_reservations')
        .select('*')
        .eq('campaign_id', CAMPAIGN_ID)
        .order('reserved_at', { ascending: false });
      if (rErr) return null;
      const nowMs = getNow();
      const list = Array.isArray(rows) ? rows : [];
      let confirmedCount = 0;
      let reservedCount = 0;
      let releasedCount = 0;
      let expiredCount = 0;
      let manualReleasedCount = 0;
      list.forEach(r => {
        if (r.status === 'confirmed') confirmedCount += 1;
        else if (r.status === 'reserved' && new Date(r.expires_at).getTime() > nowMs) reservedCount += 1;
        else if (r.status === 'expired') {
          expiredCount += 1;
          releasedCount += 1;
        } else {
          manualReleasedCount += 1;
          releasedCount += 1;
        }
      });
      const maxSlots = Math.max(0, Number(camp.max_slots ?? state?.campaign?.maxSlots ?? DEFAULT_MAX_SLOTS));
      const startAt = state?.campaign?.startAt || null;
      const startMs = startAt ? new Date(startAt).getTime() : NaN;
      const isNotStarted = Number.isFinite(startMs) ? nowMs < startMs : false;
      const deadlineAt = camp.deadline_at || state?.campaign?.deadlineAt || DEFAULT_DEADLINE_ISO;
      const deadlineMs = new Date(deadlineAt).getTime();
      const isExpired = Number.isFinite(deadlineMs) ? nowMs > deadlineMs : false;
      const remainingSlots = Math.max(0, maxSlots - confirmedCount - reservedCount);
      let status = 'active';
      if (!camp.enabled) status = 'disabled';
      else if (isNotStarted) status = 'not_started';
      else if (isExpired) status = 'expired';
      else if (confirmedCount >= maxSlots) status = 'sold_out';
      else if (remainingSlots === 0) status = 'held_full';
      return {
        campaignId: camp.id,
        name: camp.name,
        version: Math.max(1, Number(state?.campaign?.version || 1)),
        enabled: Boolean(camp.enabled),
        status,
        eligibleNow: Boolean(camp.enabled && !isNotStarted && !isExpired && remainingSlots > 0),
        maxSlots,
        confirmedCount,
        reservedCount,
        releasedCount,
        expiredCount,
        manualReleasedCount,
        remainingSlots,
        confirmedRemaining: Math.max(0, maxSlots - confirmedCount),
        startAt,
        deadlineAt,
        minOrderAmount: Math.max(0, Math.round(Number(state?.campaign?.minOrderAmount || 0))),
        eligibleCities: normalizeStringList(state?.campaign?.eligibleCities),
        eligibleZones: normalizeStringList(state?.campaign?.eligibleZones, { uppercase: true }),
        timezone: camp.timezone || CAMPAIGN_TIMEZONE,
        updatedAt: camp.updated_at || state?.campaign?.updatedAt || null,
        serverNow: new Date(nowMs).toISOString(),
        _supabaseReservations: list
      };
    } catch {
      return null;
    }
  }

  function getSigningSecretLocked() {
    return String(process.env.ADMIN_TOKEN_SECRET || '').trim() || state.adminAuth.tokenSecret;
  }

  function issueReleaseTokenLocked(orderId) {
    const cleanOrderId = String(orderId || '').trim();
    if (!cleanOrderId) return null;
    const secret = getSigningSecretLocked();
    const exp = getNow() + Math.max(2 * 3600_000, Number(effectivePendingTtlMs || 3600_000));
    const jti = `rel_${crypto.randomUUID()}`;
    return signToken({ scope: 'promo-release', orderId: cleanOrderId, jti, exp }, secret);
  }

  function assertCampaignOptimisticLockLocked(input = {}) {
    const currentVersion = Math.max(1, Number(state.campaign.version || 1));
    const rawExpectedVer = input?.expectedVersion;
    if (rawExpectedVer !== undefined && rawExpectedVer !== null && rawExpectedVer !== '') {
      const parsed = Number(rawExpectedVer);
      if (Number.isFinite(parsed) && parsed > 0 && parsed !== currentVersion) {
        const err = new Error(`Conflit de modification sur la campagne promo (v${rawExpectedVer} vs v${currentVersion}).`);
        err.status = 409;
        err.conflict = true;
        err.currentVersion = currentVersion;
        err.currentUpdatedAt = state.campaign.updatedAt || null;
        throw err;
      }
    }
    const rawExpectedTs = input?.expectedUpdatedAt;
    if (rawExpectedTs && state.campaign.updatedAt && String(rawExpectedTs).trim() !== String(state.campaign.updatedAt).trim()) {
      const err = new Error('Conflit temporel sur la campagne promo.');
      err.status = 409;
      err.conflict = true;
      err.currentVersion = currentVersion;
      err.currentUpdatedAt = state.campaign.updatedAt || null;
      throw err;
    }
  }

  function getAdminAuthModeLocked() {
    const envPwd = String(process.env.ADMIN_PASSWORD || '').trim();
    if (envPwd) return { configured: true, source: 'env', needsSetup: false };
    if (state.adminAuth?.passwordHash) return { configured: true, source: 'persisted', needsSetup: false };
    return { configured: false, source: 'uninitialized', needsSetup: true };
  }

  return {
    async getAuthStatus() {
      return withLock(async () => {
        await ensureLoaded();
        return getAdminAuthModeLocked();
      });
    },

    async setupAdminPassword(password) {
      return withLock(async () => {
        await ensureLoaded();
        const mode = getAdminAuthModeLocked();
        if (!mode.needsSetup) {
          const err = new Error('Le mot de passe administrateur est déjà configuré.');
          err.status = 409;
          throw err;
        }
        const raw = String(password || '').trim();
        if (raw.length < 8) {
          const err = new Error('Le mot de passe doit contenir au moins 8 caractères.');
          err.status = 400;
          throw err;
        }
        state.adminAuth.passwordHash = hashPasswordScrypt(raw);
        appendAudit('admin_password_initialized', 'admin-setup', {});
        await persistState();
        const secret = getSigningSecretLocked();
        const expiresAt = getNow() + 12 * 3600_000;
        const token = signToken({ role: 'admin', sub: 'admin', exp: expiresAt }, secret);
        return { ok: true, token, expiresAt: new Date(expiresAt).toISOString() };
      });
    },

    async loginAdmin(password) {
      return withLock(async () => {
        await ensureLoaded();
        const mode = getAdminAuthModeLocked();
        if (mode.needsSetup) {
          const err = new Error('Configuration administrateur requise avant la première connexion.');
          err.status = 428;
          err.needsSetup = true;
          throw err;
        }
        const candidate = String(password || '');
        let valid = false;
        if (mode.source === 'env') {
          const envBuf = Buffer.from(String(process.env.ADMIN_PASSWORD || ''));
          const candBuf = Buffer.from(candidate);
          valid = envBuf.length > 0 && envBuf.length === candBuf.length && crypto.timingSafeEqual(envBuf, candBuf);
        } else {
          valid = verifyPasswordScrypt(candidate, state.adminAuth.passwordHash);
        }
        if (!valid) {
          const err = new Error('Mot de passe administrateur incorrect.');
          err.status = 401;
          throw err;
        }
        const secret = getSigningSecretLocked();
        const expiresAt = getNow() + 12 * 3600_000;
        const token = signToken({ role: 'admin', sub: 'admin', exp: expiresAt }, secret);
        appendAudit('admin_login', 'admin', {});
        await persistState();
        return { ok: true, token, expiresAt: new Date(expiresAt).toISOString() };
      });
    },

    async changeAdminPassword(newPassword) {
      return withLock(async () => {
        await ensureLoaded();
        if (String(process.env.ADMIN_PASSWORD || '').trim()) {
          const err = new Error('Le mot de passe est verrouillé par la variable d’environnement ADMIN_PASSWORD.');
          err.status = 400;
          throw err;
        }
        const raw = String(newPassword || '').trim();
        if (raw.length < 8) {
          const err = new Error('Le mot de passe doit contenir au moins 8 caractères.');
          err.status = 400;
          throw err;
        }
        state.adminAuth.passwordHash = hashPasswordScrypt(raw);
        appendAudit('admin_password_changed', 'admin', {});
        await persistState();
        return { ok: true };
      });
    },

    async verifyAdminRequest(req) {
      return withLock(async () => {
        await ensureLoaded();
        const auth = String(req.get?.('Authorization') || req.headers?.authorization || '');
        const match = auth.match(/^Bearer\s+(.+)$/i);
        if (!match) return null;
        const token = match[1].trim();
        const decoded = verifyToken(token, getSigningSecretLocked(), getNow());
        if (!decoded || decoded.role !== 'admin') return null;
        return decoded;
      });
    },

    async getStatus() {
      const sbStatus = await trySupabaseStatus();
      if (sbStatus) {
        const { _supabaseReservations, ...publicView } = sbStatus;
        return publicView;
      }
      return withLock(async () => {
        await ensureLoaded();
        if (sweepExpiredLocked()) {
          await persistState();
        }
        return computeStatusLocked();
      });
    },

    async getAdminOverview() {
      const sbStatus = await trySupabaseStatus();
      const client = getSupabaseClient?.();
      let sbAuditLogs = null;
      if (sbStatus && client && (await ensureSupabaseSchema(client))) {
        const { data: logsData } = await client
          .from('promo_audit_logs')
          .select('*')
          .eq('campaign_id', CAMPAIGN_ID)
          .order('created_at', { ascending: false })
          .limit(50);
        if (Array.isArray(logsData)) {
          sbAuditLogs = logsData.map(row => ({
            id: row.id,
            campaignId: row.campaign_id,
            action: row.action,
            actor: row.actor,
            details: row.details || {},
            createdAt: row.created_at
          }));
        }
      }
      return withLock(async () => {
        await ensureLoaded();
        if (sweepExpiredLocked()) {
          await persistState();
        }
        const status = sbStatus
          ? (({ _supabaseReservations, ...rest }) => rest)(sbStatus)
          : computeStatusLocked();
        const reservations = sbStatus?._supabaseReservations
          ? sbStatus._supabaseReservations.map(r => ({
              id: r.id,
              orderId: r.order_id,
              status: r.status,
              customerName: r.customer_name,
              customerPhone: r.customer_phone,
              city: r.city,
              quartier: r.quartier,
              address: r.address,
              subtotal: r.subtotal,
              normalDeliveryFee: r.normal_delivery_fee,
              appliedDeliveryFee: r.applied_delivery_fee,
              giftFee: r.gift_fee,
              promoDiscount: r.promo_discount,
              total: r.total,
              paymentProvider: r.payment_provider,
              paymentRef: r.payment_ref,
              reservedAt: r.reserved_at,
              expiresAt: r.expires_at,
              confirmedAt: r.confirmed_at,
              releasedAt: r.released_at,
              releaseReason: r.release_reason
            }))
          : state.reservations;

        return {
          campaign: status,
          reservations: [...reservations].sort(
            (a, b) => new Date(b.reservedAt || 0).getTime() - new Date(a.reservedAt || 0).getTime()
          ),
          auditLogs: sbAuditLogs || state.auditLogs.slice(0, 50)
        };
      });
    },

    async setCampaignEnabled({ enabled, actor = 'admin', reason = '', expectedVersion = null, expectedUpdatedAt = null } = {}) {
      return withLock(async () => {
        await ensureLoaded();
        assertCampaignOptimisticLockLocked({ expectedVersion, expectedUpdatedAt });
        const nextEnabled = Boolean(enabled);
        const nowIso = new Date(getNow()).toISOString();

        const client = getSupabaseClient?.();
        const sbReady = await ensureSupabaseSchema(client);
        let sbUpdated = false;
        if (sbReady && client) {
          const { error } = await client
            .from('promo_campaigns')
            .update({ enabled: nextEnabled, updated_at: nowIso, updated_by: actor })
            .eq('id', CAMPAIGN_ID);
          if (!error) {
            sbUpdated = true;
            await client.from('promo_audit_logs').insert({
              campaign_id: CAMPAIGN_ID,
              action: nextEnabled ? 'campaign_enabled' : 'campaign_disabled',
              actor,
              details: { reason }
            });
          }
        }

        state.campaign.enabled = nextEnabled;
        state.campaign.version = Math.max(1, Number(state.campaign.version || 1)) + 1;
        state.campaign.updatedAt = nowIso;
        state.campaign.updatedBy = actor;
        appendAudit(nextEnabled ? 'campaign_enabled' : 'campaign_disabled', actor, { reason });
        await persistState();
        if (sbUpdated) {
          const sbStatus = await trySupabaseStatus();
          if (sbStatus) {
            const { _supabaseReservations, ...publicView } = sbStatus;
            return publicView;
          }
        }
        return computeStatusLocked();
      });
    },

    async updateCampaignConfig(patch = {}, actor = 'admin') {
      return withLock(async () => {
        await ensureLoaded();
        assertCampaignOptimisticLockLocked(patch);
        const nowIso = new Date(getNow()).toISOString();
        const c = state.campaign;
        if (patch.enabled !== undefined) c.enabled = Boolean(patch.enabled);
        if (patch.name !== undefined && String(patch.name).trim()) {
          c.name = String(patch.name).trim().slice(0, 120);
        }
        if (patch.maxSlots !== undefined) {
          const parsedMax = Math.round(Number(patch.maxSlots));
          if (!Number.isFinite(parsedMax) || parsedMax < 0 || parsedMax > 100000) {
            const err = new Error('maxSlots invalide.');
            err.status = 400;
            throw err;
          }
          c.maxSlots = parsedMax;
        }
        if (patch.minOrderAmount !== undefined) {
          const parsedMin = Math.round(Number(patch.minOrderAmount));
          if (!Number.isFinite(parsedMin) || parsedMin < 0) {
            const err = new Error('Montant minimum invalide.');
            err.status = 400;
            throw err;
          }
          c.minOrderAmount = parsedMin;
        }
        if (patch.startAt !== undefined) {
          if (!patch.startAt) {
            c.startAt = null;
          } else {
            const d = new Date(patch.startAt);
            if (Number.isNaN(d.getTime())) {
              const err = new Error('Date de début invalide.');
              err.status = 400;
              throw err;
            }
            c.startAt = d.toISOString();
          }
        }
        if (patch.deadlineAt !== undefined && String(patch.deadlineAt).trim()) {
          const d = new Date(patch.deadlineAt);
          if (Number.isNaN(d.getTime())) {
            const err = new Error('Date de fin invalide.');
            err.status = 400;
            throw err;
          }
          c.deadlineAt = d.toISOString();
        }
        if (patch.eligibleCities !== undefined) {
          c.eligibleCities = normalizeStringList(patch.eligibleCities);
        }
        if (patch.eligibleZones !== undefined) {
          c.eligibleZones = normalizeStringList(patch.eligibleZones, { uppercase: true });
        }
        c.version = Math.max(1, Number(c.version || 1)) + 1;
        c.updatedAt = nowIso;
        c.updatedBy = actor;
        appendAudit('campaign_config_updated', actor, {
          enabled: c.enabled,
          maxSlots: c.maxSlots,
          startAt: c.startAt,
          deadlineAt: c.deadlineAt,
          minOrderAmount: c.minOrderAmount,
          eligibleCities: c.eligibleCities,
          eligibleZones: c.eligibleZones
        });
        await persistState();

        const client = getSupabaseClient?.();
        if (await ensureSupabaseSchema(client)) {
          await client
            .from('promo_campaigns')
            .update({
              enabled: c.enabled,
              max_slots: c.maxSlots,
              deadline_at: c.deadlineAt,
              updated_at: nowIso,
              updated_by: actor
            })
            .eq('id', CAMPAIGN_ID)
            .catch(() => {});
        }
        return computeStatusLocked();
      });
    },

    async evaluateEligibility(params = {}) {
      return withLock(async () => {
        await ensureLoaded();
        if (sweepExpiredLocked()) {
          await persistState();
        }
        const status = computeStatusLocked();
        const ruleCheck = evaluateCampaignEligibility({
          campaign: state.campaign,
          subtotal: Number(params.subtotal || 0),
          city: params.city || 'Douala',
          quartier: params.quartier || '',
          zone: params.zone || '',
          customQuartiers: params.customQuartiers || null,
          nowMs: params.nowMs ?? getNow()
        });
        return {
          ...ruleCheck,
          eligible: Boolean(status.eligibleNow && ruleCheck.eligible),
          reason: !status.eligibleNow ? status.status : ruleCheck.reason,
          campaign: status
        };
      });
    },

    async reserveSlot(input = {}) {
      const overrides = typeof getPricingOverrides === 'function' ? await getPricingOverrides().catch(() => null) : null;
      return withLock(async () => {
        await ensureLoaded();
        const swept = sweepExpiredLocked();

        const orderId = String(input.orderId || input.reference || '').trim() || `EMIL-${getNow()}`;
        const idempotencyKey = String(input.idempotencyKey || orderId).trim();
        const city = String(input.city || 'Douala').trim() || 'Douala';
        const quartier = String(input.quartier || '').trim();
        const normalDeliveryFee = resolveNormalDeliveryFee({
          city,
          quartier,
          customQuartiers: input.customQuartiers || overrides?.quartiers,
          customDeliveryFees: input.customDeliveryFees || overrides?.deliveryFees
        });
        const subtotal = Math.max(0, Math.round(Number(input.subtotal || 0)));
        const giftFee = Math.max(0, Math.round(Number(input.giftFee || 0)));
        const promoDiscount = Math.max(0, Math.round(Number(input.promoDiscount || 0)));
        const nowMs = getNow();
        const nowIso = new Date(nowMs).toISOString();

        const ruleCheck = evaluateCampaignEligibility({
          campaign: state.campaign,
          subtotal,
          city,
          quartier,
          zone: input.zone || '',
          customQuartiers: input.customQuartiers || overrides?.quartiers,
          nowMs
        });
        if (!ruleCheck.eligible) {
          const standardTotal = Math.max(0, subtotal - promoDiscount + giftFee + normalDeliveryFee);
          const current = computeStatusLocked();
          const clientRequestedFree = input.deliveryFee !== undefined && Number(input.deliveryFee) === 0;
          if (clientRequestedFree && normalDeliveryFee > 0) {
            appendAudit('client_delivery_tamper_rejected', 'checkout-api', {
              orderId,
              reason: ruleCheck.reason,
              clientDeliveryFee: Number(input.deliveryFee),
              enforcedDeliveryFee: normalDeliveryFee
            });
            await persistState();
          } else if (swept) {
            await persistState();
          }
          return {
            eligible: false,
            freeDelivery: false,
            reason: ruleCheck.reason,
            orderId,
            deliveryFee: normalDeliveryFee,
            appliedDeliveryFee: normalDeliveryFee,
            normalDeliveryFee,
            total: standardTotal,
            standardTotal,
            campaign: current
          };
        }

        const client = getSupabaseClient?.();
        if (await ensureSupabaseSchema(client)) {
          const reservationId = `res_${crypto.randomUUID()}`;
          const { data: rpcRes, error: rpcErr } = await client.rpc('reserve_free_delivery_slot', {
            p_campaign_id: CAMPAIGN_ID,
            p_reservation_id: reservationId,
            p_order_id: orderId,
            p_idempotency_key: idempotencyKey,
            p_customer_name: String(input.customerName || input.name || '').trim(),
            p_customer_phone: String(input.customerPhone || input.phone || '').trim(),
            p_city: city,
            p_quartier: quartier,
            p_address: String(input.address || '').trim(),
            p_subtotal: subtotal,
            p_normal_delivery_fee: normalDeliveryFee,
            p_gift_fee: giftFee,
            p_promo_discount: promoDiscount,
            p_ttl_minutes: Math.max(1, Math.round(reservationTtlMs / 60_000))
          });
          if (!rpcErr && rpcRes) {
            const sbStatus = await trySupabaseStatus();
            const campaign = sbStatus
              ? (({ _supabaseReservations, ...rest }) => rest)(sbStatus)
              : computeStatusLocked();
            const isFree = Boolean(rpcRes.eligible);
            const appliedFee = isFree ? 0 : normalDeliveryFee;
            const total = Math.max(0, subtotal - promoDiscount + giftFee + appliedFee);
            if (!isFree && input.deliveryFee !== undefined && Number(input.deliveryFee) === 0 && normalDeliveryFee > 0) {
              await client.from('promo_audit_logs').insert({
                campaign_id: CAMPAIGN_ID,
                action: 'client_delivery_tamper_rejected',
                actor: 'checkout-api',
                details: {
                  orderId,
                  reason: rpcRes.reason || campaign.status,
                  clientDeliveryFee: Number(input.deliveryFee),
                  enforcedDeliveryFee: normalDeliveryFee
                }
              });
            }
            return {
              ...rpcRes,
              eligible: isFree,
              freeDelivery: isFree,
              orderId,
              releaseToken: isFree ? issueReleaseTokenLocked(orderId) : null,
              deliveryFee: appliedFee,
              appliedDeliveryFee: appliedFee,
              normalDeliveryFee,
              total: rpcRes.total ?? total,
              standardTotal: Math.max(0, subtotal - promoDiscount + giftFee + normalDeliveryFee),
              campaign
            };
          }
        }

        // Idempotent hit for active reserved or confirmed order
        const existing = state.reservations.find(
          r => (r.orderId === orderId || (idempotencyKey && r.idempotencyKey === idempotencyKey)) &&
               (r.status === 'reserved' || r.status === 'confirmed')
        );
        if (existing) {
          if (existing.status === 'reserved') {
            existing.city = city;
            existing.quartier = quartier;
            existing.normalDeliveryFee = normalDeliveryFee;
            existing.subtotal = subtotal;
            existing.giftFee = giftFee;
            existing.promoDiscount = promoDiscount;
            existing.total = Math.max(0, subtotal - promoDiscount + giftFee);
            await persistState();
          } else if (swept) {
            await persistState();
          }
          const standardTotal = Math.max(0, existing.subtotal - existing.promoDiscount + existing.giftFee + existing.normalDeliveryFee);
          return {
            eligible: true,
            freeDelivery: true,
            idempotent: true,
            status: existing.status,
            reservationId: existing.id,
            orderId: existing.orderId,
            releaseToken: existing.status === 'reserved' ? issueReleaseTokenLocked(existing.orderId) : null,
            deliveryFee: 0,
            appliedDeliveryFee: 0,
            normalDeliveryFee: existing.normalDeliveryFee,
            expiresAt: existing.expiresAt,
            total: existing.total,
            standardTotal,
            campaign: computeStatusLocked()
          };
        }

        const current = computeStatusLocked();
        const clientRequestedFree = input.deliveryFee !== undefined && Number(input.deliveryFee) === 0;
        if (!current.eligibleNow) {
          const standardTotal = Math.max(0, subtotal - promoDiscount + giftFee + normalDeliveryFee);
          if (clientRequestedFree && normalDeliveryFee > 0) {
            appendAudit('client_delivery_tamper_rejected', 'checkout-api', {
              orderId,
              reason: current.status,
              clientDeliveryFee: Number(input.deliveryFee),
              enforcedDeliveryFee: normalDeliveryFee
            });
            await persistState();
          } else if (swept) {
            await persistState();
          }
          return {
            eligible: false,
            freeDelivery: false,
            reason: current.status,
            orderId,
            deliveryFee: normalDeliveryFee,
            appliedDeliveryFee: normalDeliveryFee,
            normalDeliveryFee,
            total: standardTotal,
            standardTotal,
            campaign: current
          };
        }

        const totalFree = Math.max(0, subtotal - promoDiscount + giftFee);
        const standardTotal = totalFree + normalDeliveryFee;
        const expiresAt = new Date(nowMs + reservationTtlMs).toISOString();
        const reservation = {
          id: `res_${crypto.randomUUID()}`,
          campaignId: CAMPAIGN_ID,
          orderId,
          idempotencyKey,
          status: 'reserved',
          customerName: String(input.customerName || input.name || '').trim(),
          customerPhone: String(input.customerPhone || input.phone || '').trim(),
          city,
          quartier,
          address: String(input.address || '').trim(),
          subtotal,
          normalDeliveryFee,
          appliedDeliveryFee: 0,
          giftFee,
          promoDiscount,
          total: totalFree,
          paymentProvider: String(input.paymentProvider || input.method || '').trim() || null,
          paymentRef: null,
          reservedAt: nowIso,
          expiresAt,
          confirmedAt: null,
          releasedAt: null,
          releaseReason: null
        };

        // Replace stale/released entry for same orderId if re-attempted while campaign open
        const prevIdx = state.reservations.findIndex(r => r.orderId === orderId);
        if (prevIdx >= 0) state.reservations[prevIdx] = reservation;
        else state.reservations.push(reservation);

        appendAudit('slot_reserved', 'checkout', {
          orderId,
          reservationId: reservation.id,
          city,
          quartier,
          normalDeliveryFee
        });
        await persistState();

        const updatedStatus = computeStatusLocked();
        return {
          eligible: true,
          freeDelivery: true,
          status: 'reserved',
          reservationId: reservation.id,
          orderId,
          releaseToken: issueReleaseTokenLocked(orderId),
          expiresAt,
          deliveryFee: 0,
          appliedDeliveryFee: 0,
          normalDeliveryFee,
          total: totalFree,
          standardTotal,
          campaign: updatedStatus
        };
      });
    },

    async confirmOrder(input = {}) {
      const overrides = typeof getPricingOverrides === 'function' ? await getPricingOverrides().catch(() => null) : null;
      return withLock(async () => {
        await ensureLoaded();
        sweepExpiredLocked();

        const rawOrderId = String(input.orderId || input.id || input.reference || '').trim();
        const rawPaymentRef = String(input.paymentRef || '').trim();
        if (!rawOrderId && !rawPaymentRef) {
          const err = new Error('orderId obligatoire.');
          err.status = 400;
          throw err;
        }
        const existingOrder = state.orders.find(
          o => (rawOrderId && (o.id === rawOrderId || o.reference === rawOrderId)) ||
               (rawPaymentRef && (o.paymentRef === rawPaymentRef || o.id === rawPaymentRef || o.reference === rawPaymentRef))
        );
        const orderId = existingOrder?.id || rawOrderId || rawPaymentRef;
        let reservation = state.reservations.find(
          r => r.orderId === orderId || (rawPaymentRef && r.paymentRef === rawPaymentRef)
        );

        const city = String(input.city || input.rawCity || existingOrder?.rawCity || reservation?.city || 'Douala').trim() || 'Douala';
        const quartier = String(input.quartier ?? existingOrder?.quartier ?? reservation?.quartier ?? '').trim();
        const normalDeliveryFee = resolveNormalDeliveryFee({
          city,
          quartier,
          customQuartiers: input.customQuartiers || overrides?.quartiers,
          customDeliveryFees: input.customDeliveryFees || overrides?.deliveryFees
        });
        const subtotal = Math.max(0, Math.round(Number(input.subtotal ?? existingOrder?.subtotal ?? reservation?.subtotal ?? 0)));
        const giftFee = Math.max(0, Math.round(Number(input.giftFee ?? input.giftPrice ?? existingOrder?.giftFee ?? reservation?.giftFee ?? 0)));
        const promoDiscount = Math.max(0, Math.round(Number(input.promoDiscount ?? input.promoSavings ?? existingOrder?.promoDiscount ?? reservation?.promoDiscount ?? 0)));
        const markConfirmed = Boolean(input.trustedVerification) && input.confirmPayment !== false;
        const nowMs = getNow();
        const nowIso = new Date(nowMs).toISOString();
        const pendingTtlMinutes = Math.max(1, Math.round(effectivePendingTtlMs / 60_000));

        const ruleCheck = evaluateCampaignEligibility({
          campaign: state.campaign,
          subtotal,
          city,
          quartier,
          zone: input.zone || '',
          customQuartiers: input.customQuartiers || overrides?.quartiers,
          nowMs
        });

        const client = getSupabaseClient?.();
        const sbReady = ruleCheck.eligible ? await ensureSupabaseSchema(client) : false;
        if (sbReady && client) {
          let sbHandled = false;
          let sbFree = false;
          let sbReason = 'not_applied';
          let sbIdempotent = false;
          let sbTamperCorrected = false;

          if (markConfirmed) {
            const { data: rpcConfirm, error: cErr } = await client.rpc('confirm_free_delivery_slot', {
              p_campaign_id: CAMPAIGN_ID,
              p_order_id: orderId,
              p_payment_provider: String(input.paymentProvider || input.method || '').trim() || null,
              p_payment_ref: String(rawPaymentRef || orderId).trim()
            });
            if (!cErr && rpcConfirm) {
              sbHandled = true;
              sbFree = Boolean(rpcConfirm.confirmed);
              sbIdempotent = Boolean(rpcConfirm.idempotent);
              sbReason = sbFree ? 'confirmed' : String(rpcConfirm.reason || 'sold_out');
            }
          } else {
            const { data: rpcReserve, error: rErr } = await client.rpc('reserve_free_delivery_slot', {
              p_campaign_id: CAMPAIGN_ID,
              p_reservation_id: `res_${crypto.randomUUID()}`,
              p_order_id: orderId,
              p_idempotency_key: String(input.idempotencyKey || orderId).trim(),
              p_customer_name: String(input.name || input.customerName || existingOrder?.name || '').trim(),
              p_customer_phone: String(input.phone || input.customerPhone || existingOrder?.phone || '').trim(),
              p_city: city,
              p_quartier: quartier,
              p_address: String(input.address || existingOrder?.address || '').trim(),
              p_subtotal: subtotal,
              p_normal_delivery_fee: normalDeliveryFee,
              p_gift_fee: giftFee,
              p_promo_discount: promoDiscount,
              p_ttl_minutes: pendingTtlMinutes
            });
            if (!rErr && rpcReserve) {
              sbHandled = true;
              sbFree = Boolean(rpcReserve.eligible);
              sbIdempotent = Boolean(rpcReserve.idempotent);
              sbReason = sbFree ? 'reserved_pending' : String(rpcReserve.reason || 'sold_out');
            }
          }

          if (sbHandled) {
            const appliedFee = sbFree ? 0 : normalDeliveryFee;
            const totalComputed = Math.max(0, subtotal - promoDiscount + giftFee + appliedFee);
            if (!sbFree && input.deliveryFee !== undefined && Number(input.deliveryFee) === 0 && normalDeliveryFee > 0) {
              sbTamperCorrected = true;
              await client.from('promo_audit_logs').insert({
                campaign_id: CAMPAIGN_ID,
                action: 'client_delivery_tamper_rejected',
                actor: input.actor || 'order-confirm',
                details: {
                  orderId,
                  reason: sbReason,
                  clientDeliveryFee: Number(input.deliveryFee),
                  enforcedDeliveryFee: normalDeliveryFee
                }
              });
            }
            const { data: existingSbOrder } = await client
              .from('orders')
              .select('*')
              .eq('id', orderId)
              .maybeSingle();

            const nextPaymentRef = String(rawPaymentRef || existingSbOrder?.payment_ref || existingOrder?.paymentRef || orderId).trim();
            const orderPayload = {
              id: orderId,
              reference: orderId,
              customer_name: String(input.name || input.customerName || existingSbOrder?.customer_name || existingOrder?.name || '').trim(),
              customer_phone: String(input.phone || input.customerPhone || existingSbOrder?.customer_phone || existingOrder?.phone || '').trim(),
              city: quartier && normalizeLabel(city) === 'douala' ? `Douala · ${quartier}` : (existingSbOrder?.city || city),
              quartier: quartier || existingSbOrder?.quartier || '',
              address: String(input.address || existingSbOrder?.address || existingOrder?.address || '').trim(),
              notes: String(input.notes || existingSbOrder?.notes || existingOrder?.notes || '').trim(),
              items: Array.isArray(input.items) && input.items.length ? input.items : (existingSbOrder?.items || existingOrder?.items || []),
              subtotal,
              normal_delivery_fee: normalDeliveryFee,
              delivery_fee: appliedFee,
              promo_free_delivery: sbFree,
              promo_campaign_id: sbFree ? CAMPAIGN_ID : null,
              gift_fee: giftFee,
              promo_discount: promoDiscount,
              total: totalComputed,
              method: String(input.method || existingSbOrder?.method || existingOrder?.method || '').trim(),
              payment_provider: String(input.paymentProvider || existingSbOrder?.payment_provider || existingOrder?.paymentProvider || '').trim(),
              payment_status: markConfirmed ? 'complete' : (existingSbOrder?.payment_status === 'complete' ? 'complete' : 'pending'),
              payment_ref: nextPaymentRef,
              status: markConfirmed ? 'Validé' : (existingSbOrder?.status === 'Validé' ? 'Validé' : 'En attente'),
              updated_at: nowIso
            };
            await client.from('orders').upsert(orderPayload, { onConflict: 'id' });
            const sbStatus = await trySupabaseStatus();
            const campaign = sbStatus
              ? (({ _supabaseReservations, ...rest }) => rest)(sbStatus)
              : computeStatusLocked();
            const orderRecord = {
              id: orderId,
              reference: orderId,
              name: orderPayload.customer_name,
              phone: orderPayload.customer_phone,
              city: orderPayload.city,
              rawCity: city,
              quartier: orderPayload.quartier,
              address: orderPayload.address,
              notes: orderPayload.notes,
              items: orderPayload.items,
              subtotal,
              normalDeliveryFee,
              delivery: appliedFee,
              deliveryFee: appliedFee,
              promoFreeDelivery: sbFree,
              promoCampaignId: sbFree ? CAMPAIGN_ID : null,
              promoReason: sbReason,
              giftPrice: giftFee,
              giftFee,
              giftMessage: input.giftMessage ?? existingOrder?.giftMessage ?? null,
              engravings: input.engravings ?? existingOrder?.engravings ?? null,
              promoSavings: promoDiscount,
              promoDiscount,
              total: totalComputed,
              method: orderPayload.method,
              paymentProvider: orderPayload.payment_provider,
              paymentRef: nextPaymentRef,
              paymentStatus: orderPayload.payment_status,
              status: orderPayload.status,
              date: existingSbOrder?.created_at || existingOrder?.date || nowIso,
              updatedAt: nowIso
            };
            return {
              ok: true,
              idempotent: sbIdempotent,
              tamperCorrected: sbTamperCorrected,
              promoFreeDelivery: sbFree,
              promoReason: sbReason,
              releaseToken: !markConfirmed && sbFree ? issueReleaseTokenLocked(orderId) : null,
              order: orderRecord,
              campaign
            };
          }
        }

        let promoFreeDelivery = false;
        let appliedDeliveryFee = normalDeliveryFee;
        let promoReason = 'not_applied';
        let idempotent = false;
        let tamperCorrected = false;

        if (!ruleCheck.eligible) {
          promoFreeDelivery = false;
          appliedDeliveryFee = normalDeliveryFee;
          promoReason = ruleCheck.reason;
          if (reservation && reservation.status === 'reserved') {
            reservation.status = 'released';
            reservation.releasedAt = nowIso;
            reservation.releaseReason = ruleCheck.reason;
          }
        } else if (reservation && reservation.status === 'confirmed') {
          promoFreeDelivery = true;
          appliedDeliveryFee = 0;
          promoReason = 'confirmed';
          idempotent = true;
        } else {
          const status = computeStatusLocked();
          const deadlineMs = new Date(state.campaign.deadlineAt).getTime();
          const isExpired = Number.isFinite(deadlineMs) ? getNow() > deadlineMs : false;

          if (markConfirmed) {
            if (reservation && reservation.status === 'reserved') {
              // Convert held slot to confirmed — still guard strict maxSlots + deadline + enabled!
              if (!state.campaign.enabled) {
                promoReason = 'disabled';
              } else if (isExpired) {
                promoReason = 'expired';
              } else if (status.confirmedCount >= status.maxSlots) {
                promoReason = 'sold_out';
              } else {
                reservation.status = 'confirmed';
                reservation.confirmedAt = nowIso;
                reservation.paymentProvider = String(input.paymentProvider || input.method || reservation.paymentProvider || '').trim() || null;
                reservation.paymentRef = String(rawPaymentRef || reservation.paymentRef || orderId).trim();
                reservation.appliedDeliveryFee = 0;
                promoFreeDelivery = true;
                appliedDeliveryFee = 0;
                promoReason = 'confirmed';
                appendAudit('slot_confirmed', input.actor || 'payment-confirm', {
                  orderId,
                  reservationId: reservation.id,
                  confirmedCount: status.confirmedCount + 1
                });
              }
            } else if (status.eligibleNow && status.confirmedCount < status.maxSlots) {
              // Direct confirmation when slots are still genuinely free
              reservation = {
                id: `res_${crypto.randomUUID()}`,
                campaignId: CAMPAIGN_ID,
                orderId,
                idempotencyKey: String(input.idempotencyKey || orderId),
                status: 'confirmed',
                customerName: String(input.name || input.customerName || existingOrder?.name || '').trim(),
                customerPhone: String(input.phone || input.customerPhone || existingOrder?.phone || '').trim(),
                city,
                quartier,
                address: String(input.address || existingOrder?.address || '').trim(),
                subtotal,
                normalDeliveryFee,
                appliedDeliveryFee: 0,
                giftFee,
                promoDiscount,
                total: Math.max(0, subtotal - promoDiscount + giftFee),
                paymentProvider: String(input.paymentProvider || input.method || existingOrder?.method || '').trim() || null,
                paymentRef: String(rawPaymentRef || existingOrder?.paymentRef || orderId).trim(),
                reservedAt: nowIso,
                expiresAt: nowIso,
                confirmedAt: nowIso,
                releasedAt: null,
                releaseReason: null
              };
              const prevIdx = state.reservations.findIndex(r => r.orderId === orderId);
              if (prevIdx >= 0) state.reservations[prevIdx] = reservation;
              else state.reservations.push(reservation);
              promoFreeDelivery = true;
              appliedDeliveryFee = 0;
              promoReason = 'confirmed';
              appendAudit('slot_confirmed_direct', input.actor || 'payment-confirm', {
                orderId,
                reservationId: reservation.id,
                confirmedCount: status.confirmedCount + 1
              });
            } else {
              promoReason = status.status;
            }
          } else {
            // Pending order (unverified checkout or WhatsApp): only hold a temporary reserved slot if open
            if (reservation && reservation.status === 'reserved') {
              if (rawPaymentRef) reservation.paymentRef = rawPaymentRef;
              promoFreeDelivery = true;
              appliedDeliveryFee = 0;
              promoReason = 'reserved_pending';
            } else if (status.eligibleNow) {
              reservation = {
                id: `res_${crypto.randomUUID()}`,
                campaignId: CAMPAIGN_ID,
                orderId,
                idempotencyKey: String(input.idempotencyKey || orderId),
                status: 'reserved',
                customerName: String(input.name || input.customerName || existingOrder?.name || '').trim(),
                customerPhone: String(input.phone || input.customerPhone || existingOrder?.phone || '').trim(),
                city,
                quartier,
                address: String(input.address || existingOrder?.address || '').trim(),
                subtotal,
                normalDeliveryFee,
                appliedDeliveryFee: 0,
                giftFee,
                promoDiscount,
                total: Math.max(0, subtotal - promoDiscount + giftFee),
                paymentProvider: String(input.paymentProvider || input.method || 'whatsapp').trim(),
                paymentRef: rawPaymentRef || null,
                reservedAt: nowIso,
                expiresAt: new Date(getNow() + effectivePendingTtlMs).toISOString(),
                confirmedAt: null,
                releasedAt: null,
                releaseReason: null
              };
              const prevIdx = state.reservations.findIndex(r => r.orderId === orderId);
              if (prevIdx >= 0) state.reservations[prevIdx] = reservation;
              else state.reservations.push(reservation);
              promoFreeDelivery = true;
              appliedDeliveryFee = 0;
              promoReason = 'reserved_pending';
              appendAudit('slot_reserved_pending', input.actor || 'checkout-pending', {
                orderId,
                reservationId: reservation.id
              });
            } else {
              promoReason = status.status;
            }
          }
        }

        if (!promoFreeDelivery && input.deliveryFee !== undefined && Number(input.deliveryFee) === 0 && normalDeliveryFee > 0) {
          tamperCorrected = true;
          appendAudit('client_delivery_tamper_rejected', input.actor || 'order-confirm', {
            orderId,
            reason: promoReason,
            clientDeliveryFee: Number(input.deliveryFee),
            enforcedDeliveryFee: normalDeliveryFee
          });
        }

        const finalTotal = Math.max(0, subtotal - promoDiscount + giftFee + appliedDeliveryFee);

        if (reservation) {
          reservation.normalDeliveryFee = normalDeliveryFee;
          reservation.appliedDeliveryFee = appliedDeliveryFee;
          reservation.total = finalTotal;
          if (rawPaymentRef) reservation.paymentRef = rawPaymentRef;
        }

        const resolvedPaymentRef = String(rawPaymentRef || existingOrder?.paymentRef || reservation?.paymentRef || orderId).trim();
        const orderRecord = {
          ...(existingOrder || {}),
          id: orderId,
          reference: orderId,
          name: String(input.name || input.customerName || existingOrder?.name || '').trim(),
          phone: String(input.phone || input.customerPhone || existingOrder?.phone || '').trim(),
          city: quartier && normalizeLabel(city) === 'douala' ? `Douala · ${quartier}` : (existingOrder?.city || city),
          rawCity: city,
          quartier,
          address: String(input.address || existingOrder?.address || '').trim(),
          notes: String(input.notes || existingOrder?.notes || '').trim(),
          items: Array.isArray(input.items) && input.items.length ? input.items : (existingOrder?.items || []),
          itemsSubtotal: Number(input.itemsSubtotal ?? existingOrder?.itemsSubtotal ?? Math.max(0, subtotal - Number(input.engravingsTotal ?? existingOrder?.engravingsTotal ?? 0))),
          subtotal,
          normalDeliveryFee,
          delivery: appliedDeliveryFee,
          deliveryFee: appliedDeliveryFee,
          promoFreeDelivery,
          promoCampaignId: promoFreeDelivery ? CAMPAIGN_ID : null,
          promoReason,
          giftPrice: giftFee,
          giftFee,
          giftMessage: input.giftMessage !== undefined ? input.giftMessage : (existingOrder?.giftMessage || null),
          engravings: input.engravings !== undefined ? input.engravings : (existingOrder?.engravings || null),
          engravingsBreakdown: input.engravingsBreakdown !== undefined ? input.engravingsBreakdown : (existingOrder?.engravingsBreakdown || []),
          engravingsTotal: Number(input.engravingsTotal ?? existingOrder?.engravingsTotal ?? 0),
          essentialsSavings: Number(input.essentialsSavings ?? existingOrder?.essentialsSavings ?? 0),
          totalSavings: Number(
            input.totalSavings ??
            existingOrder?.totalSavings ??
            (Number(input.essentialsSavings ?? existingOrder?.essentialsSavings ?? 0) + promoDiscount + (promoFreeDelivery ? normalDeliveryFee : 0))
          ),
          promoCode: input.promoCode !== undefined ? input.promoCode : (existingOrder?.promoCode || null),
          promoPercent: Number(input.promoPercent ?? existingOrder?.promoPercent ?? 0),
          promoSavings: promoDiscount,
          promoDiscount,
          giftSelected: input.giftSelected !== undefined ? Boolean(input.giftSelected) : (giftFee > 0 || Boolean(existingOrder?.giftSelected)),
          total: finalTotal,
          method: String(input.method || existingOrder?.method || '').trim(),
          paymentProvider: String(input.paymentProvider || existingOrder?.paymentProvider || '').trim(),
          paymentRef: resolvedPaymentRef,
          paymentStatus: markConfirmed ? 'complete' : (existingOrder?.paymentStatus === 'complete' ? 'complete' : 'pending'),
          status: markConfirmed ? 'Validé' : (existingOrder?.status === 'Validé' ? 'Validé' : 'En attente'),
          loyaltyAwarded: existingOrder?.loyaltyAwarded === true || input.loyaltyAwarded === true,
          loyaltyPointsAwarded: Number(existingOrder?.loyaltyPointsAwarded || input.loyaltyPointsAwarded || 0),
          isTest: Boolean(input.isTest || existingOrder?.isTest),
          date: existingOrder?.date || nowIso,
          updatedAt: nowIso
        };

        if (existingOrder) {
          Object.assign(existingOrder, orderRecord);
        } else {
          state.orders.unshift(orderRecord);
        }

        await persistState();

        return {
          ok: true,
          idempotent,
          tamperCorrected,
          promoFreeDelivery,
          promoReason,
          releaseToken: !markConfirmed && promoFreeDelivery ? issueReleaseTokenLocked(orderId) : null,
          order: orderRecord,
          campaign: computeStatusLocked()
        };
      });
    },

    async setOrderPaymentRef({ orderId, paymentRef } = {}) {
      return withLock(async () => {
        await ensureLoaded();
        const id = String(orderId || '').trim();
        const ref = String(paymentRef || '').trim();
        if (!id || !ref) return { ok: false };
        const client = getSupabaseClient?.();
        if (await ensureSupabaseSchema(client)) {
          await client
            .from('orders')
            .update({ payment_ref: ref, updated_at: new Date(getNow()).toISOString() })
            .eq('id', id);
          await client
            .from('promo_reservations')
            .update({ payment_ref: ref })
            .eq('campaign_id', CAMPAIGN_ID)
            .eq('order_id', id)
            .eq('status', 'reserved');
        }
        const order = state.orders.find(o => o.id === id || o.reference === id);
        if (order) {
          order.paymentRef = ref;
          order.updatedAt = new Date(getNow()).toISOString();
        }
        const res = state.reservations.find(r => r.orderId === id);
        if (res && res.status === 'reserved') {
          res.paymentRef = ref;
        }
        await persistState();
        return { ok: true, orderId: id, paymentRef: ref };
      });
    },

    async releaseSlot({ orderId, reason = 'cancelled', status = 'released', actor = 'checkout' } = {}) {
      return withLock(async () => {
        await ensureLoaded();
        sweepExpiredLocked();

        const targetId = String(orderId || '').trim();
        if (!targetId) {
          return { released: false, reason: 'missing_order_id', campaign: computeStatusLocked() };
        }

        const validReleaseStatus = ['released', 'failed', 'cancelled'].includes(status) ? status : 'released';
        const nowIso = new Date(getNow()).toISOString();
        const client = getSupabaseClient?.();
        if (await ensureSupabaseSchema(client)) {
          const { data: sbUpdated } = await client
            .from('promo_reservations')
            .update({
              status: validReleaseStatus,
              released_at: nowIso,
              release_reason: String(reason || validReleaseStatus)
            })
            .eq('campaign_id', CAMPAIGN_ID)
            .eq('order_id', targetId)
            .eq('status', 'reserved')
            .select('id,normal_delivery_fee,subtotal,promo_discount,gift_fee');
          if (Array.isArray(sbUpdated) && sbUpdated.length > 0) {
            await client.from('promo_audit_logs').insert({
              campaign_id: CAMPAIGN_ID,
              action: `slot_${validReleaseStatus}`,
              actor,
              details: { orderId: targetId, reason: String(reason || validReleaseStatus) }
            });
            const { data: existingSbOrder } = await client
              .from('orders')
              .select('subtotal,promo_discount,gift_fee,normal_delivery_fee,payment_status')
              .eq('id', targetId)
              .maybeSingle();
            if (existingSbOrder && existingSbOrder.payment_status !== 'complete') {
              const restoredFee = Number(existingSbOrder.normal_delivery_fee ?? sbUpdated[0]?.normal_delivery_fee ?? 0);
              const restoredTotal = Math.max(
                0,
                Number(existingSbOrder.subtotal ?? sbUpdated[0]?.subtotal ?? 0) -
                Number(existingSbOrder.promo_discount ?? sbUpdated[0]?.promo_discount ?? 0) +
                Number(existingSbOrder.gift_fee ?? sbUpdated[0]?.gift_fee ?? 0) +
                restoredFee
              );
              await client
                .from('orders')
                .update({
                  status: 'Annulé',
                  payment_status: validReleaseStatus,
                  promo_free_delivery: false,
                  promo_campaign_id: null,
                  delivery_fee: restoredFee,
                  total: restoredTotal,
                  updated_at: nowIso
                })
                .eq('id', targetId)
                .neq('payment_status', 'complete');
            }
            const sbStatus = await trySupabaseStatus();
            const campaign = sbStatus
              ? (({ _supabaseReservations, ...rest }) => rest)(sbStatus)
              : computeStatusLocked();
            return {
              released: true,
              status: validReleaseStatus,
              orderId: targetId,
              campaign
            };
          }
        }
        const res = state.reservations.find(r => r.orderId === targetId || r.paymentRef === targetId);
        if (!res) {
          return { released: false, reason: 'not_found', campaign: computeStatusLocked() };
        }
        if (res.status === 'confirmed') {
          return { released: false, reason: 'already_confirmed', campaign: computeStatusLocked() };
        }
        if (res.status !== 'reserved') {
          return { released: false, idempotent: true, status: res.status, campaign: computeStatusLocked() };
        }

        res.status = validReleaseStatus;
        res.releasedAt = nowIso;
        res.releaseReason = String(reason || validReleaseStatus);

        const order = state.orders.find(o => o.id === res.orderId);
        if (order && order.paymentStatus !== 'complete') {
          const restoredFee = order.normalDeliveryFee ?? res.normalDeliveryFee ?? order.deliveryFee ?? 0;
          order.status = 'Annulé';
          order.paymentStatus = validReleaseStatus;
          order.promoFreeDelivery = false;
          order.promoCampaignId = null;
          order.promoReason = validReleaseStatus;
          order.delivery = restoredFee;
          order.deliveryFee = restoredFee;
          order.total = Math.max(
            0,
            Number(order.subtotal || 0) - Number(order.promoDiscount || 0) + Number(order.giftFee || 0) + Number(restoredFee || 0)
          );
          order.updatedAt = nowIso;
        }

        appendAudit(`slot_${validReleaseStatus}`, actor, { orderId: res.orderId, reason: res.releaseReason });
        await persistState();

        return {
          released: true,
          status: res.status,
          orderId: res.orderId,
          campaign: computeStatusLocked()
        };
      });
    },

    async recordAudit(action, actor, details = {}) {
      const client = getSupabaseClient?.();
      if (await ensureSupabaseSchema(client)) {
        await client.from('promo_audit_logs').insert({
          campaign_id: CAMPAIGN_ID,
          action: String(action || 'event'),
          actor: String(actor || 'system'),
          details
        }).catch(() => {});
      }
      return withLock(async () => {
        await ensureLoaded();
        appendAudit(String(action || 'event'), String(actor || 'system'), details);
        await persistState();
        return { ok: true };
      });
    },

    async listOrders() {
      const client = getSupabaseClient?.();
      if (await ensureSupabaseSchema(client)) {
        const { data, error } = await client
          .from('orders')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(200);
        if (!error && Array.isArray(data)) {
          return data.map(row => ({
            id: row.id,
            reference: row.reference || row.id,
            name: row.customer_name,
            phone: row.customer_phone,
            city: row.city,
            rawCity: /^douala/i.test(String(row.city || '')) ? 'Douala' : row.city,
            quartier: row.quartier,
            address: row.address,
            notes: row.notes,
            items: Array.isArray(row.items) ? row.items : [],
            subtotal: row.subtotal,
            normalDeliveryFee: row.normal_delivery_fee,
            delivery: row.delivery_fee,
            deliveryFee: row.delivery_fee,
            promoFreeDelivery: Boolean(row.promo_free_delivery),
            promoCampaignId: row.promo_campaign_id,
            giftPrice: row.gift_fee,
            giftFee: row.gift_fee,
            promoSavings: row.promo_discount,
            promoDiscount: row.promo_discount,
            total: row.total,
            method: row.method,
            paymentProvider: row.payment_provider,
            paymentRef: row.payment_ref || null,
            paymentStatus: row.payment_status,
            status: row.status,
            date: row.created_at,
            updatedAt: row.updated_at
          }));
        }
      }
      return withLock(async () => {
        await ensureLoaded();
        if (sweepExpiredLocked()) {
          await persistState();
        }
        return state.orders;
      });
    },

    async getSigningSecret() {
      return withLock(async () => {
        await ensureLoaded();
        return getSigningSecretLocked();
      });
    },

    async verifyAndConsumeReleaseToken(token, orderId) {
      const targetOrderId = String(orderId || '').trim();
      const rawToken = String(token || '').trim();
      if (!targetOrderId || !rawToken) {
        return { ok: false, status: 401, reason: 'missing_token' };
      }
      return withLock(async () => {
        await ensureLoaded();
        const claims = verifyToken(rawToken, getSigningSecretLocked(), getNow());
        if (!claims || claims.scope !== 'promo-release') {
          return { ok: false, status: 403, reason: 'invalid_token' };
        }
        if (String(claims.orderId || '').trim() !== targetOrderId) {
          return { ok: false, status: 403, reason: 'order_mismatch' };
        }
        const jti = String(claims.jti || '').trim();
        if (!jti || state.consumedReleaseTokens[jti]) {
          return { ok: false, status: 403, reason: 'token_already_used' };
        }
        const existingRes = state.reservations.find(r => r.orderId === targetOrderId || r.paymentRef === targetOrderId);
        const existingOrder = state.orders.find(o => o.id === targetOrderId || o.reference === targetOrderId || o.paymentRef === targetOrderId);
        if (existingRes?.status === 'confirmed' || existingOrder?.paymentStatus === 'complete') {
          return { ok: false, status: 409, reason: 'already_confirmed' };
        }
        state.consumedReleaseTokens[jti] = Number(claims.exp || getNow() + 3600_000);
        await persistState();
        return { ok: true, jti, orderId: targetOrderId };
      });
    },

    async getOrderReleaseContext(orderId) {
      const targetOrderId = String(orderId || '').trim();
      return withLock(async () => {
        await ensureLoaded();
        const reservation = state.reservations.find(r => r.orderId === targetOrderId || r.paymentRef === targetOrderId) || null;
        const order = state.orders.find(o => o.id === targetOrderId || o.reference === targetOrderId || o.paymentRef === targetOrderId) || null;
        return {
          found: Boolean(reservation || order),
          alreadyConfirmed: Boolean(reservation?.status === 'confirmed' || order?.paymentStatus === 'complete'),
          customerPhone: order?.phone || reservation?.customerPhone || ''
        };
      });
    },

    async updateOrderStatus(orderId, statusLabel) {
      const targetId = String(orderId || '').trim();
      const nextStatus = String(statusLabel || '').trim();
      if (!targetId || !nextStatus) return { ok: false, updated: false };
      const nowIso = new Date(getNow()).toISOString();
      const client = getSupabaseClient?.();
      if (await ensureSupabaseSchema(client)) {
        await client
          .from('orders')
          .update({ status: nextStatus, updated_at: nowIso })
          .eq('id', targetId)
          .catch(() => {});
      }
      return withLock(async () => {
        await ensureLoaded();
        const order = state.orders.find(o => o.id === targetId || o.reference === targetId);
        if (order) {
          order.status = nextStatus;
          order.updatedAt = nowIso;
          await persistState();
          return { ok: true, updated: true, orderId: order.id, status: nextStatus };
        }
        return { ok: true, updated: false, orderId: targetId, status: nextStatus };
      });
    },

    async markOrderLoyaltyAwarded(orderId, pointsAwarded = 0) {
      const targetId = String(orderId || '').trim();
      if (!targetId) return { ok: false };
      return withLock(async () => {
        await ensureLoaded();
        const order = state.orders.find(o => o.id === targetId || o.reference === targetId);
        if (!order) return { ok: false, notFound: true };
        order.loyaltyAwarded = true;
        order.loyaltyPointsAwarded = Math.max(0, Math.round(Number(pointsAwarded || 0)));
        order.updatedAt = new Date(getNow()).toISOString();
        await persistState();
        return { ok: true, orderId: order.id, pointsAwarded: order.loyaltyPointsAwarded };
      });
    }
  };
}
