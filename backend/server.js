import express from 'express';
import admin from 'firebase-admin';
import cryptoModule from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import {
  createPromoEngine,
  resolveNormalDeliveryFee,
  DEFAULT_DELIVERY_FEES,
  DEFAULT_QUARTIERS
} from './promo-engine.js';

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

const DATABASE_URL =
  'https://lempreinte-d-emil-default-rtdb.europe-west1.firebasedatabase.app';

// In-memory fallback store used when Supabase service credentials are not configured.
const memoryStore = new Map();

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
      DATABASE_URL
  });
}

/*
|--------------------------------------------------------------------------
| SUPABASE
|--------------------------------------------------------------------------
*/

function getSupabaseClient() {
  if (
    !SUPABASE_URL ||
    !SUPABASE_SERVICE_ROLE_KEY
  ) {
    return null;
  }

  return createClient(
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: {
        persistSession:
          false,

        autoRefreshToken:
          false
      }
    }
  );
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
| SUPABASE READ
|--------------------------------------------------------------------------
*/

async function readStoreValue(
  pathValue
) {
  const {
    key,
    parts
  } =
    storeKeyFromPath(
      pathValue
    );

  if (!key) {
    return {};
  }

  const client =
    getSupabaseClient();

  if (!client) {
    const entry = memoryStore.get(key);
    const storedValue = entry ? entry.value : null;
    return neutralizeStoreValue(
      pathValue,
      getNestedValue(storedValue, parts)
    );
  }

  const {
    data,
    error
  } =
    await client
      .from(
        SUPABASE_TABLE
      )
      .select('value')
      .eq(
        'key',
        key
      )
      .maybeSingle();

  if (error) {
    throw error;
  }

  const storedValue =
    data?.value ?? null;

  return neutralizeStoreValue(
    pathValue,
    getNestedValue(
      storedValue,
      parts
    )
  );
}

/*
|--------------------------------------------------------------------------
| SUPABASE WRITE
|--------------------------------------------------------------------------
*/

async function writeStoreValue(
  pathValue,
  value,
  mode = 'set'
) {
  const {
    key,
    parts
  } =
    storeKeyFromPath(
      pathValue
    );

  if (!key) {
    throw new Error(
      'Clé de stockage obligatoire.'
    );
  }

  let nextValue =
    value;

  if (
    parts.length ||
    mode === 'update'
  ) {
    const current =
      await readStoreValue(
        key
      );

    if (parts.length) {
      nextValue =
        setNestedValue(
          current,
          parts,
          value
        );
    } else {
      nextValue = {
        ...(current &&
        typeof current ===
          'object'
          ? current
          : {}),

        ...(value &&
        typeof value ===
          'object'
          ? value
          : {})
      };
    }
  }

  const client =
    getSupabaseClient();

  if (!client) {
    const record = {
      key,
      value: nextValue,
      updated_at: new Date().toISOString()
    };
    memoryStore.set(key, record);
    return record;
  }

  const {
    data,
    error
  } =
    await client
      .from(
        SUPABASE_TABLE
      )
      .upsert(
        {
          key,

          value:
            nextValue,

          updated_at:
            new Date()
              .toISOString()
        },
        {
          onConflict:
            'key'
        }
      )
      .select(
        'key,value,updated_at'
      )
      .single();

  if (error) {
    throw error;
  }

  return data;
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

function validateBase64Image(
  value
) {
  const dataUrl =
    String(value || '')
      .trim();

  const match =
    dataUrl.match(
      /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=_-]+)$/i
    );

  if (!match) {
    throw new Error(
      'Image invalide : data URL JPEG, PNG ou WebP attendue.'
    );
  }

  const mime = match[1].toLowerCase();
  const normalizedPayload =
    match[2]
      .replace(/-/g, '+')
      .replace(/_/g, '/');

  const buffer =
    Buffer.from(
      normalizedPayload,
      'base64'
    );

  if (
    !buffer.length ||
    buffer.length > MAX_UPLOAD_BYTES
  ) {
    throw new Error(
      'Image trop volumineuse : maximum 2 Mo après compression.'
    );
  }

  if (!hasValidImageMagicBytes(buffer, mime)) {
    throw new Error(
      'Contenu binaire invalide : le fichier ne correspond pas à une image JPEG, PNG ou WebP.'
    );
  }

  return `data:${mime};base64,${normalizedPayload}`;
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

