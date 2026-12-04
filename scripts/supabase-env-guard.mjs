/**
 * L'EMPREINTE D'EMIL — Guardrails d'environnement Supabase pour scripts CLI
 * Empêche toute exécution vers l'ancien projet (qlddwmimgmrqnsfqrftd) ou avec
 * des clés JWT appartenant à un mauvais projet.
 */

export const OFFICIAL_NEW_SUPABASE_PROJECT_ID = 'tiaejuuheqxvgxydugmn';
export const OFFICIAL_NEW_SUPABASE_HOST = 'tiaejuuheqxvgxydugmn.supabase.co';
export const OFFICIAL_NEW_SUPABASE_URL = `https://${OFFICIAL_NEW_SUPABASE_HOST}`;

export function stripQuotes(raw) {
  let v = String(raw || '').trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1).trim();
  }
  return v;
}

export function normalizeSupabaseUrl(rawUrl) {
  return stripQuotes(rawUrl)
    .replace(/\/rest\/v1\/?$/i, '')
    .replace(/\/+$/, '');
}

export function decodeJwtPayload(token) {
  const parts = stripQuotes(token).split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const json = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
    return json && typeof json === 'object' ? json : null;
  } catch {
    return null;
  }
}

export function extractSupabaseProjectRef(hostname) {
  const m = String(hostname || '').trim().toLowerCase().match(/^([a-z0-9-]+)\.supabase\.co$/);
  return m ? m[1] : null;
}

function validateJwtKey({ name, value, expectedRef, expectedRole = null, rejectRole = null }) {
  const clean = stripQuotes(value);
  if (!clean) return null;
  const claims = decodeJwtPayload(clean);
  if (!claims) {
    // Non-JWT keys (e.g. sb_publishable_... / sb_secret_...) do not embed JWT claims
    return { key: clean, claims: null };
  }
  const tokenRef = String(claims.ref || '').trim().toLowerCase();
  const tokenRole = String(claims.role || '').trim().toLowerCase();
  if (expectedRef && tokenRef && tokenRef !== expectedRef.toLowerCase()) {
    throw new Error(
      `REFUS D'EXÉCUTION : ${name} appartient au projet Supabase '${tokenRef}', alors que le projet attendu est '${expectedRef}'.`
    );
  }
  if (rejectRole && tokenRole === rejectRole) {
    throw new Error(
      `REFUS D'EXÉCUTION : ${name} ne doit pas contenir une clé avec role='${rejectRole}'.`
    );
  }
  if (expectedRole && tokenRole && tokenRole !== expectedRole) {
    throw new Error(
      `REFUS D'EXÉCUTION : ${name} a role='${tokenRole}' au lieu de '${expectedRole}'.`
    );
  }
  return { key: clean, claims };
}

export function validateMigrationTargetEnv({
  env = process.env,
  applyMode = false,
  expectedHost = OFFICIAL_NEW_SUPABASE_HOST,
  expectedProjectId = OFFICIAL_NEW_SUPABASE_PROJECT_ID
} = {}) {
  const supabaseUrl = normalizeSupabaseUrl(env.SUPABASE_URL);
  if (!supabaseUrl) {
    throw new Error(
      `REFUS D'EXÉCUTION : SUPABASE_URL est obligatoire et doit pointer vers https://${expectedHost}.`
    );
  }

  let parsed;
  try {
    parsed = new URL(supabaseUrl);
  } catch {
    throw new Error(`REFUS D'EXÉCUTION : SUPABASE_URL invalide ('${supabaseUrl}').`);
  }

  const hostname = parsed.hostname.toLowerCase();
  if (parsed.protocol !== 'https:' || hostname !== expectedHost.toLowerCase()) {
    throw new Error(
      `REFUS D'EXÉCUTION : hostname Supabase '${hostname}' refusé. Seule la cible officielle '${expectedHost}' (HTTPS) est autorisée.`
    );
  }

  const serviceRoleKey = stripQuotes(env.SUPABASE_SERVICE_ROLE_KEY);
  const anonKey = stripQuotes(env.SUPABASE_ANON_KEY);

  if (anonKey) {
    validateJwtKey({
      name: 'SUPABASE_ANON_KEY',
      value: anonKey,
      expectedRef: expectedProjectId,
      rejectRole: 'service_role'
    });
  }
  if (serviceRoleKey) {
    validateJwtKey({
      name: 'SUPABASE_SERVICE_ROLE_KEY',
      value: serviceRoleKey,
      expectedRef: expectedProjectId,
      expectedRole: 'service_role'
    });
  }

  if (applyMode && !serviceRoleKey) {
    throw new Error(
      'REFUS D\'EXÉCUTION : --apply requiert explicitement SUPABASE_SERVICE_ROLE_KEY correspondant au nouveau projet.'
    );
  }

  if (!serviceRoleKey && !anonKey) {
    throw new Error(
      'REFUS D\'EXÉCUTION : SUPABASE_SERVICE_ROLE_KEY ou SUPABASE_ANON_KEY est requis pour interroger Supabase.'
    );
  }

  return {
    supabaseUrl,
    hostname,
    projectId: expectedProjectId,
    anonKey,
    serviceRoleKey,
    activeKey: serviceRoleKey || anonKey
  };
}

