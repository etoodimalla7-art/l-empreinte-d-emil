import express from 'express';
import admin from 'firebase-admin';
import cryptoModule from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import {
  createPromoEngine,
  resolveNormalDeliveryFee,
  DEFAULT_DELIVERY_FEES,
  DEFAULT_QUARTIERS
} from './promo-engine.js';
import {
  createAccountContestService,
  CUSTOMER_SESSION_COOKIE
} from './account-contest-service.js';
import {
  CHRISTMAS_DRAFT_STORE_KEY,
  CHRISTMAS_PUBLISHED_STORE_KEY,
  DEFAULT_CHRISTMAS_THEME,
  normalizeChristmasTheme,
  computeChristmasEffectiveState,
  hasUnpublishedChristmasChanges
} from './christmas-theme-service.js';
import {
  createSyncService,
  SYNC_STORAGE_KEYS
} from './sync-service.js';
import {
  reconcileProductsAcrossDbs
} from './reconciliation-service.js';
import {
  extractMediaInventoryFromStore,
  decodeAndValidateBase64Asset
} from './media-migration.js';
import {
  createPricingService
} from './pricing-service.js';
import {
  DEFAULT_INSIGHTS_CONFIG,
  normalizeInsightsConfig,
  normalizePhoneDigits,
  validateReviewSubmission,
  computeStoreInsights,
  getComplementaryRecommendations
} from './store-insights-service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

/*
|--------------------------------------------------------------------------
| L'EMPREINTE D'EMIL — BACKEND / SERVER
|--------------------------------------------------------------------------
| Express
| Supabase
| Firebase Realtime Database
| OneSignal Push Notifications
|--------------------------------------------------------------------------
*/

const PORT = Number(process.env.PORT || 3000);

function getFirebaseDatabaseUrl() {
  const raw = String(process.env.FIREBASE_DATABASE_URL || process.env.FIREBASE_DB_URL || '').trim();
  const stripped = ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))
    ? raw.slice(1, -1).trim()
    : raw;
  return stripped || 'https://lempreinte-d-emil-default-rtdb.europe-west1.firebasedatabase.app';
}

const DATABASE_URL = getFirebaseDatabaseUrl();

const PROMO_BANNER_STORE_KEY = 'promoBanner';

const DEFAULT_PROMO_BANNER = Object.freeze({
  version: 1,
  visible: true,
  updatedAt: null,
  updatedBy: 'system',
  fr: Object.freeze({
    kicker: 'OFFRE SPÉCIALE',
    title: 'LIVRAISON GRATUITE',
    deadline: "Jusqu'au 2 janvier 2027",
    note: 'Réservée aux 10 premières commandes confirmées.',
    counterLabel: 'PLACES RESTANTES',
    endedTitle: 'OFFRE TERMINÉE',
    expiredDeadline: 'Offre clôturée le 2 janvier 2027',
    disabledDeadline: 'Offre temporairement suspendue',
    endedNote: 'Les tarifs de livraison standards sont en vigueur.',
    soldOutNote: 'Les 10 premières commandes confirmées ont été attribuées.',
    ariaLabel: 'Offre spéciale livraison gratuite'
  }),
  en: Object.freeze({
    kicker: 'SPECIAL OFFER',
    title: 'FREE DELIVERY',
    deadline: 'Until January 2, 2027',
    note: 'Reserved for the first 10 confirmed orders.',
    counterLabel: 'SLOTS LEFT',
    endedTitle: 'OFFER ENDED',
    expiredDeadline: 'Offer closed on January 2, 2027',
    disabledDeadline: 'Offer temporarily suspended',
    endedNote: 'Standard delivery rates are in effect.',
    soldOutNote: 'All 10 confirmed order slots have been claimed.',
    ariaLabel: 'Free delivery special offer'
  })
});

function sanitizeBannerText(value, maxLength, fallback) {
  if (value === undefined || value === null) return fallback;
  const cleaned = String(value)
    .replace(/[\u0000-\u001F\u007F<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, maxLength);
}

function normalizeBannerLocale(rawLocale, defaultLocale, prevLocale = {}) {
  const src = rawLocale && typeof rawLocale === 'object' ? rawLocale : {};
  const base = { ...defaultLocale, ...(prevLocale && typeof prevLocale === 'object' ? prevLocale : {}) };
  return {
    kicker: src.kicker !== undefined ? sanitizeBannerText(src.kicker, 80, '') : base.kicker,
    title: src.title !== undefined ? sanitizeBannerText(src.title, 120, '') : base.title,
    deadline: src.deadline !== undefined ? sanitizeBannerText(src.deadline, 120, '') : base.deadline,
    note: src.note !== undefined ? sanitizeBannerText(src.note, 240, '') : base.note,
    counterLabel: src.counterLabel !== undefined ? sanitizeBannerText(src.counterLabel, 60, '') : base.counterLabel,
    endedTitle: src.endedTitle !== undefined ? sanitizeBannerText(src.endedTitle, 120, '') : base.endedTitle,
    expiredDeadline: src.expiredDeadline !== undefined ? sanitizeBannerText(src.expiredDeadline, 120, '') : base.expiredDeadline,
    disabledDeadline: src.disabledDeadline !== undefined ? sanitizeBannerText(src.disabledDeadline, 120, '') : base.disabledDeadline,
    endedNote: src.endedNote !== undefined ? sanitizeBannerText(src.endedNote, 240, '') : base.endedNote,
    soldOutNote: src.soldOutNote !== undefined ? sanitizeBannerText(src.soldOutNote, 240, '') : base.soldOutNote,
    ariaLabel: src.ariaLabel !== undefined ? sanitizeBannerText(src.ariaLabel, 140, '') : base.ariaLabel
  };
}

function normalizePromoBannerConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    version: Math.max(1, Math.round(Number(src.version || 1) || 1)),
    visible: src.visible !== false,
    updatedAt: typeof src.updatedAt === 'string' && src.updatedAt.trim() ? src.updatedAt.trim() : null,
    updatedBy: typeof src.updatedBy === 'string' && src.updatedBy.trim() ? src.updatedBy.trim() : 'system',
    fr: normalizeBannerLocale(src.fr, DEFAULT_PROMO_BANNER.fr),
    en: normalizeBannerLocale(src.en, DEFAULT_PROMO_BANNER.en)
  };
}

function validatePromoBannerLocale(localeObj, langLabel) {
  if (!localeObj.title) {
    return `Le titre principal (${langLabel}) est obligatoire.`;
  }
  if (!localeObj.counterLabel) {
    return `Le libellé du compteur (${langLabel}) est obligatoire.`;
  }
  if (!localeObj.endedTitle) {
    return `Le titre de fin d'offre (${langLabel}) est obligatoire.`;
  }
  return null;
}

/*
|--------------------------------------------------------------------------
| SUPABASE
|--------------------------------------------------------------------------
*/

const SUPABASE_URL =
  String(process.env.SUPABASE_URL || '').trim();

const SUPABASE_SERVICE_ROLE_KEY =
  String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

const SUPABASE_TABLE =
  String(process.env.SUPABASE_TABLE || 'store_data').trim();

/*
|--------------------------------------------------------------------------
| ONESIGNAL
|--------------------------------------------------------------------------
*/

const ONESIGNAL_URL =
  'https://api.onesignal.com/notifications?c=push';

const ONESIGNAL_API_BASE =
  'https://api.onesignal.com';

const ONESIGNAL_APP_ID =
  String(process.env.ONESIGNAL_APP_ID || '').trim();

const ONESIGNAL_REST_API_KEY =
  String(process.env.ONESIGNAL_REST_API_KEY || '').trim();

/*
|--------------------------------------------------------------------------
| TEST SUBSCRIPTION
|--------------------------------------------------------------------------
*/

const ONESIGNAL_TEST_SUBSCRIPTION_ID =
  String(
    process.env.ONESIGNAL_TEST_SUBSCRIPTION_ID || ''
  ).trim();

const EVENTS_PATH =
  'storedData/pushEvents';

/*
|--------------------------------------------------------------------------
| UPLOAD
|--------------------------------------------------------------------------
*/

const MAX_UPLOAD_BYTES =
  2 * 1024 * 1024;

/*
|--------------------------------------------------------------------------
| UTILS
|--------------------------------------------------------------------------
*/

function requiredEnv(name) {
  const value = process.env[name];

  if (!value || !String(value).trim()) {
    throw new Error(
      `Variable d’environnement manquante : ${name}`
    );
  }

  return String(value).trim();
}

/*
|--------------------------------------------------------------------------
| FIREBASE PRIVATE KEY
|--------------------------------------------------------------------------
*/

function normalizePrivateKey(rawValue) {
  let key = String(rawValue || '')
    .replace(/^\uFEFF/, '')
    .trim();

  if (
    key.startsWith('"') &&
    key.endsWith('"')
  ) {
    try {
      const parsed =
        JSON.parse(key);

      if (
        typeof parsed === 'string'
      ) {
        key = parsed;
      }
    } catch {
      key =
        key.slice(1, -1);
    }
  }

  key = key
    .replace(/\\+r\\+n/g, '\n')
    .replace(/\\+n/g, '\n')
    .replace(/\\+r/g, '\n')
    .replace(/[\t ]+$/gm, '')
    .trim();

  const begin =
    '-----BEGIN PRIVATE KEY-----';

  const end =
    '-----END PRIVATE KEY-----';

  const beginIndex =
    key.indexOf(begin);

  const endIndex =
    key.indexOf(end);

  if (
    beginIndex < 0 ||
    endIndex < 0 ||
    endIndex <= beginIndex
  ) {
    throw new Error(
      'Clé Firebase invalide : délimiteurs PEM absents ou mal ordonnés.'
    );
  }

  key =
    key
      .slice(
        beginIndex,
        endIndex + end.length
      )
      .trim();

  try {
    cryptoModule.createPrivateKey({
      key,
      format: 'pem',
      type: 'pkcs8'
    });
  } catch (error) {
    throw new Error(
      `Clé Firebase illisible ou tronquée : ${error.message}`
    );
  }

  return key;
}

/*
|--------------------------------------------------------------------------
| FIREBASE SERVICE ACCOUNT
|--------------------------------------------------------------------------
*/

function parseServiceAccountJson() {
  const raw =
    requiredEnv(
      'FIREBASE_SERVICE_ACCOUNT_JSON'
    );

  let json = raw;

  if (
    raw.startsWith('"') &&
    raw.endsWith('"')
  ) {
    try {
      json =
        JSON.parse(raw);
    } catch {
      // Parsing direct ci-dessous.
    }
  }

  try {
    const account =
      JSON.parse(json);

    if (
      !account ||
      typeof account !== 'object'
    ) {
      throw new Error(
        'objet JSON attendu'
      );
    }

    return account;
  } catch (error) {
    throw new Error(
      `FIREBASE_SERVICE_ACCOUNT_JSON invalide : ${error.message}`
    );
  }
}

/*
|--------------------------------------------------------------------------
| FIREBASE CREDENTIAL
|--------------------------------------------------------------------------
*/

function buildFirebaseCredential() {
  const account =
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim()
      ? parseServiceAccountJson()
      : {
          project_id:
            requiredEnv(
              'FIREBASE_PROJECT_ID'
            ),

          client_email:
            requiredEnv(
              'FIREBASE_CLIENT_EMAIL'
            ),

          private_key:
            requiredEnv(
              'FIREBASE_PRIVATE_KEY'
            )
        };

  const projectId =
    String(
      account.project_id ||
      account.projectId ||
      ''
    ).trim();

  const clientEmail =
    String(
      account.client_email ||
      account.clientEmail ||
      ''
    ).trim();

  const privateKey =
    normalizePrivateKey(
      account.private_key ||
      account.privateKey
    );

  if (
    !projectId ||
    !clientEmail
  ) {
    throw new Error(
      'Le compte de service Firebase doit contenir project_id et client_email.'
    );
  }

  return admin.credential.cert({
    projectId,
    clientEmail,
    privateKey
  });
}

/*
|--------------------------------------------------------------------------
| FIREBASE ADMIN
|--------------------------------------------------------------------------
*/

function initFirebaseAdmin() {
  if (admin.apps.length) {
    return admin.app();
  }

  return admin.initializeApp({
    credential:
      buildFirebaseCredential(),

    databaseURL:
      getFirebaseDatabaseUrl()
  });
}

/*
|--------------------------------------------------------------------------
| SUPABASE
|--------------------------------------------------------------------------
*/

function stripEnvQuotes(raw) {
  let v = String(raw || '').trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1).trim();
  }
  return v;
}

function decodeJwtPayloadSafe(token) {
  const parts = String(token || '').trim().split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const parsed = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function formatSupabaseError(error) {
  if (!error) return 'Erreur Supabase inconnue';
  const msg = String(error.message || error.details || error || 'Erreur Supabase');
  const causeCode = String(error.code || error?.cause?.code || '').trim();
  const causeMsg = String(error?.cause?.message || '').trim();
  if (causeCode && !msg.includes(causeCode)) {
    return `${msg} (${causeCode})`;
  }
  if (causeMsg && !msg.includes(causeMsg) && !/https?:\/\//i.test(causeMsg)) {
    return `${msg} (${causeMsg})`;
  }
  return msg;
}

let __supaInvalidUrlWarned = false;
function getSupabaseClient() {
  let url = stripEnvQuotes(process.env.SUPABASE_URL);
  const key = stripEnvQuotes(process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (!url || !key) {
    return null;
  }
  url = url.replace(/\/rest\/v1\/?$/i, '').replace(/\/+$/, '');
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('Protocole URL invalide');
    }
  } catch (err) {
    if (!__supaInvalidUrlWarned) {
      __supaInvalidUrlWarned = true;
      console.warn('[Supabase] SUPABASE_URL invalide, client désactivé:', err?.message || 'URL invalide');
    }
    return null;
  }

  return createClient(
    url,
    key,
    {
      auth: {
        persistSession: false,
        autoRefreshToken: false
      }
    }
  );
}

function hasFirebaseServiceAccount() {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim()) return true;
  return Boolean(
    process.env.FIREBASE_PROJECT_ID?.trim() &&
    process.env.FIREBASE_CLIENT_EMAIL?.trim() &&
    process.env.FIREBASE_PRIVATE_KEY?.trim()
  );
}

function getFirebaseAdminDbSafe() {
  if (!hasFirebaseServiceAccount()) return null;
  try {
    return initFirebaseAdmin().database();
  } catch {
    return null;
  }
}

/*
|--------------------------------------------------------------------------
| STORE PATH HELPERS
|--------------------------------------------------------------------------
*/

function storeKeyFromPath(pathValue) {
  let decoded =
    String(pathValue || '');

  try {
    decoded =
      decodeURIComponent(
        decoded
      );
  } catch {
    // Conserver la valeur brute.
  }

  const normalized =
    decoded
      .replace(
        /^\/+|\/+$/g,
        ''
      )
      .replace(
        /^storedData\//,
        ''
      );

  const parts =
    normalized
      .split('/')
      .filter(Boolean);

  return {
    key:
      parts.shift() || '',

    parts
  };
}

function setNestedValue(
  root,
  parts,
  value
) {
  if (!parts.length) {
    return value;
  }

  const next =
    root &&
    typeof root === 'object'
      ? structuredClone(root)
      : {};

  let cursor =
    next;

  parts
    .slice(0, -1)
    .forEach(part => {
      if (
        !cursor[part] ||
        typeof cursor[part] !==
          'object'
      ) {
        cursor[part] = {};
      }

      cursor =
        cursor[part];
    });

  cursor[
    parts.at(-1)
  ] = value;

  return next;
}

function getNestedValue(
  root,
  parts
) {
  return parts.reduce(
    (
      value,
      part
    ) =>
      value == null
        ? null
        : value[part],
    root
  );
}

function emptyStoreValue(
  pathValue
) {
  const {
    key,
    parts
  } =
    storeKeyFromPath(
      pathValue
    );

  if (parts.length) {
    return {};
  }

  const collectionKeys =
    new Set([
      'products',
      'categories',
      'reviews',
      'orders',
      'transactions',
      'payments',
      'lookbook',
      'promoCodes',
      'pushEvents',
      'customers'
    ]);

  return collectionKeys.has(key)
    ? []
    : {};
}

function neutralizeStoreValue(
  pathValue,
  value
) {
  return value === null ||
    value === undefined
    ? emptyStoreValue(
        pathValue
      )
    : value;
}

/*
|--------------------------------------------------------------------------
| STORE FACTORIES (Per-server instance: Supabase -> Firebase mirror -> Disk)
|--------------------------------------------------------------------------
*/

function isSupabaseFallbackableError(error) {
  if (!error) return false;
  if (error instanceof TypeError) return true;
  const code = String(error.code || error?.cause?.code || '').trim().toUpperCase();
  if (
    [
      'PGRST205',
      '42P01',
      'ECONNREFUSED',
      'ENOTFOUND',
      'ETIMEDOUT',
      'ECONNRESET',
      'EAI_AGAIN',
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_SOCKET'
    ].includes(code)
  ) {
    return true;
  }
  const msg = String(error.message || error.details || error || '');
  return /fetch failed|network|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN|socket hang up|CERT_|SSL|TLS|Could not find the table|relation .* does not exist|schema cache/i.test(
    msg
  );
}

function createInstanceStoreHelpers(options = {}) {
  const memoryStore = new Map();
  const storeFallbackFile = options.storeFallbackFile === false
    ? null
    : (options.storeFallbackFile || (options.promoStateFile
        ? path.join(path.dirname(options.promoStateFile), 'store-fallback.json')
        : path.resolve(process.cwd(), 'backend', 'data', 'store-fallback.json')));

  if (storeFallbackFile) {
    try {
      const raw = fsSync.readFileSync(storeFallbackFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, row] of Object.entries(parsed)) {
          if (k && row && typeof row === 'object') {
            memoryStore.set(k, row);
          }
        }
      }
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        console.warn('[Store] Lecture du cache disque local ignorée:', err.message);
      }
    }
  }

  let writeMutex = Promise.resolve();
  function withStoreWriteLock(fn) {
    const run = writeMutex.then(() => fn());
    writeMutex = run.catch(() => {});
    return run;
  }

  async function persistMemoryStoreToDisk() {
    if (!storeFallbackFile) return false;
    const obj = Object.fromEntries(memoryStore.entries());
    const dir = path.dirname(storeFallbackFile);
    await fs.mkdir(dir, { recursive: true });
    const tmpFile = `${storeFallbackFile}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmpFile, JSON.stringify(obj, null, 2), 'utf8');
    await fs.rename(tmpFile, storeFallbackFile);
    return true;
  }

  const getSupa = () => options.supabaseClient || getSupabaseClient();
  const getFbDb = () => options.firebaseAdminDb || getFirebaseAdminDbSafe();
  const getSync = () => (typeof options.getSyncService === 'function' ? options.getSyncService() : options.syncService || null);

  function extractFirebaseProductsArray(fbVal, syncSvc) {
    if (!fbVal || typeof fbVal !== 'object') return [];
    const list = Array.isArray(fbVal) ? fbVal : Object.values(fbVal);
    const byId = new Map();
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const id = cleanText(item.id ?? item.product_id, '');
      if (!id) continue;
      if (syncSvc && typeof syncSvc.isTombstoned === 'function' && syncSvc.isTombstoned('products', id)) continue;
      const version = syncSvc && typeof syncSvc.getEntityVersion === 'function'
        ? syncSvc.getEntityVersion('products', id)
        : 0;
      const imgs = (Array.isArray(item.imgs) ? item.imgs : (Array.isArray(item.images) ? item.images : []))
        .filter(u => typeof u === 'string' && u.trim());
      byId.set(id, {
        ...item,
        id,
        imgs,
        source: item.source || 'firebase',
        ...(version > 0 ? { version } : {})
      });
    }
    return [...byId.values()];
  }

  function filterTombstonedProductsIfNeeded(key, value, syncSvc) {
    if (key !== 'products' || !syncSvc || typeof syncSvc.isTombstoned !== 'function') return value;
    if (Array.isArray(value)) {
      return value.filter(p => p && p.id && !syncSvc.isTombstoned('products', String(p.id)));
    }
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value).filter(([, p]) => p && p.id && !syncSvc.isTombstoned('products', String(p.id)))
      );
    }
    return value;
  }

  async function readFallbackStoreValue(key, fbAdminDb) {
    const syncSvc = getSync();
    if (fbAdminDb) {
      try {
        const snap = await fbAdminDb.ref(`storedData/${key}`).once('value');
        const fbVal = snap.val();
        if (fbVal !== null && fbVal !== undefined) {
          if (key === 'products') {
            const list = extractFirebaseProductsArray(fbVal, syncSvc);
            if (list.length) {
              memoryStore.set(key, { key, value: list, updated_at: new Date().toISOString() });
              return list;
            }
          } else {
            memoryStore.set(key, { key, value: fbVal, updated_at: new Date().toISOString() });
            return fbVal;
          }
        }
      } catch (err) {
        console.warn(`[Store] Lecture Firebase fallback ignorée pour ${key}:`, err?.message || err);
      }
    }
    const entry = memoryStore.get(key);
    return filterTombstonedProductsIfNeeded(key, entry ? entry.value : null, syncSvc);
  }

  async function readStoreValue(pathValue) {
    const { key, parts } = storeKeyFromPath(pathValue);
    if (!key) return {};

    const client = getSupa();
    const fbAdminDb = getFbDb();
    const syncSvc = getSync();

    if (fbAdminDb) {
      try {
        const snap = await fbAdminDb.ref(`storedData/${key}`).once('value');
        const fbVal = snap.val();
        if (fbVal !== null && fbVal !== undefined) {
          if (key === 'products') {
            const list = extractFirebaseProductsArray(fbVal, syncSvc);
            if (list.length) {
              memoryStore.set(key, { key, value: list, updated_at: new Date().toISOString() });
              return neutralizeStoreValue(pathValue, getNestedValue(list, parts));
            }
          } else {
            memoryStore.set(key, { key, value: fbVal, updated_at: new Date().toISOString() });
            return neutralizeStoreValue(pathValue, getNestedValue(fbVal, parts));
          }
        }
      } catch (err) {
        console.warn(`[Store] Lecture Firebase prioritaire ignorée (${key}):`, err?.message || err);
      }
    }

    if (!client) {
      const storedValue = await readFallbackStoreValue(key, fbAdminDb);
      return neutralizeStoreValue(pathValue, getNestedValue(storedValue, parts));
    }

    try {
      const { data, error } = await client
        .from(SUPABASE_TABLE)
        .select('value')
        .eq('key', key)
        .maybeSingle();

      if (error) {
        throw error;
      }

      let storedValue = data?.value ?? null;
      if (storedValue === null || storedValue === undefined) {
        storedValue = await readFallbackStoreValue(key, fbAdminDb);
      }
      storedValue = filterTombstonedProductsIfNeeded(key, storedValue, syncSvc);

      return neutralizeStoreValue(pathValue, getNestedValue(storedValue, parts));
    } catch (error) {
      if (Boolean(options.supabaseClient) && !isSupabaseFallbackableError(error)) {
        throw error;
      }
      if (!isSupabaseFallbackableError(error)) {
        throw error;
      }
      console.warn(`[Store] Lecture Supabase dégradée (${key}) -> fallback Firebase/local:`, error?.message || error);
      const storedValue = await readFallbackStoreValue(key, fbAdminDb);
      return neutralizeStoreValue(pathValue, getNestedValue(storedValue, parts));
    }
  }

  async function writeLocalRecord(key, record) {
    if (storeFallbackFile) {
      let saved = false;
      await withStoreWriteLock(async () => {
        memoryStore.set(key, record);
        saved = await persistMemoryStoreToDisk();
      });
      return saved;
    }
    memoryStore.set(key, record);
    return false;
  }

  async function upsertSupabaseStoreKey(client, key, record) {
    const { data, error } = await client
      .from(SUPABASE_TABLE)
      .upsert(record, { onConflict: 'key' })
      .select('key,value,updated_at')
      .single();
    if (error) throw error;
    if (key === 'lookbook' && Array.isArray(record?.value)) {
      try {
        const rows = record.value.filter(e => e && e.id).map(entry => ({
          id: String(entry.id),
          title_fr: entry.titleFR || entry.title_fr || '',
          title_en: entry.titleEN || entry.title_en || '',
          description_fr: entry.descFR || entry.description_fr || '',
          description_en: entry.descEN || entry.description_en || '',
          video_url: entry.videoUrl || entry.video_url || null,
          video_type: entry.videoType || entry.video_type || 'direct',
          media_url: entry.mediaUrl || entry.media_url || null,
          thumbnail_url: entry.thumbnailUrl || entry.thumbnail_url || null,
          storage_path: entry.storagePath || entry.storage_path || null,
          active: entry.active !== false,
          legacy_data: entry
        }));
        if (rows.length) {
          await client.from('lookbook').upsert(rows, { onConflict: 'id' });
        }
      } catch (err) {
        console.warn('[Store] Miroir table lookbook ignoré:', err?.message || err);
      }
    } else if (key === 'categories' && Array.isArray(record?.value)) {
      try {
        const rows = record.value.filter(c => c && c.id).map((c, idx) => ({
          id: String(c.id),
          name_fr: c.nameFR || c.name_fr || c.name || '',
          name_en: c.nameEN || c.name_en || '',
          slogan_fr: c.sloganFR || c.slogan_fr || '',
          slogan_en: c.sloganEN || c.slogan_en || '',
          icon: c.icon || '',
          image_url: c.img || c.image || c.imageUrl || c.image_url || '',
          sort_order: idx,
          active: c.active !== false,
          legacy_data: c,
          updated_at: record.updated_at || new Date().toISOString()
        }));
        if (rows.length) {
          await client.from('categories').upsert(rows, { onConflict: 'id' });
        }
      } catch (err) {
        console.warn('[Store] Miroir table categories ignoré:', err?.message || err);
      }
    }
    return data;
  }

  async function upsertFirebaseStoreKey(fbAdminDb, key, value) {
    if (key === 'products') return false;
    await fbAdminDb.ref(`storedData/${key}`).set(value);
    return true;
  }

  async function writeStoreValue(pathValue, value, mode = 'set', metaOpts = {}) {
    const { key, parts } = storeKeyFromPath(pathValue);
    if (!key) {
      throw new Error('Clé de stockage obligatoire.');
    }

    let nextValue = value;
    if (parts.length || mode === 'update') {
      const current = await readStoreValue(key);
      if (parts.length) {
        nextValue = setNestedValue(current, parts, value);
      } else {
        nextValue = {
          ...(current && typeof current === 'object' ? current : {}),
          ...(value && typeof value === 'object' ? value : {})
        };
      }
    }

    const nowIso = new Date().toISOString();
    const client = getSupa();
    const fbAdminDb = getFbDb();
    const syncSvc = getSync();
    const record = {
      key,
      value: nextValue,
      updated_at: nowIso
    };

    if (syncSvc) {
      let supaResultData = null;
      let savedLocal = false;
      let hardSupaError = null;
      let fbSnapshotBefore = undefined;
      let fbExistedBefore = false;

      const syncRes = await syncSvc.executeDualWrite({
        collectionName: 'store_data',
        recordId: key,
        operationType: mode === 'update' ? 'patch' : 'upsert',
        payload: nextValue,
        sourceSystem: metaOpts.sourceSystem || 'backend',
        actor: metaOpts.actor || 'system',
        expectedVersion: metaOpts.expectedVersion ?? null,
        idempotencyKey: metaOpts.idempotencyKey ?? null,
        allowTombstoneOverride: true,
        applySupabase: client
          ? async () => {
              try {
                supaResultData = await upsertSupabaseStoreKey(client, key, record);
                return true;
              } catch (err) {
                if (!isSupabaseFallbackableError(err)) {
                  hardSupaError = err;
                  err.nonRetryable = true;
                }
                throw err;
              }
            }
          : null,
        applyFirebase: fbAdminDb && key !== 'products'
          ? async () => {
              try {
                const snap = await fbAdminDb.ref(`storedData/${key}`).once('value');
                fbSnapshotBefore = snap.val();
                fbExistedBefore = fbSnapshotBefore !== null && fbSnapshotBefore !== undefined;
              } catch (_) {}
              return upsertFirebaseStoreKey(fbAdminDb, key, nextValue);
            }
          : null,
        rollbackFirebase: fbAdminDb && key !== 'products'
          ? async () => {
              if (fbExistedBefore) {
                await fbAdminDb.ref(`storedData/${key}`).set(fbSnapshotBefore);
              } else {
                await fbAdminDb.ref(`storedData/${key}`).remove();
              }
            }
          : null,
        applyLocal: async () => {
          savedLocal = await writeLocalRecord(key, record);
          return true;
        }
      });

      if (hardSupaError) {
        throw hardSupaError;
      }

      if (!syncRes.ok) {
        // When only Supabase was configured (no Firebase) and failed with a transient/network error
        // while durable local disk store succeeded, preserve explicit degraded local fallback (as in F1).
        const onlySupaFallbackToDisk = Boolean(
          client &&
          !fbAdminDb &&
          storeFallbackFile &&
          savedLocal &&
          syncRes.persistence?.supabase?.error &&
          isSupabaseFallbackableError({ message: syncRes.persistence.supabase.error })
        );
        if (!onlySupaFallbackToDisk) {
          const err = new Error(syncRes.error || 'Persistance store_data échouée.');
          err.status = syncRes.status || 503;
          err.conflict = syncRes.status === 409;
          err.code = syncRes.code || null;
          err.currentVersion = syncRes.conflict?.targetVersion ?? syncSvc.getEntityVersion('store_data', key);
          err.syncResult = syncRes;
          throw err;
        }
      }

      memoryStore.set(key, record);
      if (typeof options.onStoreChange === 'function') {
        options.onStoreChange({ key, action: mode === 'update' ? 'patch' : 'upsert' });
      }
      return {
        ...(supaResultData || record),
        savedToSupabase: Boolean(syncRes.persistence?.supabase?.ok),
        savedToFirebase: Boolean(syncRes.persistence?.firebase?.ok),
        savedToLocalStore: Boolean(savedLocal && !syncRes.persistence?.supabase?.ok),
        operationId: syncRes.operationId,
        version: syncRes.version,
        syncStatus: syncRes.syncStatus,
        syncState: syncRes.syncState,
        outboxQueued: syncRes.outboxQueued || []
      };
    }

    // Legacy fallback path (when syncService is not injected)
    const writeLocalAndFirebaseFallback = async () => {
      const savedToLocalStore = await writeLocalRecord(key, record);
      let savedToFirebase = false;
      if (fbAdminDb && key !== 'products') {
        try {
          await fbAdminDb.ref(`storedData/${key}`).set(nextValue);
          savedToFirebase = true;
        } catch (err) {
          console.warn(`[Store] Miroir Firebase échoué pour ${key}:`, err?.message || err);
        }
      }
      return { savedToLocalStore, savedToFirebase };
    };

    if (!client) {
      const { savedToLocalStore, savedToFirebase } = await writeLocalAndFirebaseFallback();
      if (typeof options.onStoreChange === 'function') {
        options.onStoreChange({ key, action: mode === 'update' ? 'patch' : 'upsert' });
      }
      return { ...record, savedToSupabase: false, savedToFirebase, savedToLocalStore };
    }

    try {
      const data = await upsertSupabaseStoreKey(client, key, record);
      memoryStore.set(key, record);
      let savedToFirebase = false;
      if (fbAdminDb && key !== 'products') {
        try {
          await fbAdminDb.ref(`storedData/${key}`).set(nextValue);
          savedToFirebase = true;
        } catch (err) {
          console.warn(`[Store] Miroir Firebase échoué pour ${key}:`, err?.message || err);
        }
      }
      if (typeof options.onStoreChange === 'function') {
        options.onStoreChange({ key, action: mode === 'update' ? 'patch' : 'upsert' });
      }
      return { ...data, savedToSupabase: true, savedToFirebase, savedToLocalStore: false };
    } catch (error) {
      if (!isSupabaseFallbackableError(error)) {
        throw error;
      }
      console.warn(`[Store] Écriture Supabase dégradée (${key}) -> fallback Firebase/local:`, error?.message || error);
      const { savedToLocalStore, savedToFirebase } = await writeLocalAndFirebaseFallback();
      if (!savedToFirebase && !savedToLocalStore) {
        throw error;
      }
      if (typeof options.onStoreChange === 'function') {
        options.onStoreChange({ key, action: mode === 'update' ? 'patch' : 'upsert' });
      }
      return {
        ...record,
        savedToSupabase: false,
        savedToFirebase,
        savedToLocalStore,
        fallbackReason: error?.message || String(error)
      };
    }
  }

  async function deleteStoreValue(key, metaOpts = {}) {
    if (!key) throw new Error('Clé de stockage manquante.');
    const client = getSupa();
    const fbAdminDb = getFbDb();
    const syncSvc = getSync();
    const existingSnapshot = memoryStore.get(key)?.value ?? null;

    if (syncSvc) {
      let deletedLocal = false;
      const res = await syncSvc.executeDualDelete({
        collectionName: 'store_data',
        recordId: key,
        deletedBy: metaOpts.actor || 'admin',
        reason: metaOpts.reason || 'store_key_deleted',
        snapshot: existingSnapshot,
        applySupabaseDelete: client
          ? async () => {
              const { error } = await client.from(SUPABASE_TABLE).delete().eq('key', key);
              if (error) throw error;
              return true;
            }
          : null,
        applyFirebaseDelete: fbAdminDb && key !== 'products'
          ? async () => {
              await fbAdminDb.ref(`storedData/${key}`).remove();
              return true;
            }
          : null,
        applyLocalDelete: async () => {
          if (storeFallbackFile) {
            await withStoreWriteLock(async () => {
              memoryStore.delete(key);
              deletedLocal = await persistMemoryStoreToDisk();
            });
          } else {
            memoryStore.delete(key);
          }
          return true;
        }
      });

      if (!res.ok) {
        const onlySupaFallbackToDisk = Boolean(
          client &&
          !fbAdminDb &&
          storeFallbackFile &&
          deletedLocal &&
          res.persistence?.supabase?.error &&
          isSupabaseFallbackableError({ message: res.persistence.supabase.error })
        );
        if (!onlySupaFallbackToDisk) {
          const err = new Error(res.error || 'Suppression impossible.');
          err.status = res.status || 503;
          throw err;
        }
      }
      if (typeof options.onStoreChange === 'function') {
        options.onStoreChange({ key, action: 'delete' });
      }
      return res;
    }

    let deletedLocal = false;
    if (storeFallbackFile) {
      await withStoreWriteLock(async () => {
        memoryStore.delete(key);
        deletedLocal = await persistMemoryStoreToDisk();
      });
    } else {
      memoryStore.delete(key);
    }
    if (fbAdminDb && key !== 'products') {
      await fbAdminDb.ref(`storedData/${key}`).remove().catch(() => {});
    }
    if (!client) {
      if (typeof options.onStoreChange === 'function') {
        options.onStoreChange({ key, action: 'delete' });
      }
      return;
    }
    try {
      const { error } = await client.from(SUPABASE_TABLE).delete().eq('key', key);
      if (error) throw error;
    } catch (error) {
      if (!isSupabaseFallbackableError(error) || !deletedLocal) {
        throw error;
      }
      console.warn(`[Store] Suppression Supabase dégradée (${key}):`, error?.message || error);
    }
    if (typeof options.onStoreChange === 'function') {
      options.onStoreChange({ key, action: 'delete' });
    }
  }

  return {
    memoryStore,
    readStoreValue,
    writeStoreValue,
    deleteStoreValue,
    upsertSupabaseStoreKey,
    upsertFirebaseStoreKey,
    getSupa,
    getFbDb
  };
}

/*
|--------------------------------------------------------------------------
| TEXT
|--------------------------------------------------------------------------
*/

function cleanText(
  value,
  fallback = ''
) {
  return typeof value ===
    'string' &&
    value.trim()
    ? value.trim()
    : fallback;
}

/*
|--------------------------------------------------------------------------
| PRODUCT
|--------------------------------------------------------------------------
*/

function eventProduct(
  eventData
) {
  return eventData?.product &&
    typeof eventData.product ===
      'object'
    ? eventData.product
    : eventData;
}

/*
|--------------------------------------------------------------------------
| IMAGE URL
|--------------------------------------------------------------------------
*/

function getNotificationImage(
  eventData
) {
  const product =
    eventProduct(
      eventData
    );

  const candidates = [
    eventData?.image,

    eventData?.imageUrl,

    product?.image,

    product?.imageUrl,

    Array.isArray(
      product?.imgs
    )
      ? product.imgs[0]
      : ''
  ];

  for (
    const candidate
    of candidates
  ) {
    const value =
      cleanText(
        candidate
      );

    if (
      value &&
      /^https?:\/\//i.test(
        value
      )
    ) {
      return value;
    }
  }

  return '';
}

/*
|--------------------------------------------------------------------------
| SUBSCRIPTION IDS
|--------------------------------------------------------------------------
*/

function getSubscriptionIds(
  eventData = {}
) {
  const ids = [];

  const add =
    value => {
      if (
        typeof value !==
        'string'
      ) {
        return;
      }

      const cleaned =
        value.trim();

      if (!cleaned) {
        return;
      }

      if (
        !ids.includes(
          cleaned
        )
      ) {
        ids.push(
          cleaned
        );
      }
    };

  if (
    Array.isArray(
      eventData.subscriptionIds
    )
  ) {
    eventData.subscriptionIds
      .forEach(add);
  }

  if (
    Array.isArray(
      eventData.subscription_ids
    )
  ) {
    eventData.subscription_ids
      .forEach(add);
  }

  add(
    eventData.subscriptionId
  );

  add(
    eventData.subscription_id
  );

  if (
    ids.length === 0 &&
    ONESIGNAL_TEST_SUBSCRIPTION_ID
  ) {
    add(
      ONESIGNAL_TEST_SUBSCRIPTION_ID
    );
  }

  return ids;
}

/*
|--------------------------------------------------------------------------
| ONESIGNAL SUBSCRIPTION API
|--------------------------------------------------------------------------
|
| This verifies the Subscription before sending.
|
| We first resolve:
|
| Subscription ID
|       ↓
| OneSignal User identity
|       ↓
| OneSignal User
|       ↓
| subscriptions[]
|
|--------------------------------------------------------------------------
*/

async function getOneSignalSubscription(
  subscriptionId
) {
  const appId =
    requiredEnv(
      'ONESIGNAL_APP_ID'
    );

  const apiKey =
    requiredEnv(
      'ONESIGNAL_REST_API_KEY'
    );

  const cleanedId =
    cleanText(
      subscriptionId
    );

  if (!cleanedId) {
    const error =
      new Error(
        'Subscription ID OneSignal manquant.'
      );

    error.code =
      'ONESIGNAL_SUBSCRIPTION_ID_MISSING';

    throw error;
  }

  /*
  |--------------------------------------------------------------------------
  | STEP 1 — FIND USER ID FROM SUBSCRIPTION
  |--------------------------------------------------------------------------
  */

  const identityUrl =
    `${ONESIGNAL_API_BASE}/apps/${encodeURIComponent(
      appId
    )}/subscriptions/${encodeURIComponent(
      cleanedId
    )}/user/identity`;

  const identityResponse =
    await fetch(
      identityUrl,
      {
        method:
          'GET',

        headers: {
          Authorization:
            `Key ${apiKey}`,

          Accept:
            'application/json'
        }
      }
    );

  const identityText =
    await identityResponse.text();

  let identityData =
    {};

  try {
    identityData =
      identityText
        ? JSON.parse(
            identityText
          )
        : {};
  } catch {
    identityData = {
      raw:
        identityText
    };
  }

  if (
    !identityResponse.ok
  ) {
    const error =
      new Error(
        `OneSignal subscription identity HTTP ${identityResponse.status}: ${JSON.stringify(
          identityData
        )}`
      );

    error.status =
      identityResponse.status;

    error.details =
      identityData;

    throw error;
  }

  const oneSignalId =
    cleanText(
      identityData?.identity
        ?.onesignal_id
    );

  if (!oneSignalId) {
    const error =
      new Error(
        `Impossible de trouver le OneSignal ID pour la Subscription ${cleanedId}.`
      );

    error.code =
      'ONESIGNAL_USER_ID_NOT_FOUND';

    error.details =
      identityData;

    throw error;
  }

  /*
  |--------------------------------------------------------------------------
  | STEP 2 — FETCH USER
  |--------------------------------------------------------------------------
  */

  const userUrl =
    `${ONESIGNAL_API_BASE}/apps/${encodeURIComponent(
      appId
    )}/users/by/onesignal_id/${encodeURIComponent(
      oneSignalId
    )}`;

  const userResponse =
    await fetch(
      userUrl,
      {
        method:
          'GET',

        headers: {
          Authorization:
            `Key ${apiKey}`,

          Accept:
            'application/json'
        }
      }
    );

  const userText =
    await userResponse.text();

  let userData =
    {};

  try {
    userData =
      userText
        ? JSON.parse(
            userText
          )
        : {};
  } catch {
    userData = {
      raw:
        userText
    };
  }

  if (!userResponse.ok) {
    const error =
      new Error(
        `OneSignal user HTTP ${userResponse.status}: ${JSON.stringify(
          userData
        )}`
      );

    error.status =
      userResponse.status;

    error.details =
      userData;

    throw error;
  }

  const subscriptions =
    Array.isArray(
      userData?.subscriptions
    )
      ? userData.subscriptions
      : [];

  const subscription =
    subscriptions.find(
      item =>
        item &&
        String(
          item.id || ''
        ).trim() ===
          cleanedId
    );

  if (!subscription) {
    const error =
      new Error(
        `La Subscription ${cleanedId} n'existe pas dans les subscriptions du User OneSignal ${oneSignalId}.`
      );

    error.code =
      'ONESIGNAL_SUBSCRIPTION_NOT_FOUND';

    error.details = {
      requestedSubscriptionId:
        cleanedId,

      oneSignalId,

      subscriptions
    };

    throw error;
  }

  /*
  |--------------------------------------------------------------------------
  | APP VALIDATION
  |--------------------------------------------------------------------------
  */

  const subscriptionAppId =
    cleanText(
      subscription.app_id
    );

  if (
    subscriptionAppId &&
    subscriptionAppId !==
      appId
  ) {
    const error =
      new Error(
        `La Subscription ${cleanedId} appartient à l'App OneSignal ${subscriptionAppId}, pas à ${appId}.`
      );

    error.code =
      'ONESIGNAL_APP_ID_MISMATCH';

    error.details = {
      subscriptionAppId,

      configuredAppId:
        appId,

      subscriptionId:
        cleanedId
    };

    throw error;
  }

  /*
  |--------------------------------------------------------------------------
  | ENABLED VALIDATION
  |--------------------------------------------------------------------------
  */

  const enabled =
    subscription.enabled === true;

  if (!enabled) {
    const error =
      new Error(
        `La Subscription OneSignal ${cleanedId} existe mais elle n'est pas active (enabled=false).`
      );

    error.code =
      'ONESIGNAL_SUBSCRIPTION_DISABLED';

    error.details =
      subscription;

    throw error;
  }

  /*
  |--------------------------------------------------------------------------
  | PUSH CHANNEL VALIDATION
  |--------------------------------------------------------------------------
  */

  const type =
    cleanText(
      subscription.type
    );

  const pushTypes =
    new Set([
      'ChromePush',
      'FirefoxPush',
      'SafariPush',
      'WindowsPush',
      'iOSPush',
      'AndroidPush',
      'HuaweiPush',
      'FireOSPush'
    ]);

  if (
    type &&
    !pushTypes.has(
      type
    )
  ) {
    const error =
      new Error(
        `La Subscription ${cleanedId} n'est pas une Subscription Push. Type reçu: ${type}`
      );

    error.code =
      'ONESIGNAL_NOT_PUSH_SUBSCRIPTION';

    error.details =
      subscription;

    throw error;
  }

  return {
    appId,

    subscriptionId:
      cleanedId,

    oneSignalId,

    subscription,

    user:
      userData
  };
}

