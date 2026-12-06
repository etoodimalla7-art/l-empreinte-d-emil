#!/usr/bin/env node
/**
 * L'EMPREINTE D'EMIL — Outil de sauvegarde intégrale locale (Lecture seule)
 *
 * Sauvegarde complète et indépendante de l'ancien environnement :
 *  1. Firebase RTDB authentifié via Firebase Admin SDK (aucune lecture publique anonyme)
 *  2. Ancien Supabase PostgreSQL : introspection OpenAPI + export paginé de toutes les tables
 *     du schéma public (+ pg_dump SQL complet si SUPABASE_DB_URL & pg_dump sont fournis)
 *  3. Ancien Supabase Storage : inventaire des buckets/objets + téléchargement physique binaire + SHA-256
 *  4. Intégrité : manifest.json, SHA256SUMS.txt vérifié sur disque, BACKUP-REPORT.md, RESTORE.md,
 *     archive ZIP (natif Node.js, compatible Windows 11 / macOS / Linux) ou TAR.GZ.
 *
 * Ce script n'écrit JAMAIS dans Firebase ni dans Supabase et refuse d'utiliser le nouveau
 * projet (tiaejuuheqxvgxydugmn) comme source de sauvegarde.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import admin from 'firebase-admin';
import {
  OFFICIAL_NEW_SUPABASE_PROJECT_ID,
  stripQuotes,
  validateBackupSourceEnv,
  validateFirebaseBackupEnv
} from './supabase-env-guard.mjs';

export const STATUS = Object.freeze({
  EXPORTE: 'EXPORTÉ',
  VERIFIE: 'VÉRIFIÉ',
  ECHEC: 'ÉCHEC',
  NON_EXPORTE: 'NON EXPORTÉ',
  NON_ACCESSIBLE: 'NON ACCESSIBLE'
});

export const KNOWN_PUBLIC_TABLES = Object.freeze([
  'migration_history',
  'store_data',
  'products',
  'categories',
  'orders',
  'order_histories',
  'customer_profiles',
  'promo_campaigns',
  'promo_reservations',
  'promo_audit_logs',
  'promo_codes',
  'reviews',
  'pending_reviews',
  'lookbook',
  'media_references',
  'delivery_rules',
  'quartiers',
  'contest_state',
  'contest_participants',
  'contest_audit_logs',
  'referrals',
  'referral_history',
  'stock_notifications',
  'admin_settings',
  'app_config',
  'admin_auth_records',
  'sync_metadata',
  'sync_outbox',
  'sync_conflicts',
  'sync_tombstones',
  'product_reconciliation_audit'
]);

export const KNOWN_STORAGE_BUCKETS = Object.freeze([
  'product-media',
  'review-images'
]);

export function parseArgs(argv) {
  const args = {
    format: 'zip',
    pageSize: 1000,
    noArchive: false,
    allowOfficialTarget: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out-dir' && argv[i + 1]) {
      args.outDir = argv[++i];
    } else if (a === '--format' && argv[i + 1]) {
      args.format = String(argv[++i]).toLowerCase();
    } else if (a === '--page-size' && argv[i + 1]) {
      args.pageSize = Math.max(1, Math.min(5000, Number(argv[++i]) || 1000));
    } else if (a === '--expected-supabase-url' && argv[i + 1]) {
      args.expectedSupabaseUrl = argv[++i];
    } else if (a === '--no-tar' || a === '--no-archive') {
      args.noArchive = true;
    } else if (a === '--allow-official-target') {
      args.allowOfficialTarget = true;
    }
  }
  return args;
}

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256File(filePath) {
  const data = fs.readFileSync(filePath);
  return { sha256: sha256Buffer(data), bytes: data.length };
}

function toPosixRel(rootDir, fullPath) {
  return path.relative(rootDir, fullPath).split(path.sep).join('/');
}

function writeBinaryFile(filePath, buf) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
  return {
    bytes: buf.length,
    sha256: sha256Buffer(buf)
  };
}

function writeTextFile(filePath, text) {
  return writeBinaryFile(filePath, Buffer.from(String(text), 'utf8'));
}

function writeJsonFile(filePath, data) {
  return writeTextFile(filePath, JSON.stringify(data, null, 2) + '\n');
}

function crc32Buffer(buf) {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(buf) >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getUTCFullYear());
  const dosTime =
    ((date.getUTCHours() & 0x1f) << 11) |
    ((date.getUTCMinutes() & 0x3f) << 5) |
    ((date.getUTCSeconds() >> 1) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getUTCMonth() + 1) & 0x0f) << 5) |
    (date.getUTCDate() & 0x1f);
  return { dosTime, dosDate };
}

function collectFilesRecursive(dirPath, baseDir = dirPath, acc = []) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(full, baseDir, acc);
    } else if (entry.isFile()) {
      acc.push({ fullPath: full, relPath: toPosixRel(baseDir, full) });
    }
  }
  return acc;
}

/**
 * Pure Node.js ZIP creator (zero external binaries; natively supported on Windows 11, macOS, Linux).
 */
export function createZipArchive(sourceDir, zipFilePath) {
  const rootFolderName = path.basename(sourceDir);
  const files = collectFilesRecursive(sourceDir);
  const centralRecords = [];
  const outChunks = [];
  let offset = 0;
  const now = new Date();
  const { dosTime, dosDate } = dosDateTime(now);

  for (const file of files) {
    const raw = fs.readFileSync(file.fullPath);
    const compressed = zlib.deflateRawSync(raw, { level: 6 });
    const useDeflate = compressed.length < raw.length;
    const payload = useDeflate ? compressed : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32Buffer(raw);
    const entryNameBuf = Buffer.from(`${rootFolderName}/${file.relPath}`, 'utf8');

    // Local File Header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(entryNameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    outChunks.push(lfh, entryNameBuf, payload);

    // Central Directory Header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(entryNameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    centralRecords.push(cdh, entryNameBuf);
    offset += lfh.length + entryNameBuf.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralRecords);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  const finalZip = Buffer.concat([...outChunks, centralDirBuf, eocd]);
  fs.mkdirSync(path.dirname(zipFilePath), { recursive: true });
  fs.writeFileSync(zipFilePath, finalZip);

  return {
    entryCount: files.length,
    bytes: finalZip.length,
    sha256: sha256Buffer(finalZip)
  };
}

export function verifyZipArchive(zipFilePath, expectedEntryCount) {
  const buf = fs.readFileSync(zipFilePath);
  if (buf.length < 22) {
    throw new Error('Archive ZIP invalide (taille insuffisante).');
  }
  const eocdOffset = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocdOffset < 0 || eocdOffset + 22 > buf.length) {
    throw new Error('Signature EOCD ZIP introuvable.');
  }
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  if (expectedEntryCount !== undefined && totalEntries !== expectedEntryCount) {
    throw new Error(`Nombre d'entrées ZIP incohérent : ${totalEntries} au lieu de ${expectedEntryCount}.`);
  }
  return {
    valid: true,
    entryCount: totalEntries,
    bytes: buf.length,
    sha256: sha256Buffer(buf)
  };
}