export function validateBackupSourceEnv({
  env = process.env,
  expectedSupabaseUrl = null,
  requireServiceRole = false,
  forbidNewProject = true
} = {}) {
  const supabaseUrl = normalizeSupabaseUrl(env.SUPABASE_URL);
  if (!supabaseUrl) {
    throw new Error(
      'REFUS D\'EXÉCUTION : SUPABASE_URL doit être fourni explicitement pour la sauvegarde (aucune URL par défaut).'
    );
  }

  let parsed;
  try {
    parsed = new URL(supabaseUrl);
  } catch {
    throw new Error(`REFUS D'EXÉCUTION : SUPABASE_URL invalide ('${supabaseUrl}').`);
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`REFUS D'EXÉCUTION : protocole SUPABASE_URL non supporté ('${parsed.protocol}').`);
  }

  if (expectedSupabaseUrl) {
    const normalizedExpected = normalizeSupabaseUrl(expectedSupabaseUrl);
    if (supabaseUrl.toLowerCase() !== normalizedExpected.toLowerCase()) {
      throw new Error(
        `REFUS D'EXÉCUTION : SUPABASE_URL ('${supabaseUrl}') ne correspond pas à la source attendue ('${normalizedExpected}').`
      );
    }
  }

  const hostname = parsed.hostname.toLowerCase();
  const projectRef = extractSupabaseProjectRef(hostname);
  const serviceRoleKey = stripQuotes(env.SUPABASE_SERVICE_ROLE_KEY);
  const anonKey = stripQuotes(env.SUPABASE_ANON_KEY);

  if (!serviceRoleKey && !anonKey) {
    throw new Error(
      'REFUS D\'EXÉCUTION : SUPABASE_SERVICE_ROLE_KEY ou SUPABASE_ANON_KEY doit être fourni explicitement (aucune clé codée en dur).'
    );
  }

  if (requireServiceRole && !serviceRoleKey) {
    throw new Error(
      'REFUS D\'EXÉCUTION : SUPABASE_SERVICE_ROLE_KEY est obligatoire pour exporter toutes les tables protégées par RLS et les objets Storage.'
    );
  }

  if (anonKey) {
    validateJwtKey({
      name: 'SUPABASE_ANON_KEY',
      value: anonKey,
      expectedRef: projectRef,
      rejectRole: 'service_role'
    });
  }
  if (serviceRoleKey) {
    validateJwtKey({
      name: 'SUPABASE_SERVICE_ROLE_KEY',
      value: serviceRoleKey,
      expectedRef: projectRef,
      expectedRole: 'service_role'
    });
  }

  if (
    forbidNewProject &&
    (projectRef === OFFICIAL_NEW_SUPABASE_PROJECT_ID || hostname === OFFICIAL_NEW_SUPABASE_HOST)
  ) {
    throw new Error(
      `REFUS D'EXÉCUTION : le nouveau projet '${OFFICIAL_NEW_SUPABASE_PROJECT_ID}' ne doit pas être utilisé comme source de sauvegarde.`
    );
  }

  return {
    supabaseUrl,
    hostname,
    projectRef,
    anonKey,
    serviceRoleKey,
    activeKey: serviceRoleKey || anonKey
  };
}