/*
|--------------------------------------------------------------------------
| ONESIGNAL PAYLOAD
|--------------------------------------------------------------------------
*/

function notificationPayload(
  eventData = {}
) {
  const product =
    eventProduct(
      eventData
    );

  const title =
    cleanText(
      eventData?.title,

      cleanText(
        product?.title,

        cleanText(
          product?.nameFR,

          cleanText(
            product?.name,
            'Nouvelle signature disponible'
          )
        )
      )
    );

  const body =
    cleanText(
      eventData?.body,

      cleanText(
        product?.body,

        `Découvrez ${title} chez L’Empreinte d’Emil.`
      )
    );

  const image =
    getNotificationImage(
      eventData
    );

  const url =
    cleanText(
      eventData?.url,

      'https://l-empreinte-d-emil-1.onrender.com/'
    );

  /*
  |--------------------------------------------------------------------------
  | FIND TARGET
  |--------------------------------------------------------------------------
  */

  const subscriptionIds =
    getSubscriptionIds(
      eventData
    );

  const explicitSubscriptionId =
    cleanText(
      eventData?.subscriptionId ||
      eventData?.subscription_id
    );

  const subscriptionId =
    explicitSubscriptionId ||
    subscriptionIds[0] ||
    '';

  /*
  |--------------------------------------------------------------------------
  | BASE PAYLOAD
  |--------------------------------------------------------------------------
  */

  const payload = {
    app_id:
      requiredEnv(
        'ONESIGNAL_APP_ID'
      ),

    target_channel:
      'push',

    headings: {
      en:
        title,

      fr:
        title
    },

    contents: {
      en:
        body,

      fr:
        body
    },

    url,

    data: {
      type:
        cleanText(
          eventData?.type,
          'new-product'
        ),

      productId:
        cleanText(
          eventData?.productId,
          cleanText(
            product?.id
          )
        ),

      image:
        image || ''
    }
  };

  /*
  |--------------------------------------------------------------------------
  | IMAGE
  |--------------------------------------------------------------------------
  */

  if (image) {
    payload.big_picture =
      image;

    payload.chrome_web_image =
      image;

    payload.large_icon =
      image;
  }

  /*
  |--------------------------------------------------------------------------
  | TARGETING
  |--------------------------------------------------------------------------
  |
  | IMPORTANT:
  |
  | We NEVER send:
  |
  | include_subscription_ids
  | AND
  | included_segments
  |
  | together.
  |
  |--------------------------------------------------------------------------
  */

  if (subscriptionId) {
    payload.include_subscription_ids =
      [
        subscriptionId
      ];
  } else {
    /*
     * If no individual Subscription ID was supplied,
     * send to the standard subscribed audience.
     */
    payload.included_segments =
      [
        'Subscribed Users'
      ];
  }

  return payload;
}

/*
|--------------------------------------------------------------------------
| SEND ONESIGNAL
|--------------------------------------------------------------------------
*/

async function sendOneSignalNotification(
  eventData = {}
) {
  const appId =
    requiredEnv(
      'ONESIGNAL_APP_ID'
    );

  const apiKey =
    requiredEnv(
      'ONESIGNAL_REST_API_KEY'
    );

  /*
  |--------------------------------------------------------------------------
  | RESOLVE TARGET
  |--------------------------------------------------------------------------
  */

  const subscriptionIds =
    getSubscriptionIds(
      eventData
    );

  const targetSubscriptionId =
    subscriptionIds[0] ||
    '';

  /*
  |--------------------------------------------------------------------------
  | VALIDATE SPECIFIC SUBSCRIPTION
  |--------------------------------------------------------------------------
  */

  let verifiedSubscription =
    null;

  if (
    targetSubscriptionId
  ) {
    console.log(
      '[OneSignal] Vérification de la Subscription:',
      targetSubscriptionId
    );

    verifiedSubscription =
      await getOneSignalSubscription(
        targetSubscriptionId
      );

    console.log(
      '[OneSignal] Subscription vérifiée:',
      {
        subscriptionId:
          verifiedSubscription.subscriptionId,

        oneSignalId:
          verifiedSubscription.oneSignalId,

        type:
          verifiedSubscription.subscription?.type,

        enabled:
          verifiedSubscription.subscription?.enabled
      }
    );
  }

  /*
  |--------------------------------------------------------------------------
  | CREATE PAYLOAD
  |--------------------------------------------------------------------------
  */

  const payload =
    notificationPayload(
      eventData
    );

  /*
  |--------------------------------------------------------------------------
  | SAFETY CHECK
  |--------------------------------------------------------------------------
  */

  const hasSubscriptionTarget =
    Array.isArray(
      payload.include_subscription_ids
    ) &&
    payload.include_subscription_ids.length >
      0;

  const hasSegmentTarget =
    Array.isArray(
      payload.included_segments
    ) &&
    payload.included_segments.length >
      0;

  if (
    hasSubscriptionTarget &&
    hasSegmentTarget
  ) {
    const error =
      new Error(
        'Configuration OneSignal invalide : include_subscription_ids et included_segments ne peuvent pas être utilisés ensemble.'
      );

    error.code =
      'ONESIGNAL_MULTIPLE_TARGETING_METHODS';

    throw error;
  }

  if (
    !hasSubscriptionTarget &&
    !hasSegmentTarget
  ) {
    const error =
      new Error(
        'Aucun destinataire OneSignal.'
      );

    error.code =
      'NO_ONESIGNAL_TARGET';

    throw error;
  }

  /*
  |--------------------------------------------------------------------------
  | FORCE PUSH CHANNEL
  |--------------------------------------------------------------------------
  */

  payload.target_channel =
    'push';

  /*
  |--------------------------------------------------------------------------
  | LOG
  |--------------------------------------------------------------------------
  */

  console.log(
    '[OneSignal] Envoi notification',
    {
      appId,

      target:
        payload.include_subscription_ids ||
        payload.included_segments,

      targetChannel:
        payload.target_channel,

      title:
        payload.headings?.fr,

      body:
        payload.contents?.fr
    }
  );

  /*
  |--------------------------------------------------------------------------
  | DEBUG PAYLOAD
  |--------------------------------------------------------------------------
  |
  | The API key is NEVER logged.
  |
  |--------------------------------------------------------------------------
  */

  console.log(
    '[OneSignal] Payload envoyé:',
    JSON.stringify(
      payload,
      null,
      2
    )
  );

  /*
  |--------------------------------------------------------------------------
  | SEND
  |--------------------------------------------------------------------------
  */

  let response;

  try {
    response =
      await fetch(
        ONESIGNAL_URL,
        {
          method:
            'POST',

          headers: {
            Authorization:
              `Key ${apiKey}`,

            'Content-Type':
              'application/json',

            Accept:
              'application/json',

            /*
             * OneSignal recommends this header
             * for partner integrations.
             */
            'OneSignal-Usage':
              'LEmpreinteDEmil | Partner Integration'
          },

          body:
            JSON.stringify(
              payload
            )
        }
      );
  } catch (error) {
    const networkError =
      new Error(
        `Impossible de contacter OneSignal: ${error?.message || error}`
      );

    networkError.code =
      'ONESIGNAL_NETWORK_ERROR';

    networkError.cause =
      error;

    throw networkError;
  }

  /*
  |--------------------------------------------------------------------------
  | READ RESPONSE
  |--------------------------------------------------------------------------
  */

  const responseText =
    await response.text();

  let responseData =
    {};

  try {
    responseData =
      responseText
        ? JSON.parse(
            responseText
          )
        : {};
  } catch {
    responseData = {
      raw:
        responseText
    };
  }

  /*
  |--------------------------------------------------------------------------
  | ERROR HTTP
  |--------------------------------------------------------------------------
  */

  if (!response.ok) {
    const error =
      new Error(
        `OneSignal HTTP ${response.status}: ${
          responseData?.errors
            ? JSON.stringify(
                responseData.errors
              )
            : responseText
        }`
      );

    error.status =
      response.status;

    error.details =
      responseData;

    console.error(
      '[OneSignal] API ERROR:',
      {
        status:
          response.status,

        details:
          responseData
      }
    );

    throw error;
  }

  /*
  |--------------------------------------------------------------------------
  | IMPORTANT SUCCESS VALIDATION
  |--------------------------------------------------------------------------
  |
  | OneSignal documentation:
  |
  | HTTP 200 + id
  |     = message created
  |
  | HTTP 200 + NO id
  |     = message NOT created
  |
  |--------------------------------------------------------------------------
  */

  const notificationId =
    cleanText(
      responseData?.id
    );

  if (!notificationId) {
    const error =
      new Error(
        `OneSignal a accepté la requête HTTP ${response.status}, mais n'a créé aucun message. Réponse complète: ${JSON.stringify(
          responseData
        )}`
      );

    error.status =
      502;

    error.code =
      'ONESIGNAL_NO_MESSAGE_ID';

    error.details =
      responseData;

    console.error(
      '[OneSignal] Aucun Message ID retourné:',
      responseData
    );

    throw error;
  }

  /*
  |--------------------------------------------------------------------------
  | REAL SUCCESS
  |--------------------------------------------------------------------------
  */

  console.log(
    '[OneSignal] MESSAGE CRÉÉ AVEC SUCCÈS:',
    {
      notificationId,

      subscriptionId:
        verifiedSubscription
          ?.subscriptionId ||
        targetSubscriptionId ||
        null,

      oneSignalId:
        verifiedSubscription
          ?.oneSignalId ||
        null
    }
  );

  return {
    ...responseData,

    id:
      notificationId,

    notificationId,

    subscriptionId:
      verifiedSubscription
        ?.subscriptionId ||
      targetSubscriptionId ||
      null,

    oneSignalId:
      verifiedSubscription
        ?.oneSignalId ||
      null
  };
}

/*
|--------------------------------------------------------------------------
| FIREBASE PUSH EVENTS
|--------------------------------------------------------------------------
*/

async function claimEvent(
  eventRef
) {
  const result =
    await eventRef.transaction(
      current => {
        if (
          !current ||
          current.processed === true ||
          current.processing === true
        ) {
          return;
        }

        return {
          ...current,

          processing:
            true,

          processingAt:
            admin.database
              .ServerValue
              .TIMESTAMP
        };
      }
    );

  return result.committed
    ? result.snapshot.val()
    : null;
}

/*
|--------------------------------------------------------------------------
| PROCESS PUSH EVENT
|--------------------------------------------------------------------------
*/

async function processPushEvent(
  snapshot
) {
  const eventRef =
    snapshot.ref;

  const eventId =
    snapshot.key;

  try {
    const eventData =
      await claimEvent(
        eventRef
      );

    if (!eventData) {
      console.log(
        `[Push] Événement ${eventId} déjà traité ou en cours.`
      );

      return;
    }

    console.log(
      `[Push] Traitement ${eventId}`
    );

    const result =
      await sendOneSignalNotification(
        eventData
      );

    await eventRef.update({
      processed:
        true,

      processing:
        false,

      processedAt:
        admin.database
          .ServerValue
          .TIMESTAMP,

      oneSignalNotificationId:
        result.id ||
        null,

      lastError:
        null
    });

    console.log(
      `[Push] Notification OneSignal créée pour ${eventId}: ${result.id}`
    );
  } catch (error) {
    console.error(
      `[Push] Échec pour ${eventId}:`,
      error?.details ||
        error
    );

    try {
      await eventRef.update({
        processing:
          false,

        processed:
          false,

        lastError:
          String(
            error?.message ||
              error
          ).slice(
            0,
            2000
          ),

        lastErrorAt:
          admin.database
            .ServerValue
            .TIMESTAMP
      });
    } catch (
      updateError
    ) {
      console.error(
        '[Push] Impossible d’enregistrer l’erreur:',
        updateError
      );
    }
  }
}

/*
|--------------------------------------------------------------------------
| FIREBASE PUSH EVENT LISTENER
|--------------------------------------------------------------------------
*/

function startPushEventListener(
  db
) {
  const eventsRef =
    db.ref(
      EVENTS_PATH
    );

  eventsRef.on(
    'child_added',

    snapshot => {
      processPushEvent(
        snapshot
      ).catch(
        error => {
          console.error(
            `[Push] Erreur non interceptée pour ${snapshot.key}:`,
            error
          );
        }
      );
    },

    error => {
      console.error(
        `[Firebase] Listener ${EVENTS_PATH} interrompu:`,
        error
      );
    }
  );

  console.log(
    `[Firebase] Listener actif sur ${EVENTS_PATH}`
  );
}

/*
|--------------------------------------------------------------------------
| IMAGE VALIDATION
|--------------------------------------------------------------------------
*/

function hasValidImageMagicBytes(buffer, mime) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  if (mime === 'image/jpeg') {
    return buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF;
  }
  if (mime === 'image/png') {
    return (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4E &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0D &&
      buffer[5] === 0x0A &&
      buffer[6] === 0x1A &&
      buffer[7] === 0x0A
    );
  }
  if (mime === 'image/webp') {
    return (
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

function sanitizeStorageSegment(value, fallback = 'general') {
  const cleaned = String(value || '')
    .trim()
    .replace(/\.\.+/g, '-')
    .replace(/[^a-z0-9._-]+/gi, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 64);
  return cleaned || fallback;
}

function mimeToExt(mime) {
  if (mime === 'image/png') return 'png';
  if (mime === 'image/webp') return 'webp';
  return 'jpg';
}

function parseValidatedBase64Image(value) {
  const dataUrl = String(value || '').trim();
  const match = dataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=_-]+)$/i);
  if (!match) {
    throw new Error('Image invalide : data URL JPEG, PNG ou WebP attendue.');
  }

  const mime = match[1].toLowerCase();
  const normalizedPayload = match[2].replace(/-/g, '+').replace(/_/g, '/');
  const buffer = Buffer.from(normalizedPayload, 'base64');

  if (!buffer.length || buffer.length > MAX_UPLOAD_BYTES) {
    throw new Error('Image trop volumineuse : maximum 2 Mo après compression.');
  }

  if (!hasValidImageMagicBytes(buffer, mime)) {
    throw new Error('Contenu binaire invalide : le fichier ne correspond pas à une image JPEG, PNG ou WebP.');
  }

  return {
    dataUrl: `data:${mime};base64,${normalizedPayload}`,
    mime,
    buffer,
    ext: mimeToExt(mime)
  };
}

function validateBase64Image(value) {
  return parseValidatedBase64Image(value).dataUrl;
}

function extractSupabaseStorageObjectPath(publicUrl, bucket) {
  try {
    const raw = String(publicUrl || '').trim();
    if (!raw) return null;
    const parsed = new URL(raw);
    const configuredUrl = String(process.env.SUPABASE_URL || '').trim();
    if (configuredUrl) {
      const expectedHost = new URL(configuredUrl).host;
      if (parsed.host !== expectedHost) return null;
    }
    const marker = `/storage/v1/object/public/${bucket}/`;
    const idx = parsed.pathname.indexOf(marker);
    if (idx === -1) return null;
    const rel = decodeURIComponent(parsed.pathname.slice(idx + marker.length)).replace(/^\/+/, '');
    if (!rel || rel.includes('..') || rel.startsWith('/')) return null;
    return rel;
  } catch {
    return null;
  }
}

function buildSupabaseProductRow(p) {
  const listVal = val => Array.isArray(val) ? val : (val && typeof val === 'object' ? Object.values(val) : []);
  const titleFR = String(p.title_fr || p.title || p.nameFR || p.name_fr || p.name || '').trim();
  const titleEN = String(p.title_en || p.nameEN || p.name_en || '').trim();
  const descriptionFR = String(p.description_fr || p.description || p.descFR || p.desc_fr || '').trim();
  const descriptionEN = String(p.description_en || p.descEN || p.desc_en || '').trim();
  const bundleItems = listVal(p.bundle_items || p.bundleItems);
  const imgs = listVal(p.imgs || p.images).filter(u => typeof u === 'string' && /^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/|data:image\/)/i.test(u));
  const legacyData = { ...p, imgs };
  return {
    id: String(p.id),
    title: titleFR || 'Sans titre',
    title_fr: titleFR,
    title_en: titleEN,
    description: descriptionFR,
    description_fr: descriptionFR,
    description_en: descriptionEN,
    name_fr: titleFR,
    name_en: titleEN,
    price: Math.max(0, Math.round(Number(p.price || 0))),
    stock: Math.max(0, Math.round(Number(p.stock || 0))),
    category_id: String(p.catId || p.category_id || 'uncategorized'),
    product_type: p.type === 'bundle' ? 'bundle' : 'single',
    type: p.type || 'single',
    is_bundle: p.is_bundle === true || p.is_bundle === 'true' || p.type === 'bundle' || bundleItems.length > 0,
    volume: p.volume || null,
    volumes: listVal(p.volumes),
    variants: listVal(p.variants || p.volumes),
    options: listVal(p.options || p.variants || p.volumes),
    sizes: listVal(p.sizes),
    colors: listVal(p.colors),
    bundle_items: bundleItems,
    images: imgs,
    videos: listVal(p.videos || p.videoUrls),
    engraving: p.engraving && typeof p.engraving === 'object' ? p.engraving : {},
    is_essential: Boolean(p.isEssential ?? p.is_essential),
    active: p.active !== false,
    source: 'supabase',
    legacy_data: legacyData
  };
}

async function resolveFirebaseAdminProductKey(fbDb, id) {
  const snap = await fbDb.ref('storedData/products').once('value');
  const raw = snap.val();
  if (raw && typeof raw === 'object') {
    const match = Object.keys(raw).find(k => raw[k] && String(raw[k].id) === String(id));
    if (match !== undefined) return { key: match, existed: true };
    if (Array.isArray(raw)) return { key: String(raw.length), existed: false };
    const numericKeys = Object.keys(raw).map(k => Number(k)).filter(Number.isFinite);
    if (numericKeys.length) return { key: String(Math.max(...numericKeys) + 1), existed: false };
  }
  return { key: '0', existed: false };
}

/*
|--------------------------------------------------------------------------
| CORS
|--------------------------------------------------------------------------
*/