function createServer(options = {}) {
  const app = express();
  const httpFetch = options.notchPayFetch || fetch;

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

  const promoEngine = options.promoEngine || createPromoEngine({
    stateFile: options.promoStateFile,
    getSupabaseClient,
    getPricingOverrides: resolvePricingConfig,
    getNow: options.getNow,
    reservationTtlMs: options.reservationTtlMs,
    pendingReservationTtlMs: options.pendingReservationTtlMs
  });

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

  const SENSITIVE_STORE_KEYS = new Set(['orders', 'customers', 'admin_pwd', 'adminSession', 'loyaltyCustomers', 'emilConvs']);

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
    }

    response.setHeader('Vary', 'Origin');
    response.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Accept, Authorization, X-Upload-Token, X-Notch-Signature'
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

  /*
  |--------------------------------------------------------------------------
  | HEALTH
  |--------------------------------------------------------------------------
  */

  app.get(
    '/health',
    (
      _request,
      response
    ) => {
      response
        .status(200)
        .json({
          ok:
            true,

          service:
            'emil-supabase-push-worker',

          dataProvider:
            getSupabaseClient()
              ? 'supabase'
              : 'not-configured',

          legacyFirebasePushPath:
            EVENTS_PATH,

          oneSignal: {
            configured:
              Boolean(
                ONESIGNAL_APP_ID &&
                ONESIGNAL_REST_API_KEY
              ),

            app_id_configured:
              Boolean(
                ONESIGNAL_APP_ID
              ),

            api:
              ONESIGNAL_URL,

            test_subscription_configured:
              Boolean(
                ONESIGNAL_TEST_SUBSCRIPTION_ID
              )
          },

          timestamp:
            new Date()
              .toISOString()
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
      const status = await promoEngine.getStatus();
      return response.json({ ok: true, ...status });
    } catch (error) {
      return response.status(500).json({
        ok: false,
        error: error?.message || 'Lecture du statut promotionnel impossible.'
      });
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
      return response.json({ ok: true, ...result });
    } catch (error) {
      return response.status(error?.status || 400).json({
        ok: false,
        error: error?.message || 'Réservation du créneau impossible.'
      });
    }
  });

  app.post('/api/promo/free-delivery/release', async (request, response) => {
    try {
      const body = request.body || {};
      const orderId = cleanText(body.orderId || body.reference, '');
      if (!orderId) {
        return response.status(400).json({ ok: false, error: 'orderId obligatoire.' });
      }
      const result = await promoEngine.releaseSlot({
        orderId,
        reason: cleanText(body.reason, 'cancelled'),
        status: cleanText(body.status, 'released'),
        actor: 'checkout-client'
      });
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
      // Security: public checkout creation MUST NEVER self-confirm payment or consume permanent promo slots.
      // Orders start as pending ('En attente') with a held slot until verified via webhook, NotchPay API, or admin confirmation.
      const result = await promoEngine.confirmOrder({
        ...body,
        orderId: cleanText(body.orderId || body.id || body.reference, `EMIL-${Date.now()}`),
        name,
        phone,
        city,
        quartier,
        address,
        confirmPayment: false,
        trustedVerification: false,
        actor: body.channel === 'whatsapp' ? 'whatsapp-checkout' : 'checkout-order-create'
      });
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
        return response.json({ ok: true, verified: true, action: 'confirmed', ...result });
      }
      if (check.failed) {
        const result = await promoEngine.releaseSlot({
          orderId: targetOrderId,
          reason: `notchpay_${check.status || 'failed'}`,
          status: check.status?.includes('fail') || check.status?.includes('reject') ? 'failed' : 'cancelled',
          actor: 'notchpay-verify'
        });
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
        return response.json({ ok: true, action: 'confirmed', ...result });
      }

      if (['failed', 'cancelled', 'canceled', 'expired', 'rejected', 'payment.failed', 'payment.canceled'].includes(rawStatus)) {
        const result = await promoEngine.releaseSlot({
          orderId,
          reason: `webhook_${rawStatus}`,
          status: rawStatus.includes('fail') || rawStatus.includes('reject') ? 'failed' : 'cancelled',
          actor: 'payment-webhook'
        });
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
      const overview = await promoEngine.getAdminOverview();
      return response.json({ ok: true, ...overview });
    } catch (error) {
      return response.status(500).json({ ok: false, error: error?.message || 'Erreur promo admin.' });
    }
  });

  app.post('/api/admin/promo/free-delivery/toggle', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const enabled = Boolean(request.body?.enabled);
      const reason = cleanText(request.body?.reason, '');
      const status = await promoEngine.setCampaignEnabled({ enabled, actor: 'admin', reason });
      return response.json({ ok: true, campaign: status });
    } catch (error) {
      return response.status(400).json({ ok: false, error: error?.message || 'Modification impossible.' });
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
      const result = await promoEngine.releaseSlot({
        orderId,
        reason: cleanText(request.body?.reason, 'admin_cancelled'),
        status: 'cancelled',
        actor: 'admin-release'
      });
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

  /*
  |--------------------------------------------------------------------------
  | STORE GLOBAL
  |--------------------------------------------------------------------------
  */

  app.get('/api/store', async (request, response) => {
    try {
      const isAdmin = Boolean(await promoEngine.verifyAdminRequest(request));
      const client = getSupabaseClient();

      if (!client) {
        const normalized = Object.fromEntries(
          Array.from(memoryStore.entries())
            .filter(([k]) => isAdmin || !SENSITIVE_STORE_KEYS.has(k))
            .map(([k, row]) => [k, row?.value ?? emptyStoreValue(k)])
        );
        return response.json({
          ok: true,
          mode: 'in-memory',
          data: normalized
        });
      }

      const { data, error } = await client.from(SUPABASE_TABLE).select('key,value,updated_at');

      if (error) {
        throw error;
      }

      const rows = Array.isArray(data) ? data : [];

      const normalized = Object.fromEntries(
        rows
          .filter(row => row && row.key && (isAdmin || !SENSITIVE_STORE_KEYS.has(row.key)))
          .map(row => [row.key, row.value ?? emptyStoreValue(row.key)])
      );

      return response.json({
        ok: true,
        data: normalized
      });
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

      const rows = await Promise.all(
        Object.entries(updates).map(([key, value]) => writeStoreValue(key, value, 'set'))
      );

      return response.json({
        ok: true,
        rows
      });
    } catch (error) {
      console.error('[Supabase] Mise à jour globale impossible:', error);

      return response.status(500).json({
        error: error?.message || 'Mise à jour Supabase impossible.'
      });
    }
  });

  app.get('/api/store-node', async (request, response) => {
    try {
      const pathValue = request.query.path || '';
      const { key } = storeKeyFromPath(pathValue);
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
      const row = await writeStoreValue(pathValue, request.body?.value, mode);
      return response.json({
        ok: true,
        path: pathValue,
        value: row.value,
        updated_at: row.updated_at
      });
    } catch (error) {
      console.error('[Supabase] Écriture de chemin impossible:', error);
      return response.status(500).json({ error: error?.message || 'Écriture Supabase impossible.' });
    }
  };

  app.put('/api/store-node', (request, response) => handleStoreNodeWrite(request, response, 'set'));
  app.patch('/api/store-node', (request, response) => handleStoreNodeWrite(request, response, 'update'));

  app.delete('/api/store-node', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const { key } = storeKeyFromPath(request.query.path || '');
      if (!key) return response.status(400).json({ error: 'Clé de stockage manquante.' });
      const client = getSupabaseClient();
      if (!client) {
        memoryStore.delete(key);
        return response.json({ ok: true });
      }
      const { error } = await client.from(SUPABASE_TABLE).delete().eq('key', key);
      if (error) throw error;
      return response.json({ ok: true });
    } catch (error) {
      console.error('[Supabase] Suppression impossible:', error);
      return response.status(500).json({ error: error?.message || 'Suppression Supabase impossible.' });
    }
  });

  app.get('/api/store/:key', async (request, response) => {
    try {
      const { key } = storeKeyFromPath(request.params.key);
      if (SENSITIVE_STORE_KEYS.has(key) && !(await requireAdmin(request, response))) return;
      const value = await readStoreValue(request.params.key);
      return response.json({
        ok: true,
        key: request.params.key,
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
      const row = await writeStoreValue(request.params.key, request.body?.value, 'set');
      return response.json({ ok: true, ...row });
    } catch (error) {
      console.error('[Supabase] Écriture impossible:', error);
      return response.status(500).json({ error: error?.message || 'Écriture Supabase impossible.' });
    }
  });

  app.patch('/api/store/:key', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const row = await writeStoreValue(request.params.key, request.body?.value || {}, 'update');
      return response.json({ ok: true, ...row });
    } catch (error) {
      console.error('[Supabase] Mise à jour impossible:', error);
      return response.status(500).json({ error: error?.message || 'Mise à jour Supabase impossible.' });
    }
  });

  app.delete('/api/store/:key', async (request, response) => {
    if (!(await requireAdmin(request, response))) return;
    try {
      const { key } = storeKeyFromPath(request.params.key);
      const client = getSupabaseClient();
      if (!client) {
        memoryStore.delete(key);
        return response.json({ ok: true });
      }
      const { error } = await client.from(SUPABASE_TABLE).delete().eq('key', key);
      if (error) throw error;
      return response.json({ ok: true });
    } catch (error) {
      console.error('[Supabase] Suppression impossible:', error);
      return response.status(500).json({ error: error?.message || 'Suppression Supabase impossible.' });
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

  app.post('/api/upload', rateLimit('upload', { windowMs: 60_000, max: 30 }), async (request, response) => {
    try {
      const { dataUrl, folder } = request.body || {};
      if (folder !== 'products' && folder !== 'reviews') {
        return response.status(400).json({ error: 'Dossier invalide.' });
      }

      const expectedToken = String(process.env.UPLOAD_TOKEN || '').trim();
      const uploadHeader = request.get('X-Upload-Token');
      const hasUploadToken = Boolean(expectedToken && uploadHeader && uploadHeader === expectedToken);
      if (!hasUploadToken && folder === 'products') {
        const claims = await promoEngine.verifyAdminRequest(request);
        if (!claims) {
          return response.status(401).json({ error: 'Upload produit non autorisé.' });
        }
      }

      if (!dataUrl) {
        return response.status(400).json({ error: 'dataUrl obligatoire.' });
      }

      const normalizedDataUrl = validateBase64Image(dataUrl);

      const imgbbKey = String(process.env.IMGBB_API_KEY || '').trim();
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
              contentType: 'image'
            });
          }
        } catch (proxyErr) {
          console.warn('[Upload] ImgBB proxy fallback to validated dataUrl:', proxyErr?.message || proxyErr);
        }
      }

      return response.status(201).json({
        ok: true,
        provider: 'inline-validated',
        url: normalizedDataUrl,
        imageUrl: normalizedDataUrl,
        dataUrl: normalizedDataUrl,
        path: folder,
        contentType: 'image'
      });
    } catch (error) {
      console.error('[Upload] Échec validation Base64:', error);
      return response.status(400).json({ error: error?.message || 'Upload impossible.' });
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

  /*
  |--------------------------------------------------------------------------
  | STATIC FRONTEND
  |--------------------------------------------------------------------------
  */

  const BLOCKED_STATIC_PREFIXES = [
    '/backend',
    '/node_modules',
    '/package.json',
    '/package-lock.json',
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
    } catch (error) {
      console.warn(
        '[Firebase] Worker historique non démarré (identifiants absents) — mode mémoire locale actif:',
        error.message
      );
    }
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
  notificationPayload,
  processPushEvent,
  sendOneSignalNotification,
  getOneSignalSubscription
};
