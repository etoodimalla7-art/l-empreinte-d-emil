import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import {
  STATUS,
  runProductionBackup,
  verifyChecksumsFromFile,
  verifyZipArchive
} from '../scripts/backup-production.mjs';

const OLD_URL = 'https://qlddwmimgmrqnsfqrftd.supabase.co';
const NEW_URL = 'https://tiaejuuheqxvgxydugmn.supabase.co';
const FB_URL = 'https://lempreinte-d-emil-default-rtdb.europe-west1.firebasedatabase.app';

function mkJwt(payload) {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${p}.sig`;
}

const OLD_SERVICE_KEY = mkJwt({ iss: 'supabase', ref: 'qlddwmimgmrqnsfqrftd', role: 'service_role' });
const OLD_ANON_KEY = mkJwt({ iss: 'supabase', ref: 'qlddwmimgmrqnsfqrftd', role: 'anon' });
const NEW_SERVICE_KEY = mkJwt({ iss: 'supabase', ref: 'tiaejuuheqxvgxydugmn', role: 'service_role' });

function makeMockServiceAccountJson() {
  return JSON.stringify({
    type: 'service_account',
    project_id: 'lempreinte-d-emil',
    client_email: 'backup-test@lempreinte-d-emil.iam.gserviceaccount.com',
    private_key: '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCtest\n-----END PRIVATE KEY-----\n'
  });
}

function makeMockFirebaseDb(tree) {
  return {
    ref(refPath) {
      return {
        async once() {
          assert.equal(refPath, '/');
          return { val: () => JSON.parse(JSON.stringify(tree)) };
        }
      };
    }
  };
}

function createMockSupabaseFetch({
  tablesData = {},
  tableOverrides = {},
  buckets = [],
  storageTree = {},
  storageFiles = {},
  storageOverrides = {}
}) {
  return async (url, init = {}) => {
    const parsed = new URL(String(url));
    const pathname = parsed.pathname;

    // 1. OpenAPI public schema introspection
    if (pathname === '/rest/v1/' || pathname === '/rest/v1') {
      const paths = {};
      const definitions = {};
      for (const tbl of Object.keys(tablesData)) {
        paths[`/${tbl}`] = { get: {} };
        definitions[tbl] = {
          properties: {
            id: { type: 'string', description: 'Note:\nThis is a Primary Key.<pk/>' }
          }
        };
      }
      return new Response(JSON.stringify({ paths, definitions }), {
        status: 200,
        headers: { 'content-type': 'application/openapi+json' }
      });
    }

    // 2. Paginated PostgREST table reads
    if (pathname.startsWith('/rest/v1/')) {
      const tableName = decodeURIComponent(pathname.slice('/rest/v1/'.length));
      if (tableOverrides[tableName]) {
        return tableOverrides[tableName](parsed, init);
      }
      if (!Object.prototype.hasOwnProperty.call(tablesData, tableName)) {
        return new Response(JSON.stringify({ code: 'PGRST205', message: 'Table not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' }
        });
      }
      const rows = tablesData[tableName];
      const rangeHeader = init.headers?.Range || init.headers?.range || '0-999';
      const [startStr, endStr] = String(rangeHeader).split('-');
      const start = Number(startStr || 0);
      const end = Number(endStr || start + 999);
      const slice = rows.slice(start, end + 1);
      const contentRange = slice.length
        ? `${start}-${start + slice.length - 1}/${rows.length}`
        : `*/${rows.length}`;
      return new Response(JSON.stringify(slice), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'content-range': contentRange
        }
      });
    }

    // 3. Storage bucket discovery
    if (pathname === '/storage/v1/bucket') {
      return new Response(JSON.stringify(buckets), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }

    // 4. Storage recursive listing
    if (pathname.startsWith('/storage/v1/object/list/')) {
      const bucket = decodeURIComponent(pathname.slice('/storage/v1/object/list/'.length));
      if (storageOverrides[`list:${bucket}`]) {
        return storageOverrides[`list:${bucket}`](parsed, init);
      }
      const body = init.body ? JSON.parse(init.body) : {};
      const prefix = String(body.prefix || '');
      const limit = Number(body.limit || 100);
      const offset = Number(body.offset || 0);
      const entries = (storageTree[bucket]?.[prefix] || []).slice(offset, offset + limit);
      return new Response(JSON.stringify(entries), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }

    // 5. Storage binary download
    if (pathname.startsWith('/storage/v1/object/authenticated/') || pathname.startsWith('/storage/v1/object/')) {
      const rest = pathname.startsWith('/storage/v1/object/authenticated/')
        ? pathname.slice('/storage/v1/object/authenticated/'.length)
        : pathname.slice('/storage/v1/object/'.length);
      const slashIdx = rest.indexOf('/');
      const bucket = decodeURIComponent(rest.slice(0, slashIdx));
      const objectPath = rest.slice(slashIdx + 1).split('/').map(decodeURIComponent).join('/');
      const key = `${bucket}/${objectPath}`;
      if (storageOverrides[`dl:${key}`]) {
        return storageOverrides[`dl:${key}`]();
      }
      const data = storageFiles[key];
      if (!data) {
        return new Response('Object not found', { status: 404 });
      }
      return new Response(data, {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' }
      });
    }

    return new Response('Not Found', { status: 404 });
  };
}

function readZipCentralEntries(zipPath) {
  const buf = fsSync.readFileSync(zipPath);
  const eocdOffset = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocdOffset >= 0);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const names = [];
  let cursor = cdOffset;
  while (cursor < cdOffset + cdSize) {
    assert.equal(buf.readUInt32LE(cursor), 0x02014b50);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    names.push(name);
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

test('BK1. Guards refuse missing vars, anon-only key, new Supabase project as source, mismatched expected URL & missing Firebase auth', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-bk-guard-'));
  try {
    const baseFb = {
      FIREBASE_DB_URL: FB_URL,
      FIREBASE_SERVICE_ACCOUNT_JSON: makeMockServiceAccountJson()
    };

    // Refuse new project tiaejuuheqxvgxydugmn as backup source
    await assert.rejects(
      () => runProductionBackup({
        outDir: path.join(tmpDir, 'b1'),
        env: { ...baseFb, SUPABASE_URL: NEW_URL, SUPABASE_SERVICE_ROLE_KEY: NEW_SERVICE_KEY }
      }),
      /ne doit pas être utilisé comme source de sauvegarde/
    );

    // Refuse URL mismatch vs expectedSupabaseUrl
    await assert.rejects(
      () => runProductionBackup({
        outDir: path.join(tmpDir, 'b2'),
        expectedSupabaseUrl: OLD_URL,
        env: { ...baseFb, SUPABASE_URL: 'https://otherproj.supabase.co', SUPABASE_SERVICE_ROLE_KEY: mkJwt({ ref: 'otherproj', role: 'service_role' }) }
      }),
      /ne correspond pas à la source attendue/
    );

    // Refuse anon key without service_role
    await assert.rejects(
      () => runProductionBackup({
        outDir: path.join(tmpDir, 'b3'),
        env: { ...baseFb, SUPABASE_URL: OLD_URL, SUPABASE_ANON_KEY: OLD_ANON_KEY }
      }),
      /SUPABASE_SERVICE_ROLE_KEY est obligatoire/
    );

    // Refuse missing Firebase Admin credentials
    await assert.rejects(
      () => runProductionBackup({
        outDir: path.join(tmpDir, 'b4'),
        env: { SUPABASE_URL: OLD_URL, SUPABASE_SERVICE_ROLE_KEY: OLD_SERVICE_KEY, FIREBASE_DB_URL: FB_URL }
      }),
      /identifiants Firebase Admin SDK requis/
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('BK2. Complete paginated multi-table Postgres + pg_dump + Firebase Admin RTDB + recursive Storage + SHA256SUMS + ZIP & TAR.GZ', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-bk-full-'));
  const saFilePath = path.join(tmpDir, 'local-fb-sa.json');
  await fs.writeFile(saFilePath, makeMockServiceAccountJson(), 'utf8');

  try {
    const fiveProducts = Array.from({ length: 5 }, (_, i) => ({
      id: `p_${i + 1}`,
      title_fr: `Parfum ${i + 1}`,
      price: 25000 + i * 1000
    }));
    const tablesData = {
      products: fiveProducts, // 5 rows with pageSize=2 -> tests 3-page pagination!
      categories: [{ id: 'c1', name_fr: 'Parfums' }],
      orders: [{ id: 'ORD-1', total: 25000 }, { id: 'ORD-2', total: 35000 }],
      order_histories: [{ id: 'oh_1', order_id: 'ORD-1', new_status: 'Confirmée' }],
      store_data: [{ key: 'promoBanner', value: { visible: true } }],
      custom_legacy_table: [{ id: 'ext_1', note: 'Découverte dynamiquement via OpenAPI' }]
    };

    const imgBytesA = Buffer.from('FAKE-WEBP-PRODUCT-A');
    const imgBytesB = Buffer.from('FAKE-JPEG-NESTED-SUBFOLDER-B');
    const reviewBytes = Buffer.from('FAKE-PNG-REVIEW-C');

    const mockFetch = createMockSupabaseFetch({
      tablesData,
      buckets: [
        { id: 'product-media', name: 'product-media', public: true },
        { id: 'review-images', name: 'review-images', public: true }
      ],
      storageTree: {
        'product-media': {
          '': [
            { name: 'hero.webp', id: 'obj-1', metadata: { size: imgBytesA.length, mimetype: 'image/webp' } },
            { name: '2026', id: null, metadata: null } // folder!
          ],
          '2026': [
            { name: 'sub.jpg', id: 'obj-2', metadata: { size: imgBytesB.length, mimetype: 'image/jpeg' } }
          ]
        },
        'review-images': {
          '': [
            { name: 'rv1.png', id: 'obj-3', metadata: { size: reviewBytes.length, mimetype: 'image/png' } }
          ]
        }
      },
      storageFiles: {
        'product-media/hero.webp': imgBytesA,
        'product-media/2026/sub.jpg': imgBytesB,
        'review-images/rv1.png': reviewBytes
      }
    });

    const fbTree = {
      storedData: {
        products: [null, { id: 'p_1', nameFR: 'Parfum 1' }, { id: 'p_1', nameFR: 'Parfum 1' }],
        orders: [{ id: 'ORD-1' }],
        _syncOutbox: { op1: { operationId: 'op1', status: 'pending' } },
        _syncConflicts: { c1: { id: 'c1', status: 'open' } },
        _syncTombstones: { t1: { id: 't1', recordId: 'p_del' } },
        _syncMetadata: { m1: { entityKey: 'products:p_1' } }
      },
      adminAudit: { lastLogin: '2026-12-01T10:00:00Z' }
    };

    const backupDir = path.join(tmpDir, 'out', 'emil-backup-complete');
    const result = await runProductionBackup({
      outDir: backupDir,
      format: 'zip',
      pageSize: 2, // force multi-page pagination
      env: {
        SUPABASE_URL: OLD_URL,
        SUPABASE_SERVICE_ROLE_KEY: OLD_SERVICE_KEY,
        SUPABASE_DB_URL: 'postgresql://postgres:secret@db.qlddwmimgmrqnsfqrftd.supabase.co:5432/postgres',
        FIREBASE_DB_URL: FB_URL,
        FIREBASE_SERVICE_ACCOUNT_FILE: saFilePath
      },
      deps: {
        fetch: mockFetch,
        firebaseAdminDb: makeMockFirebaseDb(fbTree),
        hasPgDumpBinary: () => true,
        runPgDump: async ({ outFilePath }) => {
          await fs.writeFile(outFilePath, '-- Mock full PostgreSQL DDL + Data dump\nCREATE TABLE public.products (id text);\n', 'utf8');
        }
      }
    });

    // Assertions on overall completeness & verification
    assert.equal(result.summary.ok, true);
    assert.equal(result.summary.overallStatus, STATUS.VERIFIE);
    assert.equal(result.summary.is100PercentFullBackup, true);

    // Pagination check: 5 products with pageSize 2 took 3 pages & saved all 5 rows
    assert.equal(result.summary.postgres.tables.products.status, STATUS.EXPORTE);
    assert.equal(result.summary.postgres.tables.products.rowCount, 5);
    assert.equal(result.summary.postgres.tables.products.pages, 3);
    // Dynamic table discovery check
    assert.equal(result.summary.postgres.tables.custom_legacy_table.status, STATUS.EXPORTE);
    assert.equal(result.summary.postgres.tables.custom_legacy_table.rowCount, 1);
    assert.equal(result.summary.postgres.pgDumpStatus, STATUS.EXPORTE);

    // Firebase Admin SDK export including sync nodes
    assert.equal(result.summary.firebase.status, STATUS.EXPORTE);
    assert.deepStrictEqual(
      result.summary.firebase.syncNodesPresent.sort(),
      ['_syncConflicts', '_syncMetadata', '_syncOutbox', '_syncTombstones']
    );

    // Storage recursive binary download check
    assert.equal(result.summary.storage.status, STATUS.EXPORTE);
    assert.equal(result.summary.storage.counts.inventoriedObjects, 3);
    assert.equal(result.summary.storage.counts.downloadedObjects, 3);
    assert.deepStrictEqual(
      await fs.readFile(path.join(backupDir, 'storage/files/product-media/2026/sub.jpg')),
      imgBytesB
    );

    // Checksums verified on disk + ZIP archive valid + SHA256 tampering detection
    assert.equal(result.summary.checksums.status, STATUS.VERIFIE);
    assert.equal(result.summary.checksums.failedCount, 0);
    assert.equal(result.archive.format, 'zip');
    assert.equal(result.archive.status, STATUS.VERIFIE);
    const zipCheck = verifyZipArchive(result.archive.path, result.archive.entryCount);
    assert.equal(zipCheck.valid, true);
    const zipEntries = readZipCentralEntries(result.archive.path);
    assert.ok(zipEntries.some((e) => e.endsWith('storage/files/product-media/2026/sub.jpg')));
    assert.ok(zipEntries.some((e) => e.endsWith('postgres/tables/custom_legacy_table.json')));
    assert.ok(zipEntries.some((e) => e.endsWith('RESTORE.md')));
    assert.ok(zipEntries.some((e) => e.endsWith('BACKUP-REPORT.md')));
    assert.ok(zipEntries.some((e) => e.endsWith('SHA256SUMS.txt')));

    // Also test tar.gz archive generation when requested
    const tarBackupDir = path.join(tmpDir, 'out', 'emil-backup-tgz');
    const tarRes = await runProductionBackup({
      outDir: tarBackupDir,
      format: 'tar.gz',
      pageSize: 2,
      env: {
        SUPABASE_URL: OLD_URL,
        SUPABASE_SERVICE_ROLE_KEY: OLD_SERVICE_KEY,
        FIREBASE_DB_URL: FB_URL,
        FIREBASE_SERVICE_ACCOUNT_FILE: saFilePath
      },
      deps: {
        fetch: mockFetch,
        firebaseAdminDb: makeMockFirebaseDb(fbTree),
        hasPgDumpBinary: () => false
      }
    });
    assert.equal(tarRes.archive.format, 'tar.gz');
    assert.equal(tarRes.archive.status, STATUS.VERIFIE);
    // Because pg_dump wasn't run, is100PercentFullBackup MUST be false (never overclaim 100%)
    assert.equal(tarRes.summary.postgres.pgDumpStatus, STATUS.NON_EXPORTE);
    assert.equal(tarRes.summary.is100PercentFullBackup, false);
    const tarList = execFileSync('tar', ['-tzf', tarRes.archive.path], { encoding: 'utf8' });
    assert.ok(tarList.includes('SHA256SUMS.txt'));

    // Tampering detection test: corrupt a backed-up file and verify check detects mismatch
    await fs.writeFile(path.join(backupDir, 'postgres/tables/categories.json'), 'CORRUPTED', 'utf8');
    const tamperedCheck = verifyChecksumsFromFile(backupDir, path.join(backupDir, 'SHA256SUMS.txt'));
    assert.equal(tamperedCheck.allVerified, false);
    assert.equal(tamperedCheck.failedCount, 1);
    assert.equal(tamperedCheck.results.find((r) => r.file === 'postgres/tables/categories.json').status, STATUS.ECHEC);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('BK3. Detects incomplete pagination, network errors, size mismatches, and permission denied (NON ACCESSIBLE) without false 100%', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-bk-failures-'));
  try {
    const tablesData = {
      products: [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }],
      orders: [{ id: 'o1' }],
      secret_audit: [{ id: 's1' }],
      flaky_table: [{ id: 'f1' }]
    };

    const mockFetch = createMockSupabaseFetch({
      tablesData,
      tableOverrides: {
        // Incomplete export: declares 5 rows in Content-Range, only ever returns 2 rows
        products: (parsed, init) => {
          const range = String(init.headers?.Range || '0-1');
          if (range.startsWith('0-')) {
            return new Response(JSON.stringify([{ id: 'p1' }, { id: 'p2' }]), {
              status: 200,
              headers: { 'content-type': 'application/json', 'content-range': '0-1/5' }
            });
          }
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'content-type': 'application/json', 'content-range': '*/5' }
          });
        },
        // Insufficient permissions (HTTP 403)
        secret_audit: () => new Response(JSON.stringify({ message: 'permission denied' }), { status: 403 }),
        // Network failure during read
        flaky_table: () => { throw new Error('ECONNRESET simulated'); }
      },
      buckets: [{ id: 'product-media', name: 'product-media' }],
      storageTree: {
        'product-media': {
          '': [
            { name: 'ok.webp', id: 's1', metadata: { size: 4 } },
            { name: 'truncated.webp', id: 's2', metadata: { size: 500 } },
            { name: 'forbidden.webp', id: 's3', metadata: { size: 10 } },
            { name: 'neterr.webp', id: 's4', metadata: { size: 10 } }
          ]
        }
      },
      storageFiles: {
        'product-media/ok.webp': Buffer.from('1234'),
        'product-media/truncated.webp': Buffer.from('short') // size mismatch: 5 vs 500
      },
      storageOverrides: {
        'dl:product-media/forbidden.webp': () => new Response('Forbidden', { status: 403 }),
        'dl:product-media/neterr.webp': () => { throw new Error('ETIMEDOUT simulated'); }
      }
    });

    const res = await runProductionBackup({
      outDir: path.join(tmpDir, 'incomplete-backup'),
      pageSize: 2,
      env: {
        SUPABASE_URL: OLD_URL,
        SUPABASE_SERVICE_ROLE_KEY: OLD_SERVICE_KEY,
        FIREBASE_DB_URL: FB_URL,
        FIREBASE_SERVICE_ACCOUNT_JSON: makeMockServiceAccountJson()
      },
      deps: {
        fetch: mockFetch,
        firebaseAdminDb: makeMockFirebaseDb({ storedData: { products: [] } }),
        hasPgDumpBinary: () => false
      }
    });

    assert.equal(res.summary.ok, false);
    assert.equal(res.summary.is100PercentFullBackup, false);
    assert.equal(res.summary.overallStatus, STATUS.ECHEC);

    // Table classifications
    assert.equal(res.summary.postgres.tables.orders.status, STATUS.EXPORTE);
    assert.equal(res.summary.postgres.tables.products.status, STATUS.ECHEC);
    assert.match(res.summary.postgres.tables.products.error, /Export incomplet détecté/);
    assert.equal(res.summary.postgres.tables.secret_audit.status, STATUS.NON_ACCESSIBLE);
    assert.equal(res.summary.postgres.tables.flaky_table.status, STATUS.ECHEC);
    assert.match(res.summary.postgres.tables.flaky_table.error, /ECONNRESET simulated/);

    // Storage failure classifications
    assert.equal(res.summary.storage.counts.inventoriedObjects, 4);
    assert.equal(res.summary.storage.counts.downloadedObjects, 1);
    assert.equal(res.summary.storage.counts.failedObjects, 2); // truncated + network error
    assert.equal(res.summary.storage.counts.inaccessibleObjects, 1); // 403 forbidden

    // Firebase permission denied scenario
    const fbDenied = await runProductionBackup({
      outDir: path.join(tmpDir, 'fb-denied'),
      env: {
        SUPABASE_URL: OLD_URL,
        SUPABASE_SERVICE_ROLE_KEY: OLD_SERVICE_KEY,
        FIREBASE_DB_URL: FB_URL,
        FIREBASE_SERVICE_ACCOUNT_JSON: makeMockServiceAccountJson()
      },
      deps: {
        fetch: createMockSupabaseFetch({ tablesData: { orders: [] }, buckets: [] }),
        firebaseAdminDb: {
          ref: () => ({
            once: async () => { throw new Error('Permission denied'); }
          })
        },
        hasPgDumpBinary: () => false
      }
    });
    assert.equal(fbDenied.summary.ok, false);
    assert.equal(fbDenied.summary.firebase.status, STATUS.NON_ACCESSIBLE);
    assert.equal(fbDenied.summary.overallStatus, STATUS.NON_ACCESSIBLE);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