export function validateFirebaseBackupEnv({
  env = process.env,
  fsImpl = null
} = {}) {
  const firebaseDbUrl = stripQuotes(env.FIREBASE_DB_URL).replace(/\/+$/, '');
  if (!firebaseDbUrl) {
    throw new Error(
      'REFUS D\'EXÉCUTION : FIREBASE_DB_URL doit être fourni explicitement (ex: https://lempreinte-d-emil-default-rtdb.europe-west1.firebasedatabase.app).'
    );
  }

  let parsedDbUrl;
  try {
    parsedDbUrl = new URL(firebaseDbUrl);
  } catch {
    throw new Error(`REFUS D'EXÉCUTION : FIREBASE_DB_URL invalide ('${firebaseDbUrl}').`);
  }
  if (parsedDbUrl.protocol !== 'https:') {
    throw new Error(`REFUS D'EXÉCUTION : FIREBASE_DB_URL doit utiliser HTTPS ('${firebaseDbUrl}').`);
  }

  const inlineOrFileJson = stripQuotes(env.FIREBASE_SERVICE_ACCOUNT_JSON);
  const filePath = stripQuotes(env.FIREBASE_SERVICE_ACCOUNT_FILE || env.GOOGLE_APPLICATION_CREDENTIALS);
  const projectId = stripQuotes(env.FIREBASE_PROJECT_ID);
  const clientEmail = stripQuotes(env.FIREBASE_CLIENT_EMAIL);
  const privateKey = stripQuotes(env.FIREBASE_PRIVATE_KEY).replace(/\\n/g, '\n');

  let serviceAccount = null;
  let credentialSource = null;

  if (inlineOrFileJson) {
    if (inlineOrFileJson.startsWith('{')) {
      try {
        serviceAccount = JSON.parse(inlineOrFileJson);
        credentialSource = 'env:FIREBASE_SERVICE_ACCOUNT_JSON';
      } catch (err) {
        throw new Error(`REFUS D'EXÉCUTION : FIREBASE_SERVICE_ACCOUNT_JSON invalide (${err.message}).`);
      }
    } else if (fsImpl) {
      if (!fsImpl.existsSync(inlineOrFileJson)) {
        throw new Error(`REFUS D'EXÉCUTION : fichier FIREBASE_SERVICE_ACCOUNT_JSON introuvable (${inlineOrFileJson}).`);
      }
      serviceAccount = JSON.parse(fsImpl.readFileSync(inlineOrFileJson, 'utf8'));
      credentialSource = `file:${inlineOrFileJson}`;
    } else {
      throw new Error('REFUS D\'EXÉCUTION : FIREBASE_SERVICE_ACCOUNT_JSON doit être un objet JSON ou un chemin de fichier valide.');
    }
  } else if (filePath) {
    if (!fsImpl || !fsImpl.existsSync(filePath)) {
      throw new Error(`REFUS D'EXÉCUTION : fichier de compte de service Firebase introuvable (${filePath}).`);
    }
    try {
      serviceAccount = JSON.parse(fsImpl.readFileSync(filePath, 'utf8'));
      credentialSource = `file:${filePath}`;
    } catch (err) {
      throw new Error(`REFUS D'EXÉCUTION : impossible de lire le JSON Firebase (${err.message}).`);
    }
  } else if (projectId && clientEmail && privateKey) {
    serviceAccount = {
      project_id: projectId,
      client_email: clientEmail,
      private_key: privateKey
    };
    credentialSource = 'env:FIREBASE_PROJECT_ID+CLIENT_EMAIL+PRIVATE_KEY';
  } else {
    throw new Error(
      'REFUS D\'EXÉCUTION : identifiants Firebase Admin SDK requis (FIREBASE_SERVICE_ACCOUNT_JSON, FIREBASE_SERVICE_ACCOUNT_FILE / GOOGLE_APPLICATION_CREDENTIALS, ou FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY).'
    );
  }

  if (!serviceAccount?.client_email || !serviceAccount?.private_key) {
    throw new Error(
      'REFUS D\'EXÉCUTION : le compte de service Firebase doit contenir client_email et private_key.'
    );
  }

  return {
    firebaseDbUrl,
    serviceAccount,
    credentialSource
  };
}