export function parseContentRange(headerVal) {
  const s = String(headerVal || '').trim();
  // Examples: "0-999/1234", "0-9/*", "*/0"
  const m = s.match(/^(?:\d+-\d+|\*)\/(\d+|\*)$/);
  if (!m) return { totalCount: null };
  return {
    totalCount: m[1] === '*' ? null : Number(m[1])
  };
}

function encodeStoragePath(objectPath) {
  return String(objectPath || '')
    .split('/')
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function safeJoinUnder(baseDir, relPath) {
  const cleanRel = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  const resolvedBase = path.resolve(baseDir);
  const target = path.resolve(resolvedBase, ...cleanRel.split('/').filter(Boolean));
  if (target !== resolvedBase && !target.startsWith(resolvedBase + path.sep)) {
    throw new Error(`Chemin dangereux bloqué : ${relPath}`);
  }
  return target;
}

function detectPrimaryKeyFromOpenApi(tableSchema) {
  if (!tableSchema || !tableSchema.properties) return null;
  for (const [colName, colDef] of Object.entries(tableSchema.properties)) {
    if (String(colDef?.description || '').includes('<pk/>')) {
      return colName;
    }
  }
  if (tableSchema.properties.id) return 'id';
  return null;
}

async function exportFirebaseWithAdmin({
  firebaseDbUrl,
  serviceAccount,
  credentialSource,
  backupRoot,
  firebaseAdminDbOverride = null
}) {
  const section = {
    status: STATUS.NON_EXPORTE,
    firebaseDbUrl,
    credentialSource,
    syncNodesPresent: [],
    rootNodes: {},
    storedDataKeys: {},
    files: [],
    error: null
  };

  let tempApp = null;
  try {
    let db = firebaseAdminDbOverride;
    if (!db) {
      const appName = `emil_backup_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      tempApp = admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        databaseURL: firebaseDbUrl
      }, appName);
      db = tempApp.database();
    }

    const snap = await db.ref('/').once('value');
    const fullData = snap.val();
    if (fullData === null || fullData === undefined) {
      section.status = STATUS.ECHEC;
      section.error = 'Firebase RTDB a renvoyé null/undefined.';
      return { section, fullData: {} };
    }

    const fullRel = 'firebase/firebase-rtdb-full.json';
    const fullInfo = writeJsonFile(path.join(backupRoot, fullRel), fullData);
    section.files.push({ file: fullRel, ...fullInfo, status: STATUS.EXPORTE });

    for (const [rootKey, rootVal] of Object.entries(fullData)) {
      if (rootKey === 'storedData' && rootVal && typeof rootVal === 'object') {
        for (const [sdKey, sdVal] of Object.entries(rootVal)) {
          if (sdKey.startsWith('_sync')) {
            section.syncNodesPresent.push(sdKey);
          }
          const rel = `firebase/storedData/${sdKey}.json`;
          const info = writeJsonFile(path.join(backupRoot, rel), sdVal);
          section.files.push({ file: rel, ...info, status: STATUS.EXPORTE });
          const nonNullCount = Array.isArray(sdVal)
            ? sdVal.filter((x) => x !== null && x !== undefined).length
            : (sdVal && typeof sdVal === 'object' ? Object.keys(sdVal).length : 1);
          section.storedDataKeys[sdKey] = {
            file: rel,
            bytes: info.bytes,
            sha256: info.sha256,
            rawLength: Array.isArray(sdVal) ? sdVal.length : null,
            nonNullCount,
            status: STATUS.EXPORTE
          };
        }
      } else {
        const rel = `firebase/root/${rootKey}.json`;
        const info = writeJsonFile(path.join(backupRoot, rel), rootVal);
        section.files.push({ file: rel, ...info, status: STATUS.EXPORTE });
        section.rootNodes[rootKey] = {
          file: rel,
          bytes: info.bytes,
          sha256: info.sha256,
          count: rootVal && typeof rootVal === 'object' ? Object.keys(rootVal).length : 1,
          status: STATUS.EXPORTE
        };
      }
    }

    // Product ID & duplicate inspection
    const rawProducts = Array.isArray(fullData.storedData?.products)
      ? fullData.storedData.products
      : (fullData.storedData?.products && typeof fullData.storedData.products === 'object'
          ? Object.values(fullData.storedData.products)
          : []);
    const seenIds = new Map();
    const productManifest = {
      rawArrayLength: Array.isArray(fullData.storedData?.products) ? rawProducts.length : Object.keys(fullData.storedData?.products || {}).length,
      nullSlotCount: 0,
      nonNullProductCount: 0,
      uniqueProductIds: 0,
      duplicateIds: [],
      entries: []
    };
    rawProducts.forEach((item, index) => {
      if (!item || typeof item !== 'object') {
        productManifest.nullSlotCount += 1;
        return;
      }
      productManifest.nonNullProductCount += 1;
      const id = String(item.id || `slot_${index}`);
      if (!seenIds.has(id)) seenIds.set(id, []);
      seenIds.get(id).push(index);
      productManifest.entries.push({
        index,
        id,
        name: item.name || item.nameFR || '',
        catId: item.catId || item.category || null,
        price: item.price ?? null,
        stock: item.stock ?? null
      });
    });
    productManifest.uniqueProductIds = seenIds.size;
    for (const [id, indices] of seenIds.entries()) {
      if (indices.length > 1) productManifest.duplicateIds.push({ id, indices });
    }
    const pmRel = 'product-id-manifest.json';
    const pmInfo = writeJsonFile(path.join(backupRoot, pmRel), productManifest);
    section.files.push({ file: pmRel, ...pmInfo, status: STATUS.EXPORTE });
    section.productManifest = { file: pmRel, ...pmInfo, summary: {
      rawArrayLength: productManifest.rawArrayLength,
      nullSlotCount: productManifest.nullSlotCount,
      nonNullProductCount: productManifest.nonNullProductCount,
      uniqueProductIds: productManifest.uniqueProductIds,
      duplicateCount: productManifest.duplicateIds.length
    } };

    section.status = STATUS.EXPORTE;
    return { section, fullData };
  } catch (err) {
    const msg = String(err?.message || err);
    section.status = /permission|denied|unauthorized|credential/i.test(msg)
      ? STATUS.NON_ACCESSIBLE
      : STATUS.ECHEC;
    section.error = msg;
    return { section, fullData: null };
  } finally {
    if (tempApp) {
      await tempApp.delete().catch(() => {});
    }
  }
}

async function discoverSupabasePublicSchema({ supabaseUrl, serviceRoleKey, fetchImpl }) {
  const headers = {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    Accept: 'application/openapi+json'
  };
  const res = await fetchImpl(`${supabaseUrl}/rest/v1/`, { method: 'GET', headers });
  if (res.status === 401 || res.status === 403) {
    return { status: STATUS.NON_ACCESSIBLE, httpStatus: res.status, tables: [], definitions: {}, rawSpec: null };
  }
  if (!res.ok) {
    return {
      status: STATUS.ECHEC,
      httpStatus: res.status,
      tables: [],
      definitions: {},
      rawSpec: null,
      error: `OpenAPI HTTP ${res.status}`
    };
  }
  const spec = await res.json();
  const discoveredTables = [];
  for (const routePath of Object.keys(spec?.paths || {})) {
    if (!routePath.startsWith('/') || routePath === '/' || routePath.startsWith('/rpc/')) continue;
    const tbl = routePath.slice(1).trim();
    if (tbl && !tbl.includes('/')) {
      discoveredTables.push(tbl);
    }
  }
  return {
    status: STATUS.EXPORTE,
    httpStatus: res.status,
    tables: discoveredTables,
    definitions: spec?.definitions || {},
    rawSpec: spec
  };
}

async function exportSingleSupabaseTable({
  supabaseUrl,
  serviceRoleKey,
  tableName,
  tableDef,
  pageSize,
  fetchImpl,
  backupRoot
}) {
  const pkCol = detectPrimaryKeyFromOpenApi(tableDef);
  const allRows = [];
  let offset = 0;
  let expectedCount = null;
  let pageCount = 0;

  while (true) {
    const orderQuery = pkCol ? `&order=${encodeURIComponent(pkCol)}.asc` : '';
    const url = `${supabaseUrl}/rest/v1/${encodeURIComponent(tableName)}?select=*${orderQuery}`;
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'GET',
        headers: {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${serviceRoleKey}`,
          Accept: 'application/json',
          'Range-Unit': 'items',
          Range: `${offset}-${offset + pageSize - 1}`,
          Prefer: 'count=exact'
        }
      });
    } catch (err) {
      return {
        table: tableName,
        status: STATUS.ECHEC,
        rowCount: allRows.length,
        expectedRowCount: expectedCount,
        pages: pageCount,
        error: `Erreur réseau page ${pageCount + 1}: ${err?.message || err}`
      };
    }

    if (res.status === 401 || res.status === 403) {
      return {
        table: tableName,
        status: STATUS.NON_ACCESSIBLE,
        httpStatus: res.status,
        rowCount: 0,
        expectedRowCount: null,
        pages: pageCount,
        error: `Accès refusé HTTP ${res.status}`
      };
    }

    if (res.status === 404) {
      return {
        table: tableName,
        status: STATUS.NON_EXPORTE,
        httpStatus: 404,
        rowCount: 0,
        expectedRowCount: null,
        pages: pageCount,
        reason: 'TABLE_ABSENTE_DANS_SOURCE'
      };
    }

    // PostgREST returns 416 Range Not Satisfiable if offset > 0 and table has exact multiple of pageSize? No, check 416 carefully:
    if (res.status === 416 && offset > 0 && expectedCount !== null && allRows.length === expectedCount) {
      break;
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      let errObj = null;
      try { errObj = JSON.parse(errText); } catch {}
      if (errObj?.code === 'PGRST205') {
        return {
          table: tableName,
          status: STATUS.NON_EXPORTE,
          httpStatus: res.status,
          rowCount: 0,
          expectedRowCount: null,
          pages: pageCount,
          reason: 'TABLE_ABSENTE_DANS_SOURCE'
        };
      }
      if (errObj?.code === '42501') {
        return {
          table: tableName,
          status: STATUS.NON_ACCESSIBLE,
          httpStatus: res.status,
          rowCount: allRows.length,
          expectedRowCount: expectedCount,
          pages: pageCount,
          error: `Permission PostgreSQL insuffisante (${errObj.message || '42501'})`
        };
      }
      return {
        table: tableName,
        status: STATUS.ECHEC,
        httpStatus: res.status,
        rowCount: allRows.length,
        expectedRowCount: expectedCount,
        pages: pageCount,
        error: `HTTP ${res.status}: ${errText.slice(0, 200)}`
      };
    }

    const contentRange = res.headers?.get?.('content-range') || '';
    const parsedRange = parseContentRange(contentRange);
    if (parsedRange.totalCount !== null) {
      expectedCount = parsedRange.totalCount;
    }

    let pageRows;
    try {
      pageRows = await res.json();
    } catch (err) {
      return {
        table: tableName,
        status: STATUS.ECHEC,
        httpStatus: res.status,
        rowCount: allRows.length,
        expectedRowCount: expectedCount,
        pages: pageCount,
        error: `JSON invalide page ${pageCount + 1}: ${err?.message || err}`
      };
    }

    if (!Array.isArray(pageRows)) {
      return {
        table: tableName,
        status: STATUS.ECHEC,
        httpStatus: res.status,
        rowCount: allRows.length,
        expectedRowCount: expectedCount,
        pages: pageCount,
        error: 'Réponse PostgREST inattendue (tableau JSON attendu).'
      };
    }

    pageCount += 1;
    allRows.push(...pageRows);
    offset += pageRows.length;

    if (expectedCount !== null) {
      if (allRows.length >= expectedCount) break;
      if (pageRows.length === 0) {
        // Incomplete export detected: server reported expectedCount > allRows.length yet returned 0 rows
        return {
          table: tableName,
          status: STATUS.ECHEC,
          httpStatus: res.status,
          rowCount: allRows.length,
          expectedRowCount: expectedCount,
          pages: pageCount,
          error: `Export incomplet détecté : ${allRows.length} lignes exportées sur ${expectedCount} attendues.`
        };
      }
    } else if (pageRows.length < pageSize) {
      break;
    }
  }

  if (expectedCount !== null && allRows.length !== expectedCount) {
    return {
      table: tableName,
      status: STATUS.ECHEC,
      rowCount: allRows.length,
      expectedRowCount: expectedCount,
      pages: pageCount,
      error: `Incohérence nombre de lignes : ${allRows.length} reçues vs ${expectedCount} déclarées.`
    };
  }

  const rel = `postgres/tables/${tableName}.json`;
  const fileInfo = writeJsonFile(path.join(backupRoot, rel), allRows);
  return {
    table: tableName,
    status: STATUS.EXPORTE,
    file: rel,
    rowCount: allRows.length,
    expectedRowCount: expectedCount ?? allRows.length,
    pages: pageCount,
    bytes: fileInfo.bytes,
    sha256: fileInfo.sha256
  };
}

