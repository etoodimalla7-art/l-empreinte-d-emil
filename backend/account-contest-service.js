import crypto from 'node:crypto';

export const ACCOUNT_CONFIG_KEY = 'accountConfig';
export const CLIENT_PROFILES_KEY = 'clientProfiles';
export const CONCOURS_STATE_KEY = 'concoursState';
export const REFERRALS_DATA_KEY = 'referralsData';
export const CUSTOMER_REVOKED_TOKENS_KEY = '_revokedCustomerTokens';
export const ORDER_STATUS_META_KEY = 'orderStatusMeta';
export const CUSTOMER_SESSION_COOKIE = 'lemil_customer_session';

export const STATUS_CATALOG = {
  pending: { key: 'pending', fr: 'En attente', en: 'Pending', tone: 'neutral', step: 1 },
  paid: { key: 'paid', fr: 'Paiement confirmé', en: 'Payment confirmed', tone: 'gold', step: 2 },
  processing: { key: 'processing', fr: 'En préparation', en: 'Preparing', tone: 'gold', step: 3 },
  shipped: { key: 'shipped', fr: 'Expédiée / En livraison', en: 'Shipped / In delivery', tone: 'info', step: 4 },
  delivered: { key: 'delivered', fr: 'Livrée', en: 'Delivered', tone: 'success', step: 5 },
  cancelled: { key: 'cancelled', fr: 'Annulée', en: 'Cancelled', tone: 'danger', step: 0 }
};

export function cleanStr(value, maxLen = 400, fallback = '') {
  if (value === undefined || value === null) return fallback;
  const cleaned = String(value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

export function normalizePhoneDigits(phone) {
  return String(phone || '').replace(/\D/g, '');
}

export function canonicalPhoneKey(phone) {
  const digits = normalizePhoneDigits(phone);
  if (!digits) return '';
  if (digits.length >= 9 && digits.startsWith('237')) {
    return digits.slice(3);
  }
  return digits.length > 9 ? digits.slice(-9) : digits;
}

export function phoneMatches(phoneA, phoneB) {
  const a = normalizePhoneDigits(phoneA);
  const b = normalizePhoneDigits(phoneB);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 8 && b.length >= 8) {
    return a.slice(-8) === b.slice(-8);
  }
  return false;
}

export function isValidEmail(email) {
  const v = String(email || '').trim();
  if (!v) return true;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v) && v.length <= 160;
}