function allowedOrigin(
  origin,
  request
) {
  if (!origin) {
    return true;
  }

  if (request && request.headers && request.headers.host) {
    try {
      const parsed = new URL(origin);
      if (parsed.host === request.headers.host) {
        return true;
      }
      if (parsed.hostname.endsWith('.run.app')) {
        return true;
      }
    } catch {
      // Fall through to explicit allowlist.
    }
  }

  const configured =
    String(
      process.env.FRONTEND_ORIGINS ||
        ''
    )
      .split(',')
      .map(
        value =>
          value.trim()
      )
      .filter(Boolean);

  const allowed =
    new Set([
      'https://lempreinte-demil.onrender.com',

      'https://l-empreinte-d-emil-1.onrender.com',

      'http://localhost:3000',

      'http://localhost:5173',

      ...configured
    ]);

  return allowed.has(
    origin
  );
}

/*
|--------------------------------------------------------------------------
| SERVER
|--------------------------------------------------------------------------
*/

const SENSITIVE_STORE_KEYS = new Set([
  'orders',
  'customers',
  'admin_pwd',
  'adminPasswordHash',
  'adminSession',
  '_serverAdminAuth',
  'loyaltyCustomers',
  'emilConvs',
  'clientProfiles',
  '_revokedCustomerTokens',
  '_stockAdjustments',
  'orderStatusMeta',
  'concoursState',
  'referralsData',
  CHRISTMAS_DRAFT_STORE_KEY,
  SYNC_STORAGE_KEYS.OUTBOX,
  SYNC_STORAGE_KEYS.CONFLICTS,
  SYNC_STORAGE_KEYS.TOMBSTONES,
  SYNC_STORAGE_KEYS.METADATA
]);

const SERVER_INTERNAL_ONLY_KEYS = new Set([
  '_serverAdminAuth',
  '_stockAdjustments'
]);

const REALTIME_PUBLIC_EVENT_TYPES = new Set([
  'store_update',
  'products_update',
  'reviews_update',
  'promo_update',
  'christmas_update',
  'account_update',
  'concours_update',
  'insights_update'
]);

const REALTIME_PUBLIC_STORE_KEYS = new Set([
  'settings',
  'colors',
  'ft_',
  'categories',
  'deliveryFees',
  'deliveryRules',
  'quartiers',
  'promos',
  'promoCodes',
  'bundleRelations',
  'storeInsightsConfig',
  'promoDeliveryConfig',
  PROMO_BANNER_STORE_KEY,
  'lookbook',
  'lookProducts',
  'pillars',
  'whyItems',
  'aboutTagline',
  'showcasePhotos',
  'countdowns',
  'faqItems',
  'giftSettings',
  'stockNotifConfig',
  'emilConfig',
  'quizQuestions',
  'statusLabels',
  'adminNotifTexts',
  CHRISTMAS_PUBLISHED_STORE_KEY,
  'accountConfig',
  'concoursConfig',
  'concoursLots',
  'concoursQuiz',
  'concoursWinners'
]);

const REALTIME_ALLOWED_ACTIONS = new Set([
  'upsert',
  'delete',
  'publish',
  'restore',
  'toggle',
  'confirmed',
  'released',
  'rejected',
  'order_reserved',
  'participate',
  'stock',
  'config',
  'lots',
  'quiz',
  'winners',
  'referrals_config',
  'participant_delete'
]);

function startFirebaseRealtimeBridge(db, app) {
  if (!db || typeof db.ref !== 'function' || !app || typeof app.broadcastRealtimeEvent !== 'function') {
    return;
  }
  try {
    const storeRef = db.ref('storedData');
    if (!storeRef || typeof storeRef.on !== 'function') return;
    let initialLoaded = false;
    if (typeof storeRef.once === 'function') {
      storeRef.once('value').then(() => { initialLoaded = true; }).catch(() => { initialLoaded = true; });
    } else {
      setTimeout(() => { initialLoaded = true; }, 1500).unref?.();
    }
    const emitChild = (snapshot, action) => {
      if (!initialLoaded || !snapshot || !snapshot.key) return;
      const key = String(snapshot.key);
      if (SENSITIVE_STORE_KEYS.has(key)) return;
      if (key === 'products') {
        app.broadcastRealtimeEvent({ type: 'products_update', action });
      } else if (key === 'christmasThemePublished') {
        app.broadcastRealtimeEvent({ type: 'christmas_update', action });
      } else if (key === 'reviews') {
        app.broadcastRealtimeEvent({ type: 'reviews_update', action });
        app.broadcastRealtimeEvent({ type: 'insights_update', action });
      } else if (key === 'promoBanner' || key === 'promoDeliveryConfig') {
        app.broadcastRealtimeEvent({ type: 'promo_update', action });
      } else if (key === 'storeInsightsConfig' || key === 'bundleRelations') {
        app.broadcastRealtimeEvent({ type: 'insights_update', action });
      } else if (key === 'accountConfig') {
        app.broadcastRealtimeEvent({ type: 'account_update', action });
      } else if (['concoursConfig', 'concoursLots', 'concoursQuiz', 'concoursWinners'].includes(key)) {
        app.broadcastRealtimeEvent({ type: 'concours_update', action });
      } else if (REALTIME_PUBLIC_STORE_KEYS.has(key)) {
        app.broadcastRealtimeEvent({ type: 'store_update', key, action });
      }
    };
    storeRef.on('child_changed', snap => emitChild(snap, 'upsert'));
    storeRef.on('child_added', snap => emitChild(snap, 'upsert'));
    storeRef.on('child_removed', snap => emitChild(snap, 'delete'));
    console.log('[Firebase] Bridge temps réel actif sur storedData');
  } catch (err) {
    console.warn('[Firebase] Bridge temps réel ignoré:', err?.message || err);
  }
}