function runDefaultPgDump({ dbUrl, outFilePath }) {
  execFileSync('pg_dump', [
    '--no-owner',
    '--no-privileges',
    '--clean',
    '--if-exists',
    '--format=plain',
    '--file', outFilePath,
    dbUrl
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

async function listBucketObjectsRecursive({
  supabaseUrl,
  serviceRoleKey,
  bucketName,
  fetchImpl,
  prefix = '',
  acc = []
}) {
  let offset = 0;
  const limit = 100;
  while (true) {
    const url = `${supabaseUrl}/storage/v1/object/list/${encodeURIComponent(bucketName)}`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({
        prefix,
        limit,
        offset,
        sortBy: { column: 'name', order: 'asc' }
      })
    });

    if (res.status === 401 || res.status === 403) {
      return { status: STATUS.NON_ACCESSIBLE, httpStatus: res.status, error: `Listing refusé HTTP ${res.status}`, items: acc };
    }
    if (res.status === 404) {
      return { status: STATUS.NON_EXPORTE, httpStatus: 404, reason: 'BUCKET_ABSENT', items: acc };
    }
    if (!res.ok) {
      return { status: STATUS.ECHEC, httpStatus: res.status, error: `Listing HTTP ${res.status}`, items: acc };
    }

    const page = await res.json();
    if (!Array.isArray(page)) {
      return { status: STATUS.ECHEC, error: 'Réponse listing Storage invalide.', items: acc };
    }

    for (const entry of page) {
      if (!entry || !entry.name) continue;
      const fullObjectPath = prefix ? `${prefix.replace(/\/+$/, '')}/${entry.name}` : entry.name;
      // In Supabase Storage list API, folder entries have id === null and metadata === null
      const isFolder = entry.id === null && !entry.metadata;
      if (isFolder) {
        const sub = await listBucketObjectsRecursive({
          supabaseUrl,
          serviceRoleKey,
          bucketName,
          fetchImpl,
          prefix: fullObjectPath,
          acc
        });
        if (sub.status !== STATUS.EXPORTE) return sub;
      } else {
        acc.push({
          bucket: bucketName,
          path: fullObjectPath,
          id: entry.id || null,
          createdAt: entry.created_at || null,
          updatedAt: entry.updated_at || null,
          lastAccessedAt: entry.last_accessed_at || null,
          metadata: entry.metadata || {}
        });
      }
    }

    if (page.length < limit) break;
    offset += page.length;
  }

  return { status: STATUS.EXPORTE, items: acc };
}

async function exportSupabaseStorage({
  supabaseUrl,
  serviceRoleKey,
  fetchImpl,
  backupRoot
}) {
  const storageReport = {
    status: STATUS.NON_EXPORTE,
    bucketDiscoveryStatus: STATUS.NON_EXPORTE,
    buckets: {},
    objects: [],
    counts: {
      bucketsDiscovered: 0,
      inventoriedObjects: 0,
      downloadedObjects: 0,
      failedObjects: 0,
      inaccessibleObjects: 0
    },
    files: [],
    error: null
  };

  let bucketsList = [];
  try {
    const bRes = await fetchImpl(`${supabaseUrl}/storage/v1/bucket`, {
      method: 'GET',
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        Accept: 'application/json'
      }
    });
    if (bRes.status === 401 || bRes.status === 403) {
      storageReport.bucketDiscoveryStatus = STATUS.NON_ACCESSIBLE;
      storageReport.error = `Découverte buckets refusée HTTP ${bRes.status}`;
    } else if (!bRes.ok) {
      storageReport.bucketDiscoveryStatus = STATUS.ECHEC;
      storageReport.error = `Découverte buckets HTTP ${bRes.status}`;
    } else {
      const rawBuckets = await bRes.json();
      if (Array.isArray(rawBuckets)) {
        bucketsList = rawBuckets;
        storageReport.bucketDiscoveryStatus = STATUS.EXPORTE;
      }
    }
  } catch (err) {
    storageReport.bucketDiscoveryStatus = STATUS.ECHEC;
    storageReport.error = `Erreur réseau buckets: ${err?.message || err}`;
  }

  const bRel = 'storage/_metadata/buckets.json';
  const bInfo = writeJsonFile(path.join(backupRoot, bRel), bucketsList);
  storageReport.files.push({ file: bRel, ...bInfo, status: storageReport.bucketDiscoveryStatus });

  const bucketNames = new Set(bucketsList.map((b) => b?.id || b?.name).filter(Boolean));
  for (const fallbackBucket of KNOWN_STORAGE_BUCKETS) {
    bucketNames.add(fallbackBucket);
  }
  storageReport.counts.bucketsDiscovered = bucketsList.length;

  for (const bucketName of bucketNames) {
    const listing = await listBucketObjectsRecursive({
      supabaseUrl,
      serviceRoleKey,
      bucketName,
      fetchImpl
    });

    const metaRel = `storage/_metadata/${bucketName}.json`;
    const metaInfo = writeJsonFile(path.join(backupRoot, metaRel), listing.items);
    storageReport.files.push({ file: metaRel, ...metaInfo, status: listing.status });

    const bucketSummary = {
      name: bucketName,
      listingStatus: listing.status,
      metadataFile: metaRel,
      inventoriedCount: listing.items.length,
      downloadedCount: 0,
      failedCount: 0,
      inaccessibleCount: 0,
      error: listing.error || listing.reason || null
    };

    if (listing.status === STATUS.EXPORTE) {
      storageReport.counts.inventoriedObjects += listing.items.length;

      for (const obj of listing.items) {
        const encodedObjPath = encodeStoragePath(obj.path);
        const dlHeaders = {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${serviceRoleKey}`
        };
        let dlRes;
        try {
          dlRes = await fetchImpl(
            `${supabaseUrl}/storage/v1/object/authenticated/${encodeURIComponent(bucketName)}/${encodedObjPath}`,
            { method: 'GET', headers: dlHeaders }
          );
          if (dlRes.status === 404) {
            dlRes = await fetchImpl(
              `${supabaseUrl}/storage/v1/object/${encodeURIComponent(bucketName)}/${encodedObjPath}`,
              { method: 'GET', headers: dlHeaders }
            );
          }
        } catch (err) {
          bucketSummary.failedCount += 1;
          storageReport.counts.failedObjects += 1;
          storageReport.objects.push({
            ...obj,
            status: STATUS.ECHEC,
            error: `Erreur réseau téléchargement: ${err?.message || err}`
          });
          continue;
        }

        if (dlRes.status === 401 || dlRes.status === 403) {
          bucketSummary.inaccessibleCount += 1;
          storageReport.counts.inaccessibleObjects += 1;
          storageReport.objects.push({
            ...obj,
            status: STATUS.NON_ACCESSIBLE,
            httpStatus: dlRes.status,
            error: `Téléchargement refusé HTTP ${dlRes.status}`
          });
          continue;
        }

        if (!dlRes.ok) {
          bucketSummary.failedCount += 1;
          storageReport.counts.failedObjects += 1;
          storageReport.objects.push({
            ...obj,
            status: STATUS.ECHEC,
            httpStatus: dlRes.status,
            error: `Téléchargement HTTP ${dlRes.status}`
          });
          continue;
        }

        const buf = Buffer.from(await dlRes.arrayBuffer());
        const expectedMetaSize = obj.metadata?.size !== undefined ? Number(obj.metadata.size) : null;
        if (expectedMetaSize !== null && Number.isFinite(expectedMetaSize) && buf.length !== expectedMetaSize) {
          bucketSummary.failedCount += 1;
          storageReport.counts.failedObjects += 1;
          storageReport.objects.push({
            ...obj,
            status: STATUS.ECHEC,
            error: `Taille téléchargée incohérente (${buf.length} octets vs ${expectedMetaSize} attendus)`
          });
          continue;
        }

        const localRel = `storage/files/${bucketName}/${obj.path.replace(/^\/+/, '')}`;
        const localAbs = safeJoinUnder(path.join(backupRoot, 'storage', 'files', bucketName), obj.path);
        const written = writeBinaryFile(localAbs, buf);
        bucketSummary.downloadedCount += 1;
        storageReport.counts.downloadedObjects += 1;
        storageReport.files.push({ file: localRel, ...written, status: STATUS.EXPORTE });
        storageReport.objects.push({
          ...obj,
          status: STATUS.EXPORTE,
          localFile: localRel,
          bytes: written.bytes,
          sha256: written.sha256,
          contentType: dlRes.headers?.get?.('content-type') || obj.metadata?.mimetype || null
        });
      }
    }

    storageReport.buckets[bucketName] = bucketSummary;
  }

  const anyInaccessible =
    storageReport.bucketDiscoveryStatus === STATUS.NON_ACCESSIBLE ||
    Object.values(storageReport.buckets).some((b) => b.listingStatus === STATUS.NON_ACCESSIBLE || b.inaccessibleCount > 0);
  const anyFailure =
    storageReport.bucketDiscoveryStatus === STATUS.ECHEC ||
    Object.values(storageReport.buckets).some((b) => b.listingStatus === STATUS.ECHEC || b.failedCount > 0);

  if (anyInaccessible) storageReport.status = STATUS.NON_ACCESSIBLE;
  else if (anyFailure) storageReport.status = STATUS.ECHEC;
  else if (storageReport.counts.inventoriedObjects === storageReport.counts.downloadedObjects) {
    storageReport.status = STATUS.EXPORTE;
  } else {
    storageReport.status = STATUS.ECHEC;
  }

  return storageReport;
}

export function verifyChecksumsFromFile(backupRoot, sumsFilePath) {
  const raw = fs.readFileSync(sumsFilePath, 'utf8').trim();
  const lines = raw ? raw.split(/\r?\n/) : [];
  const results = [];
  let verifiedCount = 0;
  let failedCount = 0;

  for (const line of lines) {
    const m = line.match(/^([a-f0-9]{64})\s\s(.+)$/i);
    if (!m) {
      failedCount += 1;
      results.push({ file: line, status: STATUS.ECHEC, error: 'Format SHA256SUMS invalide' });
      continue;
    }
    const expectedHash = m[1].toLowerCase();
    const relPath = m[2];
    const absPath = safeJoinUnder(backupRoot, relPath);
    if (!fs.existsSync(absPath)) {
      failedCount += 1;
      results.push({ file: relPath, status: STATUS.ECHEC, error: 'Fichier manquant sur disque' });
      continue;
    }
    const actual = sha256File(absPath);
    if (actual.sha256 !== expectedHash) {
      failedCount += 1;
      results.push({
        file: relPath,
        status: STATUS.ECHEC,
        expectedSha256: expectedHash,
        actualSha256: actual.sha256,
        error: 'Empreinte SHA-256 non concordante'
      });
    } else {
      verifiedCount += 1;
      results.push({
        file: relPath,
        status: STATUS.VERIFIE,
        sha256: actual.sha256,
        bytes: actual.bytes
      });
    }
  }

  return {
    totalFiles: lines.length,
    verifiedCount,
    failedCount,
    allVerified: lines.length > 0 && failedCount === 0,
    results
  };
}

function buildBackupReportMarkdown(manifest) {
  const tableLines = Object.values(manifest.postgres.tables)
    .sort((a, b) => a.table.localeCompare(b.table))
    .map((t) => `| \`${t.table}\` | ${t.status} | ${t.rowCount ?? 0} | ${t.expectedRowCount ?? '—'} | ${t.pages ?? 0} | ${t.error || t.reason || 'OK'} |`)
    .join('\n');

  const bucketLines = Object.values(manifest.storage.buckets)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((b) => `| \`${b.name}\` | ${b.listingStatus} | ${b.inventoriedCount} | ${b.downloadedCount} | ${b.failedCount} | ${b.inaccessibleCount} | ${b.error || 'OK'} |`)
    .join('\n');

  return `# Rapport de Sauvegarde Intégrale — L'EMPREINTE D'EMIL

- **Horodatage** : ${manifest.createdAt}
- **Statut global** : **${manifest.completeness.overallStatus}**
- **Sauvegarde 100 % complète (Firebase + Données & DDL Postgres + Storage)** : **${manifest.completeness.is100PercentFullBackup ? 'OUI' : 'NON'}**
- **Verdict détaillé** : ${manifest.completeness.summaryMessage}

## 1. Sources interrogées (lecture seule)

- **Ancien Supabase** : \`${manifest.sources.supabaseUrl}\` (projet \`${manifest.sources.supabaseProjectRef || 'inconnu'}\`)
- **Firebase RTDB** : \`${manifest.sources.firebaseDbUrl}\` (auth : \`${manifest.firebase.credentialSource || 'aucune'}\`)

## 2. Firebase RTDB

- **Statut** : **${manifest.firebase.status}**
- **Nœuds \`storedData\`** : ${Object.keys(manifest.firebase.storedDataKeys).length}
- **Nœuds racine** : ${Object.keys(manifest.firebase.rootNodes).length}
- **Nœuds de synchronisation détectés** : ${manifest.firebase.syncNodesPresent.length ? manifest.firebase.syncNodesPresent.join(', ') : 'aucun'}
- **Erreur** : ${manifest.firebase.error || 'Aucune'}

## 3. PostgreSQL / Supabase

- **Introspection OpenAPI** : **${manifest.postgres.discoveryStatus}** (${manifest.postgres.discoveredTableCount} tables découvertes)
- **Export SQL complet (\`pg_dump\`)** : **${manifest.postgres.pgDump.status}** — ${manifest.postgres.pgDump.reason || manifest.postgres.pgDump.file || '—'}

| Table | Statut | Lignes exportées | Lignes déclarées | Pages | Détail |
|---|---|---:|---:|---:|---|
${tableLines || '| — | NON EXPORTÉ | 0 | 0 | 0 | Aucune table |'}

## 4. Supabase Storage (inventaire + fichiers physiques)

- **Statut Storage** : **${manifest.storage.status}**
- **Découverte des buckets** : **${manifest.storage.bucketDiscoveryStatus}**
- **Objets inventoriés** : ${manifest.storage.counts.inventoriedObjects}
- **Fichiers téléchargés** : ${manifest.storage.counts.downloadedObjects}
- **Échecs téléchargement** : ${manifest.storage.counts.failedObjects}
- **Non accessibles** : ${manifest.storage.counts.inaccessibleObjects}

| Bucket | Statut listing | Inventoriés | Téléchargés | Échecs | Non accessibles | Détail |
|---|---|---:|---:|---:|---:|---|
${bucketLines || '| — | NON EXPORTÉ | 0 | 0 | 0 | 0 | Aucun bucket |'}

## 5. Rappel d'intégrité

Voir \`SHA256SUMS.txt\` et la sortie finale de vérification pour le contrôle octet par octet de chaque fichier.
`;
}

function buildRestoreGuideMarkdown({ backupRoot, firebaseDbUrl, supabaseUrl, hasPgDump }) {
  return `# Guide de Restauration Sécurisée — L'EMPREINTE D'EMIL

Dossier de sauvegarde : \`${backupRoot}\`
Source Firebase : \`${firebaseDbUrl}\`
Source Supabase : \`${supabaseUrl}\`

> **RÈGLE D'OR : NE JAMAIS ÉCRASER UNE BASE EXISTANTE SANS VÉRIFICATION.**
> Toujours restaurer d'abord vers un **projet cible neuf ou de staging**, jamais aveuglément sur une base de production contenant déjà des commandes ou des données récentes.

## 1. Vérifier les empreintes SHA-256 avant toute opération

Sur Windows 11 (PowerShell) :
\`\`\`powershell
Get-Content SHA256SUMS.txt | ForEach-Object {
  $parts = $_ -split '  ', 2
  $actual = (Get-FileHash -Algorithm SHA256 $parts[1]).Hash.ToLower()
  if ($actual -ne $parts[0]) { throw "ECHEC CHECKSUM: $($parts[1])" }
}
"Tous les checksums sont VERIFIES"
\`\`\`

Sur Linux / macOS :
\`\`\`bash
sha256sum -c SHA256SUMS.txt
\`\`\`

## 2. Restauration PostgreSQL / Supabase (non destructive)

${hasPgDump ? `### Option A — Si \`postgres/pg_dump_full.sql\` est présent
1. Vérifier que la base cible est vide ou dédiée à la restauration.
2. Inspecter le début de \`postgres/pg_dump_full.sql\` avant exécution.
3. Restaurer uniquement sur une base cible validée :
   \`psql "<TARGET_SUPABASE_DB_URL>" -v ON_ERROR_STOP=1 -f postgres/pg_dump_full.sql\`
` : ''}### Option B — Restauration additive depuis les exports JSON + migrations du dépôt
1. Créer les tables sur la base cible vide en exécutant dans l'ordre :
   - \`supabase/migrations/20261201_free_delivery_and_harden.sql\`
   - \`supabase/migrations/20261204_unified_dual_sync_schema.sql\`
2. Vérifier que les tables cibles sont vides (\`SELECT COUNT(*) ...\`).
3. Réimporter chaque fichier \`postgres/tables/<table_name>.json\` dans l'ordre des clés étrangères (\`promo_campaigns\` avant \`promo_reservations\`, etc.) en mode \`ON CONFLICT DO NOTHING\` (sans écrasement silencieux).

## 3. Restauration Supabase Storage

1. Créer les buckets cibles (\`product-media\`, \`review-images\`, et tout autre bucket listé dans \`storage/_metadata/buckets.json\`) avec le même paramètre \`public\`.
2. Réuploader les binaires depuis \`storage/files/<bucket>/<chemin>\` sans \`upsert: true\` tant que la cible n'a pas été vérifiée.
3. Comparer le SHA-256 des fichiers réuploadés avec les empreintes consignées dans \`manifest.json\`.

## 4. Restauration Firebase RTDB (catastrophe uniquement)

1. Tester d'abord l'import de \`firebase/firebase-rtdb-full.json\` sur un projet Firebase de test/staging.
2. Ne jamais écraser \`/\` en production sans avoir exporté l'état courant au préalable et mis l'application en maintenance.
`;
}

export async function runProductionBackup({
  env = process.env,
  outDir = null,
  format = 'zip',
  pageSize = 1000,
  expectedSupabaseUrl = null,
  noArchive = false,
  allowOfficialTarget = false,
  deps = {}
} = {}) {
  const fsImpl = deps.fs || fs;
  const fetchImpl = deps.fetch || globalThis.fetch;
  const runPgDump = deps.runPgDump || runDefaultPgDump;
  const hasPgDumpBinary = deps.hasPgDumpBinary || (() => {
    try {
      execFileSync('pg_dump', ['--version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  });

  // 1. Validate Supabase & Firebase environment strictly (refuse new project unless explicitly opted in)
  const supaEnv = validateBackupSourceEnv({
    env,
    expectedSupabaseUrl,
    requireServiceRole: true,
    forbidNewProject: !allowOfficialTarget
  });
  const fbEnv = validateFirebaseBackupEnv({ env, fsImpl });

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const defaultBaseDir = path.join(os.homedir(), 'lempreinte-backups');
  const backupRoot = path.resolve(outDir || path.join(defaultBaseDir, `emil-backup-${stamp}`));
  fs.mkdirSync(backupRoot, { recursive: true });

  // 2. Authenticated Firebase RTDB full export
  const { section: firebaseSection } = await exportFirebaseWithAdmin({
    firebaseDbUrl: fbEnv.firebaseDbUrl,
    serviceAccount: fbEnv.serviceAccount,
    credentialSource: fbEnv.credentialSource,
    backupRoot,
    firebaseAdminDbOverride: deps.firebaseAdminDb || null
  });

  // 3. Supabase schema discovery + paginated export + optional pg_dump
  const discovery = await discoverSupabasePublicSchema({
    supabaseUrl: supaEnv.supabaseUrl,
    serviceRoleKey: supaEnv.serviceRoleKey,
    fetchImpl
  });

  const postgresSection = {
    discoveryStatus: discovery.status,
    discoveredTableCount: discovery.tables.length,
    tables: {},
    pgDump: {
      status: STATUS.NON_EXPORTE,
      file: null,
      sha256: null,
      bytes: 0,
      reason: null
    },
    files: []
  };

  if (discovery.rawSpec) {
    const specRel = 'postgres/openapi-schema.json';
    const specInfo = writeJsonFile(path.join(backupRoot, specRel), discovery.rawSpec);
    postgresSection.files.push({ file: specRel, ...specInfo, status: STATUS.EXPORTE });

    const defsSummary = {};
    for (const [tbl, def] of Object.entries(discovery.definitions || {})) {
      defsSummary[tbl] = {
        primaryKey: detectPrimaryKeyFromOpenApi(def),
        required: def.required || [],
        properties: def.properties || {}
      };
    }
    const defsRel = 'postgres/schema-definitions.json';
    const defsInfo = writeJsonFile(path.join(backupRoot, defsRel), defsSummary);
    postgresSection.files.push({ file: defsRel, ...defsInfo, status: STATUS.EXPORTE });
  }

  const allTableNames = [...new Set([...KNOWN_PUBLIC_TABLES, ...discovery.tables])].sort();
  for (const tableName of allTableNames) {
    const tblResult = await exportSingleSupabaseTable({
      supabaseUrl: supaEnv.supabaseUrl,
      serviceRoleKey: supaEnv.serviceRoleKey,
      tableName,
      tableDef: discovery.definitions?.[tableName] || null,
      pageSize,
      fetchImpl,
      backupRoot
    });
    postgresSection.tables[tableName] = tblResult;
    if (tblResult.file) {
      postgresSection.files.push({
        file: tblResult.file,
        bytes: tblResult.bytes,
        sha256: tblResult.sha256,
        status: tblResult.status
      });
    }
  }

  // Optional full SQL dump via pg_dump if SUPABASE_DB_URL is configured
  const dbUri = stripQuotes(env.SUPABASE_DB_URL || '');
  if (!dbUri) {
    postgresSection.pgDump = {
      status: STATUS.NON_EXPORTE,
      file: null,
      sha256: null,
      bytes: 0,
      reason: 'SUPABASE_DB_URL non fournie (export SQL DDL/triggers complet non exécuté ; JSON + OpenAPI exportés via API).'
    };
  } else if (!allowOfficialTarget && dbUri.toLowerCase().includes(OFFICIAL_NEW_SUPABASE_PROJECT_ID)) {
    postgresSection.pgDump = {
      status: STATUS.ECHEC,
      file: null,
      sha256: null,
      bytes: 0,
      reason: `REFUSÉ : SUPABASE_DB_URL pointe vers le nouveau projet ${OFFICIAL_NEW_SUPABASE_PROJECT_ID} (utilisez --allow-official-target pour une sauvegarde pré-migration explicite).`
    };
  } else if (!hasPgDumpBinary()) {
    postgresSection.pgDump = {
      status: STATUS.NON_EXPORTE,
      file: null,
      sha256: null,
      bytes: 0,
      reason: 'Binaire pg_dump introuvable dans le PATH.'
    };
  } else {
    const dumpRel = 'postgres/pg_dump_full.sql';
    const dumpAbs = path.join(backupRoot, dumpRel);
    fs.mkdirSync(path.dirname(dumpAbs), { recursive: true });
    try {
      await runPgDump({ dbUrl: dbUri, outFilePath: dumpAbs });
      if (!fs.existsSync(dumpAbs) || fs.statSync(dumpAbs).size === 0) {
        throw new Error('Fichier pg_dump vide.');
      }
      const dumpInfo = sha256File(dumpAbs);
      postgresSection.pgDump = {
        status: STATUS.EXPORTE,
        file: dumpRel,
        sha256: dumpInfo.sha256,
        bytes: dumpInfo.bytes,
        reason: null
      };
      postgresSection.files.push({ file: dumpRel, ...dumpInfo, status: STATUS.EXPORTE });
    } catch (err) {
      postgresSection.pgDump = {
        status: STATUS.ECHEC,
        file: null,
        sha256: null,
        bytes: 0,
        reason: `pg_dump échoué : ${err?.message || err}`
      };
    }
  }

  // 4. Supabase Storage inventory & binary downloads
  const storageSection = await exportSupabaseStorage({
    supabaseUrl: supaEnv.supabaseUrl,
    serviceRoleKey: supaEnv.serviceRoleKey,
    fetchImpl,
    backupRoot
  });

  // 5. Completeness assessment (strict honesty — never claim 100% if any gap/failure/non-exported)
  const tableValues = Object.values(postgresSection.tables);
  const exportedTables = tableValues.filter((t) => t.status === STATUS.EXPORTE);
  const failedTables = tableValues.filter((t) => t.status === STATUS.ECHEC);
  const inaccessibleTables = tableValues.filter((t) => t.status === STATUS.NON_ACCESSIBLE);
  const nonExporteTables = tableValues.filter((t) => t.status === STATUS.NON_EXPORTE);

  const hasFailures =
    firebaseSection.status === STATUS.ECHEC ||
    postgresSection.discoveryStatus === STATUS.ECHEC ||
    postgresSection.pgDump.status === STATUS.ECHEC ||
    failedTables.length > 0 ||
    storageSection.status === STATUS.ECHEC;

  const hasInaccessible =
    firebaseSection.status === STATUS.NON_ACCESSIBLE ||
    postgresSection.discoveryStatus === STATUS.NON_ACCESSIBLE ||
    inaccessibleTables.length > 0 ||
    storageSection.status === STATUS.NON_ACCESSIBLE;

  const hasNonExportedGaps =
    postgresSection.pgDump.status !== STATUS.EXPORTE ||
    nonExporteTables.some((t) => discovery.tables.includes(t.table));

  let overallStatus = STATUS.EXPORTE;
  if (hasFailures) overallStatus = STATUS.ECHEC;
  else if (hasInaccessible) overallStatus = STATUS.NON_ACCESSIBLE;

  const is100PercentFullBackup =
    firebaseSection.status === STATUS.EXPORTE &&
    postgresSection.discoveryStatus === STATUS.EXPORTE &&
    failedTables.length === 0 &&
    inaccessibleTables.length === 0 &&
    postgresSection.pgDump.status === STATUS.EXPORTE &&
    storageSection.status === STATUS.EXPORTE &&
    storageSection.counts.failedObjects === 0 &&
    storageSection.counts.inaccessibleObjects === 0;

  let summaryMessage = 'Export complet Firebase + PostgreSQL (données & pg_dump) + Storage.';
  if (hasFailures || hasInaccessible) {
    summaryMessage = `Sauvegarde INCOMPLÈTE (${failedTables.length} table(s) en échec, ${inaccessibleTables.length} table(s) non accessible(s), ${storageSection.counts.failedObjects} fichier(s) Storage en échec, ${storageSection.counts.inaccessibleObjects} non accessible(s)).`;
  } else if (hasNonExportedGaps) {
    summaryMessage = 'Données applicatives et fichiers Storage exportés sans erreur, mais pg_dump SQL complet non exporté (voir raison dans postgres.pgDump).';
  }

  const manifest = {
    createdAt: new Date().toISOString(),
    backupRoot,
    sources: {
      supabaseUrl: supaEnv.supabaseUrl,
      supabaseProjectRef: supaEnv.projectRef,
      firebaseDbUrl: fbEnv.firebaseDbUrl
    },
    firebase: firebaseSection,
    postgres: postgresSection,
    storage: storageSection,
    completeness: {
      overallStatus,
      is100PercentFullBackup,
      exportedTableCount: exportedTables.length,
      failedTableCount: failedTables.length,
      inaccessibleTableCount: inaccessibleTables.length,
      absentTableCount: nonExporteTables.length,
      summaryMessage
    }
  };

  // Write RESTORE.md, manifest.json, BACKUP-REPORT.md BEFORE hashing
  writeTextFile(
    path.join(backupRoot, 'RESTORE.md'),
    buildRestoreGuideMarkdown({
      backupRoot,
      firebaseDbUrl: fbEnv.firebaseDbUrl,
      supabaseUrl: supaEnv.supabaseUrl,
      hasPgDump: postgresSection.pgDump.status === STATUS.EXPORTE
    })
  );
  writeJsonFile(path.join(backupRoot, 'manifest.json'), manifest);
  writeTextFile(path.join(backupRoot, 'BACKUP-REPORT.md'), buildBackupReportMarkdown(manifest));

  // 6. Generate SHA256SUMS.txt for EVERY file in backupRoot and verify every single checksum on disk
  const allFiles = collectFilesRecursive(backupRoot).filter((f) => f.relPath !== 'SHA256SUMS.txt');
  const sumLines = allFiles.map((f) => `${sha256File(f.fullPath).sha256}  ${f.relPath}`);
  const sumsPath = path.join(backupRoot, 'SHA256SUMS.txt');
  writeTextFile(sumsPath, sumLines.join('\n') + '\n');

  const checksumVerification = verifyChecksumsFromFile(backupRoot, sumsPath);
  if (!checksumVerification.allVerified) {
    manifest.completeness.overallStatus = STATUS.ECHEC;
    manifest.completeness.is100PercentFullBackup = false;
  } else if (overallStatus === STATUS.EXPORTE) {
    manifest.completeness.overallStatus = STATUS.VERIFIE;
  }

  // 7. Create final archive (ZIP and/or TAR.GZ) outside repo and verify it
  let archive = null;
  if (!noArchive) {
    const normalizedFmt = String(format || 'zip').toLowerCase();
    if (normalizedFmt === 'zip') {
      const zipPath = `${backupRoot}.zip`;
      const created = createZipArchive(backupRoot, zipPath);
      const verified = verifyZipArchive(zipPath, created.entryCount);
      writeTextFile(`${zipPath}.sha256`, `${verified.sha256}  ${path.basename(zipPath)}\n`);
      archive = {
        format: 'zip',
        path: zipPath,
        sha256File: `${zipPath}.sha256`,
        bytes: verified.bytes,
        sha256: verified.sha256,
        entryCount: verified.entryCount,
        status: STATUS.VERIFIE
      };
    } else if (normalizedFmt === 'tar.gz' || normalizedFmt === 'tgz') {
      const tarPath = `${backupRoot}.tar.gz`;
      execFileSync('tar', ['-czf', tarPath, '-C', path.dirname(backupRoot), path.basename(backupRoot)]);
      const tarListed = execFileSync('tar', ['-tzf', tarPath], { encoding: 'utf8' });
      const info = sha256File(tarPath);
      writeTextFile(`${tarPath}.sha256`, `${info.sha256}  ${path.basename(tarPath)}\n`);
      archive = {
        format: 'tar.gz',
        path: tarPath,
        sha256File: `${tarPath}.sha256`,
        bytes: info.bytes,
        sha256: info.sha256,
        entryCount: tarListed.trim().split('\n').length,
        status: STATUS.VERIFIE
      };
    } else {
      throw new Error(`Format d'archive non supporté : ${format} (utilisez zip ou tar.gz).`);
    }
  }

  const finalSummary = {
    ok: !hasFailures && !hasInaccessible && checksumVerification.allVerified,
    overallStatus: manifest.completeness.overallStatus,
    is100PercentFullBackup: manifest.completeness.is100PercentFullBackup,
    summaryMessage: manifest.completeness.summaryMessage,
    backupRoot,
    archive,
    firebase: {
      status: firebaseSection.status,
      storedDataKeys: Object.keys(firebaseSection.storedDataKeys).length,
      rootNodes: Object.keys(firebaseSection.rootNodes).length,
      syncNodesPresent: firebaseSection.syncNodesPresent,
      error: firebaseSection.error
    },
    postgres: {
      discoveryStatus: postgresSection.discoveryStatus,
      pgDumpStatus: postgresSection.pgDump.status,
      pgDumpReason: postgresSection.pgDump.reason,
      exportedTableCount: exportedTables.length,
      failedTableCount: failedTables.length,
      inaccessibleTableCount: inaccessibleTables.length,
      absentTableCount: nonExporteTables.length,
      tables: Object.fromEntries(
        Object.values(postgresSection.tables).map((t) => [t.table, {
          status: t.status,
          rowCount: t.rowCount,
          expectedRowCount: t.expectedRowCount,
          pages: t.pages,
          error: t.error || t.reason || null
        }])
      )
    },
    storage: {
      status: storageSection.status,
      bucketDiscoveryStatus: storageSection.bucketDiscoveryStatus,
      counts: storageSection.counts,
      buckets: storageSection.buckets
    },
    checksums: {
      totalFiles: checksumVerification.totalFiles,
      verifiedCount: checksumVerification.verifiedCount,
      failedCount: checksumVerification.failedCount,
      status: checksumVerification.allVerified ? STATUS.VERIFIE : STATUS.ECHEC
    }
  };

  return {
    manifest,
    checksumVerification,
    archive,
    summary: finalSummary
  };
}

const isDirectExecution = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  const args = parseArgs(process.argv.slice(2));
  runProductionBackup({
    env: process.env,
    outDir: args.outDir || null,
    format: args.format,
    pageSize: args.pageSize,
    expectedSupabaseUrl: args.expectedSupabaseUrl || null,
    noArchive: args.noArchive,
    allowOfficialTarget: args.allowOfficialTarget
  })
    .then(({ summary }) => {
      console.log(JSON.stringify(summary, null, 2));
      if (!summary.ok) {
        process.exit(2);
      }
    })
    .catch((err) => {
      console.error('Backup failed:', err?.message || err);
      process.exit(1);
    });
}