export function isSafeHttpUrl(url, { allowDataImage = false } = {}) {
  const raw = String(url || '').trim();
  if (!raw) return false;
  if (raw.startsWith('/')) {
    return !raw.startsWith('//') && !raw.includes('..');
  }
  if (allowDataImage && /^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/i.test(raw)) {
    return raw.length <= 3_000_000;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol === 'http:' && /^(127\.0\.0\.1|localhost)$/i.test(parsed.hostname)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function sanitizeImageUrl(url, fallback = '') {
  const raw = String(url || '').trim();
  if (!raw) return fallback;
  return isSafeHttpUrl(raw, { allowDataImage: true }) ? raw : fallback;
}

export function csvCell(value) {
  let str = String(value ?? '').replace(/\r?\n/g, ' ');
  if (/^[=+\-@\t]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

function signToken(payload, secret) {
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'CUST' })).toString('base64url');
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
    if (!decoded || decoded.scope !== 'customer' || typeof decoded.exp !== 'number' || decoded.exp < nowMs) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

export function parseCookies(cookieHeader) {
  const result = {};
  const raw = String(cookieHeader || '');
  if (!raw) return result;
  raw.split(';').forEach(pair => {
    const idx = pair.indexOf('=');
    if (idx <= 0) return;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (!key) return;
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  });
  return result;
}

export function defaultAccountConfig() {
  return {
    bannerImageUrl: '',
    eyebrowFR: 'Espace Privé',
    eyebrowEN: 'Private Suite',
    bannerTitleFR: 'Votre Maison, Sur Mesure',
    bannerTitleEN: 'Your Bespoke Maison Suite',
    bannerSubtitleFR: 'Retrouvez vos commandes, vos pièces favorites et vos privilèges personnels.',
    bannerSubtitleEN: 'Access your orders, curated wishlist, and Maison privileges.',
    noticeActive: true,
    noticeFR: 'Livraison soignée à Douala en moins de 24h et suivi transparent de vos commandes.',
    noticeEN: 'Curated delivery across Douala within 24 hours with transparent order tracking.',
    supportWhatsApp: '237690000000',
    showDashboard: true,
    showOrders: true,
    showFavorites: true,
    showReferrals: true,
    showReviews: true,
    welcomeBonusInfoFR: 'Chaque parrainage validé crédite votre solde de points fidélité convertibles en privilèges.',
    welcomeBonusInfoEN: 'Each validated referral credits loyalty points redeemable on your upcoming orders.',
    version: 1,
    updatedAt: new Date().toISOString()
  };
}

export function defaultConcoursState(nowMs = Date.now()) {
  const startIso = new Date(nowMs - 24 * 3600_000).toISOString().slice(0, 16);
  const endIso = new Date(nowMs + 30 * 24 * 3600_000).toISOString().slice(0, 16);
  const resultsIso = new Date(nowMs + 32 * 24 * 3600_000).toISOString().slice(0, 16);
  const nowIso = new Date(nowMs).toISOString();
  return {
    version: 1,
    updatedAt: nowIso,
    config: {
      active: true,
      published: true,
      resultsPublished: false,
      heroImageUrl: '',
      eyebrowFR: 'Édition Privée · L’Empreinte D’Emil',
      eyebrowEN: 'Private Edition · L’Empreinte D’Emil',
      titleFR: 'Le Grand Tirage d’Exception',
      titleEN: 'The Grand Maison Draw',
      descriptionFR: 'Tentez de remporter des créations de haute parfumerie, maroquinerie et pièces de prestige sélectionnées par la Maison.',
      descriptionEN: 'Enter for a chance to win curated haute parfumerie, leather goods, and signature Maison pieces.',
      rulesSummaryFR: 'Inscription gratuite et sans obligation d’achat, réservée aux personnes âgées de 18 ans et plus. Une seule participation par numéro et par adresse e-mail.',
      rulesSummaryEN: 'Complimentary entry with no purchase necessary, open to guests aged 18+. Strictly one entry per phone number and email address.',
      eligibilityFR: 'Ouvert aux résidents du Cameroun majeurs (18+) disposant d’un numéro WhatsApp actif.',
      eligibilityEN: 'Open to Cameroon residents aged 18+ with an active WhatsApp number.',
      selectionMethodFR: 'Tirage au sort officiel parmi les participations validées après clôture.',
      selectionMethodEN: 'Official random draw among all validated entries after closing.',
      resultsAnnouncementFR: 'Les lauréats sont publiés sur cette page et contactés directement par WhatsApp.',
      resultsAnnouncementEN: 'Winners are announced on this page and contacted directly via WhatsApp.',
      startDate: startIso,
      endDate: endIso,
      resultsDate: resultsIso,
      maxEntriesPerPerson: 1,
      allowDuplicateEntries: false,
      requireQuiz: true,
      requireShare: false,
      shareLink: '',
      shareMessageFR: 'Découvrez le Jeu Concours Privé de L’Empreinte D’Emil à Douala.',
      shareMessageEN: 'Discover L’Empreinte D’Emil Private Maison Draw in Douala.',
      passScore: 1,
      successMsgFR: 'Votre participation est officiellement enregistrée. Nous vous contacterons par WhatsApp si vous êtes sélectionné(e).',
      successMsgEN: 'Your entry is officially registered. We will contact you on WhatsApp if your name is drawn.',
      failMsgFR: 'Participation bien enregistrée. Merci pour votre intérêt envers L’Empreinte D’Emil.',
      failMsgEN: 'Your entry is recorded. Thank you for engaging with L’Empreinte D’Emil.',
      closedMsgFR: 'Les participations pour cette édition sont actuellement closes.',
      closedMsgEN: 'Entries for this edition are currently closed.',
      version: 1,
      updatedAt: nowIso
    },
    lots: [
      {
        id: 'lot-1',
        order: 0,
        rank: 'first',
        nameFR: 'Coffret Signature Oud & Ambre',
        nameEN: 'Oud & Amber Signature Coffret',
        descFR: 'Extrait de parfum 100ml accompagné de sa pochette en cuir pleine fleur.',
        descEN: '100ml Extrait de Parfum paired with a full-grain leather travel pouch.',
        valueText: '85 000 FCFA',
        conditionFR: 'Remise en main propre à Douala ou expédition offerte au Cameroun.',
        conditionEN: 'Hand delivery in Douala or complimentary shipping across Cameroon.',
        img: '',
        visible: true
      },
      {
        id: 'lot-2',
        order: 1,
        rank: 'second',
        nameFR: 'Bon Privilège Maison',
        nameEN: 'Maison Privilege Voucher',
        descFR: 'Crédit d’achat valable sur l’ensemble des collections L’Empreinte D’Emil.',
        descEN: 'Store credit valid across all L’Empreinte D’Emil collections.',
        valueText: '35 000 FCFA',
        conditionFR: 'Valable 6 mois sur toute la boutique.',
        conditionEN: 'Valid for 6 months across the entire boutique.',
        img: '',
        visible: true
      }
    ],
    quiz: [
      {
        id: 'q-1',
        questionFR: 'Dans quelle ville se situe le showroom principal de L’Empreinte D’Emil ?',
        questionEN: 'In which city is the flagship showroom of L’Empreinte D’Emil located?',
        answersFR: ['Douala', 'Kribi', 'Bafoussam'],
        answersEN: ['Douala', 'Kribi', 'Bafoussam'],
        correct: 0
      }
    ],
    participants: [],
    winners: [],
    auditLogs: [],
    hydratedFromFirebase: false
  };
}

export function defaultReferralsData() {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    config: { ptsParrain: 500, ptsFilleul: 200, valPts: 2000 },
    balances: {},
    history: []
  };
}

export function normalizeLot(raw, idx = 0) {
  const nameFR = cleanStr(raw?.nameFR ?? raw?.name, 160, `Lot ${idx + 1}`);
  const nameEN = cleanStr(raw?.nameEN ?? raw?.nameFR ?? raw?.name, 160, nameFR);
  const descFR = cleanStr(raw?.descFR ?? raw?.desc, 500, '');
  const descEN = cleanStr(raw?.descEN ?? raw?.descFR ?? raw?.desc, 500, descFR);
  const validRanks = new Set(['first', 'second', 'third', 'consolation']);
  const rank = validRanks.has(raw?.rank) ? raw.rank : (idx === 0 ? 'first' : idx === 1 ? 'second' : idx === 2 ? 'third' : 'consolation');
  return {
    id: cleanStr(raw?.id, 64, `lot-${idx + 1}-${crypto.randomBytes(2).toString('hex')}`),
    order: Number.isFinite(Number(raw?.order)) ? Math.round(Number(raw.order)) : idx,
    rank,
    nameFR,
    nameEN,
    descFR,
    descEN,
    valueText: cleanStr(raw?.valueText ?? raw?.value, 80, ''),
    conditionFR: cleanStr(raw?.conditionFR ?? raw?.condition, 240, ''),
    conditionEN: cleanStr(raw?.conditionEN ?? raw?.conditionFR ?? raw?.condition, 240, ''),
    img: sanitizeImageUrl(raw?.img ?? raw?.imageUrl, ''),
    visible: raw?.visible !== false
  };
}

export function normalizeQuizQuestion(raw, idx = 0) {
  const answersFR = Array.isArray(raw?.answersFR)
    ? raw.answersFR.map(a => cleanStr(a, 180)).filter(Boolean)
    : (Array.isArray(raw?.answers) ? raw.answers.map(a => cleanStr(a, 180)).filter(Boolean) : []);
  const answersEN = Array.isArray(raw?.answersEN) && raw.answersEN.length === answersFR.length
    ? raw.answersEN.map((a, i) => cleanStr(a, 180, answersFR[i]))
    : [...answersFR];
  const correctRaw = Number(raw?.correct ?? 0);
  const correct = Number.isInteger(correctRaw) && correctRaw >= 0 && correctRaw < answersFR.length ? correctRaw : 0;
  return {
    id: cleanStr(raw?.id, 64, `q-${idx + 1}-${crypto.randomBytes(2).toString('hex')}`),
    questionFR: cleanStr(raw?.questionFR ?? raw?.question, 280, `Question ${idx + 1}`),
    questionEN: cleanStr(raw?.questionEN ?? raw?.questionFR ?? raw?.question, 280, `Question ${idx + 1}`),
    answersFR,
    answersEN,
    correct
  };
}

export function resolveOrderStatus(rawStatus, paymentStatus, overrideStatusKey) {
  const ov = String(overrideStatusKey || '').trim().toLowerCase();
  if (ov && STATUS_CATALOG[ov]) return STATUS_CATALOG[ov];
  if (ov === 'delivery' || ov === 'en livraison') return STATUS_CATALOG.shipped;

  const raw = String(rawStatus || '').trim().toLowerCase();
  const pay = String(paymentStatus || '').trim().toLowerCase();

  if (raw.includes('annul') || raw.includes('cancel') || raw === 'failed' || pay === 'cancelled' || pay === 'failed' || pay === 'released' || pay === 'expired') {
    return STATUS_CATALOG.cancelled;
  }
  if (raw.includes('livr') && !raw.includes('en livraison')) {
    return STATUS_CATALOG.delivered;
  }
  if (raw === 'delivered') return STATUS_CATALOG.delivered;
  if (raw === 'shipped' || raw === 'delivery' || raw.includes('expédi') || raw.includes('expedi') || raw.includes('en livraison')) {
    return STATUS_CATALOG.shipped;
  }
  if (raw === 'processing' || raw.includes('préparation') || raw.includes('preparation') || raw.includes('traitement')) {
    return STATUS_CATALOG.processing;
  }
  if (pay === 'complete' || raw === 'paid' || raw.includes('confirm')) {
    return STATUS_CATALOG.paid;
  }
  return STATUS_CATALOG.pending;
}

export function maskWinnerDisplayName(fullName) {
  const clean = cleanStr(fullName, 80, 'Client Maison');
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return parts[0] || 'Client Maison';
  const first = parts[0];
  const lastInitial = parts[parts.length - 1][0] ? `${parts[parts.length - 1][0].toUpperCase()}.` : '';
  return `${first} ${lastInitial}`.trim();
}

export function maskPhoneDisplay(phone) {
  const digits = normalizePhoneDigits(phone);
  if (!digits) return '***';
  if (digits.length <= 4) return `***${digits}`;
  return `${digits.slice(0, Math.min(3, digits.length - 4))}***${digits.slice(-2)}`;
}

export function createAccountContestService({
  readStoreValue,
  writeStoreValue,
  promoEngine,
  getFirebaseAdminDbSafe = () => null,
  queueSyncMirror = null,
  otpProvider = null,
  getNow = () => Date.now()
}) {
  let stateMutex = Promise.resolve();
  function withStateLock(fn) {
    const next = stateMutex.then(() => fn());
    stateMutex = next.catch(() => {});
    return next;
  }

  const otpChallenges = new Map();
  const otpPhoneCooldowns = new Map();
  let revokedTokensCache = null;

  function resolveEffectiveOtpProvider() {
    if (typeof otpProvider === 'function') {
      return { name: 'custom', sendOtp: otpProvider };
    }
    if (otpProvider && typeof otpProvider === 'object' && typeof otpProvider.sendOtp === 'function') {
      return { name: cleanStr(otpProvider.name, 40, 'custom'), sendOtp: otpProvider.sendOtp };
    }
    const mode = String(process.env.OTP_PROVIDER || '').trim().toLowerCase();
    if (!mode || mode === 'none' || mode === 'disabled') {
      return null;
    }
    if (mode === 'twilio') {
      const sid = String(process.env.TWILIO_ACCOUNT_SID || '').trim();
      const token = String(process.env.TWILIO_AUTH_TOKEN || '').trim();
      const from = String(process.env.TWILIO_FROM_NUMBER || '').trim();
      const messagingServiceSid = String(process.env.TWILIO_MESSAGING_SERVICE_SID || '').trim();
      if (!sid || !token || (!from && !messagingServiceSid)) return null;
      return {
        name: 'twilio',
        async sendOtp({ phone, code, lang }) {
          const body = new URLSearchParams({
            To: phone.startsWith('+') ? phone : `+${normalizePhoneDigits(phone)}`,
            Body: lang === 'en'
              ? `L'Empreinte D'Emil verification code: ${code}. Valid for 5 minutes.`
              : `Code de verification L'Empreinte D'Emil : ${code}. Valable 5 minutes.`,
            ...(messagingServiceSid ? { MessagingServiceSid: messagingServiceSid } : { From: from })
          });
          const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
            method: 'POST',
            headers: {
              Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
              'Content-Type': 'application/x-www-form-urlencoded'
            },
            body
          });
          if (!res.ok) {
            const errTxt = await res.text().catch(() => '');
            throw new Error(`Twilio HTTP ${res.status}: ${errTxt.slice(0, 120)}`);
          }
        }
      };
    }
    if (mode === 'whatsapp_cloud' || mode === 'whatsapp') {
      const accessToken = String(process.env.WHATSAPP_CLOUD_ACCESS_TOKEN || '').trim();
      const phoneNumberId = String(process.env.WHATSAPP_CLOUD_PHONE_NUMBER_ID || '').trim();
      const templateName = String(process.env.WHATSAPP_OTP_TEMPLATE_NAME || '').trim();
      if (!accessToken || !phoneNumberId) return null;
      return {
        name: 'whatsapp_cloud',
        async sendOtp({ phone, code, lang }) {
          const to = normalizePhoneDigits(phone);
          const payload = templateName
            ? {
                messaging_product: 'whatsapp',
                to,
                type: 'template',
                template: {
                  name: templateName,
                  language: { code: lang === 'en' ? 'en_US' : 'fr' },
                  components: [{ type: 'body', parameters: [{ type: 'text', text: code }] }]
                }
              }
            : {
                messaging_product: 'whatsapp',
                to,
                type: 'text',
                text: {
                  body: lang === 'en'
                    ? `L'Empreinte D'Emil verification code: ${code}. Valid for 5 minutes.`
                    : `Votre code L'Empreinte D'Emil : ${code}. Valable 5 minutes.`
                }
              };
          const res = await fetch(`https://graph.facebook.com/v20.0/${encodeURIComponent(phoneNumberId)}/messages`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify(payload)
          });
          if (!res.ok) {
            const errTxt = await res.text().catch(() => '');
            throw new Error(`WhatsApp Cloud HTTP ${res.status}: ${errTxt.slice(0, 120)}`);
          }
        }
      };
    }
    if (mode === 'webhook') {
      const webhookUrl = String(process.env.OTP_WEBHOOK_URL || '').trim();
      if (!webhookUrl) return null;
      const webhookSecret = String(process.env.OTP_WEBHOOK_SECRET || '').trim();
      return {
        name: 'webhook',
        async sendOtp({ phone, code, name, lang, challengeId, expiresInSeconds }) {
          const headers = { 'Content-Type': 'application/json' };
          if (webhookSecret) headers['X-OTP-Webhook-Secret'] = webhookSecret;
          const res = await fetch(webhookUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify({ phone, code, name, lang, challengeId, expiresInSeconds })
          });
          if (!res.ok) {
            throw new Error(`OTP webhook HTTP ${res.status}`);
          }
        }
      };
    }
    return null;
  }

  async function ensureRevokedTokensLoaded() {
    if (revokedTokensCache) return revokedTokensCache;
    const raw = await readStoreValue(CUSTOMER_REVOKED_TOKENS_KEY).catch(() => null);
    revokedTokensCache = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
    return revokedTokensCache;
  }

  async function isTokenRevoked(jti) {
    if (!jti) return true;
    const map = await ensureRevokedTokensLoaded();
    const expMs = map[String(jti)];
    if (!expMs) return false;
    return Number(expMs) >= getNow() - 60_000;
  }

  function assertOptimisticVersion(payload, currentVersion, currentUpdatedAt, currentSnapshot, label = 'données') {
    const rawExpectedVer = payload?.expectedVersion;
    const rawExpectedTs = payload?.expectedUpdatedAt;
    const parsedVer = rawExpectedVer !== undefined && rawExpectedVer !== null && rawExpectedVer !== ''
      ? Number(rawExpectedVer)
      : NaN;
    if (Number.isFinite(parsedVer) && parsedVer > 0 && parsedVer !== Number(currentVersion || 1)) {
      const err = new Error(`Conflit de modification : les ${label} ont été modifiées entre-temps par un autre administrateur.`);
      err.status = 409;
      err.conflict = true;
      err.currentVersion = Number(currentVersion || 1);
      err.currentUpdatedAt = currentUpdatedAt || null;
      err.currentState = currentSnapshot || null;
      throw err;
    }
    if (rawExpectedTs && currentUpdatedAt && String(rawExpectedTs).trim() !== String(currentUpdatedAt).trim()) {
      const err = new Error(`Conflit temporel : les ${label} ont été mises à jour ailleurs depuis votre dernier chargement.`);
      err.status = 409;
      err.conflict = true;
      err.currentVersion = Number(currentVersion || 1);
      err.currentUpdatedAt = currentUpdatedAt || null;
      err.currentState = currentSnapshot || null;
      throw err;
    }
  }

  function mirrorFirebaseBestEffort(fbPath, val, meta = {}) {
    const fbDb = getFirebaseAdminDbSafe?.();
    if (!fbDb) return Promise.resolve(false);
    const op = meta.operationType === 'delete'
      ? fbDb.ref(fbPath).remove()
      : fbDb.ref(fbPath).set(val);
    return Promise.resolve(op)
      .then(() => true)
      .catch((err) => {
        if (typeof queueSyncMirror === 'function') {
          queueSyncMirror({
            collectionName: meta.collectionName || 'account_concours',
            recordId: meta.recordId || fbPath,
            operationType: meta.operationType || 'set',
            fbPath,
            payload: val,
            error: err?.message || String(err)
          }).catch(() => {});
        }
        return false;
      });
  }

  async function getCustomerSecret() {
    const dedicated = String(process.env.CUSTOMER_TOKEN_SECRET || '').trim();
    if (dedicated) return dedicated;
    if (typeof promoEngine?.getSigningSecret === 'function') {
      const baseSecret = await promoEngine.getSigningSecret();
      return crypto.createHmac('sha256', baseSecret).update('lemil-customer-session-v1').digest('hex');
    }
    return String(process.env.ADMIN_TOKEN_SECRET || 'lemil-local-dev-customer-secret');
  }

  async function loadAccountConfig() {
    const raw = await readStoreValue(ACCOUNT_CONFIG_KEY).catch(() => null);
    const defaults = defaultAccountConfig();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults;
    return {
      ...defaults,
      ...raw,
      version: Math.max(1, Number(raw.version || 1))
    };
  }

  async function loadProfilesMap() {
    const raw = await readStoreValue(CLIENT_PROFILES_KEY).catch(() => null);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return { ...raw };
  }

  function findProfileEntryByPhone(profilesMap, phone) {
    const canonical = canonicalPhoneKey(phone);
    if (canonical && profilesMap[canonical]) {
      return { key: canonical, profile: profilesMap[canonical] };
    }
    for (const [k, prof] of Object.entries(profilesMap)) {
      if (prof && phoneMatches(prof.phone || k, phone)) {
        return { key: k, profile: prof };
      }
    }
    return { key: canonical || normalizePhoneDigits(phone), profile: null };
  }

  async function loadReferralsState() {
    const raw = await readStoreValue(REFERRALS_DATA_KEY).catch(() => null);
    const defaults = defaultReferralsData();
    const state = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? {
          version: Math.max(1, Number(raw.version || 1)),
          updatedAt: cleanStr(raw.updatedAt, 48, defaults.updatedAt),
          config: { ...defaults.config, ...(raw.config || {}) },
          balances: raw.balances && typeof raw.balances === 'object' ? { ...raw.balances } : {},
          history: Array.isArray(raw.history) ? [...raw.history] : []
        }
      : defaults;

    // Best-effort hydration from Firebase RTDB Admin if store is fresh
    const fbDb = getFirebaseAdminDbSafe?.();
    if (fbDb && (!raw || !raw._hydrated)) {
      try {
        const [cfgSnap, refSnap, histSnap] = await Promise.all([
          fbDb.ref('referralsConfig').once('value'),
          fbDb.ref('referrals').once('value'),
          fbDb.ref('referrals_history').once('value')
        ]);
        const cfgVal = cfgSnap?.val();
        if (cfgVal && typeof cfgVal === 'object') {
          state.config = { ...state.config, ...cfgVal };
        }
        const refVal = refSnap?.val();
        if (refVal && typeof refVal === 'object') {
          for (const [k, v] of Object.entries(refVal)) {
            if (v && typeof v === 'object' && Number.isFinite(Number(v.points))) {
              state.balances[k] = Number(v.points);
            }
          }
        }
        const histVal = histSnap?.val();
        if (histVal && typeof histVal === 'object') {
          const collected = [];
          for (const entryGroup of Object.values(histVal)) {
            if (entryGroup && typeof entryGroup === 'object') {
              Object.values(entryGroup).forEach(h => {
                if (h && typeof h === 'object') collected.push(h);
              });
            }
          }
          if (collected.length) {
            state.history = collected.slice(0, 300);
          }
        }
        await writeStoreValue(REFERRALS_DATA_KEY, { ...state, _hydrated: true }, 'set').catch(() => {});
      } catch {
        // Non-blocking fallback
      }
    }

    return state;
  }

  async function loadAllNormalizedOrders() {
    const [promoOrders, storedOrdersRaw, orderStatusesRaw, orderStatusMetaRaw, productsRaw] = await Promise.all([
      promoEngine?.listOrders ? promoEngine.listOrders().catch(() => []) : [],
      readStoreValue('orders').catch(() => []),
      readStoreValue('orderStatuses').catch(() => ({})),
      readStoreValue(ORDER_STATUS_META_KEY).catch(() => ({})),
      readStoreValue('products').catch(() => [])
    ]);

    const orderStatuses = orderStatusesRaw && typeof orderStatusesRaw === 'object' && !Array.isArray(orderStatusesRaw)
      ? orderStatusesRaw
      : {};
    const orderStatusMeta = orderStatusMetaRaw && typeof orderStatusMetaRaw === 'object' && !Array.isArray(orderStatusMetaRaw)
      ? orderStatusMetaRaw
      : {};
    const productsList = Array.isArray(productsRaw)
      ? productsRaw
      : (productsRaw && typeof productsRaw === 'object' ? Object.values(productsRaw) : []);
    const productMap = new Map();
    productsList.forEach(p => {
      if (p && p.id) productMap.set(String(p.id), p);
    });

    const mergedById = new Map();
    const ingestOrder = (o, authoritative = false) => {
      if (!o || typeof o !== 'object') return;
      const id = cleanStr(o.id || o.reference, 80);
      if (!id) return;
      const prev = mergedById.get(id);
      const combined = authoritative ? { ...(prev || {}), ...o } : { ...o, ...(prev || {}) };
      mergedById.set(id, { ...combined, id });
    };

    const storedArr = Array.isArray(storedOrdersRaw)
      ? storedOrdersRaw
      : (storedOrdersRaw && typeof storedOrdersRaw === 'object' ? Object.values(storedOrdersRaw) : []);
    storedArr.forEach(o => ingestOrder(o, false));
    (Array.isArray(promoOrders) ? promoOrders : []).forEach(o => ingestOrder(o, true));

    return Array.from(mergedById.values())
      .map(o => {
        const items = (Array.isArray(o.items) ? o.items : []).map(it => {
          const prod = productMap.get(String(it?.id || ''));
          const unitPrice = Number(it?.price ?? prod?.price ?? 0) || 0;
          const qty = Math.max(1, Number(it?.qty || 1));
          const img = Array.isArray(prod?.imgs) && prod.imgs[0]
            ? sanitizeImageUrl(prod.imgs[0], '')
            : sanitizeImageUrl(prod?.image || it?.img || '', '');
          return {
            id: cleanStr(it?.id, 64, ''),
            nameFR: cleanStr(prod?.nameFR || it?.nameFR || it?.name, 160, 'Pièce L’Empreinte D’Emil'),
            nameEN: cleanStr(prod?.nameEN || prod?.nameFR || it?.nameEN || it?.name, 160, 'L’Empreinte D’Emil Piece'),
            qty,
            unitPrice,
            lineTotal: unitPrice * qty,
            size: cleanStr(it?.size || '', 60, '') || null,
            color: cleanStr(it?.color || '', 60, '') || null,
            volume: cleanStr(it?.volume || '', 60, '') || null,
            pointure: cleanStr(it?.pointure || '', 60, '') || null,
            engravingText: cleanStr(it?.engravingText || '', 120, '') || null,
            engravingPrice: Number(it?.engravingPrice || 0) || 0,
            img
          };
        });
        const computedSubtotal = items.reduce((s, i) => s + i.lineTotal, 0);
        const rawSubtotal = Number(o.subtotal);
        const subtotal = (Number.isFinite(rawSubtotal) && rawSubtotal > 0) ? rawSubtotal : computedSubtotal;
        const deliveryFee = Number(o.deliveryFee ?? o.delivery ?? 0) || 0;
        const normalDeliveryFee = Number(o.normalDeliveryFee ?? deliveryFee) || 0;
        const promoDiscount = Number(o.promoDiscount ?? o.promoSavings ?? 0) || 0;
        const essentialsSavings = Number(o.essentialsSavings ?? 0) || 0;
        const engravingsTotal = Number(o.engravingsTotal ?? 0) || 0;
        const giftFee = Number(o.giftFee ?? o.giftPrice ?? 0) || 0;
        const rawTotal = Number(o.total);
        const computedTotal = Math.max(0, subtotal - promoDiscount + giftFee + deliveryFee);
        const total = (Number.isFinite(rawTotal) && rawTotal > 0) ? rawTotal : computedTotal;
        const deliverySavings = (Boolean(o.promoFreeDelivery) || (deliveryFee === 0 && normalDeliveryFee > 0)) ? normalDeliveryFee : 0;
        const totalSavings = Number(o.totalSavings ?? (essentialsSavings + promoDiscount + deliverySavings)) || 0;
        const statusInfo = resolveOrderStatus(o.status, o.paymentStatus, orderStatuses[o.id]);
        const dateIso = cleanStr(o.date || o.createdAt || o.updatedAt, 48, new Date().toISOString());

        return {
          id: o.id,
          reference: cleanStr(o.reference, 80, o.id),
          name: cleanStr(o.name || o.customerName, 120, 'Client'),
          phone: cleanStr(o.phone || o.customerPhone, 40, ''),
          city: cleanStr(o.city, 80, 'Douala'),
          quartier: cleanStr(o.quartier, 80, ''),
          address: cleanStr(o.address, 240, ''),
          notes: cleanStr(o.notes, 300, ''),
          items,
          subtotal,
          deliveryFee,
          normalDeliveryFee,
          deliverySavings,
          essentialsSavings,
          engravingsTotal,
          engravingsBreakdown: Array.isArray(o.engravingsBreakdown) ? o.engravingsBreakdown : [],
          engravings: o.engravings || null,
          promoFreeDelivery: Boolean(o.promoFreeDelivery) || (deliveryFee === 0 && normalDeliveryFee > 0),
          promoCode: cleanStr(o.promoCode || '', 40, '') || null,
          promoPercent: Number(o.promoPercent || 0) || 0,
          promoDiscount,
          totalSavings,
          giftSelected: Boolean(o.giftSelected || giftFee > 0 || o.giftMessage),
          giftFee,
          giftMessage: cleanStr(o.giftMessage || '', 300, '') || null,
          loyaltyAwarded: Boolean(o.loyaltyAwarded),
          loyaltyPointsAwarded: Number(o.loyaltyPointsAwarded || 0) || 0,
          total,
          paymentMethod: cleanStr(o.method || o.paymentProvider || 'whatsapp', 60, 'whatsapp'),
          paymentProvider: cleanStr(o.paymentProvider || o.method || 'whatsapp', 60, 'whatsapp'),
          paymentStatus: cleanStr(o.paymentStatus || (statusInfo.key === 'paid' ? 'complete' : 'pending'), 40, 'pending'),
          paymentRef: cleanStr(o.paymentRef, 80, ''),
          statusKey: statusInfo.key,
          statusLabelFR: statusInfo.fr,
          statusLabelEN: statusInfo.en,
          statusTone: statusInfo.tone,
          statusStep: statusInfo.step,
          statusVersion: Number(orderStatusMeta[o.id]?.version || 1),
          statusUpdatedAt: orderStatusMeta[o.id]?.updatedAt || null,
          date: dateIso,
          updatedAt: cleanStr(o.updatedAt || dateIso, 48, dateIso)
        };
      })
      .sort((a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime());
  }

  async function loadConcoursStateLocked() {
    const raw = await readStoreValue(CONCOURS_STATE_KEY).catch(() => null);
    const defaults = defaultConcoursState(getNow());

    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const version = Math.max(1, Number(raw.version || raw.config?.version || 1));
      const updatedAt = cleanStr(raw.updatedAt || raw.config?.updatedAt, 48, defaults.updatedAt);
      return {
        version,
        updatedAt,
        config: { ...defaults.config, ...(raw.config || {}), version, updatedAt },
        lots: Array.isArray(raw.lots) ? raw.lots.map((l, i) => normalizeLot(l, i)) : defaults.lots,
        quiz: Array.isArray(raw.quiz) ? raw.quiz.map((q, i) => normalizeQuizQuestion(q, i)) : defaults.quiz,
        participants: Array.isArray(raw.participants) ? raw.participants : [],
        winners: Array.isArray(raw.winners) ? raw.winners : [],
        auditLogs: Array.isArray(raw.auditLogs) ? raw.auditLogs : [],
        hydratedFromFirebase: Boolean(raw.hydratedFromFirebase)
      };
    }

    // Attempt initial non-destructive hydration from Firebase if configured
    const fbDb = getFirebaseAdminDbSafe?.();
    if (fbDb) {
      try {
        const snap = await fbDb.ref('concours').once('value');
        const fbVal = snap?.val();
        if (fbVal && typeof fbVal === 'object') {
          const lotsRaw = fbVal.lots ? (Array.isArray(fbVal.lots) ? fbVal.lots : Object.values(fbVal.lots)) : null;
          const quizRaw = fbVal.quiz ? (Array.isArray(fbVal.quiz) ? fbVal.quiz : Object.values(fbVal.quiz)) : null;
          const partsRaw = fbVal.participants ? Object.values(fbVal.participants).filter(Boolean) : [];
          const shareVal = fbVal.shareConfig || {};
          const setVal = fbVal.settings || {};
          const cfgVal = fbVal.config || {};
          const winnersRaw = fbVal.winners ? (Array.isArray(fbVal.winners) ? fbVal.winners : Object.values(fbVal.winners)) : [];
          const fbVer = Math.max(1, Number(cfgVal.version || 1));
          const fbTs = cleanStr(cfgVal.updatedAt, 48, defaults.updatedAt);
          const merged = {
            ...defaults,
            version: fbVer,
            updatedAt: fbTs,
            config: {
              ...defaults.config,
              ...cfgVal,
              shareLink: cleanStr(cfgVal.shareLink ?? shareVal.link, 300, defaults.config.shareLink),
              shareMessageFR: cleanStr(cfgVal.shareMessageFR ?? shareVal.message, 320, defaults.config.shareMessageFR),
              passScore: Number.isFinite(Number(cfgVal.passScore ?? setVal.passScore)) ? Math.max(0, Number(cfgVal.passScore ?? setVal.passScore)) : defaults.config.passScore,
              successMsgFR: cleanStr(cfgVal.successMsgFR ?? setVal.successMsg, 320, defaults.config.successMsgFR),
              failMsgFR: cleanStr(cfgVal.failMsgFR ?? setVal.failMsg, 320, defaults.config.failMsgFR),
              version: fbVer,
              updatedAt: fbTs
            },
            lots: lotsRaw && lotsRaw.length ? lotsRaw.map((l, i) => normalizeLot(l, i)) : defaults.lots,
            quiz: quizRaw && quizRaw.length ? quizRaw.map((q, i) => normalizeQuizQuestion(q, i)) : defaults.quiz,
            winners: Array.isArray(winnersRaw) ? winnersRaw.filter(Boolean) : [],
            participants: partsRaw.map(p => ({
              id: cleanStr(p.id, 64, `P-${crypto.randomBytes(4).toString('hex')}`),
              name: cleanStr(p.name, 120, 'Participant'),
              phone: cleanStr(p.phone, 40, ''),
              phoneNormalized: canonicalPhoneKey(p.phone),
              email: cleanStr(p.email, 160, ''),
              emailNormalized: cleanStr(p.email, 160, '').toLowerCase(),
              city: cleanStr(p.city, 80, ''),
              consentAccepted: true,
              quizAnswers: Array.isArray(p.quizAnswers) ? p.quizAnswers : [],
              score: Number(p.score || 0),
              totalQuestions: Number(p.totalQuestions || 0),
              qualified: Boolean(p.score >= (Number(setVal.passScore) || 0)),
              shared: Boolean(p.shares),
              status: cleanStr(p.status, 30, 'validated'),
              createdAt: cleanStr(p.date || p.createdAt, 48, new Date().toISOString())
            })),
            hydratedFromFirebase: true
          };
          await writeStoreValue(CONCOURS_STATE_KEY, merged, 'set');
          return merged;
        }
      } catch {
        // Use clean defaults if Firebase RTDB is unreachable
      }
    }

    await writeStoreValue(CONCOURS_STATE_KEY, defaults, 'set');
    return defaults;
  }

  async function saveConcoursStateLocked(nextState) {
    const nowIso = new Date(getNow()).toISOString();
    const nextVersion = Math.max(1, Number(nextState.version || 1) + (nextState._bumpVersion === false ? 0 : 1));
    const prepared = {
      ...nextState,
      version: nextVersion,
      updatedAt: nowIso,
      config: {
        ...(nextState.config || {}),
        version: nextVersion,
        updatedAt: nowIso
      }
    };
    delete prepared._bumpVersion;

    await writeStoreValue(CONCOURS_STATE_KEY, prepared, 'set');
    const fbDb = getFirebaseAdminDbSafe?.();
    if (fbDb) {
      Promise.all([
        mirrorFirebaseBestEffort('concours/config', prepared.config, { collectionName: 'concours', recordId: 'config' }),
        mirrorFirebaseBestEffort('concours/lots', prepared.lots, { collectionName: 'concours', recordId: 'lots' }),
        mirrorFirebaseBestEffort('concours/quiz', prepared.quiz, { collectionName: 'concours', recordId: 'quiz' }),
        mirrorFirebaseBestEffort('concours/winners', prepared.winners, { collectionName: 'concours', recordId: 'winners' }),
        mirrorFirebaseBestEffort('concours/shareConfig', {
          link: prepared.config.shareLink || '',
          message: prepared.config.shareMessageFR || ''
        }, { collectionName: 'concours', recordId: 'shareConfig' }),
        mirrorFirebaseBestEffort('concours/settings', {
          passScore: Number(prepared.config.passScore || 0),
          successMsg: prepared.config.successMsgFR || '',
          failMsg: prepared.config.failMsgFR || ''
        }, { collectionName: 'concours', recordId: 'settings' })
      ]).catch(() => {});
    }
    return prepared;
  }

  function appendConcoursAudit(state, action, actor, details = {}) {
    state.auditLogs = [
      {
        id: `AUD-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
        action,
        actor,
        details,
        createdAt: new Date(getNow()).toISOString()
      },
      ...(Array.isArray(state.auditLogs) ? state.auditLogs : [])
    ].slice(0, 100);
  }

  function computeConcoursAvailability(config, nowMs) {
    if (!config.published) {
      return { status: 'draft', acceptingEntries: false };
    }
    if (config.resultsPublished) {
      return { status: 'results_published', acceptingEntries: false };
    }
    if (!config.active) {
      return { status: 'closed', acceptingEntries: false };
    }
    const startMs = config.startDate ? Date.parse(config.startDate) : NaN;
    const endMs = config.endDate ? Date.parse(config.endDate) : NaN;
    if (Number.isFinite(startMs) && nowMs < startMs) {
      return { status: 'upcoming', acceptingEntries: false };
    }
    if (Number.isFinite(endMs) && nowMs > endMs) {
      return { status: 'closed', acceptingEntries: false };
    }
    return { status: 'open', acceptingEntries: true };
  }

  async function buildCustomerDashboardPayload(customerAuth) {
    const [accountConfig, profilesMap, referralsState, allOrders, productsRaw, reviewsRaw, loyaltyRaw] = await Promise.all([
      loadAccountConfig(),
      loadProfilesMap(),
      loadReferralsState(),
      loadAllNormalizedOrders(),
      readStoreValue('products').catch(() => []),
      readStoreValue('reviews').catch(() => []),
      readStoreValue('loyaltyCustomers').catch(() => ({}))
    ]);

    const { key, profile } = findProfileEntryByPhone(profilesMap, customerAuth.phone);
    const activeProfile = profile || {
      id: key,
      fullName: 'Client Maison',
      phone: customerAuth.phone,
      email: '',
      address: '',
      city: 'Douala',
      quartier: '',
      preferredLang: 'fr',
      favorites: [],
      createdAt: new Date(getNow()).toISOString()
    };

    const productsList = Array.isArray(productsRaw)
      ? productsRaw
      : (productsRaw && typeof productsRaw === 'object' ? Object.values(productsRaw) : []);
    const productMap = new Map();
    productsList.forEach(p => {
      if (p && p.id) productMap.set(String(p.id), p);
    });

    const customerOrders = allOrders.filter(o => phoneMatches(o.phone, activeProfile.phone));
    const inProgressOrders = customerOrders.filter(o => !['delivered', 'cancelled'].includes(o.statusKey));
    const completedOrders = customerOrders.filter(o => o.statusKey === 'delivered');

    const favIds = Array.isArray(activeProfile.favorites) ? activeProfile.favorites.map(String) : [];
    const favoriteItems = favIds
      .map(id => {
        const p = productMap.get(id);
        if (!p) return null;
        const img = Array.isArray(p.imgs) && p.imgs[0]
          ? sanitizeImageUrl(p.imgs[0], '')
          : sanitizeImageUrl(p.image || '', '');
        const stock = Number(p.stock ?? 0);
        const active = p.active !== false;
        const requiresSelection = Boolean(
          (Array.isArray(p.sizes) && p.sizes.length) ||
          (Array.isArray(p.pointures) && p.pointures.length) ||
          (Array.isArray(p.colors) && p.colors.length) ||
          (Array.isArray(p.volumes) && p.volumes.length) ||
          (p.variants && typeof p.variants === 'object' && Object.keys(p.variants).length) ||
          p.engraving?.enabled
        );
        return {
          id: String(p.id),
          nameFR: cleanStr(p.nameFR || p.name || p.title, 160, 'Création'),
          nameEN: cleanStr(p.nameEN || p.nameFR || p.name || p.title, 160, 'Creation'),
          price: Number(p.price || 0) || 0,
          stock,
          active,
          inStock: active && stock > 0,
          requiresSelection,
          img,
          catId: cleanStr(p.catId, 64, '')
        };
      })
      .filter(Boolean);

    const reviewsList = Array.isArray(reviewsRaw)
      ? reviewsRaw
      : (reviewsRaw && typeof reviewsRaw === 'object' ? Object.values(reviewsRaw) : []);
    const normalizedName = cleanStr(activeProfile.fullName, 120, '').toLowerCase();
    const customerReviews = reviewsList
      .filter(r => {
        if (!r || typeof r !== 'object') return false;
        if (r.phone && phoneMatches(r.phone, activeProfile.phone)) return true;
        if (normalizedName && cleanStr(r.name, 120, '').toLowerCase() === normalizedName) return true;
        return false;
      })
      .map(r => {
        const prod = r.productId ? productMap.get(String(r.productId)) : null;
        const rawSt = String(r.status || '').toLowerCase();
        const revStatus = (rawSt === 'rejected' || rawSt === 'refused')
          ? 'rejected'
          : ((r.pending || rawSt === 'pending' || r.approved === false) ? 'pending' : 'approved');
        return {
          id: cleanStr(r.id, 64, ''),
          productId: cleanStr(r.productId, 64, ''),
          productNameFR: prod ? cleanStr(prod.nameFR || prod.name, 160, '') : '',
          productNameEN: prod ? cleanStr(prod.nameEN || prod.nameFR || prod.name, 160, '') : '',
          stars: Math.min(5, Math.max(1, Number(r.stars || r.rating || 5))),
          text: cleanStr(r.textFR || r.comment || r.text, 500, ''),
          status: revStatus,
          verified: Boolean(r.verified && r.verifiedOrderId),
          imageUrl: sanitizeImageUrl(r.imageUrl, ''),
          date: cleanStr(r.date || r.createdAt, 48, '')
        };
      });

    // Combine points from referralsData + loyaltyCustomers if matched by phone
    const refBal = Number(referralsState.balances?.[activeProfile.id] || 0);
    let loyaltyPts = 0;
    if (loyaltyRaw && typeof loyaltyRaw === 'object' && !Array.isArray(loyaltyRaw)) {
      for (const [lPhone, lObj] of Object.entries(loyaltyRaw)) {
        if (phoneMatches(lPhone, activeProfile.phone)) {
          loyaltyPts = Math.max(loyaltyPts, Number(lObj?.points || 0));
        }
      }
    }
    const totalPoints = Math.max(refBal, loyaltyPts) || (refBal + loyaltyPts);
    const valPts = Number(referralsState.config?.valPts || 2000);
    const pointsValueFcfa = Math.floor((totalPoints / 1000) * valPts);

    const refHistory = (referralsState.history || [])
      .filter(h => String(h.parrainId) === String(activeProfile.id) || String(h.filleulId) === String(activeProfile.id))
      .sort((a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime());

    const notifications = [];
    if (accountConfig.noticeActive && (accountConfig.noticeFR || accountConfig.noticeEN)) {
      notifications.push({
        id: 'maison-notice',
        type: 'maison',
        titleFR: 'Information de la Maison',
        titleEN: 'Maison Dispatch',
        messageFR: accountConfig.noticeFR,
        messageEN: accountConfig.noticeEN,
        date: accountConfig.updatedAt
      });
    }
    customerOrders.slice(0, 3).forEach(ord => {
      notifications.push({
        id: `ord-${ord.id}`,
        type: 'order',
        orderId: ord.id,
        titleFR: `Commande #${ord.id}`,
        titleEN: `Order #${ord.id}`,
        messageFR: `Statut actuel : ${ord.statusLabelFR}`,
        messageEN: `Current status: ${ord.statusLabelEN}`,
        date: ord.updatedAt || ord.date
      });
    });

    const initials = activeProfile.fullName
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map(s => s[0].toUpperCase())
      .join('') || 'E';

    return {
      ok: true,
      config: accountConfig,
      profile: {
        id: activeProfile.id,
        fullName: activeProfile.fullName,
        phone: activeProfile.phone,
        email: activeProfile.email || '',
        address: activeProfile.address || '',
        city: activeProfile.city || 'Douala',
        quartier: activeProfile.quartier || '',
        preferredLang: activeProfile.preferredLang === 'en' ? 'en' : 'fr',
        initials,
        createdAt: activeProfile.createdAt
      },
      stats: {
        totalOrders: customerOrders.length,
        inProgressOrders: inProgressOrders.length,
        completedOrders: completedOrders.length,
        favoritesCount: favoriteItems.length,
        reviewsCount: customerReviews.length,
        points: totalPoints,
        pointsValueFcfa
      },
      recentOrders: customerOrders.slice(0, 3),
      orders: customerOrders,
      favorites: favIds,
      favoriteItems,
      referrals: {
        code: `EMIL-${activeProfile.id}`,
        points: totalPoints,
        config: referralsState.config,
        history: refHistory
      },
      reviews: customerReviews,
      notifications
    };
  }

  async function issueVerifiedCustomerSession({ name, phone, preferredLang = 'fr', favorites = [] }) {
    const cleanName = cleanStr(name, 120);
    const cleanPhone = cleanStr(phone, 40);
    const authObj = await withStateLock(async () => {
      const profilesMap = await loadProfilesMap();
      const { key, profile } = findProfileEntryByPhone(profilesMap, cleanPhone);
      const nowIso = new Date(getNow()).toISOString();
      const incomingFavs = Array.isArray(favorites) ? favorites.map(String).filter(Boolean).slice(0, 100) : [];

      let updated;
      if (profile) {
        const mergedFavs = Array.from(new Set([...(Array.isArray(profile.favorites) ? profile.favorites.map(String) : []), ...incomingFavs])).slice(0, 100);
        updated = {
          ...profile,
          id: profile.id || key,
          fullName: profile.profileEdited && profile.fullName ? profile.fullName : (cleanName || profile.fullName || 'Client Maison'),
          phone: profile.phone || cleanPhone,
          favorites: mergedFavs,
          preferredLang: profile.preferredLang || (preferredLang === 'en' ? 'en' : 'fr'),
          lastLoginAt: nowIso,
          updatedAt: nowIso
        };
      } else {
        updated = {
          id: key,
          fullName: cleanName || 'Client Maison',
          phone: cleanPhone,
          email: '',
          address: '',
          city: 'Douala',
          quartier: '',
          preferredLang: preferredLang === 'en' ? 'en' : 'fr',
          favorites: incomingFavs,
          profileEdited: false,
          createdAt: nowIso,
          lastLoginAt: nowIso,
          updatedAt: nowIso
        };
      }
      profilesMap[key] = updated;
      await writeStoreValue(CLIENT_PROFILES_KEY, profilesMap, 'set');
      return { customerId: updated.id, phone: updated.phone };
    });

    const secret = await getCustomerSecret();
    const exp = getNow() + 7 * 24 * 3600_000;
    const jti = `cust_${crypto.randomUUID()}`;
    const token = signToken(
      {
        scope: 'customer',
        sub: authObj.customerId,
        customerId: authObj.customerId,
        phone: authObj.phone,
        jti,
        exp
      },
      secret
    );
    const dashboard = await buildCustomerDashboardPayload(authObj);
    return { ...dashboard, token, expiresAt: new Date(exp).toISOString(), authenticated: true };
  }

  return {
    isOtpConfigured() {
      return Boolean(resolveEffectiveOtpProvider());
    },

    async verifyCustomerRequest(request) {
      const auth = String(request.get?.('Authorization') || request.headers?.authorization || '');
      const match = auth.match(/^Bearer\s+(.+)$/i);
      const cookies = parseCookies(request.get?.('Cookie') || request.headers?.cookie || '');
      const token = (match && match[1].trim()) || cookies[CUSTOMER_SESSION_COOKIE] || '';
      if (!token) return null;
      const secret = await getCustomerSecret();
      const claims = verifyToken(token, secret, getNow());
      if (!claims) return null;
      if (await isTokenRevoked(claims.jti)) return null;
      return {
        ...claims,
        authMethod: match ? 'bearer' : 'cookie'
      };
    },

    async revokeCustomerToken(claims) {
      if (!claims || !claims.jti) return { ok: false };
      return withStateLock(async () => {
        const map = await ensureRevokedTokensLoaded();
        const nowMs = getNow();
        map[String(claims.jti)] = Number(claims.exp || nowMs + 7 * 24 * 3600_000);
        for (const [k, exp] of Object.entries(map)) {
          if (Number(exp || 0) < nowMs - 60_000) {
            delete map[k];
          }
        }
        revokedTokensCache = map;
        await writeStoreValue(CUSTOMER_REVOKED_TOKENS_KEY, map, 'set');
        return { ok: true };
      });
    },

    async getAccountPublicConfig() {
      const config = await loadAccountConfig();
      return { ok: true, config, otpConfigured: Boolean(resolveEffectiveOtpProvider()) };
    },

    async requestCustomerOtp({ name, phone, preferredLang = 'fr' } = {}) {
      const provider = resolveEffectiveOtpProvider();
      if (!provider) {
        const err = new Error('Vérification OTP indisponible : aucun fournisseur OTP configuré sur le serveur.');
        err.status = 503;
        err.code = 'otp_provider_not_configured';
        throw err;
      }

      const cleanName = cleanStr(name, 120);
      const cleanPhone = cleanStr(phone, 40);
      const digits = normalizePhoneDigits(cleanPhone);
      if (!cleanName || cleanName.length < 2) {
        const err = new Error('Veuillez indiquer votre nom complet (minimum 2 caractères).');
        err.status = 400;
        throw err;
      }
      if (!digits || digits.length < 8) {
        const err = new Error('Numéro de téléphone invalide (minimum 8 chiffres).');
        err.status = 400;
        throw err;
      }

      const nowMs = getNow();
      const phoneKey = canonicalPhoneKey(cleanPhone) || digits;
      const ttlMs = Math.max(60_000, Number(process.env.OTP_TTL_SECONDS || 300) * 1000);
      const cooldownMs = Math.max(1_000, Number(process.env.OTP_RESEND_COOLDOWN_SECONDS || 30) * 1000);
      const lastSent = Number(otpPhoneCooldowns.get(phoneKey) || 0);
      if (lastSent > 0 && nowMs - lastSent < cooldownMs) {
        const waitSec = Math.ceil((cooldownMs - (nowMs - lastSent)) / 1000);
        const err = new Error(`Veuillez patienter ${waitSec}s avant de demander un nouveau code.`);
        err.status = 429;
        err.code = 'otp_cooldown';
        err.retryAfterSeconds = waitSec;
        throw err;
      }

      for (const [cid, ch] of otpChallenges.entries()) {
        if (!ch || ch.expiresAtMs <= nowMs || ch.phoneKey === phoneKey) {
          otpChallenges.delete(cid);
        }
      }

      const code = String(crypto.randomInt(100000, 999999));
      const salt = crypto.randomBytes(16).toString('hex');
      const codeHash = crypto.createHmac('sha256', salt).update(code).digest('hex');
      const challengeId = `OTP-${crypto.randomUUID()}`;
      const expiresAtMs = nowMs + ttlMs;

      const challenge = {
        challengeId,
        phoneKey,
        phone: cleanPhone,
        name: cleanName,
        lang: preferredLang === 'en' ? 'en' : 'fr',
        salt,
        codeHash,
        expiresAtMs,
        attempts: 0,
        maxAttempts: 5
      };
      otpChallenges.set(challengeId, challenge);
      otpPhoneCooldowns.set(phoneKey, nowMs);

      try {
        await provider.sendOtp({
          phone: cleanPhone,
          code,
          name: cleanName,
          lang: challenge.lang,
          challengeId,
          expiresInSeconds: Math.round(ttlMs / 1000)
        });
      } catch (sendErr) {
        otpChallenges.delete(challengeId);
        otpPhoneCooldowns.delete(phoneKey);
        const err = new Error('Impossible d’envoyer le code de vérification pour le moment.');
        err.status = 502;
        err.code = 'otp_delivery_failed';
        err.cause = sendErr;
        throw err;
      }

      return {
        ok: true,
        challengeId,
        maskedPhone: maskPhoneDisplay(cleanPhone),
        expiresAt: new Date(expiresAtMs).toISOString(),
        expiresInSeconds: Math.round(ttlMs / 1000),
        resendAfterSeconds: Math.round(cooldownMs / 1000)
      };
    },

    async verifyCustomerOtp({ challengeId, code, name, phone, preferredLang = 'fr', favorites = [] } = {}) {
      const provider = resolveEffectiveOtpProvider();
      if (!provider) {
        const err = new Error('Vérification OTP indisponible : aucun fournisseur OTP configuré sur le serveur.');
        err.status = 503;
        err.code = 'otp_provider_not_configured';
        throw err;
      }

      const cid = cleanStr(challengeId, 120);
      const rawCode = cleanStr(code, 16).replace(/\s+/g, '');
      if (!cid || !/^\d{6}$/.test(rawCode)) {
        const err = new Error('Code de vérification à 6 chiffres ou session OTP manquant.');
        err.status = 400;
        err.code = 'otp_invalid_input';
        throw err;
      }

      const ch = otpChallenges.get(cid);
      const nowMs = getNow();
      if (!ch) {
        const err = new Error('Session de vérification introuvable ou expirée. Demandez un nouveau code.');
        err.status = 401;
        err.code = 'otp_not_found';
        throw err;
      }
      if (ch.expiresAtMs <= nowMs) {
        otpChallenges.delete(cid);
        const err = new Error('Ce code de vérification a expiré. Veuillez en demander un nouveau.');
        err.status = 401;
        err.code = 'otp_expired';
        throw err;
      }
      if (phone && !phoneMatches(phone, ch.phone)) {
        const err = new Error('Le numéro ne correspond pas à la demande de vérification.');
        err.status = 401;
        err.code = 'otp_phone_mismatch';
        throw err;
      }
      if (ch.attempts >= ch.maxAttempts) {
        otpChallenges.delete(cid);
        const err = new Error('Nombre maximal de tentatives atteint. Veuillez demander un nouveau code.');
        err.status = 429;
        err.code = 'otp_too_many_attempts';
        throw err;
      }

      ch.attempts += 1;
      const candHash = crypto.createHmac('sha256', ch.salt).update(rawCode).digest('hex');
      const candBuf = Buffer.from(candHash, 'hex');
      const expBuf = Buffer.from(ch.codeHash, 'hex');
      const valid = candBuf.length === expBuf.length && crypto.timingSafeEqual(candBuf, expBuf);

      if (!valid) {
        if (ch.attempts >= ch.maxAttempts) {
          otpChallenges.delete(cid);
          const err = new Error('Code incorrect — trop de tentatives. Demandez un nouveau code.');
          err.status = 429;
          err.code = 'otp_too_many_attempts';
          throw err;
        }
        const err = new Error('Code de vérification incorrect.');
        err.status = 401;
        err.code = 'otp_invalid_code';
        err.remainingAttempts = Math.max(0, ch.maxAttempts - ch.attempts);
        throw err;
      }

      otpChallenges.delete(cid);
      return issueVerifiedCustomerSession({
        name: name || ch.name,
        phone: ch.phone,
        preferredLang: preferredLang || ch.lang,
        favorites
      });
    },

    async loginOrResumeCustomer(payload = {}, existingAuth = null) {
      if (payload && payload.challengeId && payload.code) {
        return this.verifyCustomerOtp(payload);
      }
      if (existingAuth && existingAuth.customerId && existingAuth.phone) {
        const dashboard = await buildCustomerDashboardPayload(existingAuth);
        return { ...dashboard, authenticated: true };
      }
      if (!resolveEffectiveOtpProvider()) {
        const err = new Error('Authentification client indisponible : aucun fournisseur OTP configuré sur le serveur.');
        err.status = 503;
        err.code = 'otp_provider_not_configured';
        throw err;
      }
      const err = new Error('Vérification par code OTP obligatoire pour ouvrir votre session.');
      err.status = 401;
      err.code = 'otp_required';
      throw err;
    },

    async getCustomerDashboard(customerAuth) {
      return buildCustomerDashboardPayload(customerAuth);
    },

    async updateCustomerProfile(customerAuth, payload = {}) {
      if (payload.phone !== undefined && cleanStr(payload.phone, 40) && !phoneMatches(payload.phone, customerAuth.phone)) {
        const err = new Error('Le numéro de téléphone est votre identifiant protégé et ne peut pas être remplacé.');
        err.status = 400;
        throw err;
      }

      const fullName = cleanStr(payload.fullName ?? payload.name, 120);
      const email = cleanStr(payload.email, 160, '');
      const address = cleanStr(payload.address, 240, '');
      const city = cleanStr(payload.city, 80, 'Douala');
      const quartier = cleanStr(payload.quartier, 80, '');
      const preferredLang = payload.preferredLang === 'en' ? 'en' : 'fr';

      if (!fullName || fullName.length < 2) {
        const err = new Error('Le nom complet doit contenir au moins 2 caractères.');
        err.status = 400;
        throw err;
      }
      if (!isValidEmail(email)) {
        const err = new Error('Adresse e-mail invalide.');
        err.status = 400;
        throw err;
      }

      await withStateLock(async () => {
        const profilesMap = await loadProfilesMap();
        const { key, profile } = findProfileEntryByPhone(profilesMap, customerAuth.phone);
        const nowIso = new Date(getNow()).toISOString();
        profilesMap[key] = {
          ...(profile || { id: key, phone: customerAuth.phone, favorites: [], createdAt: nowIso }),
          fullName,
          email,
          address,
          city,
          quartier,
          preferredLang,
          profileEdited: true,
          updatedAt: nowIso
        };
        await writeStoreValue(CLIENT_PROFILES_KEY, profilesMap, 'set');
      });

      return buildCustomerDashboardPayload(customerAuth);
    },

    async syncCustomerFavorites(customerAuth, favoritesInput) {
      if (!Array.isArray(favoritesInput)) {
        const err = new Error('Liste de favoris invalide.');
        err.status = 400;
        throw err;
      }
      const cleaned = Array.from(new Set(favoritesInput.map(v => cleanStr(v, 64)).filter(Boolean))).slice(0, 100);
      await withStateLock(async () => {
        const profilesMap = await loadProfilesMap();
        const { key, profile } = findProfileEntryByPhone(profilesMap, customerAuth.phone);
        const nowIso = new Date(getNow()).toISOString();
        profilesMap[key] = {
          ...(profile || { id: key, fullName: 'Client Maison', phone: customerAuth.phone, createdAt: nowIso }),
          favorites: cleaned,
          updatedAt: nowIso
        };
        await writeStoreValue(CLIENT_PROFILES_KEY, profilesMap, 'set');
        const fbDb = getFirebaseAdminDbSafe?.();
        if (fbDb) {
          fbDb.ref(`clients/${key}/favorites`).set(cleaned).catch(() => {});
        }
      });
      return buildCustomerDashboardPayload(customerAuth);
    },

    async listCustomerOrders(customerAuth) {
      const allOrders = await loadAllNormalizedOrders();
      return {
        ok: true,
        orders: allOrders.filter(o => phoneMatches(o.phone, customerAuth.phone))
      };
    },

    async getCustomerOrderDetail(customerAuth, orderId) {
      const targetId = cleanStr(orderId, 80);
      if (!targetId) return null;
      const allOrders = await loadAllNormalizedOrders();
      const order = allOrders.find(o => o.id === targetId || o.reference === targetId);
      if (!order || !phoneMatches(order.phone, customerAuth.phone)) {
        return null;
      }
      return { ok: true, order };
    },

    async claimReferral(customerAuth, refCodeRaw) {
      const refCode = cleanStr(refCodeRaw, 80);
      const match = refCode.match(/^EMIL-(.+)$/i);
      if (!match) {
        const err = new Error('Code de parrainage invalide.');
        err.status = 400;
        throw err;
      }
      const parrainId = cleanStr(match[1], 64);
      if (!parrainId || parrainId === String(customerAuth.customerId)) {
        const err = new Error('Vous ne pouvez pas utiliser votre propre code de parrainage.');
        err.status = 400;
        throw err;
      }
      return withStateLock(async () => {
        const profilesMap = await loadProfilesMap();
        const { profile } = findProfileEntryByPhone(profilesMap, customerAuth.phone);
        const filleulId = profile?.id || customerAuth.customerId;
        const state = await loadReferralsState();
        const already = state.history.some(h => String(h.filleulId) === String(filleulId));
        if (already) {
          return { ok: true, alreadyClaimed: true, message: 'Parrainage déjà enregistré sur ce compte.' };
        }
        const ptsParrain = Number(state.config?.ptsParrain ?? 500);
        const ptsFilleul = Number(state.config?.ptsFilleul ?? 200);
        state.balances[parrainId] = Number(state.balances[parrainId] || 0) + ptsParrain;
        state.balances[filleulId] = Number(state.balances[filleulId] || 0) + ptsFilleul;
        const entry = {
          id: `REF-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
          parrainId,
          parrainName: profilesMap[parrainId]?.fullName || `Membre ${parrainId.slice(-4)}`,
          filleulId,
          filleulName: profile?.fullName || 'Nouveau Membre',
          ptsParrain,
          ptsFilleul,
          date: new Date(getNow()).toISOString()
        };
        state.history = [entry, ...state.history].slice(0, 500);
        await writeStoreValue(REFERRALS_DATA_KEY, { ...state, _hydrated: true }, 'set');
        const fbDb = getFirebaseAdminDbSafe?.();
        if (fbDb) {
          Promise.all([
            fbDb.ref(`referrals/${parrainId}/points`).set(state.balances[parrainId]).catch(() => {}),
            fbDb.ref(`referrals/${filleulId}/points`).set(state.balances[filleulId]).catch(() => {}),
            fbDb.ref(`referrals_history/${parrainId}`).push(entry).catch(() => {})
          ]).catch(() => {});
        }
        return { ok: true, claimed: true, pointsAwarded: ptsFilleul, entry };
      });
    },

    /* ------------------------- ADMIN: MON COMPTE ------------------------- */

    async getAdminAccountOverview() {
      const [config, profilesMap, allOrders, loyaltyRaw, referralsState] = await Promise.all([
        loadAccountConfig(),
        loadProfilesMap(),
        loadAllNormalizedOrders(),
        readStoreValue('loyaltyCustomers').catch(() => ({})),
        loadReferralsState()
      ]);

      const directory = new Map();
      const upsertDir = (phoneRaw, seed) => {
        const key = canonicalPhoneKey(phoneRaw);
        if (!key) return null;
        let existing = directory.get(key);
        if (!existing) {
          existing = {
            id: key,
            fullName: seed.fullName || 'Client',
            phone: cleanStr(phoneRaw, 40),
            email: '',
            city: seed.city || 'Douala',
            quartier: '',
            address: '',
            ordersCount: 0,
            totalSpent: 0,
            favoritesCount: 0,
            points: 0,
            lastOrderAt: null,
            lastLoginAt: null
          };
          directory.set(key, existing);
        }
        return existing;
      };

      Object.values(profilesMap).forEach(prof => {
        if (!prof || !prof.phone) return;
        const entry = upsertDir(prof.phone, prof);
        if (!entry) return;
        entry.fullName = prof.fullName || entry.fullName;
        entry.email = prof.email || entry.email;
        entry.city = prof.city || entry.city;
        entry.quartier = prof.quartier || entry.quartier;
        entry.address = prof.address || entry.address;
        entry.favoritesCount = Array.isArray(prof.favorites) ? prof.favorites.length : 0;
        entry.lastLoginAt = prof.lastLoginAt || entry.lastLoginAt;
      });

      allOrders.forEach(ord => {
        const entry = upsertDir(ord.phone, { fullName: ord.name, city: ord.city });
        if (!entry) return;
        if ((!entry.fullName || entry.fullName === 'Client') && ord.name) entry.fullName = ord.name;
        entry.ordersCount += 1;
        if (ord.statusKey !== 'cancelled') {
          entry.totalSpent += Number(ord.total || 0);
        }
        if (!entry.lastOrderAt || new Date(ord.date) > new Date(entry.lastOrderAt)) {
          entry.lastOrderAt = ord.date;
        }
      });

      if (loyaltyRaw && typeof loyaltyRaw === 'object' && !Array.isArray(loyaltyRaw)) {
        for (const [lPhone, lObj] of Object.entries(loyaltyRaw)) {
          const entry = upsertDir(lPhone, { fullName: lObj?.name || 'Client Fidèle' });
          if (!entry) continue;
          entry.points = Math.max(entry.points, Number(lObj?.points || 0));
        }
      }

      for (const [id, pts] of Object.entries(referralsState.balances || {})) {
        const entry = directory.get(id);
        if (entry) entry.points = Math.max(entry.points, Number(pts || 0));
      }

      const customers = Array.from(directory.values()).sort((a, b) => (b.ordersCount - a.ordersCount) || (b.totalSpent - a.totalSpent));
      return {
        ok: true,
        version: Number(config.version || 1),
        updatedAt: config.updatedAt,
        referralsVersion: Number(referralsState.version || 1),
        referralsUpdatedAt: referralsState.updatedAt,
        config,
        stats: {
          totalCustomers: customers.length,
          registeredProfiles: Object.keys(profilesMap).length,
          totalOrders: allOrders.length,
          referralsCount: (referralsState.history || []).length
        },
        customers,
        orders: allOrders.slice(0, 100),
        referrals: referralsState
      };
    },

    async updateAdminAccountConfig(payload = {}) {
      return withStateLock(async () => {
        const current = await loadAccountConfig();
        assertOptimisticVersion(
          payload,
          current.version || 1,
          current.updatedAt,
          current,
          'paramètres Mon Compte'
        );
        const nowIso = new Date(getNow()).toISOString();
        const nextVersion = Math.max(1, Number(current.version || 1)) + 1;
        const next = {
          ...current,
          bannerImageUrl: payload.bannerImageUrl !== undefined ? sanitizeImageUrl(payload.bannerImageUrl, '') : current.bannerImageUrl,
          eyebrowFR: payload.eyebrowFR !== undefined ? cleanStr(payload.eyebrowFR, 80, current.eyebrowFR) : current.eyebrowFR,
          eyebrowEN: payload.eyebrowEN !== undefined ? cleanStr(payload.eyebrowEN, 80, current.eyebrowEN) : current.eyebrowEN,
          bannerTitleFR: payload.bannerTitleFR !== undefined ? cleanStr(payload.bannerTitleFR, 160, current.bannerTitleFR) : current.bannerTitleFR,
          bannerTitleEN: payload.bannerTitleEN !== undefined ? cleanStr(payload.bannerTitleEN, 160, current.bannerTitleEN) : current.bannerTitleEN,
          bannerSubtitleFR: payload.bannerSubtitleFR !== undefined ? cleanStr(payload.bannerSubtitleFR, 320, current.bannerSubtitleFR) : current.bannerSubtitleFR,
          bannerSubtitleEN: payload.bannerSubtitleEN !== undefined ? cleanStr(payload.bannerSubtitleEN, 320, current.bannerSubtitleEN) : current.bannerSubtitleEN,
          noticeActive: payload.noticeActive !== undefined ? Boolean(payload.noticeActive) : current.noticeActive,
          noticeFR: payload.noticeFR !== undefined ? cleanStr(payload.noticeFR, 400, '') : current.noticeFR,
          noticeEN: payload.noticeEN !== undefined ? cleanStr(payload.noticeEN, 400, '') : current.noticeEN,
          supportWhatsApp: payload.supportWhatsApp !== undefined ? cleanStr(payload.supportWhatsApp, 40, current.supportWhatsApp) : current.supportWhatsApp,
          showDashboard: payload.showDashboard !== undefined ? Boolean(payload.showDashboard) : current.showDashboard,
          showOrders: payload.showOrders !== undefined ? Boolean(payload.showOrders) : current.showOrders,
          showFavorites: payload.showFavorites !== undefined ? Boolean(payload.showFavorites) : current.showFavorites,
          showReferrals: payload.showReferrals !== undefined ? Boolean(payload.showReferrals) : current.showReferrals,
          showReviews: payload.showReviews !== undefined ? Boolean(payload.showReviews) : current.showReviews,
          welcomeBonusInfoFR: payload.welcomeBonusInfoFR !== undefined ? cleanStr(payload.welcomeBonusInfoFR, 360, current.welcomeBonusInfoFR) : current.welcomeBonusInfoFR,
          welcomeBonusInfoEN: payload.welcomeBonusInfoEN !== undefined ? cleanStr(payload.welcomeBonusInfoEN, 360, current.welcomeBonusInfoEN) : current.welcomeBonusInfoEN,
          version: nextVersion,
          updatedAt: nowIso
        };
        await writeStoreValue(ACCOUNT_CONFIG_KEY, next, 'set');
        return { ok: true, version: nextVersion, updatedAt: nowIso, config: next };
      });
    },

    async updateAdminOrderFulfillmentStatus(orderId, statusInput, meta = {}) {
      const targetId = cleanStr(orderId, 80);
      if (!targetId) {
        const err = new Error('Identifiant de commande manquant.');
        err.status = 400;
        throw err;
      }
      return withStateLock(async () => {
        const resolved = resolveOrderStatus(statusInput, null, statusInput);
        const [rawStatuses, rawMeta] = await Promise.all([
          readStoreValue('orderStatuses').catch(() => ({})),
          readStoreValue(ORDER_STATUS_META_KEY).catch(() => ({}))
        ]);
        const statusesMap = rawStatuses && typeof rawStatuses === 'object' && !Array.isArray(rawStatuses) ? { ...rawStatuses } : {};
        const statusMetaMap = rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta) ? { ...rawMeta } : {};
        const currentMeta = statusMetaMap[targetId] && typeof statusMetaMap[targetId] === 'object'
          ? statusMetaMap[targetId]
          : { statusKey: statusesMap[targetId] || null, version: 1, updatedAt: null };
        const currentVersion = Math.max(1, Number(currentMeta.version || 1));

        assertOptimisticVersion(
          meta,
          currentVersion,
          currentMeta.updatedAt || null,
          currentMeta,
          'statut de la commande'
        );

        const nowIso = new Date(getNow()).toISOString();
        const nextVersion = statusMetaMap[targetId] ? currentVersion + 1 : 2;
        statusesMap[targetId] = resolved.key;
        statusMetaMap[targetId] = { statusKey: resolved.key, version: nextVersion, updatedAt: nowIso };
        await Promise.all([
          writeStoreValue('orderStatuses', statusesMap, 'set'),
          writeStoreValue(ORDER_STATUS_META_KEY, statusMetaMap, 'set')
        ]);
        if (typeof promoEngine?.updateOrderStatus === 'function') {
          await promoEngine.updateOrderStatus(targetId, resolved.fr).catch(() => {});
        }
        return {
          ok: true,
          orderId: targetId,
          statusKey: resolved.key,
          statusLabelFR: resolved.fr,
          statusLabelEN: resolved.en,
          version: nextVersion,
          updatedAt: nowIso
        };
      });
    },

    async updateAdminReferralConfig(payload = {}) {
      return withStateLock(async () => {
        const state = await loadReferralsState();
        assertOptimisticVersion(
          payload,
          state.version || 1,
          state.updatedAt,
          state,
          'règles de parrainage'
        );
        const nowIso = new Date(getNow()).toISOString();
        state.version = Math.max(1, Number(state.version || 1)) + 1;
        state.updatedAt = nowIso;
        state.config = {
          ptsParrain: Math.max(0, Math.round(Number(payload.ptsParrain ?? state.config.ptsParrain))),
          ptsFilleul: Math.max(0, Math.round(Number(payload.ptsFilleul ?? state.config.ptsFilleul))),
          valPts: Math.max(0, Math.round(Number(payload.valPts ?? state.config.valPts)))
        };
        await writeStoreValue(REFERRALS_DATA_KEY, { ...state, _hydrated: true }, 'set');
        mirrorFirebaseBestEffort('referralsConfig', state.config, {
          collectionName: 'referrals',
          recordId: 'config'
        });
        return { ok: true, version: state.version, updatedAt: nowIso, config: state.config };
      });
    },

    /* ------------------------- PUBLIC: CONCOURS ------------------------- */

    async getConcoursPublic() {
      return withStateLock(async () => {
        const state = await loadConcoursStateLocked();
        const nowMs = getNow();
        const availability = computeConcoursAvailability(state.config, nowMs);
        const visibleLots = state.lots
          .filter(l => l && l.visible !== false)
          .sort((a, b) => Number(a.order || 0) - Number(b.order || 0));

        const sanitizedQuiz = state.config.requireQuiz
          ? state.quiz.map(q => ({
              id: q.id,
              questionFR: q.questionFR,
              questionEN: q.questionEN,
              answersFR: q.answersFR,
              answersEN: q.answersEN
            }))
          : [];

        // Strictly zero PII (never expose phone, email, address publicly)
        const publicWinners = state.config.resultsPublished
          ? (state.winners || []).map(w => ({
              id: w.id,
              displayName: maskWinnerDisplayName(w.displayName || w.name),
              city: cleanStr(w.city, 80, 'Cameroun'),
              prizeId: cleanStr(w.prizeId, 64, ''),
              prizeNameFR: cleanStr(w.prizeNameFR || w.prizeName, 160, 'Lot Prestige'),
              prizeNameEN: cleanStr(w.prizeNameEN || w.prizeNameFR || w.prizeName, 160, 'Prestige Prize'),
              rank: cleanStr(w.rank, 32, 'first'),
              publishedAt: cleanStr(w.publishedAt, 48, '')
            }))
          : [];

        return {
          ok: true,
          campaignStatus: availability.status,
          acceptingEntries: availability.acceptingEntries,
          serverNow: new Date(nowMs).toISOString(),
          config: state.config,
          lots: visibleLots,
          quiz: sanitizedQuiz,
          participantCount: state.participants.length,
          winners: publicWinners
        };
      });
    },

    async submitConcoursParticipation(payload = {}) {
      return withStateLock(async () => {
        const state = await loadConcoursStateLocked();
        const nowMs = getNow();
        const availability = computeConcoursAvailability(state.config, nowMs);

        if (!availability.acceptingEntries) {
          const err = new Error(state.config.closedMsgFR || 'Les participations sont actuellement fermées.');
          err.status = 403;
          err.code = availability.status;
          throw err;
        }

        const name = cleanStr(payload.name, 120);
        const phone = cleanStr(payload.phone, 40);
        const city = cleanStr(payload.city, 80);
        const email = cleanStr(payload.email, 160, '');
        const consentAccepted = payload.consent === true || payload.consentAccepted === true;

        if (!name || name.length < 2) {
          const err = new Error('Veuillez indiquer votre nom complet (minimum 2 caractères).');
          err.status = 400;
          throw err;
        }
        const phoneDigits = normalizePhoneDigits(phone);
        if (!phoneDigits || phoneDigits.length < 8) {
          const err = new Error('Numéro de téléphone WhatsApp invalide.');
          err.status = 400;
          throw err;
        }
        if (!city || city.length < 2) {
          const err = new Error('Veuillez renseigner votre ville.');
          err.status = 400;
          throw err;
        }
        if (email && !isValidEmail(email)) {
          const err = new Error('Adresse e-mail invalide.');
          err.status = 400;
          throw err;
        }
        if (!consentAccepted) {
          const err = new Error('Vous devez accepter le règlement officiel et certifier avoir 18 ans ou plus.');
          err.status = 400;
          throw err;
        }

        const emailNorm = email.toLowerCase();
        const phoneNorm = canonicalPhoneKey(phone);
        const maxAllowed = state.config.allowDuplicateEntries
          ? Math.max(1, Number(state.config.maxEntriesPerPerson || 1))
          : 1;

        const matchingEntries = state.participants.filter(p => {
          const phoneMatch = phoneMatches(p.phone || p.phoneNormalized, phone);
          const emailMatch = Boolean(emailNorm && p.emailNormalized && p.emailNormalized === emailNorm);
          return phoneMatch || emailMatch;
        });

        if (matchingEntries.length >= maxAllowed) {
          const err = new Error('Une participation est déjà enregistrée avec ce numéro de téléphone ou cet e-mail.');
          err.status = 409;
          err.code = 'DUPLICATE_ENTRY';
          throw err;
        }

        let quizAnswers = [];
        let score = 0;
        const totalQuestions = state.config.requireQuiz ? state.quiz.length : 0;
        if (state.config.requireQuiz && state.quiz.length > 0) {
          quizAnswers = Array.isArray(payload.quizAnswers) ? payload.quizAnswers.map(v => Number(v)) : [];
          if (quizAnswers.length < state.quiz.length || quizAnswers.some(v => !Number.isInteger(v) || v < 0)) {
            const err = new Error('Veuillez répondre à toutes les questions du quiz avant de valider.');
            err.status = 400;
            throw err;
          }
          state.quiz.forEach((q, idx) => {
            if (quizAnswers[idx] === q.correct) score += 1;
          });
        }

        const passScore = Math.max(0, Number(state.config.passScore ?? 0));
        const qualified = score >= passScore;
        const nowIso = new Date(nowMs).toISOString();
        const participant = {
          id: `EMIL-C-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
          name,
          phone,
          phoneNormalized: phoneNorm,
          email,
          emailNormalized: emailNorm,
          city,
          consentAccepted: true,
          quizAnswers,
          score,
          totalQuestions,
          qualified,
          shared: Boolean(payload.shared),
          status: 'validated',
          createdAt: nowIso
        };

        state.participants = [participant, ...state.participants];
        const savedState = await saveConcoursStateLocked({ ...state, _bumpVersion: false });

        mirrorFirebaseBestEffort(`concours/participants/${participant.id}`, {
          id: participant.id,
          name: participant.name,
          phone: participant.phone,
          email: participant.email,
          city: participant.city,
          score: participant.score,
          totalQuestions: participant.totalQuestions,
          qualified: participant.qualified,
          shares: participant.shared ? 5 : 0,
          date: participant.createdAt,
          status: participant.status
        }, { collectionName: 'concours', recordId: `participant_${participant.id}` });

        return {
          ok: true,
          version: savedState.version,
          participantCount: savedState.participants.length,
          receipt: {
            id: participant.id,
            name: participant.name,
            city: participant.city,
            score: participant.score,
            totalQuestions: participant.totalQuestions,
            passScore,
            qualified: participant.qualified,
            createdAt: participant.createdAt,
            messageFR: qualified ? state.config.successMsgFR : state.config.failMsgFR,
            messageEN: qualified ? state.config.successMsgEN : state.config.failMsgEN
          }
        };
      });
    },

    /* ------------------------- ADMIN: CONCOURS ------------------------- */

    async getAdminConcoursOverview() {
      return withStateLock(async () => {
        const state = await loadConcoursStateLocked();
        const nowMs = getNow();
        const availability = computeConcoursAvailability(state.config, nowMs);
        const qualifiedCount = state.participants.filter(p => p.qualified).length;
        const cities = {};
        state.participants.forEach(p => {
          const c = cleanStr(p.city, 60, 'Autre');
          cities[c] = (cities[c] || 0) + 1;
        });
        return {
          ok: true,
          version: Number(state.version || 1),
          updatedAt: state.updatedAt || state.config.updatedAt,
          campaignStatus: availability.status,
          acceptingEntries: availability.acceptingEntries,
          config: state.config,
          lots: [...state.lots].sort((a, b) => Number(a.order || 0) - Number(b.order || 0)),
          quiz: state.quiz,
          participants: state.participants,
          winners: state.winners,
          auditLogs: state.auditLogs,
          stats: {
            totalParticipants: state.participants.length,
            qualifiedParticipants: qualifiedCount,
            visibleLots: state.lots.filter(l => l.visible !== false).length,
            winnersCount: state.winners.length,
            topCities: Object.entries(cities).sort((a, b) => b[1] - a[1]).slice(0, 5)
          }
        };
      });
    },

    async updateAdminConcoursConfig(payload = {}, actor = 'admin') {
      return withStateLock(async () => {
        const state = await loadConcoursStateLocked();
        assertOptimisticVersion(
          payload,
          state.version || 1,
          state.updatedAt || state.config?.updatedAt,
          state,
          'paramètres du concours'
        );
        const c = state.config;
        const next = {
          ...c,
          active: payload.active !== undefined ? Boolean(payload.active) : c.active,
          published: payload.published !== undefined ? Boolean(payload.published) : c.published,
          resultsPublished: payload.resultsPublished !== undefined ? Boolean(payload.resultsPublished) : c.resultsPublished,
          heroImageUrl: payload.heroImageUrl !== undefined ? sanitizeImageUrl(payload.heroImageUrl, '') : c.heroImageUrl,
          eyebrowFR: payload.eyebrowFR !== undefined ? cleanStr(payload.eyebrowFR, 120, c.eyebrowFR) : c.eyebrowFR,
          eyebrowEN: payload.eyebrowEN !== undefined ? cleanStr(payload.eyebrowEN, 120, c.eyebrowEN) : c.eyebrowEN,
          titleFR: payload.titleFR !== undefined ? cleanStr(payload.titleFR, 180, c.titleFR) : c.titleFR,
          titleEN: payload.titleEN !== undefined ? cleanStr(payload.titleEN, 180, c.titleEN) : c.titleEN,
          descriptionFR: payload.descriptionFR !== undefined ? cleanStr(payload.descriptionFR, 800, c.descriptionFR) : c.descriptionFR,
          descriptionEN: payload.descriptionEN !== undefined ? cleanStr(payload.descriptionEN, 800, c.descriptionEN) : c.descriptionEN,
          rulesSummaryFR: payload.rulesSummaryFR !== undefined ? cleanStr(payload.rulesSummaryFR, 1200, c.rulesSummaryFR) : c.rulesSummaryFR,
          rulesSummaryEN: payload.rulesSummaryEN !== undefined ? cleanStr(payload.rulesSummaryEN, 1200, c.rulesSummaryEN) : c.rulesSummaryEN,
          eligibilityFR: payload.eligibilityFR !== undefined ? cleanStr(payload.eligibilityFR, 500, c.eligibilityFR) : c.eligibilityFR,
          eligibilityEN: payload.eligibilityEN !== undefined ? cleanStr(payload.eligibilityEN, 500, c.eligibilityEN) : c.eligibilityEN,
          selectionMethodFR: payload.selectionMethodFR !== undefined ? cleanStr(payload.selectionMethodFR, 500, c.selectionMethodFR) : c.selectionMethodFR,
          selectionMethodEN: payload.selectionMethodEN !== undefined ? cleanStr(payload.selectionMethodEN, 500, c.selectionMethodEN) : c.selectionMethodEN,
          resultsAnnouncementFR: payload.resultsAnnouncementFR !== undefined ? cleanStr(payload.resultsAnnouncementFR, 500, c.resultsAnnouncementFR) : c.resultsAnnouncementFR,
          resultsAnnouncementEN: payload.resultsAnnouncementEN !== undefined ? cleanStr(payload.resultsAnnouncementEN, 500, c.resultsAnnouncementEN) : c.resultsAnnouncementEN,
          startDate: payload.startDate !== undefined ? cleanStr(payload.startDate, 48, '') : c.startDate,
          endDate: payload.endDate !== undefined ? cleanStr(payload.endDate, 48, '') : c.endDate,
          resultsDate: payload.resultsDate !== undefined ? cleanStr(payload.resultsDate, 48, '') : c.resultsDate,
          maxEntriesPerPerson: payload.maxEntriesPerPerson !== undefined ? Math.max(1, Math.min(20, Math.round(Number(payload.maxEntriesPerPerson || 1)))) : c.maxEntriesPerPerson,
          allowDuplicateEntries: payload.allowDuplicateEntries !== undefined ? Boolean(payload.allowDuplicateEntries) : c.allowDuplicateEntries,
          requireQuiz: payload.requireQuiz !== undefined ? Boolean(payload.requireQuiz) : c.requireQuiz,
          requireShare: payload.requireShare !== undefined ? Boolean(payload.requireShare) : c.requireShare,
          shareLink: payload.shareLink !== undefined ? (isSafeHttpUrl(payload.shareLink) ? payload.shareLink : '') : c.shareLink,
          shareMessageFR: payload.shareMessageFR !== undefined ? cleanStr(payload.shareMessageFR, 400, c.shareMessageFR) : c.shareMessageFR,
          shareMessageEN: payload.shareMessageEN !== undefined ? cleanStr(payload.shareMessageEN, 400, c.shareMessageEN) : c.shareMessageEN,
          passScore: payload.passScore !== undefined ? Math.max(0, Math.round(Number(payload.passScore || 0))) : c.passScore,
          successMsgFR: payload.successMsgFR !== undefined ? cleanStr(payload.successMsgFR, 400, c.successMsgFR) : c.successMsgFR,
          successMsgEN: payload.successMsgEN !== undefined ? cleanStr(payload.successMsgEN, 400, c.successMsgEN) : c.successMsgEN,
          failMsgFR: payload.failMsgFR !== undefined ? cleanStr(payload.failMsgFR, 400, c.failMsgFR) : c.failMsgFR,
          failMsgEN: payload.failMsgEN !== undefined ? cleanStr(payload.failMsgEN, 400, c.failMsgEN) : c.failMsgEN,
          closedMsgFR: payload.closedMsgFR !== undefined ? cleanStr(payload.closedMsgFR, 400, c.closedMsgFR) : c.closedMsgFR,
          closedMsgEN: payload.closedMsgEN !== undefined ? cleanStr(payload.closedMsgEN, 400, c.closedMsgEN) : c.closedMsgEN,
          updatedAt: new Date(getNow()).toISOString()
        };
        state.config = next;
        appendConcoursAudit(state, 'concours_config_updated', actor, {
          active: next.active,
          published: next.published,
          resultsPublished: next.resultsPublished
        });
        const savedState = await saveConcoursStateLocked(state);
        return { ok: true, version: savedState.version, updatedAt: savedState.updatedAt, config: savedState.config };
      });
    },

    async updateAdminConcoursLots(lotsInput, actor = 'admin', meta = {}) {
      if (!Array.isArray(lotsInput)) {
        const err = new Error('Liste de lots invalide.');
        err.status = 400;
        throw err;
      }
      return withStateLock(async () => {
        const state = await loadConcoursStateLocked();
        assertOptimisticVersion(
          meta,
          state.version || 1,
          state.updatedAt || state.config?.updatedAt,
          state,
          'lots du concours'
        );
        state.lots = lotsInput.map((item, idx) => ({ ...normalizeLot(item, idx), order: idx }));
        appendConcoursAudit(state, 'concours_lots_updated', actor, { count: state.lots.length });
        const savedState = await saveConcoursStateLocked(state);
        return { ok: true, version: savedState.version, updatedAt: savedState.updatedAt, lots: savedState.lots };
      });
    },

    async updateAdminConcoursQuiz(quizInput, actor = 'admin', meta = {}) {
      if (!Array.isArray(quizInput)) {
        const err = new Error('Liste de questions invalide.');
        err.status = 400;
        throw err;
      }
      return withStateLock(async () => {
        const state = await loadConcoursStateLocked();
        assertOptimisticVersion(
          meta,
          state.version || 1,
          state.updatedAt || state.config?.updatedAt,
          state,
          'questions du quiz'
        );
        state.quiz = quizInput
          .map((item, idx) => normalizeQuizQuestion(item, idx))
          .filter(q => q.questionFR && q.answersFR.length >= 2);
        appendConcoursAudit(state, 'concours_quiz_updated', actor, { count: state.quiz.length });
        const savedState = await saveConcoursStateLocked(state);
        return { ok: true, version: savedState.version, updatedAt: savedState.updatedAt, quiz: savedState.quiz };
      });
    },

    async setOrDrawAdminConcoursWinners(payload = {}, actor = 'admin') {
      return withStateLock(async () => {
        const state = await loadConcoursStateLocked();
        assertOptimisticVersion(
          payload,
          state.version || 1,
          state.updatedAt || state.config?.updatedAt,
          state,
          'résultats du concours'
        );
        const nowIso = new Date(getNow()).toISOString();

        if (payload.action === 'draw') {
          const visibleLots = state.lots
            .filter(l => l.visible !== false)
            .sort((a, b) => Number(a.order || 0) - Number(b.order || 0));
          const targetCount = Math.max(1, Math.min(20, Number(payload.count || visibleLots.length || 1)));
          const eligible = state.participants.filter(p => p.status !== 'disqualified' && (!state.config.requireQuiz || p.qualified || !state.quiz.length));
          const pool = eligible.length ? [...eligible] : [...state.participants.filter(p => p.status !== 'disqualified')];
          if (!pool.length) {
            const err = new Error('Aucun participant éligible pour le tirage au sort.');
            err.status = 400;
            throw err;
          }
          const drawn = [];
          const pickCount = Math.min(targetCount, pool.length);
          for (let i = 0; i < pickCount; i += 1) {
            const randIdx = crypto.randomInt(0, pool.length);
            const [winnerPart] = pool.splice(randIdx, 1);
            const lot = visibleLots[i] || visibleLots[0];
            drawn.push({
              id: `WIN-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
              participantId: winnerPart.id,
              displayName: winnerPart.name,
              city: winnerPart.city,
              prizeId: lot?.id || '',
              prizeNameFR: lot?.nameFR || `Prix #${i + 1}`,
              prizeNameEN: lot?.nameEN || lot?.nameFR || `Prize #${i + 1}`,
              rank: lot?.rank || (i === 0 ? 'first' : i === 1 ? 'second' : i === 2 ? 'third' : 'consolation'),
              publishedAt: nowIso
            });
          }
          state.winners = drawn;
          if (payload.publishResults !== undefined) {
            state.config.resultsPublished = Boolean(payload.publishResults);
          }
          appendConcoursAudit(state, 'concours_winners_drawn', actor, { count: drawn.length, published: state.config.resultsPublished });
        } else {
          if (Array.isArray(payload.winners)) {
            state.winners = payload.winners.map((w, idx) => {
              const part = state.participants.find(p => p.id === w.participantId);
              const lot = state.lots.find(l => l.id === w.prizeId);
              return {
                id: cleanStr(w.id, 64, `WIN-${idx + 1}-${crypto.randomBytes(2).toString('hex')}`),
                participantId: cleanStr(w.participantId, 64, ''),
                displayName: cleanStr(w.displayName || part?.name, 120, 'Lauréat Maison'),
                city: cleanStr(w.city || part?.city, 80, 'Douala'),
                prizeId: cleanStr(w.prizeId || lot?.id, 64, ''),
                prizeNameFR: cleanStr(w.prizeNameFR || lot?.nameFR, 160, 'Lot Prestige'),
                prizeNameEN: cleanStr(w.prizeNameEN || lot?.nameEN || w.prizeNameFR || lot?.nameFR, 160, 'Prestige Prize'),
                rank: cleanStr(w.rank || lot?.rank, 32, 'first'),
                publishedAt: nowIso
              };
            });
          }
          if (payload.resultsPublished !== undefined) {
            state.config.resultsPublished = Boolean(payload.resultsPublished);
          }
          appendConcoursAudit(state, 'concours_winners_updated', actor, {
            count: state.winners.length,
            resultsPublished: state.config.resultsPublished
          });
        }

        const savedState = await saveConcoursStateLocked(state);
        return {
          ok: true,
          version: savedState.version,
          updatedAt: savedState.updatedAt,
          winners: savedState.winners,
          resultsPublished: savedState.config.resultsPublished
        };
      });
    },

    async deleteAdminConcoursParticipant(participantId, actor = 'admin', meta = {}) {
      const targetId = cleanStr(participantId, 80);
      return withStateLock(async () => {
        const state = await loadConcoursStateLocked();
        assertOptimisticVersion(
          meta,
          state.version || 1,
          state.updatedAt || state.config?.updatedAt,
          state,
          'participants du concours'
        );
        const before = state.participants.length;
        state.participants = state.participants.filter(p => p.id !== targetId);
        state.winners = state.winners.filter(w => w.participantId !== targetId);
        if (state.participants.length === before) {
          return { ok: true, deleted: false, version: Number(state.version || 1) };
        }
        appendConcoursAudit(state, 'concours_participant_deleted', actor, { participantId: targetId });
        const savedState = await saveConcoursStateLocked(state);
        mirrorFirebaseBestEffort(`concours/participants/${targetId}`, null, {
          collectionName: 'concours',
          recordId: `participant_${targetId}`,
          operationType: 'delete'
        });
        return {
          ok: true,
          deleted: true,
          version: savedState.version,
          updatedAt: savedState.updatedAt,
          participantCount: savedState.participants.length
        };
      });
    },

    async exportConcoursParticipantsCsv() {
      return withStateLock(async () => {
        const state = await loadConcoursStateLocked();
        const header = ['ID', 'Nom', 'Téléphone', 'Email', 'Ville', 'Score', 'Total Questions', 'Éligible', 'Date'].map(csvCell).join(',');
        const lines = state.participants.map(p => [
          p.id,
          p.name,
          p.phone,
          p.email || '',
          p.city,
          p.score,
          p.totalQuestions,
          p.qualified ? 'Oui' : 'Non',
          p.createdAt
        ].map(csvCell).join(','));
        return `\uFEFF${[header, ...lines].join('\r\n')}`;
      });
    }
  };
}