function createServer(options = {}) {
  const app = express();
  const httpFetch = options.notchPayFetch || fetch;
  let syncService = null;
  let onStoreChangeRef = null;

  const {
    memoryStore,
    readStoreValue,
    writeStoreValue,
    deleteStoreValue,
    upsertSupabaseStoreKey,
    getSupa,
    getFbDb
  } = createInstanceStoreHelpers({
    ...options,
    getSyncService: () => syncService,
    onStoreChange: (evt) => {
      if (typeof onStoreChangeRef === 'function') onStoreChangeRef(evt);
    }
  });

  const resolvedSyncStateFile = options.syncStateFile !== undefined
    ? options.syncStateFile
    : (options.storeFallbackFile === false
        ? false
        : (options.promoStateFile
            ? `${options.promoStateFile}.sync-state.json`
            : path.resolve(process.cwd(), 'backend', 'data', 'sync-state.json')));

  const emitOutboxCompletionRealtime = (op) => {
    try {
      if (!op || !op.collectionName) return;
      const action = op.operationType === 'delete' ? 'delete' : 'upsert';
      if (op.collectionName === 'products') {
        broadcastRealtimeEvent({ type: 'products_update', action });
      } else if (op.collectionName === 'reviews') {
        broadcastRealtimeEvent({ type: 'reviews_update', action });
      } else if (op.collectionName === 'store_data' && typeof onStoreChangeRef === 'function') {
        onStoreChangeRef({ key: op.recordId, action });
      }
    } catch (_) {}
  };

  syncService = options.syncService || createSyncService({
    getSupabaseClient: getSupa,
    getFirebaseAdminDb: getFbDb,
    getActiveSupabaseHost: () => {
      const raw = stripEnvQuotes(process.env.SUPABASE_URL).replace(/\/rest\/v1\/?$/i, '').replace(/\/+$/, '');
      if (!raw) return null;
      try {
        return new URL(raw).hostname.toLowerCase();
      } catch {
        return null;
      }
    },
    syncStateFile: resolvedSyncStateFile,
    getNow: options.getNow,
    onOutboxOperationCompleted: emitOutboxCompletionRealtime
  });
  if (options.syncService && typeof syncService.setOnOutboxOperationCompleted === 'function') {
    syncService.setOnOutboxOperationCompleted(emitOutboxCompletionRealtime);
  }
  app.syncService = syncService;

  // Register replay handlers for background outbox recovery
  syncService.registerCollectionHandler('store_data', {
    async upsertSupabase(recordId, payload) {
      const client = getSupa();
      if (!client) throw new Error('Supabase non configuré.');
      await upsertSupabaseStoreKey(client, recordId, {
        key: recordId,
        value: payload,
        updated_at: new Date().toISOString()
      });
    },
    async upsertFirebase(recordId, payload) {
      const fbDb = getFbDb();
      if (!fbDb) throw new Error('Firebase Admin non configuré.');
      if (recordId === 'products') return;
      await fbDb.ref(`storedData/${recordId}`).set(payload);
    },
    async deleteSupabase(recordId) {
      const client = getSupa();
      if (!client) throw new Error('Supabase non configuré.');
      const { error } = await client.from(SUPABASE_TABLE).delete().eq('key', recordId);
      if (error) throw error;
    },
    async deleteFirebase(recordId) {
      const fbDb = getFbDb();
      if (!fbDb) throw new Error('Firebase Admin non configuré.');
      if (recordId === 'products') return;
      await fbDb.ref(`storedData/${recordId}`).remove();
    },
    async upsert(recordId, payload, meta) {
      return writeStoreValue(recordId, payload, 'set', meta);
    }
  });

  syncService.registerCollectionHandler('products', {
    async upsertSupabase(recordId, payload) {
      const client = getSupa();
      if (!client) throw new Error('Supabase non configuré.');
      const row = buildSupabaseProductRow({ ...(payload || {}), id: recordId });
      const { error } = await client.from('products').upsert(row, { onConflict: 'id' });
      if (error) throw error;
    },
    async upsertFirebase(recordId, payload) {
      const fbDb = getFbDb();
      if (!fbDb) throw new Error('Firebase Admin non configuré.');
      const { key } = await resolveFirebaseAdminProductKey(fbDb, recordId);
      await fbDb.ref(`storedData/products/${key}`).set({ ...(payload || {}), id: recordId });
    },
    async deleteSupabase(recordId) {
      const client = getSupa();
      if (!client) throw new Error('Supabase non configuré.');
      const { error } = await client.from('products').delete().eq('id', recordId);
      if (error) throw error;
    },
    async deleteFirebase(recordId) {
      const fbDb = getFbDb();
      if (!fbDb) throw new Error('Firebase Admin non configuré.');
      const snap = await fbDb.ref('storedData/products').once('value');
      const raw = snap.val() || {};
      const keys = Object.keys(raw).filter(k => raw[k] && String(raw[k].id) === String(recordId));
      await Promise.all(keys.map(k => fbDb.ref(`storedData/products/${k}`).remove()));
    },
    async upsert(recordId, payload, meta) {
      const client = getSupa();
      const fbDb = getFbDb();
      const prod = { ...(payload || {}), id: String(recordId) };
      return syncService.executeDualWrite({
        collectionName: 'products',
        recordId: String(recordId),
        operationType: 'upsert',
        payload: prod,
        sourceSystem: meta?.sourceSystem || 'backend',
        actor: meta?.actor || 'admin',
        allowTombstoneOverride: Boolean(meta?.allowTombstoneOverride),
        applySupabase: client ? async () => {
          const { error } = await client.from('products').upsert(buildSupabaseProductRow(prod), { onConflict: 'id' });
          if (error) throw error;
          return true;
        } : null,
        applyFirebase: fbDb ? async () => {
          const { key } = await resolveFirebaseAdminProductKey(fbDb, recordId);
          await fbDb.ref(`storedData/products/${key}`).set(prod);
          return true;
        } : null
      });
    }
  });

  syncService.registerCollectionHandler('reviews', {
    async upsertSupabase(recordId, payload) {
      const client = getSupa();
      if (!client) throw new Error('Supabase non configuré.');
      if (payload && typeof payload === 'object') {
        await syncReviewToSupaBestEffort(client, { ...payload, id: recordId });
      }
    },
    async deleteSupabase(recordId) {
      const client = getSupa();
      if (!client) throw new Error('Supabase non configuré.');
      const { error } = await client.from('reviews').delete().eq('id', recordId);
      if (error) throw error;
    },
    async upsert(recordId, payload, meta) {
      const current = await readAllServerReviews();
      const review = normalizeServerReviewRecord({ ...(payload || {}), id: recordId });
      const nextList = [review, ...current.filter(item => String(item.id) !== String(recordId))];
      const saved = await writeStoreValue('reviews', nextList, 'set', meta);
      const client = getSupa();
      if (client) await syncReviewToSupaBestEffort(client, review);
      return { ok: true, review, saved };
    }
  });

  syncService.registerCollectionHandler('firebase_mirror', {
    async upsertFirebase(recordId, payload) {
      const fbDb = getFbDb();
      if (!fbDb) throw new Error('Firebase Admin non configuré.');
      await fbDb.ref(String(recordId)).set(payload ?? null);
    },
    async deleteFirebase(recordId) {
      const fbDb = getFbDb();
      if (!fbDb) throw new Error('Firebase Admin non configuré.');
      await fbDb.ref(String(recordId)).remove();
    }
  });

  async function resolvePricingConfig() {
    let customQuartiers = null;
    let customDeliveryFees = null;
    try {
      const [qVal, fVal] = await Promise.all([
        readStoreValue('quartiers').catch(() => null),
        readStoreValue('deliveryFees').catch(() => null)
      ]);
      if (Array.isArray(qVal) && qVal.length) customQuartiers = qVal;
      if (Array.isArray(fVal) && fVal.length) customDeliveryFees = fVal;
    } catch {
      // Fall back to default pricing tables
    }
    return {
      quartiers: customQuartiers || DEFAULT_QUARTIERS,
      deliveryFees: customDeliveryFees || DEFAULT_DELIVERY_FEES
    };
  }

  async function getPromoBannerConfig() {
    try {
      const raw = await readStoreValue(PROMO_BANNER_STORE_KEY);
      return normalizePromoBannerConfig(raw);
    } catch {
      return normalizePromoBannerConfig(null);
    }
  }

  async function attachBannerToCampaign(campaign) {
    if (!campaign || typeof campaign !== 'object') return campaign;
    const banner = await getPromoBannerConfig();
    return { ...campaign, banner };
  }

  const promoEngine = options.promoEngine || createPromoEngine({
    stateFile: options.promoStateFile,
    getSupabaseClient: getSupa,
    getFirebaseAdminDb: getFbDb,
    getPricingOverrides: resolvePricingConfig,
    getNow: options.getNow,
    reservationTtlMs: options.reservationTtlMs,
    pendingReservationTtlMs: options.pendingReservationTtlMs
  });

  const pricingService = createPricingService({
    readStoreValue,
    writeStoreValue,
    getSupabaseClient: getSupa,
    getFirebaseAdminDb: getFbDb,
    getPricingOverrides: resolvePricingConfig,
    isRecordDeleted: (col, id) => syncService.isTombstoned(col, id),
    databaseUrl: getFirebaseDatabaseUrl(),
    promoEngine,
    persistProductStock: async (updatedProduct, meta = {}) => {
      if (!updatedProduct || !updatedProduct.id) return false;
      const pid = String(updatedProduct.id);
      const supaAdmin = getSupa();
      const fbAdminDb = getFbDb();
      const nowIso = updatedProduct.updatedAt || new Date().toISOString();

      try {
        const memRow = memoryStore.get('products');
        const memList = Array.isArray(memRow?.value)
          ? memRow.value
          : (memRow?.value && typeof memRow.value === 'object' ? Object.values(memRow.value) : []);
        if (memList.length) {
          const nextMem = memList.map(item => (item && String(item.id) === pid ? { ...item, ...updatedProduct } : item));
          if (!fbAdminDb && !supaAdmin) {
            await writeStoreValue('products', nextMem, 'set', { actor: meta?.actor || 'order-stock' }).catch(() => {});
            return true;
          }
          memoryStore.set('products', { key: 'products', value: nextMem, updated_at: nowIso });
        }
      } catch (_) {}

      if (!fbAdminDb && !supaAdmin) {
        return false;
      }

      const targetMode = fbAdminDb && supaAdmin ? 'both' : (fbAdminDb ? 'firebase' : 'supabase');
      const syncRes = await syncService.executeDualWrite({
        collectionName: 'products',
        recordId: pid,
        operationType: 'patch',
        payload: updatedProduct,
        sourceSystem: 'order-stock',
        actor: cleanText(meta?.actor, 'order-stock'),
        targetMode,
        applySupabase: supaAdmin
          ? async ({ version }) => {
              const supaPatch = {
                stock: Math.max(0, Math.round(Number(updatedProduct.stock || 0))),
                volumes: Array.isArray(updatedProduct.volumes) ? updatedProduct.volumes : [],
                variants: Array.isArray(updatedProduct.variants) ? updatedProduct.variants : [],
                options: Array.isArray(updatedProduct.options) ? updatedProduct.options : [],
                legacy_data: { ...updatedProduct, version },
                updated_at: nowIso
              };
              const { error } = await supaAdmin.from('products').update(supaPatch).eq('id', pid);
              if (error) {
                const err = new Error(error.message || 'Mise à jour stock Supabase refusée.');
                if (!isSupabaseFallbackableError(error)) err.nonRetryable = true;
                throw err;
              }
              return true;
            }
          : null,
        applyFirebase: fbAdminDb
          ? async ({ version }) => {
              const snap = await fbAdminDb.ref('storedData/products').once('value');
              const raw = snap.val() || {};
              const keys = Object.keys(raw).filter(k => raw[k] && String(raw[k].id) === pid);
              const fbPatch = {
                stock: Math.max(0, Math.round(Number(updatedProduct.stock || 0))),
                ...(updatedProduct.volumes !== undefined ? { volumes: updatedProduct.volumes } : {}),
                ...(updatedProduct.variants !== undefined ? { variants: updatedProduct.variants } : {}),
                ...(updatedProduct.options !== undefined ? { options: updatedProduct.options } : {}),
                version,
                updatedAt: nowIso
              };
              if (keys.length) {
                await Promise.all(keys.map(k => fbAdminDb.ref(`storedData/products/${k}`).update(fbPatch)));
              } else {
                const resolved = await resolveFirebaseAdminProductKey(fbAdminDb, pid);
                await fbAdminDb.ref(`storedData/products/${resolved.key}`).set({ ...updatedProduct, version, source: 'firebase' });
              }
              return true;
            }
          : null
      });
      return Boolean(syncRes?.ok || syncRes?.persistence?.firebase?.ok || syncRes?.persistence?.supabase?.ok);
    },
    onStockAdjusted: ({ orderId, direction }) => {
      broadcastRealtimeEvent({ type: 'products_update', action: 'stock', orderId, direction });
    }
  });

  let orderMirrorQueue = Promise.resolve();
  function withOrderMirrorLock(fn) {
    const run = orderMirrorQueue.then(() => fn());
    orderMirrorQueue = run.catch(() => {});
    return run;
  }

  async function mirrorOrderToStoreAndLoyalty(order, { awardLoyalty = false } = {}) {
    if (!order || !order.id) return { mirrored: false, loyaltyPointsAwarded: 0 };
    return withOrderMirrorLock(async () => {
      const existingRaw = await readStoreValue('orders').catch(() => []);
      const existingList = Array.isArray(existingRaw)
        ? existingRaw.filter(Boolean)
        : Object.values(existingRaw && typeof existingRaw === 'object' ? existingRaw : {}).filter(Boolean);

      const targetId = String(order.id || order.reference || '').trim();
      const idx = existingList.findIndex(o => String(o.id || o.reference || '').trim() === targetId);
      const prevOrder = idx >= 0 ? existingList[idx] : {};
      let nextOrder = { ...prevOrder, ...order, id: targetId };

      let pointsAwardedNow = 0;
      const alreadyAwarded = Boolean(prevOrder.loyaltyAwarded || nextOrder.loyaltyAwarded);
      if (awardLoyalty && !alreadyAwarded && nextOrder.isTest !== true) {
        try {
          const [ftMapRaw, rulesRaw, custRaw] = await Promise.all([
            readStoreValue('ft_').catch(() => ({})),
            readStoreValue('loyaltyRules').catch(() => ({})),
            readStoreValue('loyaltyCustomers').catch(() => ({}))
          ]);
          const ftMap = ftMapRaw && typeof ftMapRaw === 'object' ? ftMapRaw : {};
          const loyaltyEnabled = ftMap['ft_ft-loyalty-enabled'] !== false && ftMap['ft-loyalty-enabled'] !== false;
          const rawPhone = cleanText(nextOrder.phone || nextOrder.customerPhone, '');
          const digits = normalizePhoneDigits(rawPhone);
          if (loyaltyEnabled && digits) {
            const rules = rulesRaw && typeof rulesRaw === 'object' ? rulesRaw : {};
            const ptsPerOrder = Math.max(0, Number(rules.ptsPerOrder ?? 10));
            const ptsPer1000 = Math.max(0, Number(rules.ptsPer1000 ?? 1));
            pointsAwardedNow = Math.max(0, Math.round(ptsPerOrder + Math.floor(Number(nextOrder.total || 0) / 1000) * ptsPer1000));
            const customersMap = custRaw && typeof custRaw === 'object' && !Array.isArray(custRaw) ? { ...custRaw } : {};
            let matchedKey = Object.keys(customersMap).find(k => normalizePhoneDigits(k) === digits) || rawPhone;
            const prevCust = customersMap[matchedKey] && typeof customersMap[matchedKey] === 'object' ? customersMap[matchedKey] : {};
            const prevOrders = Array.isArray(prevCust.awardedOrderIds) ? prevCust.awardedOrderIds : [];
            if (!prevOrders.includes(targetId)) {
              customersMap[matchedKey] = {
                ...prevCust,
                name: nextOrder.name || prevCust.name || 'Client',
                phone: rawPhone || prevCust.phone || matchedKey,
                points: Math.max(0, Number(prevCust.points || 0) + pointsAwardedNow),
                spent: Math.max(0, Number(prevCust.spent || 0) + Number(nextOrder.total || 0)),
                awardedOrderIds: [...prevOrders, targetId].slice(-100),
                updatedAt: new Date().toISOString()
              };
              await writeStoreValue('loyaltyCustomers', customersMap, 'set').catch(() => {});
            }
            nextOrder.loyaltyAwarded = true;
            nextOrder.loyaltyPointsAwarded = pointsAwardedNow;
            if (typeof promoEngine.markOrderLoyaltyAwarded === 'function') {
              await promoEngine.markOrderLoyaltyAwarded(targetId, pointsAwardedNow).catch(() => {});
            }
          }
        } catch (loyErr) {
          console.warn('[Loyalty] attribution serveur ignorée:', loyErr?.message || loyErr);
        }
      }

      const nextList = idx >= 0
        ? existingList.map((item, i) => (i === idx ? nextOrder : item))
        : [nextOrder, ...existingList].slice(0, 500);
      await writeStoreValue('orders', nextList, 'set').catch(() => {});
      return { mirrored: true, loyaltyPointsAwarded: pointsAwardedNow, order: nextOrder };
    });
  }

  async function loadMergedOrdersForStats() {
    const [promoOrders, storedOrdersRaw, statusesRaw] = await Promise.all([
      promoEngine.listOrders().catch(() => []),
      readStoreValue('orders').catch(() => []),
      readStoreValue('orderStatuses').catch(() => ({}))
    ]);
    const storedArr = Array.isArray(storedOrdersRaw)
      ? storedOrdersRaw
      : (storedOrdersRaw && typeof storedOrdersRaw === 'object' ? Object.values(storedOrdersRaw) : []);
    const statusMap = statusesRaw && typeof statusesRaw === 'object' && !Array.isArray(statusesRaw) ? statusesRaw : {};
    return {
      orders: [...storedArr, ...(Array.isArray(promoOrders) ? promoOrders : [])].filter(Boolean),
      orderStatuses: statusMap
    };
  }

  async function getInsightsConfig() {
    const raw = await readStoreValue('storeInsightsConfig').catch(() => null);
    return normalizeInsightsConfig(raw || DEFAULT_INSIGHTS_CONFIG);
  }

  app.disable('x-powered-by');

  const rateBuckets = new Map();
  function rateLimit(bucketName, { windowMs = 60_000, max = 60 } = {}) {
    if (options.disableRateLimit) {
      return (_req, _res, next) => next();
    }
    return (request, response, next) => {
      const ip = String(request.ip || request.socket?.remoteAddress || 'unknown');
      const key = `${bucketName}:${ip}`;
      const now = Date.now();
      let entry = rateBuckets.get(key);
      if (!entry || entry.resetAt <= now) {
        entry = { count: 0, resetAt: now + windowMs };
        rateBuckets.set(key, entry);
      }
      entry.count += 1;
      if (entry.count > max) {
        return response.status(429).json({
          ok: false,
          error: 'Trop de requêtes. Veuillez patienter un instant avant de réessayer.'
        });
      }
      if (rateBuckets.size > 2000) {
        for (const [k, v] of rateBuckets.entries()) {
          if (v.resetAt <= now) rateBuckets.delete(k);
        }
      }
      next();
    };
  }

  const accountContestService = options.accountContestService || createAccountContestService({
    readStoreValue,
    writeStoreValue,
    promoEngine,
    getFirebaseAdminDbSafe: () => options.firebaseAdminDb || getFirebaseAdminDbSafe(),
    queueSyncMirror: async ({ operationType = 'set', fbPath, payload, error }) => {
      if (!syncService || !fbPath) return;
      await syncService.executeDualWrite({
        collectionName: 'firebase_mirror',
        recordId: String(fbPath),
        operationType: operationType === 'delete' ? 'delete' : 'set',
        payload: payload ?? null,
        sourceSystem: 'account-contest-service',
        actor: 'backend-mirror',
        targetMode: 'firebase',
        applyFirebase: async () => {
          throw new Error(error || 'Firebase mirror indisponible');
        }
      }).catch(() => {});
    },
    otpProvider: options.otpProvider || null,
    getNow: options.getNow
  });

  const requireAdmin = async (request, response) => {
    const claims = await promoEngine.verifyAdminRequest(request);
    if (!claims) {
      response.status(401).json({
        ok: false,
        error: 'Authentification administrateur requise.'
      });
      return null;
    }
    return claims;
  };

  const requireCustomer = async (request, response) => {
    const claims = await accountContestService.verifyCustomerRequest(request);
    if (!claims) {
      response.status(401).json({
        ok: false,
        error: 'Session client expirée ou absente. Veuillez vous identifier.'
      });
      return null;
    }
    return claims;
  };

  function setCustomerSessionCookie(request, response, token) {
    const isHttps = Boolean(
      request.secure ||
      String(request.get('x-forwarded-proto') || '').toLowerCase().includes('https')
    );
    const attrs = [
      `${CUSTOMER_SESSION_COOKIE}=${encodeURIComponent(token)}`,
      'Path=/',
      `Max-Age=${7 * 24 * 3600}`,
      'HttpOnly',
      isHttps ? 'SameSite=None; Secure; Partitioned' : 'SameSite=Lax'
    ];
    response.setHeader('Set-Cookie', attrs.join('; '));
  }

  function clearCustomerSessionCookie(request, response) {
    const isHttps = Boolean(
      request.secure ||
      String(request.get('x-forwarded-proto') || '').toLowerCase().includes('https')
    );
    const attrs = [
      `${CUSTOMER_SESSION_COOKIE}=`,
      'Path=/',
      'Max-Age=0',
      'HttpOnly',
      isHttps ? 'SameSite=None; Secure; Partitioned' : 'SameSite=Lax'
    ];
    response.setHeader('Set-Cookie', attrs.join('; '));
  }

  /*
  |--------------------------------------------------------------------------
  | REALTIME SSE EVENT HUB (Public-safe propagation without PII)
  |--------------------------------------------------------------------------
  */

  const sseClients = new Set();
  let sseEventSeq = 0;

  function broadcastRealtimeEvent(evt = {}) {
    if (!sseClients.size) return;
    const type = String(evt.type || '');
    if (!REALTIME_PUBLIC_EVENT_TYPES.has(type)) return;
    const key = evt.key ? String(evt.key) : undefined;
    if (key && SENSITIVE_STORE_KEYS.has(key)) return;
    if (type === 'store_update' && (!key || !REALTIME_PUBLIC_STORE_KEYS.has(key))) return;
    const safeKey = key && REALTIME_PUBLIC_STORE_KEYS.has(key) ? key : undefined;
    const rawAction = evt.action ? String(evt.action) : '';
    const safeAction = REALTIME_ALLOWED_ACTIONS.has(rawAction) ? rawAction : undefined;
    const safeVersion = type === 'christmas_update' && Number.isFinite(Number(evt.publishedVersion))
      ? Number(evt.publishedVersion)
      : undefined;
    sseEventSeq += 1;
    const payload = {
      seq: sseEventSeq,
      type,
      ...(safeKey ? { key: safeKey } : {}),
      ...(safeAction ? { action: safeAction } : {}),
      ...(safeVersion !== undefined ? { publishedVersion: safeVersion } : {}),
      ts: Date.now()
    };
    const frame = `id: ${sseEventSeq}\nevent: update\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const clientRes of [...sseClients]) {
      try {
        if (clientRes.writableEnded || clientRes.destroyed) {
          sseClients.delete(clientRes);
          continue;
        }
        clientRes.write(frame);
      } catch (_) {
        sseClients.delete(clientRes);
      }
    }
  }

  app.broadcastRealtimeEvent = broadcastRealtimeEvent;
  app.closeRealtimeClients = () => {
    for (const clientRes of [...sseClients]) {
      try {
        clientRes.end();
      } catch (_) {}
    }
    sseClients.clear();
  };

  onStoreChangeRef = ({ key, action }) => {
    if (!key || SENSITIVE_STORE_KEYS.has(key)) return;
    if (key === CHRISTMAS_PUBLISHED_STORE_KEY) {
      broadcastRealtimeEvent({ type: 'christmas_update', key, action });
    } else if (key === 'reviews') {
      broadcastRealtimeEvent({ type: 'reviews_update', key, action });
    } else if (key === PROMO_BANNER_STORE_KEY) {
      broadcastRealtimeEvent({ type: 'promo_update', key, action });
    } else if (key === 'accountConfig') {
      broadcastRealtimeEvent({ type: 'account_update', key, action });
    } else if (['concoursConfig', 'concoursLots', 'concoursQuiz', 'concoursWinners'].includes(key)) {
      broadcastRealtimeEvent({ type: 'concours_update', key, action });
    } else if (REALTIME_PUBLIC_STORE_KEYS.has(key)) {
      broadcastRealtimeEvent({ type: 'store_update', key, action });
    }
  };

  /*
  |--------------------------------------------------------------------------
  | CORS
  |--------------------------------------------------------------------------
  */

  app.use((request, response, next) => {
    const origin = request.headers.origin;

    if (origin && !allowedOrigin(origin, request)) {
      return response.status(403).json({
        error: 'Origin non autorisée.'
      });
    }

    if (origin) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Access-Control-Allow-Credentials', 'true');
    }

    response.setHeader('Vary', 'Origin');
    response.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Accept, Authorization, X-Upload-Token, X-Notch-Signature, X-Requested-With'
    );
    response.setHeader(
      'Access-Control-Allow-Methods',
      'GET,POST,PUT,PATCH,DELETE,OPTIONS'
    );

    if (request.method === 'OPTIONS') {
      return response.sendStatus(204);
    }

    next();
  });

  /*
  |--------------------------------------------------------------------------
  | BODY
  |--------------------------------------------------------------------------
  */

  app.use(
    express.json({
      limit: '12mb',
      verify: (req, _res, buf) => {
        req.rawBody = buf;
      }
    })
  );

  app.use('/api', (request, response, next) => {
    if (request.path !== '/realtime/events') {
      response.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      response.setHeader('Pragma', 'no-cache');
    }
    next();
  });

  /*
  |--------------------------------------------------------------------------
  | REALTIME SSE STREAM
  |--------------------------------------------------------------------------
  */

  app.get('/api/realtime/events', (request, response) => {
    response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    response.setHeader('Cache-Control', 'no-cache, no-transform');
    response.setHeader('Connection', 'keep-alive');
    response.setHeader('X-Accel-Buffering', 'no');
    response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if (typeof response.flushHeaders === 'function') {
      response.flushHeaders();
    }
    response.write('retry: 3000\n\n: connected\n\n');
    sseClients.add(response);

    const heartbeat = setInterval(() => {
      try {
        if (response.writableEnded || response.destroyed) {
          clearInterval(heartbeat);
          sseClients.delete(response);
          return;
        }
        response.write(': ping\n\n');
      } catch (_) {
        clearInterval(heartbeat);
        sseClients.delete(response);
      }
    }, 25_000);
    if (typeof heartbeat.unref === 'function') {
      heartbeat.unref();
    }

    const cleanup = () => {
      clearInterval(heartbeat);
      sseClients.delete(response);
    };
    request.on('close', cleanup);
    response.on('close', cleanup);
  });

  /*
  |--------------------------------------------------------------------------
  | HEALTH
  |--------------------------------------------------------------------------
  */

  app.get(
    '/health',
    async (
      _request,
      response
    ) => {
      const supaClient = options.supabaseClient || getSupabaseClient();
      const fbDb = options.firebaseAdminDb || getFirebaseAdminDbSafe();

      const withProbeTimeout = (promise, ms = 2500) =>
        Promise.race([
          promise,
          new Promise((_, reject) => setTimeout(() => reject(new Error(`Timeout (${ms}ms)`)), ms))
        ]);

      let supaHost = null;
      let supaProjectRef = null;
      try {
        if (SUPABASE_URL) {
          supaHost = new URL(SUPABASE_URL).hostname.toLowerCase();
          supaProjectRef = supaHost.split('.')[0] || null;
        }
      } catch {
        supaHost = null;
      }

      const supabaseProbe = {
        configured: Boolean(supaClient),
        reachable: false,
        urlHost: supaHost,
        projectRef: supaProjectRef,
        table: SUPABASE_TABLE,
        productsReachable: false,
        outboxTableReady: false,
        error: null
      };
      if (supaClient) {
        try {
          const { error } = await withProbeTimeout(
            supaClient.from(SUPABASE_TABLE).select('key').limit(1)
          );
          if (error) throw error;
          supabaseProbe.reachable = true;
          try {
            const pRes = await withProbeTimeout(supaClient.from('products').select('id').limit(1), 1500);
            supabaseProbe.productsReachable = !pRes?.error;
          } catch {}
          try {
            const oRes = await withProbeTimeout(supaClient.from('sync_outbox').select('operation_id').limit(1), 1500);
            supabaseProbe.outboxTableReady = !oRes?.error;
          } catch {}
        } catch (err) {
          supabaseProbe.error = formatSupabaseError(err);
        }
      }

      const firebaseProbe = {
        configured: Boolean(fbDb),
        reachable: false,
        error: null
      };
      if (fbDb) {
        try {
          await withProbeTimeout(fbDb.ref('storedData/promoBanner').once('value'));
          firebaseProbe.reachable = true;
        } catch (err) {
          firebaseProbe.error = String(err?.message || err || 'Erreur Firebase Admin');
        }
      }

      const adminAuth = await promoEngine.getAuthStatus().catch(() => ({
        configured: false,
        source: 'unknown',
        needsSetup: true
      }));

      const syncSummary = syncService.getStatusSummary();
      const anyCloudConfigured = supabaseProbe.configured || firebaseProbe.configured;
      const anyCloudReachable = supabaseProbe.reachable || firebaseProbe.reachable;
      const allConfiguredCloudsDown = anyCloudConfigured && !anyCloudReachable;

      const dataProvider = supabaseProbe.reachable
        ? 'supabase'
        : (firebaseProbe.reachable
            ? 'firebase-fallback'
            : (supaClient ? 'degraded-local-fallback' : 'local-fallback'));

      const overallStatus = allConfiguredCloudsDown
        ? 'unavailable'
        : ((supabaseProbe.configured && !supabaseProbe.reachable) ||
           (firebaseProbe.configured && !firebaseProbe.reachable) ||
           syncSummary.outbox.deadLetter > 0 ||
           syncSummary.conflicts.open > 0)
            ? 'degraded'
            : 'healthy';

      response.setHeader('Cache-Control', 'no-store');
      response
        .status(allConfiguredCloudsDown ? 503 : 200)
        .json({
          ok: !allConfiguredCloudsDown,
          status: overallStatus,
          service: 'emil-supabase-push-worker',
          dataProvider,
          supabase: supabaseProbe,
          firebaseAdmin: firebaseProbe,
          sync: syncSummary,
          firebaseClientConfig: {
            apiKeyConfigured: Boolean(String(process.env.FIREBASE_API_KEY || '').trim())
          },
          adminAuth,
          uploadStorage: {
            supabaseConfigured: Boolean(supaClient),
            imgbbConfigured: Boolean(String(process.env.IMGBB_API_KEY || '').trim())
          },
          christmasTheme: {
            routesEnabled: true
          },
          legacyFirebasePushPath: EVENTS_PATH,
          oneSignal: {
            configured: Boolean(ONESIGNAL_APP_ID && ONESIGNAL_REST_API_KEY),
            app_id_configured: Boolean(ONESIGNAL_APP_ID),
            api: ONESIGNAL_URL,
            test_subscription_configured: Boolean(ONESIGNAL_TEST_SUBSCRIPTION_ID)
          },
          timestamp: new Date().toISOString()
        });
    }
  );

  /*
  |--------------------------------------------------------------------------
  | ONESIGNAL STATUS
  |--------------------------------------------------------------------------
  */

  app.get(
    '/api/notifications/status',
    (
      _request,
      response
    ) => {
      const configured =
        Boolean(
          ONESIGNAL_APP_ID &&
          ONESIGNAL_REST_API_KEY
        );

      response.json({
        ok:
          configured,

        configured,

        app_id_configured:
          Boolean(
            ONESIGNAL_APP_ID
          ),

        api_key_configured:
          Boolean(
            ONESIGNAL_REST_API_KEY
          ),

        test_subscription_configured:
          Boolean(
            ONESIGNAL_TEST_SUBSCRIPTION_ID
          ),

        push_api:
          ONESIGNAL_URL,

        message:
          configured
            ? 'OneSignal est correctement configuré.'
            : 'OneSignal n’est pas correctement configuré.',

        timestamp:
          new Date()
            .toISOString()
      });
    }
  );

  /*
  |--------------------------------------------------------------------------
  | ONESIGNAL SUBSCRIPTION CHECK
  |--------------------------------------------------------------------------
  |
  | GET:
  |
  | /api/notifications/subscription/:subscriptionId
  |
  |--------------------------------------------------------------------------
  */

  app.get(
    '/api/notifications/subscription/:subscriptionId',
    async (
      request,
      response
    ) => {
      try {
        const subscriptionId =
          cleanText(
            request.params.subscriptionId
          );

        if (!subscriptionId) {
          return response
            .status(400)
            .json({
              ok:
                false,

              error:
                'Subscription ID manquant.'
            });
        }

        const result =
          await getOneSignalSubscription(
            subscriptionId
          );

        const isAdmin = Boolean(await promoEngine.verifyAdminRequest(request));

        return response.json({
          ok: true,
          subscribed: result.subscription?.enabled === true,
          enabled: result.subscription?.enabled === true,
          subscriptionId: result.subscriptionId,
          notificationTypes: result.subscription?.notification_types ?? null,
          appId: result.subscription?.app_id || result.appId,
          ...(isAdmin
            ? {
                oneSignalId: result.oneSignalId,
                type: result.subscription?.type || null,
                token: result.subscription?.token || null,
                deviceModel: result.subscription?.device_model || null,
                deviceOS: result.subscription?.device_os || null,
                sdk: result.subscription?.sdk || null,
                country: result.user?.properties?.country || null,
                language: result.user?.properties?.language || null,
                user: result.user
              }
            : {})
        });
      } catch (error) {
        console.error(
          '[OneSignal] Vérification subscription échouée:',
          error?.details ||
            error
        );

        return response
          .status(
            error?.status >= 400 &&
              error?.status < 600
              ? error.status
              : 502
          )
          .json({
            ok:
              false,

            error:
              error?.message ||
              'Impossible de vérifier la Subscription OneSignal.',

            code:
              error?.code ||
              null,

            details:
              error?.details ||
              null
          });
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | ADMIN AUTH ROUTES (Server-side verification, scrypt + HMAC Bearer)
  |--------------------------------------------------------------------------
  */

  app.get('/api/admin/auth/status', async (_request, response) => {
    const status = await promoEngine.getAuthStatus();
    return response.json({ ok: true, ...status });
  });

  app.post('/api/admin/auth/setup', rateLimit('admin-auth', { windowMs: 60_000, max: 15 }), async (request, response) => {
    try {
      const result = await promoEngine.setupAdminPassword(request.body?.password);
      return response.status(201).json(result);
    } catch (error) {
      return response.status(error?.status || 400).json({
        ok: false,
        error: error?.message || 'Initialisation administrateur impossible.'
      });
    }
  });

  app.post('/api/admin/login', rateLimit('admin-login', { windowMs: 60_000, max: 20 }), async (request, response) => {
    try {
      const result = await promoEngine.loginAdmin(request.body?.password);
      return response.json(result);
    } catch (error) {
      return response.status(error?.status || 401).json({
        ok: false,
        needsSetup: Boolean(error?.needsSetup),
        error: error?.message || 'Identifiants administrateur invalides.'
      });
    }
  });

  app.post('/api/admin/password', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const result = await promoEngine.changeAdminPassword(request.body?.password);
      return response.json(result);
    } catch (error) {
      return response.status(error?.status || 400).json({
        ok: false,
        error: error?.message || 'Mise à jour du mot de passe impossible.'
      });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | DELIVERY PRICING & FREE DELIVERY PROMO & AUTHORITATIVE ORDERS API
  |--------------------------------------------------------------------------
  */

  app.get('/api/delivery-pricing', async (_request, response) => {
    try {
      const pricing = await resolvePricingConfig();
      return response.json({ ok: true, ...pricing });
    } catch {
      return response.json({
        ok: true,
        quartiers: DEFAULT_QUARTIERS,
        deliveryFees: DEFAULT_DELIVERY_FEES
      });
    }
  });

  app.get('/api/promo/free-delivery/status', async (_request, response) => {
    try {
      response.setHeader('Cache-Control', 'no-store');
      const [status, banner] = await Promise.all([
        promoEngine.getStatus(),
        getPromoBannerConfig()
      ]);
      return response.json({ ok: true, ...status, banner });
    } catch (error) {
      return response.status(500).json({
        ok: false,
        error: error?.message || 'Lecture du statut promotionnel impossible.'
      });
    }
  });

  app.get('/api/promo/free-delivery/banner', async (_request, response) => {
    try {
      response.setHeader('Cache-Control', 'no-store');
      const banner = await getPromoBannerConfig();
      return response.json({ ok: true, banner });
    } catch (error) {
      return response.status(500).json({
        ok: false,
        error: error?.message || 'Lecture de la bannière promotionnelle impossible.'
      });
    }
  });

  app.post('/api/pricing/quote', rateLimit('pricing-quote', { windowMs: 60_000, max: 180 }), async (request, response) => {
    try {
      const body = request.body || {};
      const quote = await pricingService.calculateOrderQuote({
        ...body,
        mutatePromoReservation: false
      });
      return response.json(quote);
    } catch (error) {
      return response.status(error?.status || 400).json({
        ok: false,
        error: error?.message || 'Calcul tarifaire impossible.'
      });
    }
  });

  app.post('/api/promo-codes/validate', rateLimit('promo-code-validate', { windowMs: 60_000, max: 60 }), async (request, response) => {
    try {
      const code = cleanText(request.body?.code, '');
      const discountBase = Math.max(0, Math.round(Number(request.body?.subtotal ?? request.body?.discountBase ?? 0)));
      const result = await pricingService.evaluatePromoCodeReadOnly({
        code,
        discountBase,
        orderId: cleanText(request.body?.orderId, '')
      });
      if (!result.valid) {
        return response.status(400).json({
          ok: false,
          valid: false,
          discount: 0,
          discountAmount: 0,
          reason: result.reason,
          error: 'Code promo invalide ou déjà utilisé.'
        });
      }
      return response.json({
        ok: true,
        valid: true,
        code: result.code,
        discount: result.discountPercent,
        discountPercent: result.discountPercent,
        discountAmount: result.discountAmount
      });
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Vérification code promo impossible.' });
    }
  });

  app.post('/api/promo/free-delivery/reserve', rateLimit('promo-reserve', { windowMs: 60_000, max: 120 }), async (request, response) => {
    try {
      const body = request.body || {};
      const city = cleanText(body.city, 'Douala');
      const quartier = cleanText(body.quartier, '');
      const result = await promoEngine.reserveSlot({
        orderId: cleanText(body.orderId || body.reference, ''),
        idempotencyKey: cleanText(body.idempotencyKey, ''),
        customerName: cleanText(body.name || body.customerName, ''),
        customerPhone: cleanText(body.phone || body.customerPhone, ''),
        city,
        quartier,
        address: cleanText(body.address, ''),
        subtotal: Number(body.subtotal || 0),
        giftFee: Number(body.giftFee || 0),
        promoDiscount: Number(body.promoDiscount || 0),
        deliveryFee: body.deliveryFee,
        paymentProvider: cleanText(body.paymentProvider || body.method, '')
      });
      if (result.campaign) {
        result.campaign = await attachBannerToCampaign(result.campaign);
      }
      return response.json({ ok: true, ...result });
    } catch (error) {
      return response.status(error?.status || 400).json({
        ok: false,
        error: error?.message || 'Réservation du créneau impossible.'
      });
    }
  });

  app.post('/api/promo/free-delivery/release', rateLimit('promo-release', { windowMs: 60_000, max: 60 }), async (request, response) => {
    try {
      const body = request.body || {};
      const orderId = cleanText(body.orderId || body.reference, '');
      if (!orderId) {
        return response.status(400).json({ ok: false, error: 'orderId obligatoire.' });
      }

      const [adminClaims, customerClaims, releaseCtx] = await Promise.all([
        promoEngine.verifyAdminRequest(request).catch(() => null),
        accountContestService.verifyCustomerRequest(request).catch(() => null),
        promoEngine.getOrderReleaseContext(orderId)
      ]);

      if (releaseCtx.alreadyConfirmed) {
        return response.status(409).json({
          ok: false,
          released: false,
          reason: 'already_confirmed',
          error: 'Impossible de libérer un créneau pour une commande déjà confirmée.'
        });
      }

      let releaseActor = '';
      if (adminClaims) {
        releaseActor = cleanText(adminClaims.sub, 'admin-release');
      } else if (
        customerClaims &&
        releaseCtx.customerPhone &&
        normalizePhoneDigits(customerClaims.phone) &&
        normalizePhoneDigits(customerClaims.phone) === normalizePhoneDigits(releaseCtx.customerPhone)
      ) {
        releaseActor = 'customer-self';
      } else {
        const providedToken = cleanText(
          body.releaseToken || request.get('X-Release-Token') || '',
          ''
        );
        const tokenCheck = await promoEngine.verifyAndConsumeReleaseToken(providedToken, orderId);
        if (!tokenCheck.ok) {
          return response.status(tokenCheck.status || 403).json({
            ok: false,
            released: false,
            reason: tokenCheck.reason,
            error:
              tokenCheck.status === 409
                ? 'Impossible de libérer un créneau pour une commande déjà confirmée.'
                : 'Autorisation ou jeton de libération invalide.'
          });
        }
        releaseActor = 'checkout-client';
      }

      const existingList = await promoEngine.listOrders();
      const existingOrder = existingList.find(o => o.id === orderId || o.reference === orderId);
      const result = await promoEngine.releaseSlot({
        orderId,
        reason: cleanText(body.reason, 'cancelled'),
        status: cleanText(body.status, 'released'),
        actor: releaseActor
      });
      if (result.released === false && result.reason === 'already_confirmed') {
        return response.status(409).json({
          ok: false,
          released: false,
          reason: 'already_confirmed',
          error: 'Impossible de libérer un créneau pour une commande déjà confirmée.'
        });
      }
      await pricingService.releasePromoCodeReservation({
        orderId,
        promoCode: existingOrder?.promoCode || cleanText(body.promoCode, '')
      }).catch(() => {});
      if (result.released) {
        const updatedList = await promoEngine.listOrders();
        const updatedOrder = updatedList.find(o => o.id === orderId || o.reference === orderId);
        if (updatedOrder) {
          await mirrorOrderToStoreAndLoyalty(updatedOrder, { awardLoyalty: false }).catch(() => {});
        }
      }
      if (result.campaign) {
        result.campaign = await attachBannerToCampaign(result.campaign);
      }
      return response.json({ ok: true, ...result });
    } catch (error) {
      return response.status(error?.status || 400).json({
        ok: false,
        error: error?.message || 'Libération du créneau impossible.'
      });
    }
  });

  app.post('/api/orders', rateLimit('orders-create', { windowMs: 60_000, max: 90 }), async (request, response) => {
    try {
      const body = request.body || {};
      const name = cleanText(body.name || body.customerName, '');
      const phone = cleanText(body.phone || body.customerPhone, '');
      const address = cleanText(body.address, '');
      if (!name || !address || (!phone && body.paymentScope !== 'international')) {
        return response.status(400).json({
          ok: false,
          error: 'Nom, adresse et téléphone requis.'
        });
      }
      const city = cleanText(body.city || body.rawCity, 'Douala');
      const quartier = cleanText(body.quartier, '');
      const orderId = cleanText(body.orderId || body.id || body.reference, `EMIL-${Date.now()}`);

      // Step A: Authoritative server-side quote & stock + variant + promo reservation validation
      const quote = await pricingService.calculateOrderQuote({
        ...body,
        orderId,
        city,
        quartier,
        mutatePromoReservation: true
      });

      const preservedEngravings = quote.engravingsBreakdown.length > 0
        ? (body.engravings ?? quote.engravingsBreakdown)
        : (body.engravings !== undefined ? body.engravings : null);

      // Security: public checkout creation MUST NEVER self-confirm payment or consume permanent promo/delivery slots.
      // Orders start as pending ('En attente') with held reservations until verified via webhook, NotchPay API, or admin confirmation.
      const result = await promoEngine.confirmOrder({
        ...body,
        orderId,
        name,
        phone,
        city,
        quartier,
        address,
        items: quote.validatedItems.length ? quote.validatedItems : (Array.isArray(body.items) ? body.items : []),
        engravings: preservedEngravings,
        engravingsBreakdown: quote.engravingsBreakdown,
        engravingsTotal: quote.engravingsTotal,
        itemsSubtotal: quote.itemsSubtotal,
        essentialsSavings: quote.essentialsSavings,
        totalSavings: quote.totalSavings,
        subtotal: quote.subtotal,
        giftSelected: quote.giftSelected,
        giftFee: quote.giftFee,
        giftMessage: quote.giftMessage,
        promoCode: quote.promoCode,
        promoPercent: quote.promoPercent,
        promoDiscount: quote.promoDiscount,
        deliveryFee: body.deliveryFee !== undefined ? body.deliveryFee : quote.deliveryFee,
        confirmPayment: false,
        trustedVerification: false,
        actor: body.channel === 'whatsapp' ? 'whatsapp-checkout' : 'checkout-order-create'
      });

      if (quote.tamperCorrected) {
        result.tamperCorrected = true;
        result.tamperFlags = quote.tamperFlags;
      }

      if (result.order) {
        await mirrorOrderToStoreAndLoyalty(result.order, { awardLoyalty: false }).catch(() => {});
      }

      if (result.campaign) {
        result.campaign = await attachBannerToCampaign(result.campaign);
      }
      broadcastRealtimeEvent({ type: 'promo_update', action: 'order_reserved' });
      return response.status(result.idempotent ? 200 : 201).json(result);
    } catch (error) {
      return response.status(error?.status || 400).json({
        ok: false,
        error: error?.message || 'Création de commande impossible.'
      });
    }
  });

  async function verifyNotchPayTransactionServerSide(reference) {
    const secretKey = String(process.env.NOTCHPAY_SECRET_KEY || '').trim();
    if (!secretKey) {
      return { configured: false, verified: false, reason: 'secret_key_missing' };
    }
    const resp = await httpFetch(`https://api.notchpay.co/payments/${encodeURIComponent(reference)}`, {
      method: 'GET',
      headers: {
        Authorization: secretKey,
        Accept: 'application/json'
      }
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return { configured: true, verified: false, reason: data?.message || `HTTP ${resp.status}`, data };
    }
    const tx = data?.transaction || data?.data?.transaction || data?.data || data;
    const txStatus = String(tx?.status || '').trim().toLowerCase();
    return {
      configured: true,
      verified: ['complete', 'completed', 'paid', 'success'].includes(txStatus),
      failed: ['failed', 'cancelled', 'canceled', 'expired', 'rejected'].includes(txStatus),
      status: txStatus,
      transaction: tx
    };
  }

  app.post('/api/payments/notchpay/initialize', rateLimit('notchpay-init', { windowMs: 60_000, max: 60 }), async (request, response) => {
    try {
      const secretKey = String(process.env.NOTCHPAY_SECRET_KEY || '').trim();
      if (!secretKey) {
        return response.status(503).json({
          ok: false,
          configured: false,
          reason: 'not_configured',
          error: 'Initialisation serveur NotchPay non configurée (NOTCHPAY_SECRET_KEY manquant).'
        });
      }
      const body = request.body || {};
      const orderId = cleanText(
        body.order?.id || body.order?.reference || body.orderId || body.merchant_reference || body.reference,
        ''
      );
      if (!orderId) {
        return response.status(400).json({ ok: false, error: 'orderId obligatoire.' });
      }
      const existingList = await promoEngine.listOrders();
      const order = existingList.find(o => o.id === orderId || o.reference === orderId);
      if (!order) {
        return response.status(404).json({ ok: false, error: 'Commande introuvable sur le serveur.' });
      }
      const authoritativeTotal = Math.max(0, Math.round(Number(order.total || 0)));
      if (!authoritativeTotal) {
        return response.status(400).json({ ok: false, error: 'Montant de commande invalide.' });
      }
      const customer = body.customer || {};
      const payload = {
        amount: authoritativeTotal,
        currency: 'XAF',
        reference: order.id,
        description: `Commande ${order.id} — L'Empreinte d'Emil`,
        customer: {
          name: cleanText(customer.name || order.name, 'Client'),
          email: cleanText(customer.email, '') || undefined,
          phone: cleanText(customer.phone || order.phone, '') || undefined
        },
        callback: cleanText(body.callbackUrl || body.callback, '') || undefined
      };
      const initResp = await httpFetch('https://api.notchpay.co/payments/initialize', {
        method: 'POST',
        headers: {
          Authorization: secretKey,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify(payload)
      });
      const initData = await initResp.json().catch(() => ({}));
      const tx = initData?.transaction || initData?.data?.transaction || initData?.data || initData;
      const checkoutUrl = cleanText(initData?.authorization_url || tx?.authorization_url || tx?.checkout_url || '', '');
      const txRef = cleanText(tx?.reference || initData?.reference || tx?.id || '', '');
      if (!initResp.ok || (!checkoutUrl && !txRef)) {
        return response.status(502).json({
          ok: false,
          error: initData?.message || 'Initialisation NotchPay refusée par le prestataire.'
        });
      }
      if (txRef) {
        await promoEngine.setOrderPaymentRef({ orderId: order.id, paymentRef: txRef });
      }
      return response.json({
        ok: true,
        configured: true,
        paymentId: txRef || order.id,
        reference: txRef || order.id,
        merchant_reference: order.id,
        checkoutUrl,
        authorization_url: checkoutUrl,
        amount: authoritativeTotal,
        currency: 'XAF',
        transaction: tx
      });
    } catch (error) {
      return response.status(502).json({
        ok: false,
        error: error?.message || 'Initialisation NotchPay impossible.'
      });
    }
  });

  app.post('/api/payments/notchpay/verify', async (request, response) => {
    try {
      const body = request.body || {};
      const merchantRefInput = cleanText(body.orderId || body.merchant_reference, '');
      const paymentRefInput = cleanText(body.paymentRef || body.transactionReference || body.trxref || body.reference || merchantRefInput, '');
      if (!merchantRefInput && !paymentRefInput) {
        return response.status(400).json({ ok: false, error: 'Référence de paiement requise.' });
      }
      const check = await verifyNotchPayTransactionServerSide(paymentRefInput || merchantRefInput);
      if (!check.configured) {
        return response.status(503).json({
          ok: false,
          configured: false,
          verified: false,
          error: 'Vérification serveur NotchPay non configurée (NOTCHPAY_SECRET_KEY manquant).'
        });
      }
      const tx = check.transaction || {};
      const txRef = cleanText(tx.reference || tx.id, '');
      const txMerchantRef = cleanText(tx.merchant_reference, '');
      const existingList = await promoEngine.listOrders();
      const existing = existingList.find(
        o =>
          (merchantRefInput && (o.id === merchantRefInput || o.reference === merchantRefInput)) ||
          (txMerchantRef && (o.id === txMerchantRef || o.reference === txMerchantRef)) ||
          (paymentRefInput && (o.paymentRef === paymentRefInput || o.id === paymentRefInput || o.reference === paymentRefInput)) ||
          (txRef && o.paymentRef === txRef)
      );
      const targetOrderId = existing?.id || txMerchantRef || merchantRefInput || paymentRefInput;

      if (check.verified) {
        const txCurrency = cleanText(tx.currency, '').toUpperCase();
        if (txCurrency && txCurrency !== 'XAF') {
          await promoEngine.recordAudit('payment_currency_mismatch', 'notchpay-verify', {
            orderId: targetOrderId,
            paymentRef: txRef || paymentRefInput,
            receivedCurrency: txCurrency
          });
          return response.status(400).json({ ok: false, verified: false, error: 'Devise de transaction invalide (XAF attendu).' });
        }
        const txAmount = tx.amount !== undefined && tx.amount !== null ? Number(tx.amount) : null;
        if (existing && txAmount !== null && Number.isFinite(txAmount) && txAmount < Number(existing.total || 0)) {
          await promoEngine.recordAudit('payment_amount_mismatch', 'notchpay-verify', {
            orderId: existing.id,
            paymentRef: txRef || paymentRefInput,
            expectedTotal: Number(existing.total || 0),
            paidAmount: txAmount
          });
          return response.status(400).json({ ok: false, verified: false, error: 'Montant payé inférieur au total attendu.' });
        }

        const result = await promoEngine.confirmOrder({
          ...(existing || {}),
          orderId: targetOrderId,
          paymentProvider: 'notchpay',
          paymentRef: txRef || paymentRefInput || targetOrderId,
          confirmPayment: true,
          trustedVerification: true,
          actor: 'notchpay-verify'
        });
        if (result.order) {
          const orderWithItems = {
            ...(existing || {}),
            ...result.order,
            items: Array.isArray(result.order.items) && result.order.items.length ? result.order.items : (existing?.items || [])
          };
          const stockAdj = await pricingService.applyOrderStockAdjustment({
            order: orderWithItems,
            direction: 'deduct',
            actor: 'notchpay-verify'
          }).catch(() => null);
          await pricingService.finalizePromoCodeConsumption({
            orderId: result.order.id,
            promoCode: result.order.promoCode || existing?.promoCode
          }).catch(() => {});
          const enrichedOrder = stockAdj ? { ...result.order, stockDeducted: Boolean(stockAdj.stockDeducted) } : result.order;
          const loyaltySync = await mirrorOrderToStoreAndLoyalty(enrichedOrder, { awardLoyalty: true }).catch(() => ({}));
          result.order = loyaltySync?.order || enrichedOrder;
          if (stockAdj) result.stockAdjustment = stockAdj;
        }
        if (result.campaign) {
          result.campaign = await attachBannerToCampaign(result.campaign);
        }
        broadcastRealtimeEvent({ type: 'promo_update', action: 'confirmed' });
        broadcastRealtimeEvent({ type: 'insights_update', action: 'confirmed' });
        return response.json({ ok: true, verified: true, action: 'confirmed', ...result });
      }
      if (check.failed) {
        const result = await promoEngine.releaseSlot({
          orderId: targetOrderId,
          reason: `notchpay_${check.status || 'failed'}`,
          status: check.status?.includes('fail') || check.status?.includes('reject') ? 'failed' : 'cancelled',
          actor: 'notchpay-verify'
        });
        await pricingService.releasePromoCodeReservation({
          orderId: targetOrderId,
          promoCode: existing?.promoCode
        }).catch(() => {});
        const updatedList = await promoEngine.listOrders();
        const updatedOrder = updatedList.find(o => o.id === targetOrderId || o.reference === targetOrderId);
        const orderToRestore = updatedOrder || existing || { id: targetOrderId };
        const stockRestore = await pricingService.applyOrderStockAdjustment({
          order: orderToRestore,
          direction: 'restore',
          actor: 'notchpay-verify-release'
        }).catch(() => null);
        if (updatedOrder) {
          const restoredOrder = stockRestore ? { ...updatedOrder, stockDeducted: Boolean(stockRestore.stockDeducted) } : updatedOrder;
          await mirrorOrderToStoreAndLoyalty(restoredOrder, { awardLoyalty: false }).catch(() => {});
        }
        if (result.campaign) {
          result.campaign = await attachBannerToCampaign(result.campaign);
        }
        broadcastRealtimeEvent({ type: 'promo_update', action: 'released' });
        return response.json({ ok: true, verified: false, action: 'released', ...result });
      }
      return response.json({ ok: true, verified: false, action: 'pending', status: check.status || 'pending' });
    } catch (error) {
      return response.status(502).json({ ok: false, error: error?.message || 'Vérification NotchPay impossible.' });
    }
  });

  app.post('/api/payments/webhook', async (request, response) => {
    try {
      const webhookSecret = String(process.env.NOTCHPAY_WEBHOOK_SECRET || '').trim();
      const notchSecretKey = String(process.env.NOTCHPAY_SECRET_KEY || '').trim();
      const allowUnsigned = Boolean(options.allowUnsignedWebhookForTest);
      const payload = request.body || {};
      const tx = payload.data?.transaction || payload.transaction || payload.data || payload;
      const txMerchantRef = cleanText(tx?.merchant_reference, '');
      const txRef = cleanText(tx?.reference || tx?.id, '');
      const payloadOrderId = cleanText(payload.orderId || payload.reference, '');

      let verifiedByApi = false;
      if (webhookSecret) {
        const sigHeader = String(
          request.get('X-Notch-Signature') || request.get('x-webhook-signature') || ''
        ).trim().replace(/^sha256=/i, '');
        const raw = request.rawBody || Buffer.from(JSON.stringify(request.body || {}));
        const expected = cryptoModule.createHmac('sha256', webhookSecret).update(raw).digest('hex');
        const sigBuf = Buffer.from(sigHeader, 'utf8');
        const expBuf = Buffer.from(expected, 'utf8');
        if (!sigHeader || sigBuf.length !== expBuf.length || !cryptoModule.timingSafeEqual(sigBuf, expBuf)) {
          return response.status(401).json({ ok: false, error: 'Signature webhook invalide.' });
        }
      } else if (!allowUnsigned) {
        const lookupRef = txRef || txMerchantRef || payloadOrderId;
        if (!notchSecretKey || !lookupRef) {
          return response.status(503).json({
            ok: false,
            error: 'Webhook rejeté : NOTCHPAY_WEBHOOK_SECRET ou NOTCHPAY_SECRET_KEY requis.'
          });
        }
        const apiCheck = await verifyNotchPayTransactionServerSide(lookupRef);
        if (!apiCheck.verified && !apiCheck.failed) {
          return response.status(401).json({ ok: false, error: 'Transaction webhook non vérifiée par NotchPay.' });
        }
        verifiedByApi = true;
      }

      const existingList = await promoEngine.listOrders();
      const existing = existingList.find(
        o =>
          (txMerchantRef && (o.id === txMerchantRef || o.reference === txMerchantRef)) ||
          (payloadOrderId && (o.id === payloadOrderId || o.reference === payloadOrderId)) ||
          (txRef && (o.paymentRef === txRef || o.id === txRef || o.reference === txRef))
      );
      const orderId = existing?.id || txMerchantRef || payloadOrderId || txRef;
      if (!orderId) {
        return response.status(400).json({ ok: false, error: 'Référence de commande absente.' });
      }
      const rawStatus = String(tx?.status || payload.status || payload.event || '').trim().toLowerCase();

      if (['complete', 'completed', 'confirmed', 'paid', 'success', 'payment.complete'].includes(rawStatus)) {
        const txCurrency = cleanText(tx?.currency || payload.currency, '').toUpperCase();
        if (txCurrency && txCurrency !== 'XAF') {
          await promoEngine.recordAudit('webhook_currency_mismatch', 'payment-webhook', {
            orderId,
            paymentRef: txRef || orderId,
            receivedCurrency: txCurrency
          });
          return response.status(400).json({ ok: false, error: 'Devise invalide (XAF attendu).' });
        }
        const txAmount = tx?.amount !== undefined && tx?.amount !== null ? Number(tx.amount) : null;
        if (existing && txAmount !== null && Number.isFinite(txAmount) && txAmount < Number(existing.total || 0)) {
          await promoEngine.recordAudit('webhook_amount_mismatch', 'payment-webhook', {
            orderId: existing.id,
            paymentRef: txRef || orderId,
            expectedTotal: Number(existing.total || 0),
            paidAmount: txAmount
          });
          return response.status(400).json({ ok: false, error: 'Montant webhook inférieur au total attendu.' });
        }

        const result = await promoEngine.confirmOrder({
          ...(existing || {}),
          orderId,
          city: cleanText(existing?.rawCity || existing?.city || tx?.city || payload.city, 'Douala'),
          quartier: cleanText(existing?.quartier || tx?.quartier || payload.quartier, ''),
          name: cleanText(existing?.name || tx?.customer?.name || payload.name, 'Client'),
          phone: cleanText(existing?.phone || tx?.customer?.phone || payload.phone, ''),
          address: cleanText(existing?.address || tx?.address || payload.address, 'Douala'),
          subtotal: existing ? Number(existing.subtotal || 0) : Number(payload.subtotal || tx?.subtotal || tx?.amount || 0),
          giftFee: existing ? Number(existing.giftFee || 0) : Number(payload.giftFee || 0),
          promoDiscount: existing ? Number(existing.promoDiscount || 0) : Number(payload.promoDiscount || 0),
          paymentProvider: 'notchpay',
          paymentRef: txRef || orderId,
          confirmPayment: true,
          trustedVerification: true,
          actor: verifiedByApi ? 'payment-webhook-api-verified' : 'payment-webhook'
        });
        if (result.order) {
          const orderWithItems = {
            ...(existing || {}),
            ...result.order,
            items: Array.isArray(result.order.items) && result.order.items.length ? result.order.items : (existing?.items || [])
          };
          const stockAdj = await pricingService.applyOrderStockAdjustment({
            order: orderWithItems,
            direction: 'deduct',
            actor: 'payment-webhook'
          }).catch(() => null);
          await pricingService.finalizePromoCodeConsumption({
            orderId: result.order.id,
            promoCode: result.order.promoCode || existing?.promoCode
          }).catch(() => {});
          const enrichedOrder = stockAdj ? { ...result.order, stockDeducted: Boolean(stockAdj.stockDeducted) } : result.order;
          const loyaltySync = await mirrorOrderToStoreAndLoyalty(enrichedOrder, { awardLoyalty: true }).catch(() => ({}));
          result.order = loyaltySync?.order || enrichedOrder;
          if (stockAdj) result.stockAdjustment = stockAdj;
        }
        if (result.campaign) {
          result.campaign = await attachBannerToCampaign(result.campaign);
        }
        broadcastRealtimeEvent({ type: 'promo_update', action: 'confirmed' });
        broadcastRealtimeEvent({ type: 'insights_update', action: 'confirmed' });
        return response.json({ ok: true, action: 'confirmed', ...result });
      }

      if (['failed', 'cancelled', 'canceled', 'expired', 'rejected', 'payment.failed', 'payment.canceled'].includes(rawStatus)) {
        const result = await promoEngine.releaseSlot({
          orderId,
          reason: `webhook_${rawStatus}`,
          status: rawStatus.includes('fail') || rawStatus.includes('reject') ? 'failed' : 'cancelled',
          actor: 'payment-webhook'
        });
        await pricingService.releasePromoCodeReservation({
          orderId,
          promoCode: existing?.promoCode
        }).catch(() => {});
        const updatedList = await promoEngine.listOrders();
        const updatedOrder = updatedList.find(o => o.id === orderId || o.reference === orderId);
        const orderToRestore = updatedOrder || existing || { id: orderId };
        const stockRestore = await pricingService.applyOrderStockAdjustment({
          order: orderToRestore,
          direction: 'restore',
          actor: 'payment-webhook-release'
        }).catch(() => null);
        if (updatedOrder) {
          const restoredOrder = stockRestore ? { ...updatedOrder, stockDeducted: Boolean(stockRestore.stockDeducted) } : updatedOrder;
          await mirrorOrderToStoreAndLoyalty(restoredOrder, { awardLoyalty: false }).catch(() => {});
        }
        if (result.campaign) {
          result.campaign = await attachBannerToCampaign(result.campaign);
        }
        broadcastRealtimeEvent({ type: 'promo_update', action: 'released' });
        return response.json({ ok: true, action: 'released', ...result });
      }

      return response.json({ ok: true, action: 'ignored', status: rawStatus });
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Erreur webhook.' });
    }
  });

  app.get('/api/admin/promo/free-delivery', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      response.setHeader('Cache-Control', 'no-store');
      const [overview, banner] = await Promise.all([
        promoEngine.getAdminOverview(),
        getPromoBannerConfig()
      ]);
      const campaign = { ...(overview.campaign || {}), banner };
      return response.json({ ok: true, ...overview, campaign, banner });
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Erreur promo admin.' });
    }
  });

  app.put('/api/admin/promo/free-delivery/banner', async (request, response) => {
    const claims = await requireAdmin(request, response);
    if (!claims) return;
    try {
      const body = request.body || {};
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return response.status(400).json({ ok: false, error: 'Objet de configuration de bannière attendu.' });
      }
      const existing = await getPromoBannerConfig();
      const currentBannerVer = Math.max(1, Number(existing.version || 1));
      if (
        body.expectedVersion !== undefined &&
        body.expectedVersion !== null &&
        body.expectedVersion !== '' &&
        Number(body.expectedVersion) !== currentBannerVer
      ) {
        return response.status(409).json({
          ok: false,
          conflict: true,
          currentVersion: currentBannerVer,
          currentUpdatedAt: existing.updatedAt || null,
          error: `Conflit de modification sur la bannière promo (v${body.expectedVersion} vs v${currentBannerVer}).`
        });
      }
      if (body.expectedUpdatedAt && existing.updatedAt && String(body.expectedUpdatedAt).trim() !== String(existing.updatedAt).trim()) {
        return response.status(409).json({
          ok: false,
          conflict: true,
          currentVersion: currentBannerVer,
          currentUpdatedAt: existing.updatedAt,
          error: 'Conflit temporel sur la bannière promotionnelle.'
        });
      }

      const nowIso = new Date(typeof options.getNow === 'function' ? options.getNow() : Date.now()).toISOString();
      const actor = cleanText(claims.sub, 'admin');

      const nextFr = normalizeBannerLocale(body.fr, DEFAULT_PROMO_BANNER.fr, existing.fr);
      const nextEn = normalizeBannerLocale(body.en, DEFAULT_PROMO_BANNER.en, existing.en);
      const frErr = validatePromoBannerLocale(nextFr, 'FR');
      if (frErr) return response.status(400).json({ ok: false, error: frErr });
      const enErr = validatePromoBannerLocale(nextEn, 'EN');
      if (enErr) return response.status(400).json({ ok: false, error: enErr });

      const nextBanner = {
        version: currentBannerVer + 1,
        visible: body.visible !== undefined ? Boolean(body.visible) : existing.visible,
        updatedAt: nowIso,
        updatedBy: actor,
        fr: nextFr,
        en: nextEn
      };

      const savedRecord = await writeStoreValue(PROMO_BANNER_STORE_KEY, nextBanner, 'set');
      let campaign = await promoEngine.getStatus();
      if (typeof body.enabled === 'boolean' && body.enabled !== Boolean(campaign.enabled)) {
        campaign = await promoEngine.setCampaignEnabled({
          enabled: body.enabled,
          actor,
          reason: cleanText(body.reason, 'banner_admin_update'),
          expectedVersion: body.expectedCampaignVersion ?? null
        });
      }

      await promoEngine.recordAudit('promo_banner_updated', actor, {
        visible: nextBanner.visible,
        enabled: Boolean(campaign.enabled),
        version: nextBanner.version
      }).catch(() => {});

      const campaignWithBanner = { ...campaign, banner: nextBanner };
      return response.json({
        ok: true,
        banner: nextBanner,
        campaign: campaignWithBanner,
        persistence: {
          supabase: Boolean(savedRecord?.savedToSupabase),
          firebase: Boolean(savedRecord?.savedToFirebase),
          localStore: Boolean(savedRecord?.savedToLocalStore),
          updatedAt: nextBanner.updatedAt
        }
      });
    } catch (error) {
      console.error('[PromoBanner] Échec sauvegarde bannière:', error);
      const status = error?.status || 500;
      return response.status(status).json({
        ok: false,
        conflict: Boolean(error?.conflict || status === 409),
        ...(error?.currentVersion !== undefined ? { currentVersion: error.currentVersion } : {}),
        ...(error?.currentUpdatedAt !== undefined ? { currentUpdatedAt: error.currentUpdatedAt } : {}),
        error: error?.message || "Impossible d'enregistrer la bannière promotionnelle."
      });
    }
  });

  app.post('/api/admin/promo/free-delivery/toggle', async (request, response) => {
    const claims = await requireAdmin(request, response);
    if (!claims) return;
    try {
      const enabled = Boolean(request.body?.enabled);
      const reason = cleanText(request.body?.reason, '');
      const status = await promoEngine.setCampaignEnabled({
        enabled,
        actor: cleanText(claims.sub, 'admin'),
        reason,
        expectedVersion: request.body?.expectedVersion ?? null,
        expectedUpdatedAt: request.body?.expectedUpdatedAt ?? null
      });
      const campaign = await attachBannerToCampaign(status);
      broadcastRealtimeEvent({ type: 'promo_update', action: 'toggle' });
      return response.json({ ok: true, campaign });
    } catch (error) {
      return sendAdminMutationError(response, error, 'Modification impossible.');
    }
  });

  const handleUpdateFreeDeliveryConfig = async (request, response) => {
    const claims = await requireAdmin(request, response);
    if (!claims) return;
    try {
      const status = await promoEngine.updateCampaignConfig(request.body || {}, cleanText(claims.sub, 'admin'));
      await writeStoreValue('promoDeliveryConfig', {
        version: status.version,
        enabled: status.enabled,
        maxSlots: status.maxSlots,
        startAt: status.startAt,
        deadlineAt: status.deadlineAt,
        minOrderAmount: status.minOrderAmount,
        eligibleCities: status.eligibleCities,
        eligibleZones: status.eligibleZones,
        updatedAt: status.updatedAt || new Date().toISOString()
      }, 'set').catch(() => {});
      const campaign = await attachBannerToCampaign(status);
      broadcastRealtimeEvent({ type: 'promo_update', action: 'config' });
      return response.json({ ok: true, campaign });
    } catch (error) {
      return sendAdminMutationError(response, error, 'Mise à jour de la campagne impossible.');
    }
  };
  app.put('/api/admin/promo/free-delivery/config', handleUpdateFreeDeliveryConfig);
  app.post('/api/admin/promo/free-delivery/config', handleUpdateFreeDeliveryConfig);

  /*
  |--------------------------------------------------------------------------
  | CHRISTMAS THEME MANAGER (Draft / Publish / Scheduling / Concurrency)
  |--------------------------------------------------------------------------
  */

  function getServerNowMs() {
    return typeof options.getNow === 'function' ? Number(options.getNow()) : Date.now();
  }

  async function inspectChristmasCloudKey(key) {
    const client = getSupa();
    const fbAdminDb = getFbDb();
    const result = {
      supabaseConfigured: Boolean(client),
      firebaseConfigured: Boolean(fbAdminDb),
      supabaseOk: false,
      firebaseOk: false,
      supabaseValue: null,
      firebaseValue: null,
      supabaseError: null,
      firebaseError: null
    };

    if (client) {
      try {
        const { data, error } = await client
          .from(SUPABASE_TABLE)
          .select('value')
          .eq('key', key)
          .maybeSingle();
        if (error) throw error;
        result.supabaseOk = true;
        result.supabaseValue = data?.value ?? null;
      } catch (err) {
        result.supabaseError = err?.message || String(err);
      }
    }

    if (fbAdminDb) {
      try {
        const snap = await fbAdminDb.ref(`storedData/${key}`).once('value');
        result.firebaseOk = true;
        result.firebaseValue = snap.val() ?? null;
      } catch (err) {
        result.firebaseError = err?.message || String(err);
      }
    }

    return result;
  }

  async function readChristmasThemeState(opts = {}) {
    let [rawPublished, rawDraft] = await Promise.all([
      readStoreValue(CHRISTMAS_PUBLISHED_STORE_KEY).catch(() => null),
      readStoreValue(CHRISTMAS_DRAFT_STORE_KEY).catch(() => null)
    ]);

    let storageHealth = null;
    if (opts.verifyCoherence) {
      const diag = await inspectChristmasCloudKey(CHRISTMAS_PUBLISHED_STORE_KEY);
      const supaVer = Number(diag.supabaseValue?.publishedVersion || 0);
      const fbVer = Number(diag.firebaseValue?.publishedVersion || 0);
      const coherent = (!diag.supabaseValue && !diag.firebaseValue)
        ? true
        : (diag.supabaseOk && diag.firebaseOk
            ? JSON.stringify(diag.supabaseValue || null) === JSON.stringify(diag.firebaseValue || null)
            : false);

      // If one cloud backend missed an update while temporarily down, prefer the newer publishedVersion
      if (diag.firebaseValue && fbVer > supaVer) {
        rawPublished = diag.firebaseValue;
      } else if (diag.supabaseValue && supaVer > fbVer) {
        rawPublished = diag.supabaseValue;
      }

      storageHealth = {
        supabaseConfigured: diag.supabaseConfigured,
        supabaseOk: diag.supabaseOk,
        supabaseError: diag.supabaseError,
        firebaseConfigured: diag.firebaseConfigured,
        firebaseOk: diag.firebaseOk,
        firebaseError: diag.firebaseError,
        coherent,
        supabasePublishedVersion: supaVer,
        firebasePublishedVersion: fbVer,
        usingLocalFallbackOnly: !diag.supabaseOk && !diag.firebaseOk
      };
    }

    const hasPublished = Boolean(rawPublished && typeof rawPublished === 'object' && Object.keys(rawPublished).length > 0);
    const hasDraft = Boolean(rawDraft && typeof rawDraft === 'object' && Object.keys(rawDraft).length > 0);
    const published = normalizeChristmasTheme(hasPublished ? rawPublished : DEFAULT_CHRISTMAS_THEME, DEFAULT_CHRISTMAS_THEME);
    const draft = normalizeChristmasTheme(hasDraft ? rawDraft : published, published);
    const nowMs = getServerNowMs();
    const effective = computeChristmasEffectiveState(published, nowMs);
    return {
      draft,
      published,
      effective,
      hasUnpublishedChanges: hasUnpublishedChristmasChanges(draft, published),
      serverNow: new Date(nowMs).toISOString(),
      ...(storageHealth ? { storageHealth } : {})
    };
  }

  app.get('/api/christmas-theme', async (_request, response) => {
    try {
      const state = await readChristmasThemeState();
      response.setHeader('Cache-Control', 'no-store');
      return response.json({
        ok: true,
        ...state.effective
      });
    } catch (error) {
      return response.status(500).json({
        ok: false,
        error: error?.message || 'Impossible de charger le thème de Noël.'
      });
    }
  });

  app.get('/api/admin/christmas-theme', async (request, response) => {
    const claims = await requireAdmin(request, response);
    if (!claims) return;
    try {
      const state = await readChristmasThemeState({ verifyCoherence: true });
      response.setHeader('Cache-Control', 'no-store');
      return response.json({
        ok: true,
        ...state
      });
    } catch (error) {
      return response.status(500).json({
        ok: false,
        error: error?.message || 'Impossible de charger la configuration Noël admin.'
      });
    }
  });

  app.put('/api/admin/christmas-theme/draft', async (request, response) => {
    const claims = await requireAdmin(request, response);
    if (!claims) return;
    try {
      const body = request.body || {};
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return response.status(400).json({ ok: false, error: 'Objet de configuration attendu.' });
      }
      const state = await readChristmasThemeState();
      if (
        body.expectedVersion !== undefined &&
        body.expectedVersion !== null &&
        Number(body.expectedVersion) !== Number(state.draft.version)
      ) {
        return response.status(409).json({
          ok: false,
          code: 'VERSION_CONFLICT',
          error: 'Le brouillon a été modifié par un autre administrateur. Rechargez la version actuelle avant d\'enregistrer.',
          ...state
        });
      }

      const payload = body.draft && typeof body.draft === 'object' ? body.draft : body;
      const nowMs = getServerNowMs();
      const nowIso = new Date(nowMs).toISOString();
      const actor = cleanText(claims.sub, 'admin');

      let normalizedDraft;
      try {
        normalizedDraft = normalizeChristmasTheme(payload, state.draft);
      } catch (valErr) {
        return response.status(400).json({
          ok: false,
          error: valErr?.message || 'Paramètres du thème de Noël invalides.'
        });
      }

      normalizedDraft.version = Number(state.draft.version || 1) + 1;
      normalizedDraft.publishedVersion = Number(state.published.publishedVersion || 1);
      normalizedDraft.updatedAt = nowIso;
      normalizedDraft.updatedBy = actor;
      normalizedDraft.publishedAt = state.published.publishedAt || null;

      const savedRecord = await writeStoreValue(CHRISTMAS_DRAFT_STORE_KEY, normalizedDraft, 'set');
      const hasUnpublishedChanges = hasUnpublishedChristmasChanges(normalizedDraft, state.published);

      return response.json({
        ok: true,
        draft: normalizedDraft,
        published: state.published,
        effective: state.effective,
        hasUnpublishedChanges,
        serverNow: nowIso,
        persistence: {
          supabase: Boolean(savedRecord?.savedToSupabase),
          firebase: Boolean(savedRecord?.savedToFirebase),
          localStore: Boolean(savedRecord?.savedToLocalStore),
          updatedAt: nowIso
        }
      });
    } catch (error) {
      console.error('[ChristmasTheme] Échec sauvegarde brouillon:', error);
      return response.status(500).json({
        ok: false,
        error: error?.message || "Impossible d'enregistrer le brouillon."
      });
    }
  });

  app.post('/api/admin/christmas-theme/publish', async (request, response) => {
    const claims = await requireAdmin(request, response);
    if (!claims) return;
    try {
      const body = request.body || {};
      const state = await readChristmasThemeState();
      if (
        body.expectedVersion !== undefined &&
        body.expectedVersion !== null &&
        Number(body.expectedVersion) !== Number(state.draft.version)
      ) {
        return response.status(409).json({
          ok: false,
          code: 'VERSION_CONFLICT',
          error: 'Le brouillon a changé entre-temps. Rechargez avant de publier.',
          ...state
        });
      }

      const rawSource = body.draft && typeof body.draft === 'object' ? body.draft : state.draft;
      const nowMs = getServerNowMs();
      const nowIso = new Date(nowMs).toISOString();
      const actor = cleanText(claims.sub, 'admin');

      let validated;
      try {
        validated = normalizeChristmasTheme(rawSource, state.draft);
      } catch (valErr) {
        return response.status(400).json({
          ok: false,
          error: valErr?.message || 'Configuration invalide pour publication.'
        });
      }

      const nextDraftVersion = Number(state.draft.version || 1) + 1;
      const nextPublishedVersion = Number(state.published.publishedVersion || 0) + 1;

      const publishedRecord = {
        ...validated,
        version: nextDraftVersion,
        publishedVersion: nextPublishedVersion,
        updatedAt: nowIso,
        publishedAt: nowIso,
        updatedBy: actor
      };

      const [savedDraft, savedPublished] = await Promise.all([
        writeStoreValue(CHRISTMAS_DRAFT_STORE_KEY, publishedRecord, 'set'),
        writeStoreValue(CHRISTMAS_PUBLISHED_STORE_KEY, publishedRecord, 'set')
      ]);

      await promoEngine.recordAudit('christmas_theme_published', actor, {
        enabled: publishedRecord.enabled,
        publishedVersion: nextPublishedVersion
      }).catch(() => {});

      const effective = computeChristmasEffectiveState(publishedRecord, nowMs);
      broadcastRealtimeEvent({ type: 'christmas_update', publishedVersion: nextPublishedVersion, action: 'publish' });
      return response.json({
        ok: true,
        draft: publishedRecord,
        published: publishedRecord,
        effective,
        hasUnpublishedChanges: false,
        serverNow: nowIso,
        persistence: {
          supabase: Boolean(savedPublished?.savedToSupabase && savedDraft?.savedToSupabase),
          firebase: Boolean(savedPublished?.savedToFirebase),
          localStore: Boolean(savedPublished?.savedToLocalStore),
          publishedAt: nowIso
        }
      });
    } catch (error) {
      console.error('[ChristmasTheme] Échec publication:', error);
      return response.status(500).json({
        ok: false,
        error: error?.message || 'Impossible de publier le thème de Noël.'
      });
    }
  });

  app.post('/api/admin/christmas-theme/restore-normal', async (request, response) => {
    const claims = await requireAdmin(request, response);
    if (!claims) return;
    try {
      const body = request.body || {};
      const state = await readChristmasThemeState();
      if (
        body.expectedVersion !== undefined &&
        body.expectedVersion !== null &&
        Number(body.expectedVersion) !== Number(state.draft.version)
      ) {
        return response.status(409).json({
          ok: false,
          code: 'VERSION_CONFLICT',
          error: 'Le brouillon a changé entre-temps. Rechargez avant de restaurer le thème normal.',
          ...state
        });
      }

      const nowMs = getServerNowMs();
      const nowIso = new Date(nowMs).toISOString();
      const actor = cleanText(claims.sub, 'admin');
      const nextDraftVersion = Number(state.draft.version || 1) + 1;
      const nextPublishedVersion = Number(state.published.publishedVersion || 0) + 1;

      const restored = normalizeChristmasTheme(
        {
          ...state.draft,
          enabled: false,
          schedule: {
            ...(state.draft.schedule || {}),
            autoActivate: false
          }
        },
        state.draft
      );
      restored.version = nextDraftVersion;
      restored.publishedVersion = nextPublishedVersion;
      restored.updatedAt = nowIso;
      restored.publishedAt = nowIso;
      restored.updatedBy = actor;

      const [savedDraft, savedPublished] = await Promise.all([
        writeStoreValue(CHRISTMAS_DRAFT_STORE_KEY, restored, 'set'),
        writeStoreValue(CHRISTMAS_PUBLISHED_STORE_KEY, restored, 'set')
      ]);

      await promoEngine.recordAudit('christmas_theme_restored_normal', actor, {
        publishedVersion: nextPublishedVersion
      }).catch(() => {});

      const effective = computeChristmasEffectiveState(restored, nowMs);
      broadcastRealtimeEvent({ type: 'christmas_update', publishedVersion: nextPublishedVersion, action: 'restore' });
      return response.json({
        ok: true,
        draft: restored,
        published: restored,
        effective,
        hasUnpublishedChanges: false,
        serverNow: nowIso,
        persistence: {
          supabase: Boolean(savedPublished?.savedToSupabase && savedDraft?.savedToSupabase),
          firebase: Boolean(savedPublished?.savedToFirebase),
          localStore: Boolean(savedPublished?.savedToLocalStore),
          publishedAt: nowIso
        }
      });
    } catch (error) {
      console.error('[ChristmasTheme] Échec restauration normale:', error);
      return response.status(500).json({
        ok: false,
        error: error?.message || 'Impossible de restaurer le thème normal.'
      });
    }
  });

  app.post('/api/admin/christmas-theme/discard-draft', async (request, response) => {
    const claims = await requireAdmin(request, response);
    if (!claims) return;
    try {
      const state = await readChristmasThemeState();
      const nowMs = getServerNowMs();
      const nowIso = new Date(nowMs).toISOString();
      const actor = cleanText(claims.sub, 'admin');

      const resetDraft = {
        ...state.published,
        version: Number(state.draft.version || 1) + 1,
        updatedAt: nowIso,
        updatedBy: actor
      };

      const savedDraft = await writeStoreValue(CHRISTMAS_DRAFT_STORE_KEY, resetDraft, 'set');
      return response.json({
        ok: true,
        draft: resetDraft,
        published: state.published,
        effective: state.effective,
        hasUnpublishedChanges: false,
        serverNow: nowIso,
        persistence: {
          supabase: Boolean(savedDraft?.savedToSupabase),
          firebase: Boolean(savedDraft?.savedToFirebase),
          localStore: Boolean(savedDraft?.savedToLocalStore)
        }
      });
    } catch (error) {
      return response.status(500).json({
        ok: false,
        error: error?.message || "Impossible d'annuler le brouillon."
      });
    }
  });

  app.post('/api/admin/promo/free-delivery/confirm', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const orderId = cleanText(request.body?.orderId, '');
      if (!orderId) return response.status(400).json({ ok: false, error: 'orderId requis.' });
      const existingList = await promoEngine.listOrders();
      const existing = existingList.find(o => o.id === orderId) || {};
      const result = await promoEngine.confirmOrder({
        ...existing,
        orderId,
        city: existing.rawCity || existing.city || 'Douala',
        quartier: existing.quartier || '',
        confirmPayment: true,
        trustedVerification: true,
        actor: 'admin-confirm'
      });
      if (result.order) {
        const orderWithItems = {
          ...(existing || {}),
          ...result.order,
          items: Array.isArray(result.order.items) && result.order.items.length ? result.order.items : (existing?.items || [])
        };
        const stockAdj = await pricingService.applyOrderStockAdjustment({
          order: orderWithItems,
          direction: 'deduct',
          actor: 'admin-confirm'
        }).catch(() => null);
        await pricingService.finalizePromoCodeConsumption({
          orderId: result.order.id,
          promoCode: result.order.promoCode || existing?.promoCode
        }).catch(() => {});
        const enrichedOrder = stockAdj ? { ...result.order, stockDeducted: Boolean(stockAdj.stockDeducted) } : result.order;
        const loyaltySync = await mirrorOrderToStoreAndLoyalty(enrichedOrder, { awardLoyalty: true }).catch(() => ({}));
        result.order = loyaltySync?.order || enrichedOrder;
        if (stockAdj) result.stockAdjustment = stockAdj;
      }
      if (result.campaign) {
        result.campaign = await attachBannerToCampaign(result.campaign);
      }
      broadcastRealtimeEvent({ type: 'promo_update', action: 'confirmed' });
      broadcastRealtimeEvent({ type: 'insights_update', action: 'confirmed' });
      return response.json(result);
    } catch (error) {
      return response.status(400).json({ ok: false, error: error?.message || 'Confirmation impossible.' });
    }
  });

  app.post('/api/admin/promo/free-delivery/release', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const orderId = cleanText(request.body?.orderId, '');
      if (!orderId) return response.status(400).json({ ok: false, error: 'orderId requis.' });
      const existingList = await promoEngine.listOrders();
      const existing = existingList.find(o => o.id === orderId || o.reference === orderId);
      const result = await promoEngine.releaseSlot({
        orderId,
        reason: cleanText(request.body?.reason, 'admin_cancelled'),
        status: 'cancelled',
        actor: 'admin-release'
      });
      await pricingService.releasePromoCodeReservation({
        orderId,
        promoCode: existing?.promoCode
      }).catch(() => {});
      const updatedList = await promoEngine.listOrders();
      const updatedOrder = updatedList.find(o => o.id === orderId || o.reference === orderId);
      const orderToRestore = updatedOrder || existing || { id: orderId };
      const stockRestore = await pricingService.applyOrderStockAdjustment({
        order: orderToRestore,
        direction: 'restore',
        actor: 'admin-release'
      }).catch(() => null);
      if (updatedOrder) {
        const restoredOrder = stockRestore ? { ...updatedOrder, stockDeducted: Boolean(stockRestore.stockDeducted) } : updatedOrder;
        await mirrorOrderToStoreAndLoyalty(restoredOrder, { awardLoyalty: false }).catch(() => {});
      }
      if (result.campaign) {
        result.campaign = await attachBannerToCampaign(result.campaign);
      }
      broadcastRealtimeEvent({ type: 'promo_update', action: 'released' });
      return response.json({ ok: true, ...result });
    } catch (error) {
      return response.status(400).json({ ok: false, error: error?.message || 'Libération impossible.' });
    }
  });

  app.get('/api/admin/orders', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const orders = await promoEngine.listOrders();
      return response.json({ ok: true, orders });
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Lecture commandes impossible.' });
    }
  });

  app.patch('/api/admin/orders/:id/status', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const targetId = cleanText(request.params.id, '');
      const result = await accountContestService.updateAdminOrderFulfillmentStatus(
        targetId,
        request.body?.status,
        {
          expectedVersion: request.body?.expectedVersion ?? null,
          expectedUpdatedAt: request.body?.expectedUpdatedAt ?? null
        }
      );
      const statusKey = result.statusKey;
      const existingList = await promoEngine.listOrders();
      const existing = existingList.find(o => o.id === targetId || o.reference === targetId);
      if (['paid', 'processing', 'shipped', 'delivered'].includes(statusKey) && existing) {
        await pricingService.finalizePromoCodeConsumption({
          orderId: existing.id,
          promoCode: existing.promoCode
        }).catch(() => {});
        const confirmedRes = await promoEngine.confirmOrder({
          ...existing,
          orderId: existing.id,
          confirmPayment: true,
          trustedVerification: true,
          actor: 'admin-status-confirm'
        }).catch(() => null);
        const ordBase = confirmedRes?.order || { ...existing, status: result.statusLabelFR };
        const ordWithItems = {
          ...existing,
          ...ordBase,
          items: Array.isArray(ordBase.items) && ordBase.items.length ? ordBase.items : (existing.items || [])
        };
        const stockAdj = await pricingService.applyOrderStockAdjustment({
          order: ordWithItems,
          direction: 'deduct',
          actor: 'admin-status-confirm'
        }).catch(() => null);
        const ordToMirror = stockAdj ? { ...ordBase, stockDeducted: Boolean(stockAdj.stockDeducted) } : ordBase;
        await mirrorOrderToStoreAndLoyalty(ordToMirror, { awardLoyalty: true }).catch(() => {});
        broadcastRealtimeEvent({ type: 'promo_update', action: 'confirmed' });
        broadcastRealtimeEvent({ type: 'insights_update', action: 'confirmed' });
      } else if (statusKey === 'cancelled') {
        await promoEngine.releaseSlot({
          orderId: targetId,
          reason: 'admin_status_cancelled',
          status: 'cancelled',
          actor: 'admin-status'
        }).catch(() => {});
        await pricingService.releasePromoCodeReservation({
          orderId: targetId,
          promoCode: existing?.promoCode
        }).catch(() => {});
        const updatedList = await promoEngine.listOrders();
        const updatedOrder = updatedList.find(o => o.id === targetId || o.reference === targetId);
        const orderToRestore = updatedOrder || existing || { id: targetId };
        const stockRestore = await pricingService.applyOrderStockAdjustment({
          order: orderToRestore,
          direction: 'restore',
          actor: 'admin-status-cancelled'
        }).catch(() => null);
        if (updatedOrder) {
          const restoredOrder = stockRestore ? { ...updatedOrder, stockDeducted: Boolean(stockRestore.stockDeducted) } : updatedOrder;
          await mirrorOrderToStoreAndLoyalty(restoredOrder, { awardLoyalty: false }).catch(() => {});
        }
        broadcastRealtimeEvent({ type: 'promo_update', action: 'released' });
        broadcastRealtimeEvent({ type: 'insights_update', action: 'released' });
      } else if (existing) {
        await mirrorOrderToStoreAndLoyalty({ ...existing, status: result.statusLabelFR }, { awardLoyalty: false }).catch(() => {});
      }
      broadcastRealtimeEvent({ type: 'account_update', action: 'upsert' });
      return response.json(result);
    } catch (error) {
      return sendAdminMutationError(response, error, 'Mise à jour statut impossible.');
    }
  });

  /*
  |--------------------------------------------------------------------------
  | MON COMPTE CLIENT API
  |--------------------------------------------------------------------------
  */

  app.get('/api/account/public-config', async (_request, response) => {
    try {
      const payload = await accountContestService.getAccountPublicConfig();
      return response.json(payload);
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Chargement configuration impossible.' });
    }
  });

  app.post('/api/account/otp/request', rateLimit('account-otp-req', { windowMs: 60_000, max: 15 }), async (request, response) => {
    try {
      const result = await accountContestService.requestCustomerOtp(request.body || {});
      return response.json(result);
    } catch (error) {
      return response.status(error?.status || 400).json({
        ok: false,
        code: error?.code || null,
        ...(error?.retryAfterSeconds !== undefined ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
        error: error?.message || "Impossible d'envoyer le code de vérification."
      });
    }
  });

  app.post('/api/account/otp/verify', rateLimit('account-otp-verify', { windowMs: 60_000, max: 30 }), async (request, response) => {
    try {
      const result = await accountContestService.verifyCustomerOtp(request.body || {});
      if (result.token) {
        setCustomerSessionCookie(request, response, result.token);
      }
      return response.json(result);
    } catch (error) {
      return response.status(error?.status || 401).json({
        ok: false,
        code: error?.code || null,
        ...(error?.remainingAttempts !== undefined ? { remainingAttempts: error.remainingAttempts } : {}),
        error: error?.message || 'Vérification du code OTP impossible.'
      });
    }
  });

  app.post('/api/account/session', rateLimit('account-session', { windowMs: 60_000, max: 30 }), async (request, response) => {
    try {
      const existingAuth = await accountContestService.verifyCustomerRequest(request).catch(() => null);
      const result = await accountContestService.loginOrResumeCustomer(request.body || {}, existingAuth);
      if (result.token) {
        setCustomerSessionCookie(request, response, result.token);
      }
      return response.json(result);
    } catch (error) {
      return response.status(error?.status || 401).json({
        ok: false,
        code: error?.code || null,
        ...(error?.remainingAttempts !== undefined ? { remainingAttempts: error.remainingAttempts } : {}),
        error: error?.message || 'Identification impossible.'
      });
    }
  });

  app.post('/api/account/logout', async (request, response) => {
    try {
      const claims = await accountContestService.verifyCustomerRequest(request).catch(() => null);
      if (claims) {
        await accountContestService.revokeCustomerToken(claims).catch(() => {});
      }
    } catch {}
    clearCustomerSessionCookie(request, response);
    return response.json({ ok: true });
  });

  app.get('/api/account/session', async (request, response) => {
    const customer = await accountContestService.verifyCustomerRequest(request);
    if (!customer) {
      return response.json({ ok: true, authenticated: false });
    }
    try {
      const payload = await accountContestService.getCustomerDashboard(customer);
      return response.json({ ...payload, authenticated: true });
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Chargement compte impossible.' });
    }
  });

  app.get('/api/account/me', async (request, response) => {
    const customer = await requireCustomer(request, response);
    if (!customer) return;
    try {
      const payload = await accountContestService.getCustomerDashboard(customer);
      return response.json(payload);
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Chargement compte impossible.' });
    }
  });

  app.put('/api/account/profile', async (request, response) => {
    const customer = await requireCustomer(request, response);
    if (!customer) return;
    try {
      const payload = await accountContestService.updateCustomerProfile(customer, request.body || {});
      return response.json(payload);
    } catch (error) {
      return response.status(error?.status || 400).json({
        ok: false,
        error: error?.message || 'Mise à jour du profil impossible.'
      });
    }
  });

  app.put('/api/account/favorites', async (request, response) => {
    const customer = await requireCustomer(request, response);
    if (!customer) return;
    try {
      const payload = await accountContestService.syncCustomerFavorites(customer, request.body?.favorites);
      return response.json(payload);
    } catch (error) {
      return response.status(error?.status || 400).json({
        ok: false,
        error: error?.message || 'Synchronisation favoris impossible.'
      });
    }
  });

  app.get('/api/account/orders', async (request, response) => {
    const customer = await requireCustomer(request, response);
    if (!customer) return;
    try {
      const payload = await accountContestService.listCustomerOrders(customer);
      return response.json(payload);
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Lecture commandes impossible.' });
    }
  });

  app.get('/api/account/orders/:id', async (request, response) => {
    const customer = await requireCustomer(request, response);
    if (!customer) return;
    try {
      const payload = await accountContestService.getCustomerOrderDetail(customer, request.params.id);
      if (!payload) {
        return response.status(404).json({ ok: false, error: 'Commande introuvable pour ce compte.' });
      }
      return response.json(payload);
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Lecture détail commande impossible.' });
    }
  });

  app.post('/api/account/referral-claim', async (request, response) => {
    const customer = await requireCustomer(request, response);
    if (!customer) return;
    try {
      const payload = await accountContestService.claimReferral(customer, request.body?.refCode);
      return response.json(payload);
    } catch (error) {
      return response.status(error?.status || 400).json({ ok: false, error: error?.message || 'Validation parrainage impossible.' });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | CONCOURS PUBLIC API
  |--------------------------------------------------------------------------
  */

  app.get('/api/concours/public', async (_request, response) => {
    try {
      const payload = await accountContestService.getConcoursPublic();
      return response.json(payload);
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Chargement concours impossible.' });
    }
  });

  app.post('/api/concours/participate', rateLimit('concours-participate', { windowMs: 60_000, max: 20 }), async (request, response) => {
    try {
      const result = await accountContestService.submitConcoursParticipation(request.body || {});
      broadcastRealtimeEvent({ type: 'concours_update', action: 'participate' });
      return response.status(201).json(result);
    } catch (error) {
      return response.status(error?.status || 400).json({
        ok: false,
        code: error?.code || undefined,
        error: error?.message || 'Inscription impossible.'
      });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | ADMIN MON COMPTE & CONCOURS API
  |--------------------------------------------------------------------------
  */

  app.get('/api/admin/account/overview', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const payload = await accountContestService.getAdminAccountOverview();
      return response.json(payload);
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Lecture espace client impossible.' });
    }
  });

  const sendAdminMutationError = (response, error, fallbackMessage) => {
    const status = error?.status || 400;
    return response.status(status).json({
      ok: false,
      conflict: Boolean(error?.conflict || status === 409),
      ...(error?.currentVersion !== undefined ? { currentVersion: error.currentVersion } : {}),
      ...(error?.currentUpdatedAt !== undefined ? { currentUpdatedAt: error.currentUpdatedAt } : {}),
      error: error?.message || fallbackMessage
    });
  };

  app.put('/api/admin/account/config', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const payload = await accountContestService.updateAdminAccountConfig(request.body || {});
      broadcastRealtimeEvent({ type: 'account_update', action: 'config' });
      return response.json(payload);
    } catch (error) {
      return sendAdminMutationError(response, error, 'Enregistrement configuration compte impossible.');
    }
  });

  app.put('/api/admin/referrals/config', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const payload = await accountContestService.updateAdminReferralConfig(request.body || {});
      broadcastRealtimeEvent({ type: 'account_update', action: 'referrals_config' });
      return response.json(payload);
    } catch (error) {
      return sendAdminMutationError(response, error, 'Enregistrement parrainage impossible.');
    }
  });

  app.get('/api/admin/concours/overview', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const payload = await accountContestService.getAdminConcoursOverview();
      return response.json(payload);
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Lecture concours impossible.' });
    }
  });

  app.put('/api/admin/concours/config', async (request, response) => {
    const claims = await requireAdmin(request, response);
    if (!claims) return;
    try {
      const payload = await accountContestService.updateAdminConcoursConfig(request.body || {}, claims.sub || 'admin');
      broadcastRealtimeEvent({ type: 'concours_update', action: 'config' });
      return response.json(payload);
    } catch (error) {
      return sendAdminMutationError(response, error, 'Enregistrement concours impossible.');
    }
  });

  app.put('/api/admin/concours/lots', async (request, response) => {
    const claims = await requireAdmin(request, response);
    if (!claims) return;
    try {
      const lots = Array.isArray(request.body) ? request.body : request.body?.lots;
      const meta = Array.isArray(request.body)
        ? {}
        : { expectedVersion: request.body?.expectedVersion, expectedUpdatedAt: request.body?.expectedUpdatedAt };
      const payload = await accountContestService.updateAdminConcoursLots(lots, claims.sub || 'admin', meta);
      broadcastRealtimeEvent({ type: 'concours_update', action: 'lots' });
      return response.json(payload);
    } catch (error) {
      return sendAdminMutationError(response, error, 'Enregistrement lots impossible.');
    }
  });

  app.put('/api/admin/concours/quiz', async (request, response) => {
    const claims = await requireAdmin(request, response);
    if (!claims) return;
    try {
      const quiz = Array.isArray(request.body) ? request.body : request.body?.quiz;
      const meta = Array.isArray(request.body)
        ? {}
        : { expectedVersion: request.body?.expectedVersion, expectedUpdatedAt: request.body?.expectedUpdatedAt };
      const payload = await accountContestService.updateAdminConcoursQuiz(quiz, claims.sub || 'admin', meta);
      broadcastRealtimeEvent({ type: 'concours_update', action: 'quiz' });
      return response.json(payload);
    } catch (error) {
      return sendAdminMutationError(response, error, 'Enregistrement quiz impossible.');
    }
  });

  app.put('/api/admin/concours/winners', async (request, response) => {
    const claims = await requireAdmin(request, response);
    if (!claims) return;
    try {
      const payload = await accountContestService.setOrDrawAdminConcoursWinners(request.body || {}, claims.sub || 'admin');
      broadcastRealtimeEvent({ type: 'concours_update', action: 'winners' });
      return response.json(payload);
    } catch (error) {
      return sendAdminMutationError(response, error, 'Gestion des gagnants impossible.');
    }
  });

  app.delete('/api/admin/concours/participants/:id', async (request, response) => {
    const claims = await requireAdmin(request, response);
    if (!claims) return;
    try {
      const meta = {
        expectedVersion: request.body?.expectedVersion ?? request.query?.expectedVersion,
        expectedUpdatedAt: request.body?.expectedUpdatedAt ?? request.query?.expectedUpdatedAt
      };
      const payload = await accountContestService.deleteAdminConcoursParticipant(request.params.id, claims.sub || 'admin', meta);
      broadcastRealtimeEvent({ type: 'concours_update', action: 'participant_delete' });
      return response.json(payload);
    } catch (error) {
      return sendAdminMutationError(response, error, 'Suppression participant impossible.');
    }
  });

  app.get('/api/admin/concours/participants/export', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const csv = await accountContestService.exportConcoursParticipantsCsv();
      response.setHeader('Content-Type', 'text/csv; charset=utf-8');
      response.setHeader('Content-Disposition', 'attachment; filename="concours-participants-lempreinte-demil.csv"');
      return response.status(200).send(csv);
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Export CSV impossible.' });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | ADMIN PRODUCTS SYNC & SAFE CLEANUP (Server service_role / Firebase Admin)
  |--------------------------------------------------------------------------
  */

  app.get('/api/catalog', async (_request, response) => {
    try {
      const supaAdmin = options.supabaseClient || getSupabaseClient();
      const fbAdminDb = options.firebaseAdminDb || getFirebaseAdminDbSafe();
      const normalizeCatalogEntry = (raw, defaultSource) => {
        if (!raw || typeof raw !== 'object') return null;
        const legacy = raw.legacy_data && typeof raw.legacy_data === 'object' ? raw.legacy_data : {};
        const id = cleanText(raw.id ?? raw.product_id ?? legacy.id, '');
        if (!id || syncService.isTombstoned('products', id)) return null;
        const listVal = v => Array.isArray(v) ? v : (v && typeof v === 'object' ? Object.values(v) : []);
        const imgs = [...listVal(raw.imgs), ...listVal(raw.images), ...listVal(legacy.imgs), ...listVal(legacy.images),
          raw.image, raw.imageUrl, raw.image_url, raw.img, legacy.image, legacy.imageUrl, legacy.img]
          .filter(u => typeof u === 'string' && u.trim())
          .map(u => u.trim());
        const dedupedImgs = [...new Set(imgs)];
        const nameFR = cleanText(raw.nameFR || raw.title_fr || raw.name_fr || raw.title || raw.name || legacy.nameFR || legacy.title_fr, '');
        const nameEN = cleanText(raw.nameEN || raw.title_en || raw.name_en || legacy.nameEN || legacy.title_en, '');
        const descFR = cleanText(raw.descFR || raw.description_fr || raw.desc_fr || raw.description || legacy.descFR || legacy.description_fr, '');
        const descEN = cleanText(raw.descEN || raw.description_en || raw.desc_en || legacy.descEN || legacy.description_en, '');
        const metaVersion = syncService.getEntityVersion('products', id);
        return {
          ...legacy,
          ...raw,
          id,
          catId: cleanText(raw.catId || raw.cat_id || raw.categoryId || raw.category_id || legacy.catId, 'uncategorized'),
          type: (raw.type || legacy.type) === 'bundle' || raw.is_bundle === true || raw.is_bundle === 'true' ? 'bundle' : 'single',
          is_bundle: Boolean(raw.is_bundle === true || raw.is_bundle === 'true' || raw.type === 'bundle' || legacy.is_bundle),
          title: nameFR || 'Sans titre',
          title_fr: nameFR,
          title_en: nameEN,
          nameFR,
          nameEN,
          description: descFR,
          description_fr: descFR,
          description_en: descEN,
          descFR,
          descEN,
          price: Math.max(0, Math.round(Number(raw.price ?? legacy.price ?? 0) || 0)),
          stock: raw.stock !== undefined && raw.stock !== null ? Math.max(0, Math.round(Number(raw.stock) || 0)) : legacy.stock,
          imgs: dedupedImgs,
          images: dedupedImgs,
          volumes: listVal(raw.volumes ?? legacy.volumes),
          variants: listVal(raw.variants ?? raw.volumes ?? legacy.variants),
          options: listVal(raw.options ?? raw.variants ?? raw.volumes ?? legacy.options),
          sizes: listVal(raw.sizes ?? legacy.sizes),
          pointures: listVal(raw.pointures ?? raw.shoeSizes ?? legacy.pointures ?? legacy.shoeSizes),
          colors: listVal(raw.colors ?? legacy.colors),
          bundleItems: listVal(raw.bundleItems ?? raw.bundle_items ?? legacy.bundleItems),
          bundle_items: listVal(raw.bundle_items ?? raw.bundleItems ?? legacy.bundle_items),
          engraving: (raw.engraving && typeof raw.engraving === 'object' && Object.keys(raw.engraving).length)
            ? raw.engraving
            : (legacy.engraving && typeof legacy.engraving === 'object' ? legacy.engraving : {}),
          isEssential: Boolean(raw.isEssential ?? raw.is_essential ?? legacy.isEssential ?? legacy.is_essential),
          active: raw.active !== undefined ? raw.active !== false : legacy.active !== false,
          source: raw.source || legacy.source || defaultSource,
          updatedAt: raw.updatedAt || raw.updated_at || legacy.updatedAt || null,
          version: metaVersion > 0 ? metaVersion : (Number(raw.version || legacy.version || 0) || 0)
        };
      };

      const fbMap = new Map();
      let fbReadable = false;
      if (fbAdminDb) {
        try {
          const snap = await fbAdminDb.ref('storedData/products').once('value');
          const rawFb = snap.val();
          fbReadable = true;
          const fbItems = Array.isArray(rawFb)
            ? rawFb
            : (rawFb && typeof rawFb === 'object' ? Object.values(rawFb) : []);
          for (const item of fbItems) {
            const norm = normalizeCatalogEntry(item, 'firebase');
            if (norm) fbMap.set(norm.id, norm);
          }
        } catch (fbErr) {
          console.warn('[Catalog] Lecture Firebase RTDB ignorée:', fbErr?.message || fbErr);
        }
      }

      const supaMap = new Map();
      if (supaAdmin) {
        try {
          const { data, error } = await supaAdmin.from('products').select('*');
          if (!error && Array.isArray(data)) {
            for (const row of data) {
              const norm = normalizeCatalogEntry(row, 'supabase');
              if (norm) supaMap.set(norm.id, norm);
            }
          }
        } catch (supaErr) {
          console.warn('[Catalog] Lecture Supabase products ignorée:', supaErr?.message || supaErr);
        }
      }

      const finalMap = new Map(fbMap);
      for (const [id, sbProd] of supaMap.entries()) {
        if (finalMap.has(id)) continue;
        // Firebase est prioritaire : ne pas réinjecter depuis Supabase un produit marqué Firebase absent de RTDB,
        // tout en conservant les produits explicitement Supabase-only (source === 'supabase') ou le mode sans Firebase.
        if (!fbReadable || fbMap.size === 0 || sbProd.source === 'supabase') {
          finalMap.set(id, sbProd);
        }
      }

      if (finalMap.size === 0) {
        const memProds = memoryStore.get('products')?.value;
        if (Array.isArray(memProds)) {
          for (const item of memProds) {
            const norm = normalizeCatalogEntry(item, 'local');
            if (norm && !finalMap.has(norm.id)) finalMap.set(norm.id, norm);
          }
        }
      }

      const productsList = [...finalMap.values()];
      const deletedProductIds = syncService
        .listTombstones({ collectionName: 'products', activeOnly: true, limit: 500 })
        .map(t => String(t.recordId));

      return response.json({
        ok: true,
        authoritative: fbReadable && fbMap.size > 0 ? 'firebase' : (supaMap.size > 0 ? 'supabase' : 'local'),
        products: productsList,
        deletedProductIds,
        versions: syncService.listMetadataMap('products'),
        storeVersions: syncService.listMetadataMap('store_data')
      });
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Chargement catalogue impossible.' });
    }
  });

  app.post('/api/admin/products', async (request, response) => {
    const claims = await requireAdmin(request, response);
    if (!claims) return;
    try {
      const supaAdmin = options.supabaseClient || getSupabaseClient();
      const fbAdminDb = options.firebaseAdminDb || getFirebaseAdminDbSafe();
      if (!supaAdmin && !fbAdminDb) {
        return response.status(503).json({
          ok: false,
          reason: 'not_configured',
          error: 'Aucun service de persistance produit configuré côté serveur.'
        });
      }

      const rawProduct = request.body?.product;
      if (!rawProduct || typeof rawProduct !== 'object' || Array.isArray(rawProduct)) {
        return response.status(400).json({ ok: false, error: 'Objet produit invalide.' });
      }
      const id = cleanText(rawProduct.id, '');
      const nameFR = cleanText(rawProduct.nameFR || rawProduct.title_fr || rawProduct.title, '');
      const price = Number(rawProduct.price);
      if (!id || !nameFR || !Number.isFinite(price) || price <= 0) {
        return response.status(400).json({ ok: false, error: 'Identifiant, nom français et prix valide obligatoires.' });
      }

      const sanitizedImgs = (Array.isArray(rawProduct.imgs) ? rawProduct.imgs : (Array.isArray(rawProduct.images) ? rawProduct.images : []))
        .filter(u => typeof u === 'string' && /^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/|data:image\/)/i.test(u));

      const nowIso = new Date().toISOString();
      const normalizedProduct = {
        ...rawProduct,
        id,
        nameFR,
        price: Math.round(price),
        stock: Math.max(0, Math.round(Number(rawProduct.stock || 0))),
        imgs: sanitizedImgs,
        updatedAt: nowIso
      };

      const preferFirebaseOnly = normalizedProduct.source === 'firebase' && fbAdminDb && !request.body?.syncBoth;
      let shouldUpsertSupabase = Boolean(supaAdmin && !preferFirebaseOnly);
      if (supaAdmin && preferFirebaseOnly) {
        try {
          const existingSb = await supaAdmin.from('products').select('id').eq('id', id).maybeSingle();
          if (existingSb?.data?.id) shouldUpsertSupabase = true;
        } catch (_) {}
      }

      // Legacy Firebase-only source updates that do not exist in Supabase keep targeting Firebase explicitly unless syncBoth=true
      const targetMode = preferFirebaseOnly && !shouldUpsertSupabase
        ? 'firebase'
        : (shouldUpsertSupabase && !fbAdminDb
            ? 'supabase'
            : (shouldUpsertSupabase && fbAdminDb ? 'both' : 'firebase'));

      let nonFallbackableSupaErr = null;
      let fbRollbackState = null;
      const syncRes = await syncService.executeDualWrite({
        collectionName: 'products',
        recordId: id,
        operationType: 'upsert',
        payload: normalizedProduct,
        sourceSystem: 'admin-api',
        actor: cleanText(claims.sub, 'admin'),
        expectedVersion: request.body?.expectedVersion ?? null,
        idempotencyKey: cleanText(request.body?.idempotencyKey, '') || null,
        allowTombstoneOverride: Boolean(request.body?.allowRestore),
        targetMode,
        applySupabase: supaAdmin && shouldUpsertSupabase
          ? async ({ version }) => {
              const row = buildSupabaseProductRow({ ...normalizedProduct, version });
              const { error } = await supaAdmin.from('products').upsert(row, { onConflict: 'id' });
              if (error) {
                const err = new Error(error.message || 'Écriture Supabase products refusée.');
                if (!isSupabaseFallbackableError(error)) {
                  nonFallbackableSupaErr = error;
                  err.nonRetryable = true;
                }
                throw err;
              }
              return true;
            }
          : null,
        applyFirebase: fbAdminDb && (preferFirebaseOnly || targetMode === 'both' || !supaAdmin || request.body?.syncBoth)
          ? async ({ version }) => {
              if (!preferFirebaseOnly && !request.body?.syncBoth && supaAdmin) {
                const snap = await fbAdminDb.ref('storedData/products').once('value');
                const raw = snap.val() || {};
                const matchKey = Object.keys(raw).find(k => raw[k] && String(raw[k].id) === id);
                if (matchKey === undefined) return true;
                fbRollbackState = { key: matchKey, existed: true, prev: raw[matchKey] };
                await fbAdminDb.ref(`storedData/products/${matchKey}`).set({ ...normalizedProduct, version, source: 'firebase' });
                return true;
              }
              const resolved = await resolveFirebaseAdminProductKey(fbAdminDb, id);
              if (resolved.existed) {
                try {
                  const snapPrev = await fbAdminDb.ref(`storedData/products/${resolved.key}`).once('value');
                  fbRollbackState = { key: resolved.key, existed: true, prev: snapPrev.val() };
                } catch (_) {}
              } else {
                fbRollbackState = { key: resolved.key, existed: false, prev: null };
              }
              await fbAdminDb.ref(`storedData/products/${resolved.key}`).set({ ...normalizedProduct, version, source: 'firebase' });
              return true;
            }
          : null,
        rollbackFirebase: fbAdminDb
          ? async () => {
              if (!fbRollbackState) return;
              if (fbRollbackState.existed && fbRollbackState.prev !== null && fbRollbackState.prev !== undefined) {
                await fbAdminDb.ref(`storedData/products/${fbRollbackState.key}`).set(fbRollbackState.prev);
              } else {
                await fbAdminDb.ref(`storedData/products/${fbRollbackState.key}`).remove();
              }
            }
          : null
      });

      if (!syncRes.ok) {
        if (syncRes.status === 409) {
          return response.status(409).json({
            ...syncRes,
            conflict: true,
            currentVersion: syncRes.conflict?.targetVersion ?? syncService.getEntityVersion('products', id)
          });
        }
        // Fallback rescue only if Firebase wasn't already attempted and Supabase threw a fallbackable outage error
        if (!nonFallbackableSupaErr && fbAdminDb && supaAdmin && !syncRes.persistence?.firebase?.attempted && syncRes.persistence?.supabase?.error && isSupabaseFallbackableError({ message: syncRes.persistence.supabase.error })) {
          const { key } = await resolveFirebaseAdminProductKey(fbAdminDb, id);
          const rescueProduct = { ...normalizedProduct, version: Math.max(1, Number(syncRes.version || 0) + 1), source: 'firebase' };
          await fbAdminDb.ref(`storedData/products/${key}`).set(rescueProduct);
          pricingService.invalidateCatalogCache();
          broadcastRealtimeEvent({ type: 'products_update', id, action: 'upsert' });
          return response.json({
            ok: true,
            product: rescueProduct,
            savedToSupabase: false,
            savedToFirebase: true,
            operationId: syncRes.operationId,
            version: rescueProduct.version,
            syncState: 'accepted_pending_sync',
            outboxQueued: syncRes.outboxQueued || [],
            fallbackReason: syncRes.persistence.supabase.error
          });
        }
        return response.status(syncRes.status || 502).json({
          ok: false,
          error: nonFallbackableSupaErr?.message || syncRes.error || 'Aucune source de données produit n’a confirmé l’enregistrement.',
          syncStatus: syncRes.syncStatus,
          syncState: syncRes.syncState || 'failed'
        });
      }

      if (nonFallbackableSupaErr && !syncRes.persistence?.supabase?.ok) {
        return response.status(502).json({
          ok: false,
          error: nonFallbackableSupaErr.message || 'Écriture Supabase products refusée.'
        });
      }

      const finalProduct = { ...normalizedProduct, version: syncRes.version };
      const savedToSupabase = Boolean(syncRes.persistence?.supabase?.ok);
      // Accurate flag for U2 (Firebase wasn't written if product wasn't in FB & !syncBoth)
      const fbCheckSaved = preferFirebaseOnly ? Boolean(syncRes.persistence?.firebase?.ok) : (Boolean(syncRes.persistence?.firebase?.ok) && Boolean(request.body?.syncBoth || !savedToSupabase));

      // Cleanup obsolete Supabase product-media objects only AFTER confirmed save and if unused elsewhere
      const removedUrls = Array.isArray(request.body?.removedImageUrls) ? request.body.removedImageUrls : [];
      if (supaAdmin && savedToSupabase && removedUrls.length) {
        try {
          const safeProductPrefix = sanitizeStorageSegment(id, 'general') + '/';
          const candidatePaths = removedUrls
            .filter(u => !sanitizedImgs.includes(u))
            .map(u => ({ url: u, path: extractSupabaseStorageObjectPath(u, 'product-media') }))
            .filter(item => Boolean(item.path) && item.path.startsWith(safeProductPrefix));

          if (candidatePaths.length) {
            const { data: allRows } = await supaAdmin.from('products').select('id,images');
            const referencedElsewhere = new Set();
            (Array.isArray(allRows) ? allRows : []).forEach(r => {
              if (String(r.id) === id) return;
              const imgs = Array.isArray(r.images) ? r.images : [];
              imgs.forEach(u => referencedElsewhere.add(u));
            });
            const safeDeletePaths = candidatePaths
              .filter(item => !referencedElsewhere.has(item.url))
              .map(item => item.path);
            if (safeDeletePaths.length) {
              await supaAdmin.storage.from('product-media').remove(safeDeletePaths);
            }
          }
        } catch (cleanupError) {
          console.warn('[Products] Nettoyage différé Storage ignoré :', cleanupError?.message || cleanupError);
        }
      }

      pricingService.invalidateCatalogCache();
      broadcastRealtimeEvent({ type: 'products_update', id, action: 'upsert' });
      return response.json({
        ok: true,
        deduplicated: Boolean(syncRes.deduplicated),
        product: finalProduct,
        savedToSupabase,
        savedToFirebase: fbCheckSaved,
        operationId: syncRes.operationId,
        version: syncRes.version,
        syncStatus: syncRes.syncStatus,
        syncState: syncRes.syncState,
        outboxQueued: syncRes.outboxQueued || []
      });
    } catch (error) {
      return response.status(502).json({
        ok: false,
        error: error?.message || 'Enregistrement produit impossible.'
      });
    }
  });

  app.delete('/api/admin/products/:id', async (request, response) => {
    const claims = await requireAdmin(request, response);
    if (!claims) return;
    try {
      const supaAdmin = options.supabaseClient || getSupabaseClient();
      const fbAdminDb = options.firebaseAdminDb || getFirebaseAdminDbSafe();
      if (!supaAdmin && !fbAdminDb) {
        return response.status(503).json({ ok: false, reason: 'not_configured', error: 'Service produit non configuré.' });
      }

      const id = cleanText(request.params.id, '');
      if (!id) return response.status(400).json({ ok: false, error: 'Identifiant produit manquant.' });

      let snapshot = null;
      if (fbAdminDb) {
        try {
          const snap = await fbAdminDb.ref('storedData/products').once('value');
          const raw = snap.val() || {};
          const key = Object.keys(raw).find(k => raw[k] && String(raw[k].id) === id);
          if (key !== undefined) snapshot = raw[key];
        } catch (_) {}
      }
      if (!snapshot && supaAdmin) {
        try {
          const { data } = await supaAdmin.from('products').select('*').eq('id', id).maybeSingle();
          if (data) snapshot = data;
        } catch (_) {}
      }

      const delRes = await syncService.executeDualDelete({
        collectionName: 'products',
        recordId: id,
        deletedBy: cleanText(claims.sub, 'admin'),
        reason: cleanText(request.body?.reason, 'admin_delete'),
        snapshot: snapshot || { id },
        applySupabaseDelete: supaAdmin
          ? async () => {
              const { error } = await supaAdmin.from('products').delete().eq('id', id);
              if (error) throw error;
              return true;
            }
          : null,
        applyFirebaseDelete: fbAdminDb
          ? async () => {
              const snap = await fbAdminDb.ref('storedData/products').once('value');
              const raw = snap.val() || {};
              const keys = Object.keys(raw).filter(k => raw[k] && String(raw[k].id) === id);
              if (keys.length) {
                await Promise.all(keys.map(k => fbAdminDb.ref(`storedData/products/${k}`).remove()));
              }
              return true;
            }
          : null
      });

      if (!delRes.ok) {
        return response.status(delRes.status || 502).json({
          ok: false,
          error: delRes.error || 'Suppression produit impossible.'
        });
      }

      pricingService.invalidateCatalogCache();
      broadcastRealtimeEvent({ type: 'products_update', id, action: 'delete' });
      return response.json({
        ok: true,
        id,
        deletedAny: Boolean(delRes.persistence?.supabase?.ok || delRes.persistence?.firebase?.ok),
        tombstone: delRes.tombstone,
        outboxQueued: delRes.outboxQueued || []
      });
    } catch (error) {
      return response.status(502).json({ ok: false, error: error?.message || 'Suppression produit impossible.' });
    }
  });

  app.patch('/api/admin/products/:id/stock', async (request, response) => {
    const claims = await requireAdmin(request, response);
    if (!claims) return;
    try {
      const supaAdmin = options.supabaseClient || getSupabaseClient();
      const fbAdminDb = options.firebaseAdminDb || getFirebaseAdminDbSafe();
      if (!supaAdmin && !fbAdminDb) {
        return response.status(503).json({ ok: false, reason: 'not_configured', error: 'Service produit non configuré.' });
      }

      const id = cleanText(request.params.id, '');
      const stock = Number(request.body?.stock);
      if (!id || !Number.isFinite(stock) || stock < 0) {
        return response.status(400).json({ ok: false, error: 'Stock ou identifiant invalide.' });
      }
      const nextStock = Math.round(stock);
      const nowIso = new Date().toISOString();

      // Load full authoritative product before patching so outbox replay and cross-DB mirror stay consistent
      let existingProduct = null;
      if (fbAdminDb) {
        try {
          const snap = await fbAdminDb.ref('storedData/products').once('value');
          const raw = snap.val() || {};
          const matchKey = Object.keys(raw).find(k => raw[k] && String(raw[k].id) === id);
          if (matchKey !== undefined) existingProduct = raw[matchKey];
        } catch (_) {}
      }
      if (!existingProduct && supaAdmin) {
        try {
          const { data } = await supaAdmin.from('products').select('*').eq('id', id).maybeSingle();
          if (data) {
            const legacy = data.legacy_data && typeof data.legacy_data === 'object' ? data.legacy_data : {};
            existingProduct = { ...legacy, ...data, id, imgs: legacy.imgs || data.images || [] };
          }
        } catch (_) {}
      }
      const mergedProduct = {
        ...(existingProduct && typeof existingProduct === 'object' ? existingProduct : {}),
        id,
        stock: nextStock,
        updatedAt: nowIso
      };

      const syncRes = await syncService.executeDualWrite({
        collectionName: 'products',
        recordId: id,
        operationType: 'patch',
        payload: mergedProduct,
        sourceSystem: 'admin-stock-api',
        actor: cleanText(claims.sub, 'admin'),
        expectedVersion: request.body?.expectedVersion ?? null,
        idempotencyKey: cleanText(request.body?.idempotencyKey, '') || null,
        applySupabase: supaAdmin
          ? async ({ version }) => {
              if (existingProduct) {
                const { error } = await supaAdmin.from('products').update({
                  stock: nextStock,
                  legacy_data: { ...mergedProduct, version }
                }).eq('id', id);
                if (error) {
                  const err = new Error(error.message || 'Mise à jour stock Supabase refusée.');
                  if (!isSupabaseFallbackableError(error)) err.nonRetryable = true;
                  throw err;
                }
              } else {
                const { error } = await supaAdmin.from('products').update({ stock: nextStock }).eq('id', id);
                if (error) {
                  const err = new Error(error.message || 'Mise à jour stock Supabase refusée.');
                  if (!isSupabaseFallbackableError(error)) err.nonRetryable = true;
                  throw err;
                }
              }
              return true;
            }
          : null,
        applyFirebase: fbAdminDb
          ? async ({ version }) => {
              const snap = await fbAdminDb.ref('storedData/products').once('value');
              const raw = snap.val() || {};
              const keys = Object.keys(raw).filter(k => raw[k] && String(raw[k].id) === id);
              if (keys.length) {
                await Promise.all(keys.map(k => fbAdminDb.ref(`storedData/products/${k}`).update({ stock: nextStock, version, updatedAt: nowIso })));
              } else if (existingProduct) {
                const resolved = await resolveFirebaseAdminProductKey(fbAdminDb, id);
                await fbAdminDb.ref(`storedData/products/${resolved.key}`).set({ ...mergedProduct, version, source: 'firebase' });
              }
              return true;
            }
          : null
      });

      if (!syncRes.ok) {
        if (syncRes.status === 409) {
          return response.status(409).json({
            ...syncRes,
            conflict: true,
            currentVersion: syncRes.conflict?.targetVersion ?? syncService.getEntityVersion('products', id)
          });
        }
        return response.status(syncRes.status || 502).json({
          ok: false,
          error: syncRes.error || 'Mise à jour stock impossible.',
          syncState: syncRes.syncState || 'failed'
        });
      }

      pricingService.invalidateCatalogCache();
      broadcastRealtimeEvent({ type: 'products_update', id, action: 'stock' });
      return response.json({
        ok: true,
        id,
        stock: nextStock,
        version: syncRes.version,
        product: { ...mergedProduct, version: syncRes.version },
        savedToSupabase: Boolean(syncRes.persistence?.supabase?.ok),
        savedToFirebase: Boolean(syncRes.persistence?.firebase?.ok),
        operationId: syncRes.operationId,
        syncStatus: syncRes.syncStatus,
        syncState: syncRes.syncState,
        outboxQueued: syncRes.outboxQueued || []
      });
    } catch (error) {
      return response.status(502).json({ ok: false, error: error?.message || 'Mise à jour stock impossible.' });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | STORE GLOBAL & INSIGHTS
  |--------------------------------------------------------------------------
  */

  app.get('/api/store/insights', async (_request, response) => {
    try {
      response.setHeader('Cache-Control', 'no-store');
      const [products, mergedOrdersMeta, reviews, bundlesRaw, insightsCfg] = await Promise.all([
        pricingService.loadOfficialProductsCatalog().catch(() => []),
        loadMergedOrdersForStats(),
        readAllServerReviews().catch(() => []),
        readStoreValue('bundleRelations').catch(() => []),
        getInsightsConfig()
      ]);
      const insights = computeStoreInsights({
        products,
        orders: mergedOrdersMeta.orders,
        orderStatuses: mergedOrdersMeta.orderStatuses,
        reviews,
        bundleRelations: Array.isArray(bundlesRaw) ? bundlesRaw : Object.values(bundlesRaw || {}),
        config: insightsCfg
      });
      return response.json({ ok: true, ...insights });
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Calcul insights impossible.' });
    }
  });

  app.get('/api/recommendations/:productId', async (request, response) => {
    try {
      response.setHeader('Cache-Control', 'no-store');
      const productId = cleanText(request.params.productId, '');
      const cartIds = cleanText(request.query.cartIds, '')
        .split(',')
        .map(v => v.trim())
        .filter(Boolean);
      const sourceIds = productId === 'cart'
        ? cartIds
        : [productId, ...cartIds].filter(Boolean);
      const [products, mergedOrdersMeta, reviews, bundlesRaw, insightsCfg] = await Promise.all([
        pricingService.loadOfficialProductsCatalog().catch(() => []),
        loadMergedOrdersForStats(),
        readAllServerReviews().catch(() => []),
        readStoreValue('bundleRelations').catch(() => []),
        getInsightsConfig()
      ]);
      const recommendations = getComplementaryRecommendations({
        sourceProductIds: sourceIds,
        cartProductIds: cartIds,
        products,
        orders: mergedOrdersMeta.orders,
        orderStatuses: mergedOrdersMeta.orderStatuses,
        reviews,
        bundleRelations: Array.isArray(bundlesRaw) ? bundlesRaw : Object.values(bundlesRaw || {}),
        config: insightsCfg
      });
      return response.json({
        ok: true,
        recommendations,
        config: insightsCfg.recommendations
      });
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Calcul recommandations impossible.' });
    }
  });

  app.get('/api/admin/insights/config', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const config = await getInsightsConfig();
      return response.json({ ok: true, config });
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Lecture config insights impossible.' });
    }
  });

  const handleUpsertAdminInsightsConfig = async (request, response) => {
    const claims = await requireAdmin(request, response);
    if (!claims) return;
    try {
      const current = await getInsightsConfig();
      const rawBody = request.body && typeof request.body === 'object' ? request.body : {};
      const body = rawBody.config && typeof rawBody.config === 'object' ? rawBody.config : rawBody;
      const expectedVersion = rawBody.expectedVersion ?? body.expectedVersion;
      const expectedUpdatedAt = rawBody.expectedUpdatedAt ?? body.expectedUpdatedAt;
      const currentVersion = Math.max(1, Number(current.version || 1));

      if (expectedVersion !== undefined && expectedVersion !== null && expectedVersion !== '' && Number(expectedVersion) !== currentVersion) {
        return response.status(409).json({
          ok: false,
          conflict: true,
          currentVersion,
          currentUpdatedAt: current.updatedAt || null,
          error: `Conflit de modification sur la configuration insights (v${expectedVersion} vs v${currentVersion}).`
        });
      }
      if (expectedUpdatedAt && current.updatedAt && String(expectedUpdatedAt).trim() !== String(current.updatedAt).trim()) {
        return response.status(409).json({
          ok: false,
          conflict: true,
          currentVersion,
          currentUpdatedAt: current.updatedAt,
          error: 'Conflit temporel sur la configuration insights.'
        });
      }

      const next = normalizeInsightsConfig({
        version: currentVersion + 1,
        badges: { ...current.badges, ...(body.badges || {}) },
        reviews: { ...current.reviews, ...(body.reviews || {}) },
        recommendations: { ...current.recommendations, ...(body.recommendations || {}) },
        updatedAt: new Date().toISOString(),
        updatedBy: cleanText(claims.sub, 'admin')
      });
      await writeStoreValue('storeInsightsConfig', next, 'set');
      broadcastRealtimeEvent({ type: 'insights_update', action: 'config' });
      return response.json({ ok: true, config: next });
    } catch (error) {
      return sendAdminMutationError(response, error, 'Mise à jour config insights impossible.');
    }
  };

  app.put('/api/admin/insights/config', handleUpsertAdminInsightsConfig);
  app.post('/api/admin/insights/config', handleUpsertAdminInsightsConfig);

  app.get('/api/store', async (request, response) => {
    try {
      const isAdmin = Boolean(await promoEngine.verifyAdminRequest(request));
      const client = getSupa();
      const fbAdminDb = getFbDb();

      const readFirebaseStoreMap = async () => {
        const out = {};
        if (!fbAdminDb) return out;
        try {
          const snap = await fbAdminDb.ref('storedData').once('value');
          const fbAll = snap.val();
          if (fbAll && typeof fbAll === 'object' && !Array.isArray(fbAll)) {
            for (const [k, val] of Object.entries(fbAll)) {
              if (!k || k === 'products' || SERVER_INTERNAL_ONLY_KEYS.has(k)) continue;
              if (val === null || val === undefined) continue;
              if (isAdmin || !SENSITIVE_STORE_KEYS.has(k)) {
                out[k] = val;
              }
            }
          }
        } catch (fbErr) {
          console.warn('[Store] Lecture globale Firebase ignorée:', fbErr?.message || fbErr);
        }
        return out;
      };

      const readMemoryStoreMap = () => {
        const out = {};
        for (const [k, row] of memoryStore.entries()) {
          if (!k || SERVER_INTERNAL_ONLY_KEYS.has(k)) continue;
          if (isAdmin || !SENSITIVE_STORE_KEYS.has(k)) {
            out[k] = row?.value ?? emptyStoreValue(k);
          }
        }
        return out;
      };

      if (!client) {
        const [firebaseMap, memoryMap] = await Promise.all([
          readFirebaseStoreMap(),
          Promise.resolve(readMemoryStoreMap())
        ]);
        return response.json({
          ok: true,
          mode: fbAdminDb ? 'firebase-fallback' : 'local-persisted',
          versions: syncService.listMetadataMap('store_data'),
          deletedProductIds: syncService.listTombstones({ collectionName: 'products', activeOnly: true, limit: 500 }).map(t => String(t.recordId)),
          data: { ...memoryMap, ...firebaseMap }
        });
      }

      try {
        const [{ data, error }, firebaseMap] = await Promise.all([
          client.from(SUPABASE_TABLE).select('key,value,updated_at'),
          readFirebaseStoreMap()
        ]);

        if (error) {
          throw error;
        }

        const rows = Array.isArray(data) ? data : [];
        const memoryMap = readMemoryStoreMap();
        const supabaseMap = Object.fromEntries(
          rows
            .filter(row => row && row.key && !SERVER_INTERNAL_ONLY_KEYS.has(row.key) && (isAdmin || !SENSITIVE_STORE_KEYS.has(row.key)))
            .map(row => [row.key, row.value ?? emptyStoreValue(row.key)])
        );

        return response.json({
          ok: true,
          mode: fbAdminDb ? 'firebase-primary' : 'supabase',
          versions: syncService.listMetadataMap('store_data'),
          deletedProductIds: syncService.listTombstones({ collectionName: 'products', activeOnly: true, limit: 500 }).map(t => String(t.recordId)),
          data: { ...memoryMap, ...supabaseMap, ...firebaseMap }
        });
      } catch (supaError) {
        if (Boolean(options.supabaseClient) && !isSupabaseFallbackableError(supaError)) {
          throw supaError;
        }
        if (!isSupabaseFallbackableError(supaError)) {
          throw supaError;
        }
        const safeErr = formatSupabaseError(supaError);
        console.warn('[Supabase] Lecture globale dégradée -> fallback Firebase/local:', safeErr);
        const [firebaseMap, memoryMap] = await Promise.all([
          readFirebaseStoreMap(),
          Promise.resolve(readMemoryStoreMap())
        ]);
        return response.json({
          ok: true,
          mode: fbAdminDb ? 'firebase-fallback' : 'local-persisted',
          warning: safeErr,
          versions: syncService.listMetadataMap('store_data'),
          deletedProductIds: syncService.listTombstones({ collectionName: 'products', activeOnly: true, limit: 500 }).map(t => String(t.recordId)),
          data: { ...memoryMap, ...firebaseMap }
        });
      }
    } catch (error) {
      console.error('[Supabase] Lecture globale impossible:', error);

      return response.status(500).json({
        error: error?.message || 'Lecture Supabase impossible.'
      });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | STORE GLOBAL PATCH (Admin Protected)
  |--------------------------------------------------------------------------
  */

  app.patch('/api/store', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const updates = request.body?.value || request.body?.data || {};

      if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
        return response.status(400).json({
          error: 'Objet de mise à jour attendu.'
        });
      }

      if (Object.keys(updates).some(k => SERVER_INTERNAL_ONLY_KEYS.has(storeKeyFromPath(k).key))) {
        return response.status(403).json({ ok: false, error: 'Clé système réservée.' });
      }

      const expectedVersion = request.body?.expectedVersion ?? null;
      const expectedVersions = request.body?.expectedVersions && typeof request.body.expectedVersions === 'object'
        ? request.body.expectedVersions
        : {};
      const idempotencyKey = cleanText(request.body?.idempotencyKey, '') || null;

      const rows = [];
      for (const [key, value] of Object.entries(updates)) {
        const cleanKey = storeKeyFromPath(key).key;
        const perKeyExpected = expectedVersions[cleanKey] ?? expectedVersions[key] ?? expectedVersion;
        rows.push(await writeStoreValue(key, value, 'set', {
          expectedVersion: perKeyExpected,
          ...(idempotencyKey ? { idempotencyKey: `${idempotencyKey}:${cleanKey}` } : {})
        }));
      }

      const versions = Object.fromEntries(rows.filter(r => r && r.key).map(r => [r.key, r.version]));
      const syncState = rows.some(r => r?.syncState === 'accepted_pending_sync' || (Array.isArray(r?.outboxQueued) && r.outboxQueued.length > 0))
        ? 'accepted_pending_sync'
        : 'synced';
      const outboxQueued = rows.flatMap(r => Array.isArray(r?.outboxQueued) ? r.outboxQueued : []);

      return response.json({
        ok: true,
        rows,
        versions,
        syncState,
        outboxQueued
      });
    } catch (error) {
      console.error('[Supabase] Mise à jour globale impossible:', error);
      const status = error?.status >= 400 && error?.status < 600 ? error.status : 500;
      return response.status(status).json({
        ok: false,
        conflict: Boolean(error?.conflict || status === 409),
        ...(error?.code ? { code: error.code } : {}),
        ...(error?.currentVersion !== undefined ? { currentVersion: error.currentVersion } : {}),
        error: error?.message || 'Mise à jour Supabase impossible.'
      });
    }
  });

  app.get('/api/store-node', async (request, response) => {
    try {
      const pathValue = request.query.path || '';
      const { key } = storeKeyFromPath(pathValue);
      if (SERVER_INTERNAL_ONLY_KEYS.has(key)) {
        return response.status(403).json({ ok: false, error: 'Clé système réservée.' });
      }
      if (SENSITIVE_STORE_KEYS.has(key) && !(await requireAdmin(request, response))) return;
      const value = await readStoreValue(pathValue);
      return response.json({
        ok: true,
        path: pathValue,
        value: neutralizeStoreValue(pathValue, value)
      });
    } catch (error) {
      console.error('[Supabase] Lecture de chemin impossible:', error);
      return response.status(500).json({ error: error?.message || 'Lecture Supabase impossible.' });
    }
  });

  const handleStoreNodeWrite = async (request, response, mode) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const pathValue = request.query.path || '';
      const { key } = storeKeyFromPath(pathValue);
      if (SERVER_INTERNAL_ONLY_KEYS.has(key)) {
        return response.status(403).json({ ok: false, error: 'Clé système réservée.' });
      }
      const row = await writeStoreValue(pathValue, request.body?.value, mode, {
        expectedVersion: request.body?.expectedVersion ?? null
      });
      return response.json({
        ok: true,
        path: pathValue,
        value: row.value,
        version: row.version,
        updated_at: row.updated_at
      });
    } catch (error) {
      console.error('[Supabase] Écriture de chemin impossible:', error);
      const status = error?.status >= 400 && error?.status < 600 ? error.status : 500;
      return response.status(status).json({
        ok: false,
        conflict: Boolean(error?.conflict || status === 409),
        ...(error?.currentVersion !== undefined ? { currentVersion: error.currentVersion } : {}),
        error: error?.message || 'Écriture Supabase impossible.'
      });
    }
  };

  app.put('/api/store-node', (request, response) => handleStoreNodeWrite(request, response, 'set'));
  app.patch('/api/store-node', (request, response) => handleStoreNodeWrite(request, response, 'update'));

  app.delete('/api/store-node', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const { key } = storeKeyFromPath(request.query.path || '');
      if (!key) return response.status(400).json({ error: 'Clé de stockage manquante.' });
      if (SERVER_INTERNAL_ONLY_KEYS.has(key)) {
        return response.status(403).json({ ok: false, error: 'Clé système réservée.' });
      }
      await deleteStoreValue(key);
      return response.json({ ok: true });
    } catch (error) {
      console.error('[Supabase] Suppression impossible:', error);
      const status = error?.status >= 400 && error?.status < 600 ? error.status : 500;
      return response.status(status).json({ ok: false, error: error?.message || 'Suppression Supabase impossible.' });
    }
  });

  app.get('/api/store/:key', async (request, response) => {
    try {
      const { key } = storeKeyFromPath(request.params.key);
      if (SERVER_INTERNAL_ONLY_KEYS.has(key)) {
        return response.status(403).json({ ok: false, error: 'Clé système réservée.' });
      }
      if (SENSITIVE_STORE_KEYS.has(key) && !(await requireAdmin(request, response))) return;
      const value = await readStoreValue(request.params.key);
      return response.json({
        ok: true,
        key: request.params.key,
        version: syncService.getEntityVersion('store_data', key),
        value: neutralizeStoreValue(request.params.key, value)
      });
    } catch (error) {
      console.error('[Supabase] Lecture impossible:', error);
      return response.status(500).json({ error: error?.message || 'Lecture Supabase impossible.' });
    }
  });

  app.put('/api/store/:key', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const { key } = storeKeyFromPath(request.params.key);
      if (SERVER_INTERNAL_ONLY_KEYS.has(key)) {
        return response.status(403).json({ ok: false, error: 'Clé système réservée.' });
      }
      const row = await writeStoreValue(request.params.key, request.body?.value, 'set', {
        expectedVersion: request.body?.expectedVersion ?? null,
        idempotencyKey: cleanText(request.body?.idempotencyKey, '') || null
      });
      return response.json({ ok: true, ...row });
    } catch (error) {
      console.error('[Supabase] Écriture impossible:', error);
      const status = error?.status >= 400 && error?.status < 600 ? error.status : 500;
      return response.status(status).json({
        ok: false,
        conflict: Boolean(error?.conflict || status === 409),
        ...(error?.currentVersion !== undefined ? { currentVersion: error.currentVersion } : {}),
        error: error?.message || 'Écriture Supabase impossible.'
      });
    }
  });

  app.patch('/api/store/:key', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const { key } = storeKeyFromPath(request.params.key);
      if (SERVER_INTERNAL_ONLY_KEYS.has(key)) {
        return response.status(403).json({ ok: false, error: 'Clé système réservée.' });
      }
      const row = await writeStoreValue(request.params.key, request.body?.value || {}, 'update', {
        expectedVersion: request.body?.expectedVersion ?? null
      });
      return response.json({ ok: true, ...row });
    } catch (error) {
      console.error('[Supabase] Mise à jour impossible:', error);
      const status = error?.status >= 400 && error?.status < 600 ? error.status : 500;
      return response.status(status).json({
        ok: false,
        conflict: Boolean(error?.conflict || status === 409),
        ...(error?.currentVersion !== undefined ? { currentVersion: error.currentVersion } : {}),
        error: error?.message || 'Mise à jour Supabase impossible.'
      });
    }
  });

  app.delete('/api/store/:key', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const { key } = storeKeyFromPath(request.params.key);
      if (SERVER_INTERNAL_ONLY_KEYS.has(key)) {
        return response.status(403).json({ ok: false, error: 'Clé système réservée.' });
      }
      await deleteStoreValue(key);
      return response.json({ ok: true });
    } catch (error) {
      console.error('[Supabase] Suppression impossible:', error);
      const status = error?.status >= 400 && error?.status < 600 ? error.status : 500;
      return response.status(status).json({ ok: false, error: error?.message || 'Suppression Supabase impossible.' });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | PUSH NOTIFICATION PRODUCT & EVENTS (Admin Protected)
  |--------------------------------------------------------------------------
  */

  app.post('/api/notifications/product', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const result = await sendOneSignalNotification(request.body || {});
      return response.status(202).json({
        ok: true,
        handled: true,
        message: 'Notification OneSignal créée avec succès.',
        notificationId: result.id,
        subscriptionId: result.subscriptionId,
        oneSignalId: result.oneSignalId,
        data: result
      });
    } catch (error) {
      console.error('[Push API] Send failed:', error?.details || error);
      return response
        .status(error?.status >= 400 && error?.status < 600 ? error.status : 502)
        .json({
          ok: false,
          handled: false,
          error: error?.message || 'Notification impossible.',
          code: error?.code || null,
          details: error?.details || null
        });
    }
  });

  app.post('/api/push-events', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const result = await sendOneSignalNotification(request.body || {});
      return response.status(202).json({
        ok: true,
        handled: true,
        message: 'Notification OneSignal créée avec succès.',
        notificationId: result.id,
        subscriptionId: result.subscriptionId,
        oneSignalId: result.oneSignalId,
        data: result
      });
    } catch (error) {
      console.error('[OneSignal] Événement push impossible:', error?.details || error);
      return response
        .status(error?.status >= 400 && error?.status < 600 ? error.status : 502)
        .json({
          ok: false,
          handled: false,
          error: error?.message || 'Notification impossible.',
          code: error?.code || null,
          details: error?.details || null
        });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | UPLOAD (Admin or X-Upload-Token)
  |--------------------------------------------------------------------------
  */

  const ADMIN_UPLOAD_FOLDERS = new Set([
    'products',
    'categories',
    'account-banner',
    'concours-hero',
    'concours-lots',
    'editorial',
    'showcase',
    'christmas'
  ]);

  app.post('/api/upload', rateLimit('upload', { windowMs: 60_000, max: 30 }), async (request, response) => {
    try {
      const { dataUrl, folder, productId, name } = request.body || {};
      const safeFolder = String(folder || '').trim();
      if (safeFolder !== 'reviews' && !ADMIN_UPLOAD_FOLDERS.has(safeFolder)) {
        return response.status(400).json({ ok: false, error: 'Dossier invalide.' });
      }

      const expectedToken = String(process.env.UPLOAD_TOKEN || '').trim();
      const uploadHeader = request.get('X-Upload-Token');
      const hasUploadToken = Boolean(expectedToken && uploadHeader && uploadHeader === expectedToken);
      if (!hasUploadToken && ADMIN_UPLOAD_FOLDERS.has(safeFolder)) {
        const claims = await promoEngine.verifyAdminRequest(request);
        if (!claims) {
          return response.status(401).json({ ok: false, error: 'Upload admin non autorisé.' });
        }
      }

      if (!dataUrl) {
        return response.status(400).json({ ok: false, error: 'dataUrl obligatoire.' });
      }

      const parsedImage = parseValidatedBase64Image(dataUrl);
      const normalizedDataUrl = parsedImage.dataUrl;
      const supaAdmin = options.supabaseClient || getSupabaseClient();
      const imgbbKey = String(process.env.IMGBB_API_KEY || '').trim();

      let storageErrorMessage = '';
      if (supaAdmin) {
        const bucket = safeFolder === 'reviews' ? 'review-images' : 'product-media';
        const safeSubfolder = sanitizeStorageSegment(productId || name, 'general');
        const safeName = sanitizeStorageSegment(name, 'media');
        const digest16 = cryptoModule.createHash('sha256').update(parsedImage.buffer).digest('hex').slice(0, 16);
        const objectPath = (safeFolder === 'products' || safeFolder === 'reviews')
          ? `${safeSubfolder}/${digest16}-${safeName}.${parsedImage.ext}`
          : `${safeFolder}/${safeSubfolder}/${digest16}-${safeName}.${parsedImage.ext}`;

        try {
          const { error: uploadError } = await supaAdmin.storage
            .from(bucket)
            .upload(objectPath, parsedImage.buffer, {
              contentType: parsedImage.mime,
              cacheControl: '31536000',
              upsert: false
            });

          const isAlreadyExists = Boolean(
            uploadError && (
              String(uploadError.statusCode || '') === '409' ||
              uploadError.status === 409 ||
              /already exists|duplicate/i.test(String(uploadError.message || ''))
            )
          );

          if (!uploadError || isAlreadyExists) {
            const { data: pubData } = supaAdmin.storage.from(bucket).getPublicUrl(objectPath);
            const publicUrl = String(pubData?.publicUrl || '').trim();
            if (publicUrl && /^https?:\/\//i.test(publicUrl)) {
              return response.status(201).json({
                ok: true,
                provider: 'supabase-storage',
                bucket,
                path: objectPath,
                url: publicUrl,
                imageUrl: publicUrl,
                deduplicated: isAlreadyExists,
                contentType: parsedImage.mime
              });
            }
            storageErrorMessage = 'URL publique non générée par Supabase Storage.';
          } else {
            storageErrorMessage = uploadError.message || 'Erreur Supabase Storage.';
          }
        } catch (supaErr) {
          storageErrorMessage = supaErr?.message || 'Erreur réseau Supabase Storage.';
        }
        console.warn('[Upload] Échec Supabase Storage:', storageErrorMessage);
      }

      if (imgbbKey) {
        try {
          const base64Body = normalizedDataUrl.split(',')[1] || '';
          const form = new FormData();
          form.append('image', base64Body);
          const imgbbRes = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(imgbbKey)}`, {
            method: 'POST',
            body: form
          });
          const imgbbJson = await imgbbRes.json().catch(() => ({}));
          const hostedUrl = imgbbJson?.data?.display_url || imgbbJson?.data?.url || '';
          if (imgbbRes.ok && hostedUrl) {
            return response.status(201).json({
              ok: true,
              provider: 'imgbb',
              url: hostedUrl,
              imageUrl: hostedUrl,
              path: folder,
              contentType: parsedImage.mime
            });
          }
          storageErrorMessage = imgbbJson?.error?.message || `ImgBB HTTP ${imgbbRes.status}`;
        } catch (proxyErr) {
          storageErrorMessage = proxyErr?.message || 'ImgBB indisponible.';
          console.warn('[Upload] ImgBB fallback error:', storageErrorMessage);
        }
      }

      // If an external storage provider was configured and failed, fail explicitly instead of silently returning base64
      if (supaAdmin || imgbbKey) {
        return response.status(502).json({
          ok: false,
          error: storageErrorMessage || 'Échec du téléversement vers le stockage cloud.'
        });
      }

      return response.status(201).json({
        ok: true,
        provider: 'inline-validated',
        url: normalizedDataUrl,
        imageUrl: normalizedDataUrl,
        dataUrl: normalizedDataUrl,
        path: folder,
        contentType: parsedImage.mime
      });
    } catch (error) {
      console.error('[Upload] Échec validation Base64:', error);
      return response.status(400).json({ ok: false, error: error?.message || 'Upload impossible.' });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | REVIEWS & ONE-TIME PROMO CODES (Persistent store + Supabase table bridge)
  |--------------------------------------------------------------------------
  */

  function normalizeServerReviewRecord(raw, idx = 0) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const statusVal = cleanText(r.status, '').toLowerCase();
    const isPend = r.approved === false || r.pending === true || ['pending', 'waiting', 'en attente', 'en_attente', 'rejected', 'draft'].includes(statusVal);
    const stars = Math.max(1, Math.min(5, Math.round(Number(r.stars ?? r.rating ?? 5) || 5)));
    const comment = cleanText(r.comment || r.textFR || r.review || r.text || '', '');
    const textFR = cleanText(r.textFR || r.comment || r.review || r.text || '', '');
    const textEN = cleanText(r.textEN || '', '');
    const name = cleanText(r.name || r.authorName || r.author_name || 'Client', 'Client');
    const rawImg = String(r.imageUrl || r.image_url || r.photoUrl || r.photo_url || '').trim();
    const safeImg = /^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/|data:image\/)/i.test(rawImg) ? rawImg : '';
    const date = cleanText(r.created_at || r.createdAt || r.date || new Date().toISOString(), new Date().toISOString());
    return {
      ...r,
      id: cleanText(r.id, `rv_${Date.now()}_${idx}`),
      name,
      authorName: name,
      productId: cleanText(r.productId || r.product_id || 'general', 'general'),
      stars,
      rating: stars,
      textFR,
      textEN,
      comment: comment || textFR,
      imageUrl: safeImg || null,
      photoUrl: safeImg || null,
      date,
      created_at: date,
      status: statusVal || (isPend ? 'pending' : 'approved'),
      approved: !isPend,
      pending: isPend,
      verified: Boolean(r.verified),
      verifiedOrderId: r.verifiedOrderId || r.order_id || null
    };
  }

  async function readAllServerReviews() {
    const stored = await readStoreValue('reviews').catch(() => []);
    const fromStore = (Array.isArray(stored) ? stored : Object.values(stored || {})).filter(Boolean).map(normalizeServerReviewRecord);
    const supaAdmin = options.supabaseClient || getSupabaseClient();
    let fromSupa = [];
    if (supaAdmin) {
      try {
        const { data, error } = await supaAdmin.from('reviews').select('*').order('created_at', { ascending: false });
        if (!error && Array.isArray(data)) {
          fromSupa = data.map((row, idx) => normalizeServerReviewRecord({
            ...row,
            productId: row.product_id || 'general',
            authorName: row.author_name,
            name: row.author_name,
            imageUrl: row.image_url,
            comment: row.comment || row.review,
            created_at: row.created_at
          }, idx));
        }
      } catch (err) {
        console.warn('[Reviews] Lecture Supabase ignorée:', err?.message || err);
      }
    }
    const merged = new Map();
    [...fromSupa, ...fromStore].forEach(r => {
      if (r && r.id) merged.set(String(r.id), r);
    });
    return [...merged.values()].sort((a, b) => new Date(b.created_at || b.date || 0) - new Date(a.created_at || a.date || 0));
  }

  async function syncReviewToSupaBestEffort(supaAdmin, review) {
    if (!supaAdmin || !review) return false;
    try {
      const row = {
        id: String(review.id),
        product_id: review.productId && review.productId !== 'general' ? review.productId : 'general',
        author_name: review.authorName || review.name || 'Client',
        rating: Number(review.rating || review.stars || 5),
        comment: review.comment || review.textFR || '',
        image_url: review.imageUrl || null,
        status: review.status || (review.approved ? 'approved' : 'pending'),
        created_at: review.created_at || review.date || new Date().toISOString()
      };
      const { error } = await supaAdmin.from('reviews').upsert(row, { onConflict: 'id' });
      if (error) throw error;
      return true;
    } catch (err) {
      console.warn('[Reviews] Écriture Supabase best-effort ignorée:', err?.message || err);
      return false;
    }
  }

  app.get('/api/reviews', async (request, response) => {
    try {
      const isAdmin = Boolean(await promoEngine.verifyAdminRequest(request));
      const [all, insightsCfg] = await Promise.all([
        readAllServerReviews(),
        getInsightsConfig()
      ]);
      const reviews = isAdmin
        ? all
        : all.filter(r => r.approved !== false && r.pending !== true && r.status !== 'pending' && r.status !== 'rejected');
      return response.json({ ok: true, reviews, reviewConfig: insightsCfg.reviews });
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Lecture des avis impossible.' });
    }
  });

  app.post('/api/reviews', rateLimit('public-reviews', { windowMs: 60_000, max: 20 }), async (request, response) => {
    try {
      const body = request.body || {};
      const [currentReviews, mergedOrdersMeta, insightsCfg] = await Promise.all([
        readAllServerReviews(),
        loadMergedOrdersForStats(),
        getInsightsConfig()
      ]);
      if (insightsCfg.reviews.enabled === false) {
        return response.status(403).json({ ok: false, error: 'La soumission de nouveaux avis est temporairement désactivée.' });
      }
      const review = validateReviewSubmission({
        input: body,
        existingReviews: currentReviews,
        orders: mergedOrdersMeta.orders,
        orderStatuses: mergedOrdersMeta.orderStatuses,
        config: insightsCfg,
        nowMs: typeof options.getNow === 'function' ? options.getNow() : Date.now()
      });

      const nextList = [review, ...currentReviews.filter(item => String(item.id) !== String(review.id))];
      const savedStore = await writeStoreValue('reviews', nextList, 'set');
      const supaAdmin = options.supabaseClient || getSupabaseClient();
      const savedSupaTable = await syncReviewToSupaBestEffort(supaAdmin, review);
      broadcastRealtimeEvent({ type: 'reviews_update', action: 'upsert' });
      if (review.approved) {
        broadcastRealtimeEvent({ type: 'insights_update', action: 'upsert' });
      }
      return response.status(201).json({
        ok: true,
        review,
        persistence: {
          supabaseTable: savedSupaTable,
          supabaseStore: Boolean(savedStore?.savedToSupabase),
          firebase: Boolean(savedStore?.savedToFirebase),
          localStore: Boolean(savedStore?.savedToLocalStore)
        }
      });
    } catch (error) {
      return response.status(error?.status || 500).json({ ok: false, error: error?.message || 'Enregistrement avis impossible.' });
    }
  });

  app.put('/api/admin/reviews/:id/status', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const id = cleanText(request.params.id, '');
      const statusInput = cleanText(request.body?.status, 'approved').toLowerCase();
      if (!['approved', 'pending', 'rejected'].includes(statusInput)) {
        return response.status(400).json({ ok: false, error: 'Statut invalide (approved, pending, rejected).' });
      }
      const current = await readAllServerReviews();
      const idx = current.findIndex(item => String(item.id) === String(id));
      if (idx < 0) {
        return response.status(404).json({ ok: false, error: 'Avis introuvable.' });
      }
      const updated = normalizeServerReviewRecord({
        ...current[idx],
        status: statusInput,
        approved: statusInput === 'approved',
        pending: statusInput === 'pending',
        verified: request.body?.verified !== undefined ? Boolean(request.body.verified) : current[idx].verified
      });
      const nextList = current.map((item, i) => (i === idx ? updated : item));
      const savedStore = await writeStoreValue('reviews', nextList, 'set', {
        expectedVersion: request.body?.expectedVersion ?? null,
        idempotencyKey: cleanText(request.body?.idempotencyKey, '') || null
      });
      const supaAdmin = options.supabaseClient || getSupabaseClient();
      await syncReviewToSupaBestEffort(supaAdmin, updated);
      broadcastRealtimeEvent({ type: 'reviews_update', action: statusInput === 'rejected' ? 'rejected' : 'upsert' });
      broadcastRealtimeEvent({ type: 'insights_update', action: 'upsert' });
      return response.json({ ok: true, review: updated, reviews: nextList, savedStore, version: savedStore?.version });
    } catch (error) {
      const status = error?.status >= 400 && error?.status < 600 ? error.status : 500;
      return response.status(status).json({
        ok: false,
        conflict: Boolean(error?.conflict || status === 409),
        ...(error?.currentVersion !== undefined ? { currentVersion: error.currentVersion } : {}),
        error: error?.message || 'Modération avis impossible.'
      });
    }
  });

  app.put('/api/admin/reviews', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const body = request.body || {};
      const supaAdmin = options.supabaseClient || getSupabaseClient();
      const writeOpts = {
        expectedVersion: body.expectedVersion ?? null,
        idempotencyKey: cleanText(body.idempotencyKey, '') || null
      };
      if (Array.isArray(body.reviews)) {
        const cleanList = body.reviews.map((r, i) => normalizeServerReviewRecord(r, i));
        const savedStore = await writeStoreValue('reviews', cleanList, 'set', writeOpts);
        await Promise.all(cleanList.slice(0, 50).map(r => syncReviewToSupaBestEffort(supaAdmin, r)));
        broadcastRealtimeEvent({ type: 'reviews_update', action: 'upsert' });
        broadcastRealtimeEvent({ type: 'insights_update', action: 'upsert' });
        return response.json({ ok: true, reviews: cleanList, savedStore, version: savedStore?.version });
      }
      if (body.review && typeof body.review === 'object') {
        const cleanRev = normalizeServerReviewRecord(body.review);
        const current = await readAllServerReviews();
        const idx = current.findIndex(item => String(item.id) === String(cleanRev.id));
        const nextList = idx >= 0
          ? current.map((item, i) => (i === idx ? cleanRev : item))
          : [cleanRev, ...current];
        const savedStore = await writeStoreValue('reviews', nextList, 'set', writeOpts);
        await syncReviewToSupaBestEffort(supaAdmin, cleanRev);
        broadcastRealtimeEvent({ type: 'reviews_update', action: 'upsert' });
        broadcastRealtimeEvent({ type: 'insights_update', action: 'upsert' });
        return response.json({ ok: true, review: cleanRev, reviews: nextList, savedStore, version: savedStore?.version });
      }
      return response.status(400).json({ ok: false, error: 'Objet review ou tableau reviews attendu.' });
    } catch (error) {
      const status = error?.status >= 400 && error?.status < 600 ? error.status : 500;
      return response.status(status).json({
        ok: false,
        conflict: Boolean(error?.conflict || status === 409),
        ...(error?.currentVersion !== undefined ? { currentVersion: error.currentVersion } : {}),
        error: error?.message || 'Mise à jour des avis impossible.'
      });
    }
  });

  app.delete('/api/admin/reviews/:id', async (request, response) => {
    const claims = await requireAdmin(request, response);
    if (!claims) return;
    try {
      const id = cleanText(request.params.id, '');
      if (!id) return response.status(400).json({ ok: false, error: 'Identifiant avis manquant.' });
      const current = await readAllServerReviews();
      const targetSnapshot = current.find(item => String(item.id) === String(id)) || { id };
      const nextList = current.filter(item => String(item.id) !== String(id));
      await writeStoreValue('reviews', nextList, 'set', { actor: cleanText(claims.sub, 'admin') });
      const supaAdmin = options.supabaseClient || getSupabaseClient();
      const delRes = await syncService.executeDualDelete({
        collectionName: 'reviews',
        recordId: id,
        deletedBy: cleanText(claims.sub, 'admin'),
        reason: 'admin_review_delete',
        snapshot: targetSnapshot,
        applySupabaseDelete: supaAdmin
          ? async () => {
              const { error } = await supaAdmin.from('reviews').delete().eq('id', id);
              if (error) throw error;
              return true;
            }
          : null
      }).catch(() => null);
      broadcastRealtimeEvent({ type: 'reviews_update', action: 'delete' });
      broadcastRealtimeEvent({ type: 'insights_update', action: 'delete' });
      return response.json({ ok: true, id, reviews: nextList, tombstone: delRes?.tombstone || null });
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Suppression avis impossible.' });
    }
  });

  app.post('/api/promo-codes/consume', rateLimit('promo-code-consume', { windowMs: 60_000, max: 30 }), async (request, response) => {
    try {
      const code = cleanText(request.body?.code, '').toUpperCase().replace(/\s+/g, '');
      if (!code) return response.json({ ok: true, discount: 0 });
      const res = await pricingService.consumePromoCodeLegacy(code);
      if (!res.ok) {
        return response.status(400).json(res);
      }
      return response.json(res);
    } catch (error) {
      return response.status(error?.status || 500).json({
        ok: false,
        discount: 0,
        error: error?.message || 'Validation code promo impossible.'
      });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | ADMIN SYNC, OUTBOX, CONFLICTS, TOMBSTONES, RECONCILIATION & MEDIA AUDIT
  |--------------------------------------------------------------------------
  */

  app.get('/api/admin/sync/status', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    const summary = syncService.getStatusSummary();
    return response.json({
      ok: true,
      summary,
      supabaseConfigured: Boolean(getSupa()),
      firebaseConfigured: Boolean(getFbDb())
    });
  });

  app.get('/api/admin/sync/outbox', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    const statusFilter = cleanText(request.query.status, '');
    const items = syncService.listOutbox({ status: statusFilter && statusFilter !== 'all' ? statusFilter : null });
    return response.json({ ok: true, items, summary: syncService.getStatusSummary() });
  });

  app.post('/api/admin/sync/retry', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const opId = cleanText(request.body?.operationId, '') || null;
      const includeDeadLetter = Boolean(request.body?.includeDeadLetter);
      const includeFuturePending = request.body?.respectBackoff !== true;
      const result = await syncService.processOutboxBatch({
        forceRetryOpId: opId,
        includeDeadLetter,
        includeFuturePending
      });
      pricingService.invalidateCatalogCache();
      return response.json({
        ok: true,
        ...result,
        summary: syncService.getStatusSummary()
      });
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Relance outbox impossible.' });
    }
  });

  app.post('/api/admin/sync/retry/:opId', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const opId = cleanText(request.params.opId, '');
      const result = await syncService.processOutboxBatch({ forceRetryOpId: opId });
      if (result.notFound) {
        return response.status(404).json({ ok: false, error: 'Opération outbox introuvable.' });
      }
      if (result.blockedQuarantined) {
        return response.status(409).json({ ok: false, error: result.error, summary: syncService.getStatusSummary() });
      }
      pricingService.invalidateCatalogCache();
      return response.json({
        ok: true,
        ...result,
        summary: syncService.getStatusSummary()
      });
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Relance opération impossible.' });
    }
  });

  app.post('/api/admin/sync/quarantine/release', async (request, response) => {
    const claims = await requireAdmin(request, response);
    if (!claims) return;
    try {
      const operationId = cleanText(request.body?.operationId, '') || null;
      const releaseAll = request.body?.releaseAll === true;
      const result = await syncService.releaseQuarantinedOutbox({
        operationId,
        releaseAll,
        actor: cleanText(claims.sub, 'admin')
      });
      if (!result.ok) {
        return response.status(result.status || 400).json({ ...result, summary: syncService.getStatusSummary() });
      }
      return response.json({ ok: true, ...result, summary: syncService.getStatusSummary() });
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Libération quarantaine impossible.' });
    }
  });

  app.get('/api/admin/sync/conflicts', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    const statusFilter = cleanText(request.query.status, '');
    const conflicts = syncService.listConflicts({ status: statusFilter && statusFilter !== 'all' ? statusFilter : null });
    return response.json({ ok: true, conflicts, summary: syncService.getStatusSummary() });
  });

  app.post('/api/admin/sync/conflicts/:id/resolve', async (request, response) => {
    const claims = await requireAdmin(request, response);
    if (!claims) return;
    try {
      const result = await syncService.resolveConflict(request.params.id, {
        strategy: cleanText(request.body?.strategy, 'keep_source'),
        mergedPayload: request.body?.mergedPayload ?? null,
        actor: cleanText(claims.sub, 'admin')
      });
      if (!result.ok) {
        return response.status(result.status || 400).json(result);
      }
      pricingService.invalidateCatalogCache();
      return response.json({ ok: true, ...result, summary: syncService.getStatusSummary() });
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Résolution conflit impossible.' });
    }
  });

  app.get('/api/admin/sync/tombstones', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    const activeOnly = request.query.active === 'true' || request.query.active === '1';
    const tombstones = syncService.listTombstones({ activeOnly });
    return response.json({ ok: true, tombstones, summary: syncService.getStatusSummary() });
  });

  app.post('/api/admin/sync/restore/:collection/:id', async (request, response) => {
    const claims = await requireAdmin(request, response);
    if (!claims) return;
    try {
      const result = await syncService.restoreTombstone(request.params.collection, request.params.id, {
        actor: cleanText(claims.sub, 'admin')
      });
      if (!result.ok) {
        return response.status(result.status || 400).json(result);
      }
      pricingService.invalidateCatalogCache();
      return response.json({ ok: true, ...result, summary: syncService.getStatusSummary() });
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Restauration impossible.' });
    }
  });

  app.post('/api/admin/reconcile/products', async (request, response) => {
    const claims = await requireAdmin(request, response);
    if (!claims) return;
    try {
      const supaAdmin = options.supabaseClient || getSupabaseClient();
      const fbAdminDb = options.firebaseAdminDb || getFirebaseAdminDbSafe();
      const apply = Boolean(request.body?.apply);

      let firebaseProducts = [];
      if (fbAdminDb) {
        const snap = await fbAdminDb.ref('storedData/products').once('value');
        firebaseProducts = snap.val() || [];
      } else {
        firebaseProducts = await readStoreValue('products').catch(() => []);
      }

      let supabaseProducts = [];
      if (supaAdmin) {
        const { data } = await supaAdmin.from('products').select('*');
        if (Array.isArray(data)) supabaseProducts = data;
      }

      const report = reconcileProductsAcrossDbs({ firebaseProducts, supabaseProducts });

      // Persist material conflicts cleanly into sync_conflicts without silently overwriting either record
      const recordedConflicts = [];
      for (const conflict of report.firebaseMaterialConflicts) {
        if (Array.isArray(conflict.candidates) && conflict.candidates.length >= 2) {
          const c = await syncService.recordConflict({
            id: `cnf_reconcile_${conflict.productId}`,
            collectionName: 'products',
            recordId: conflict.productId,
            sourceSystem: `firebase_idx_${conflict.candidates[0].indexKey}`,
            targetSystem: `firebase_idx_${conflict.candidates[1].indexKey}`,
            sourceVersion: 1,
            targetVersion: 1,
            sourcePayload: conflict.candidates[0].product,
            targetPayload: conflict.candidates[1].product,
            reason: 'DUPLICATE_PRODUCT_MATERIAL_CONFLICT'
          });
          recordedConflicts.push(c);
        }
      }

      let appliedSummary = null;
      if (apply) {
        let upsertedToSupabase = 0;
        let upsertedToFirebase = 0;
        if (supaAdmin) {
          for (const prod of report.crossDb.onlyInFirebase) {
            const { error } = await supaAdmin.from('products').upsert(buildSupabaseProductRow(prod), { onConflict: 'id' });
            if (!error) upsertedToSupabase += 1;
          }
        }
        if (fbAdminDb) {
          for (const sbRow of report.crossDb.onlyInSupabase) {
            const normalized = {
              ...(sbRow.legacy_data && typeof sbRow.legacy_data === 'object' ? sbRow.legacy_data : {}),
              id: String(sbRow.id),
              nameFR: sbRow.title_fr || sbRow.title || sbRow.name_fr || sbRow.legacy_data?.nameFR || 'Sans titre',
              price: Number(sbRow.price || 0),
              stock: Number(sbRow.stock || 0),
              catId: sbRow.category_id || sbRow.legacy_data?.catId || 'uncategorized',
              imgs: Array.isArray(sbRow.images) ? sbRow.images : (sbRow.legacy_data?.imgs || [])
            };
            const { key } = await resolveFirebaseAdminProductKey(fbAdminDb, sbRow.id);
            await fbAdminDb.ref(`storedData/products/${key}`).set(normalized);
            upsertedToFirebase += 1;
          }
        }
        appliedSummary = { upsertedToSupabase, upsertedToFirebase, actor: cleanText(claims.sub, 'admin') };
        pricingService.invalidateCatalogCache();
        broadcastRealtimeEvent({ type: 'products_update', action: 'reconcile' });
      }

      return response.json({
        ok: true,
        apply,
        firebaseSummary: report.firebaseSummary,
        duplicates: report.firebaseDuplicates,
        materialConflicts: report.firebaseMaterialConflicts,
        recordedConflicts,
        crossDb: {
          supabaseRowCount: report.crossDb.supabaseRowCount,
          inSyncCount: report.crossDb.inSyncCount,
          onlyInFirebaseCount: report.crossDb.onlyInFirebaseCount,
          onlyInSupabaseCount: report.crossDb.onlyInSupabaseCount,
          divergenceCount: report.crossDb.divergenceCount
        },
        appliedSummary
      });
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Réconciliation produits impossible.' });
    }
  });

  app.get('/api/admin/media/audit', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const supaAdmin = options.supabaseClient || getSupabaseClient();
      const fbAdminDb = options.firebaseAdminDb || getFirebaseAdminDbSafe();

      const storedData = {};
      if (fbAdminDb) {
        const snap = await fbAdminDb.ref('storedData').once('value');
        Object.assign(storedData, snap.val() || {});
      } else {
        for (const [k, row] of memoryStore.entries()) {
          if (row && row.value !== undefined) storedData[k] = row.value;
        }
      }

      let supabaseProducts = [];
      let supabaseLookbook = [];
      if (supaAdmin) {
        const [pRes, lRes] = await Promise.all([
          supaAdmin.from('products').select('id,images').then(r => r.data || []).catch(() => []),
          supaAdmin.from('lookbook').select('*').then(r => r.data || []).catch(() => [])
        ]);
        supabaseProducts = pRes;
        supabaseLookbook = lRes;
      }

      const inventory = extractMediaInventoryFromStore({
        storedData,
        supabaseProducts,
        supabaseLookbook,
        activeSupabaseUrl: SUPABASE_URL
      });
      let validBase64 = 0;
      let invalidBase64 = 0;
      let base64Bytes = 0;
      for (const asset of inventory) {
        if (asset.kind === 'base64') {
          const dec = decodeAndValidateBase64Asset(asset.originalUrl);
          if (dec.valid) {
            validBase64 += 1;
            base64Bytes += dec.byteSize;
          } else {
            invalidBase64 += 1;
          }
        }
      }

      return response.json({
        ok: true,
        totalReferences: inventory.length,
        byKind: {
          base64: inventory.filter(a => a.kind === 'base64').length,
          supabaseStorage: inventory.filter(a => a.kind === 'supabase_storage').length,
          externalUrl: inventory.filter(a => a.kind === 'external_url').length
        },
        base64Validation: { valid: validBase64, invalid: invalidBase64, totalBytes: base64Bytes }
      });
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Audit média impossible.' });
    }
  });

  /*
  |--------------------------------------------------------------------------
  | PUBLIC CLIENT CONFIG
  |--------------------------------------------------------------------------
  */

  app.get('/api/firebase-config.js', (_request, response) => {
    response.type('application/javascript');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    const apiKey = String(process.env.FIREBASE_API_KEY || '').trim();
    response.send(`window.__EMIL_FIREBASE_API_KEY__ = ${JSON.stringify(apiKey)};`);
  });

  app.get('/api/supabase-config.js', (_request, response) => {
    response.type('application/javascript');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');

    let publicUrl = stripEnvQuotes(process.env.SUPABASE_URL)
      .replace(/\/rest\/v1\/?$/i, '')
      .replace(/\/+$/, '');
    let urlHostRef = '';
    if (publicUrl) {
      try {
        const parsed = new URL(publicUrl);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          publicUrl = '';
        } else {
          const m = parsed.hostname.toLowerCase().match(/^([a-z0-9-]+)\.supabase\.co$/);
          if (m) urlHostRef = m[1];
        }
      } catch {
        publicUrl = '';
      }
    }

    let publicAnonKey = stripEnvQuotes(process.env.SUPABASE_ANON_KEY);
    if (publicAnonKey) {
      const claims = decodeJwtPayloadSafe(publicAnonKey);
      if (claims) {
        const role = String(claims.role || '').trim().toLowerCase();
        const ref = String(claims.ref || '').trim().toLowerCase();
        if (role && role !== 'anon') {
          console.warn('[SupabaseConfig] Clé non-anon ignorée sur /api/supabase-config.js.');
          publicAnonKey = '';
        } else if (urlHostRef && ref && ref !== urlHostRef) {
          console.warn('[SupabaseConfig] SUPABASE_ANON_KEY ne correspond pas au projet SUPABASE_URL.');
          publicAnonKey = '';
        }
      }
    }

    if (!publicUrl) {
      publicAnonKey = '';
    }

    response.send(
      `window.__EMIL_SUPABASE_URL__ = ${JSON.stringify(publicUrl)};\n` +
      `window.__EMIL_SUPABASE_ANON_KEY__ = ${JSON.stringify(publicAnonKey)};\n` +
      `if (typeof window.__emilApplySupabaseConfig === 'function') {\n` +
      `  window.__emilApplySupabaseConfig(window.__EMIL_SUPABASE_URL__, window.__EMIL_SUPABASE_ANON_KEY__);\n` +
      `}\n`
    );
  });

  app.get('/api/payments/config.js', (_request, response) => {
    response.type('application/javascript');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    const rawPub = stripEnvQuotes(process.env.NOTCHPAY_PUBLIC_KEY);
    // Strict safety guard: never expose secret keys (sk.*) to browsers
    const safePublicKey = /^pk[._]/i.test(rawPub) ? rawPub : '';
    response.send(
      `window.__EMIL_NOTCHPAY_PUBLIC_KEY__ = ${JSON.stringify(safePublicKey)};\n`
    );
  });

  /*
  |--------------------------------------------------------------------------
  | STATIC FRONTEND
  |--------------------------------------------------------------------------
  */

  const BLOCKED_STATIC_PREFIXES = [
    '/backend',
    '/node_modules',
    '/supabase',
    '/scripts',
    '/tests',
    '/backups',
    '/package.json',
    '/package-lock.json',
    '/bun.lock',
    '/.env.example',
    '/README.md',
    '/SECURITY.md'
  ];

  app.use(
    (
      request,
      response,
      next
    ) => {
      if (
        BLOCKED_STATIC_PREFIXES.some(prefix =>
          request.path === prefix ||
          request.path.startsWith(prefix + '/')
        )
      ) {
        return response
          .status(404)
          .json({
            ok: false,
            error: 'Route non trouvée.'
          });
      }

      next();
    }
  );

  app.use(
    express.static(
      ROOT_DIR,
      {
        index: 'index.html',
        dotfiles: 'deny'
      }
    )
  );

  app.get(
    '/',
    (
      _request,
      response
    ) => {
      response.sendFile(
        path.join(
          ROOT_DIR,
          'index.html'
        )
      );
    }
  );

  /*
  |--------------------------------------------------------------------------
  | 404
  |--------------------------------------------------------------------------
  */

  app.use(
    (
      _request,
      response
    ) => {
      response
        .status(404)
        .json({
          ok:
            false,

          error:
            'Route non trouvée.'
        });
    }
  );

  /*
  |--------------------------------------------------------------------------
  | ERROR HANDLER
  |--------------------------------------------------------------------------
  */

  app.use(
    (
      error,
      _request,
      response,
      _next
    ) => {
      console.error(
        '[Express] Erreur:',
        error
      );

      if (
        response.headersSent
      ) {
        return;
      }

      response
        .status(500)
        .json({
          ok: false,
          error: 'Erreur interne du serveur.'
        });
    }
  );

  return app;
}

/*
|--------------------------------------------------------------------------
| MAIN
|--------------------------------------------------------------------------
*/

async function main() {
  const app =
    createServer();

  /*
  |--------------------------------------------------------------------------
  | SUPABASE MODE
  |--------------------------------------------------------------------------
  */

  if (
    getSupabaseClient()
  ) {
    console.log(
      `[Supabase] Mode principal actif sur la table ${SUPABASE_TABLE}.`
    );

    /*
    |--------------------------------------------------------------------------
    | FIREBASE HISTORICAL PUSH WORKER
    |--------------------------------------------------------------------------
    */

    try {
      const firebaseApp =
        initFirebaseAdmin();

      const db =
        admin.database(
          firebaseApp
        );

      await db
        .ref(
          '.info/connected'
        )
        .once(
          'value'
        )
        .catch(
          error => {
            console.warn(
              '[Firebase] Vérification initiale indisponible:',
              error.message
            );
          }
        );

      startPushEventListener(
        db
      );
      startFirebaseRealtimeBridge(
        db,
        app
      );
    } catch (error) {
      console.warn(
        '[Firebase] Worker historique non démarré:',
        error.message
      );
    }
  } else {
    /*
    |--------------------------------------------------------------------------
    | FIREBASE ONLY FALLBACK
    |--------------------------------------------------------------------------
    */

    console.log(
      '[Supabase] Supabase non configuré. Tentative mode Firebase historique (sinon mode mémoire locale).'
    );

    try {
      const firebaseApp =
        initFirebaseAdmin();

      const db =
        admin.database(
          firebaseApp
        );

      await db
        .ref(
          '.info/connected'
        )
        .once(
          'value'
        )
        .catch(
          error => {
            console.warn(
              '[Firebase] Vérification initiale indisponible:',
              error.message
            );
          }
        );

      startPushEventListener(
        db
      );
      startFirebaseRealtimeBridge(
        db,
        app
      );
    } catch (error) {
      console.warn(
        '[Firebase] Worker historique non démarré (identifiants absents) — mode mémoire locale actif:',
        error.message
      );
    }
  }

  /*
  |--------------------------------------------------------------------------
  | STARTUP OUTBOX RECOVERY & BACKGROUND SYNC WORKER
  |--------------------------------------------------------------------------
  */

  try {
    await app.syncService.recoverPendingOutbox();
    await app.syncService.processOutboxBatch();
    app.syncService.startSyncWorker(30_000);
    console.log('[Sync] Recovery outbox & worker périodique (30s) démarrés.', app.syncService.getStatusSummary());
  } catch (err) {
    console.warn('[Sync] Initialisation outbox différée:', err?.message || err);
  }

  /*
  |--------------------------------------------------------------------------
  | START HTTP SERVER
  |--------------------------------------------------------------------------
  */

  app.listen(
    PORT,
    '0.0.0.0',
    () => {
      console.log(
        `[HTTP] Serveur Express à l’écoute sur le port ${PORT}`
      );

      console.log(
        `[OneSignal] API : ${ONESIGNAL_URL}`
      );

      console.log(
        `[OneSignal] App ID configuré : ${Boolean(
          ONESIGNAL_APP_ID
        )}`
      );

      console.log(
        `[OneSignal] REST API Key configurée : ${Boolean(
          ONESIGNAL_REST_API_KEY
        )}`
      );

      console.log(
        `[OneSignal] Test Subscription configuré : ${Boolean(
          ONESIGNAL_TEST_SUBSCRIPTION_ID
        )}`
      );

      if (
        ONESIGNAL_APP_ID
      ) {
        console.log(
          `[OneSignal] App ID : ${ONESIGNAL_APP_ID}`
        );
      }
    }
  );
}

const isDirectRun = Boolean(
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)
);

if (isDirectRun) {
  main().catch(error => {
    console.error('[Startup] Démarrage impossible:', error);
    process.exit(1);
  });
}

/*
|--------------------------------------------------------------------------
| EXPORTS
|--------------------------------------------------------------------------
*/

export {
  createServer,
  createPromoEngine,
  resolveNormalDeliveryFee,
  DEFAULT_DELIVERY_FEES,
  DEFAULT_QUARTIERS,
  DEFAULT_PROMO_BANNER,
  normalizePromoBannerConfig,
  notificationPayload,
  processPushEvent,
  sendOneSignalNotification,
  getOneSignalSubscription
};
