import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from '../backend/server.js';
import { reconcileFirebaseProducts, reconcileProductsAcrossDbs } from '../backend/reconciliation-service.js';
import {
  decodeAndValidateBase64Asset,
  extractMediaInventoryFromStore,
  isBlockedInternalUrl,
  migrateSingleAsset,
  sha256Hex
} from '../backend/media-migration.js';
import {
  OFFICIAL_NEW_SUPABASE_HOST,
  OFFICIAL_NEW_SUPABASE_PROJECT_ID,
  validateBackupSourceEnv,
  validateMigrationTargetEnv
} from '../scripts/supabase-env-guard.mjs';

const execFileAsync = promisify(execFile);
const ROOT_DIR = path.resolve(import.meta.dirname, '..');

const VALID_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const VALID_PNG_DATA_URL = `data:image/png;base64,${VALID_PNG_BYTES.toString('base64')}`;

async function withEnv(vars, fn) {
  const previous = {};
  for (const [k, v] of Object.entries(vars)) {
    previous[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('R1. Sparse Firebase product array deduplication & cross-DB non-destructive reconciliation', () => {
  // Simulate sparse Firebase array: null slots + exact dup + metadata-only dup + material conflict (c1 vs c5) + FB-only
  const sparseFirebase = [
    null,
    null,
    { id: 'p_exact', nameFR: 'Aoud Précieux', price: 45000, stock: 5, catId: 'c1', imgs: ['https://cdn.example.com/a.webp'] },
    { id: 'p_exact', nameFR: 'Aoud Précieux', price: 45000, stock: 5, catId: 'c1', imgs: ['https://cdn.example.com/a.webp'], updatedAt: '2026-10-01' },
    null,
    { id: 'p_meta', nameFR: 'Coffret Cuir', price: 30000, stock: 3, catId: 'c2', imgs: [], engraving: { enabled: false } },
    { id: 'p_meta', nameFR: 'Coffret Cuir', price: 30000, stock: 3, catId: 'c2', imgs: [] },
    { id: 'p1788000534890', nameFR: 'Sac Étoile', price: 50000, stock: 2, catId: 'c1', imgs: ['https://cdn.example.com/s1.jpg'] },
    { id: 'p1788000534890', nameFR: 'Sac Étoile', price: 50000, stock: 2, catId: 'c5', imgs: ['https://cdn.example.com/s1.jpg'] },
    { id: 'p_sync', nameFR: 'Brume Vanille', price: 18000, stock: 12, catId: 'c1', imgs: ['https://cdn.example.com/v.webp'] },
    { id: 'p_fb_only', nameFR: 'Bracelet Or', price: 22000, stock: 4, catId: 'c3', imgs: [] }
  ];

  const supabaseRows = [
    {
      id: 'p_sync',
      title_fr: 'Brume Vanille',
      price: 18000,
      stock: 12,
      category_id: 'c1',
      images: ['https://cdn.example.com/v.webp']
    },
    {
      id: 'p_sb_only_1',
      title_fr: 'Sérum Éclat',
      price: 27000,
      stock: 6,
      category_id: 'c4',
      images: ['https://sampleproj.supabase.co/storage/v1/object/public/product-media/serum.webp']
    }
  ];

  const fbOnly = reconcileFirebaseProducts(sparseFirebase);
  assert.equal(fbOnly.summary.rawArrayLength, 11);
  assert.equal(fbOnly.summary.nullSlotCount, 3);
  assert.equal(fbOnly.summary.nonNullCount, 8);
  assert.equal(fbOnly.summary.uniqueProductIds, 5);
  assert.equal(fbOnly.summary.exactDuplicateCount, 1);
  assert.equal(fbOnly.summary.metadataOnlyDuplicateCount, 1);
  assert.equal(fbOnly.summary.materialConflictCount, 1);
  assert.equal(fbOnly.materialConflicts[0].productId, 'p1788000534890');
  assert.equal(fbOnly.materialConflicts[0].candidates.length, 2);

  const cross = reconcileProductsAcrossDbs({
    firebaseProducts: sparseFirebase,
    supabaseProducts: supabaseRows
  });

  assert.equal(cross.crossDb.supabaseRowCount, 2);
  assert.equal(cross.crossDb.inSyncCount, 1);
  assert.equal(cross.crossDb.onlyInSupabaseCount, 1);
  assert.equal(cross.crossDb.onlyInFirebaseCount, 4);
  assert.equal(cross.crossDb.divergenceCount, 0);
  // Zero data loss: unique union = 5 (FB) + 1 (SB-only) = 6
  const unionIds = new Set([
    ...cross.canonicalProducts.map((p) => p.id),
    ...cross.crossDb.onlyInSupabase.map((p) => p.id)
  ]);
  assert.equal(unionIds.size, 6);
});

test('R2. Admin /api/admin/reconcile/products & /api/admin/media/audit non-destructive dry-run and apply', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-reconcile-srv-'));
  const promoStateFile = path.join(tmpDir, 'promo-state.json');

  const supabaseProducts = new Map([
    ['p_sb_unique', { id: 'p_sb_unique', title_fr: 'Bougie Ambre', price: 24000, stock: 9, category_id: 'c1', images: ['https://sampleproj.supabase.co/storage/v1/object/public/product-media/bougie.webp'] }]
  ]);
  const fbProducts = {
    '0': null,
    '1': { id: 'p_fb_unique', nameFR: 'Huile Précieuse', price: 19500, stock: 4, catId: 'c4', imgs: [VALID_PNG_DATA_URL] },
    '2': { id: 'p_conflict_cat', nameFR: 'Robe Satin', price: 42000, stock: 2, catId: 'c1', imgs: [] },
    '3': { id: 'p_conflict_cat', nameFR: 'Robe Satin', price: 42000, stock: 2, catId: 'c5', imgs: [] }
  };

  const mockSupa = {
    from(table) {
      if (table === 'products') {
        return {
          select: async () => ({ data: [...supabaseProducts.values()], error: null }),
          upsert: async (row) => {
            supabaseProducts.set(String(row.id), JSON.parse(JSON.stringify(row)));
            return { error: null };
          }
        };
      }
      return {
        select: async () => ({ data: [], error: null }),
        upsert: async () => ({ error: null })
      };
    }
  };

  const mockFb = {
    ref(refPath) {
      return {
        async once() {
          if (refPath === 'storedData/products') return { val: () => JSON.parse(JSON.stringify(fbProducts)) };
          if (refPath === 'storedData') return { val: () => ({ products: JSON.parse(JSON.stringify(fbProducts)) }) };
          return { val: () => null };
        },
        async set(val) {
          if (refPath.startsWith('storedData/products/')) {
            const k = refPath.slice('storedData/products/'.length);
            fbProducts[k] = JSON.parse(JSON.stringify(val));
          }
        }
      };
    }
  };

  let server;
  let app;
  try {
    await withEnv({
      ADMIN_PASSWORD: 'ReconcilePassword!2026',
      ADMIN_TOKEN_SECRET: 'reconcile-secret-2026'
    }, async () => {
      app = createServer({
        promoStateFile,
        disableRateLimit: true,
        supabaseClient: mockSupa,
        firebaseAdminDb: mockFb
      });
      server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const baseUrl = `http://127.0.0.1:${server.address().port}`;

      // Unauth rejected
      const unauth = await fetch(`${baseUrl}/api/admin/media/audit`);
      assert.equal(unauth.status, 401);

      const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'ReconcilePassword!2026' })
      });
      const { token } = await loginRes.json();
      const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

      // Dry-run reconcile
      const dryRes = await fetch(`${baseUrl}/api/admin/reconcile/products`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ apply: false })
      });
      const dryJson = await dryRes.json();
      assert.equal(dryRes.status, 200);
      assert.equal(dryJson.apply, false);
      assert.equal(dryJson.materialConflicts.length, 1);
      assert.equal(dryJson.crossDb.onlyInFirebaseCount, 2);
      assert.equal(dryJson.crossDb.onlyInSupabaseCount, 1);
      // Verify dry-run did not mutate Supabase
      assert.equal(supabaseProducts.size, 1);

      // Apply reconcile -> syncs missing cross-DB items without losing either side
      const applyRes = await fetch(`${baseUrl}/api/admin/reconcile/products`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ apply: true })
      });
      const applyJson = await applyRes.json();
      assert.equal(applyRes.status, 200);
      assert.equal(applyJson.appliedSummary.upsertedToSupabase, 2);
      assert.equal(applyJson.appliedSummary.upsertedToFirebase, 1);
      assert.equal(supabaseProducts.has('p_fb_unique'), true);
      assert.equal(Object.values(fbProducts).some((p) => p && p.id === 'p_sb_unique'), true);

      // Media audit counts Base64 (both Firebase original + reconciled Supabase row = 2) + Supabase Storage accurately
      const auditRes = await fetch(`${baseUrl}/api/admin/media/audit`, { headers: auth });
      const auditJson = await auditRes.json();
      assert.equal(auditRes.status, 200);
      assert.equal(auditJson.base64Validation.valid, 2);
      assert.equal(auditJson.base64Validation.invalid, 0);
      assert.ok(auditJson.byKind.supabaseStorage >= 1);
    });
  } finally {
    app?.syncService?.stopSyncWorker?.();
    if (server) {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R3. Media migration validates magic bytes, blocks SSRF & verifies SHA-256 before replacing any URL', async () => {
  // 1. Magic byte checks & SSRF protection
  assert.equal(decodeAndValidateBase64Asset(VALID_PNG_DATA_URL).valid, true);
  assert.equal(
    decodeAndValidateBase64Asset(`data:image/png;base64,${Buffer.from('fake-png-body').toString('base64')}`).valid,
    false
  );
  assert.equal(isBlockedInternalUrl('http://127.0.0.1:3000/a.png'), true);
  assert.equal(isBlockedInternalUrl('http://169.254.169.254/latest/meta-data'), true);
  assert.equal(isBlockedInternalUrl('https://i.ibb.co/example/pic.webp'), false);

  // 2. Hash-verified upload: exact SHA-256 match succeeds; hash mismatch or 503 fails safely
  const storedBytes = new Map();
  let corruptDownload = false;
  let failDownloadStatus = 0;

  const mockSupa = {
    storage: {
      from(bucket) {
        return {
          async upload(objectPath, buf) {
            storedBytes.set(`${bucket}/${objectPath}`, Buffer.from(buf));
            return { data: { path: objectPath }, error: null };
          },
          getPublicUrl(objectPath) {
            return { data: { publicUrl: `https://mock-cdn.supabase.co/storage/v1/object/public/${bucket}/${objectPath}` } };
          }
        };
      }
    }
  };

  const mockFetch = async (url) => {
    if (failDownloadStatus) {
      return new Response('Unavailable', { status: failDownloadStatus });
    }
    const key = String(url).split('/object/public/')[1];
    const buf = storedBytes.get(key);
    if (!buf) return new Response('Not found', { status: 404 });
    const out = corruptDownload ? Buffer.from('corrupted-bytes-mismatch') : buf;
    return new Response(out, { status: 200, headers: { 'content-type': 'image/png' } });
  };

  const assets = extractMediaInventoryFromStore({
    storedData: {
      categories: [{ id: 'c1', img: VALID_PNG_DATA_URL }]
    }
  });
  assert.equal(assets.length, 1);

  // Success path: uploaded and downloaded bytes match SHA-256
  const okMig = await migrateSingleAsset({
    asset: assets[0],
    supaClient: mockSupa,
    fetchImpl: mockFetch,
    dryRun: false
  });
  assert.equal(okMig.status, 'verified');
  assert.equal(okMig.verified, true);
  assert.equal(okMig.sha256, sha256Hex(VALID_PNG_BYTES));
  assert.ok(okMig.migratedUrl.startsWith('https://mock-cdn.supabase.co/'));

  // Hash mismatch path: destination corrupt -> NEVER marked verified!
  corruptDownload = true;
  const mismatchMig = await migrateSingleAsset({
    asset: assets[0],
    supaClient: mockSupa,
    fetchImpl: mockFetch,
    dryRun: false
  });
  assert.equal(mismatchMig.status, 'failed');
  assert.equal(mismatchMig.verified, false);
  assert.match(mismatchMig.reason, /SHA-256 mismatch/);

  // Destination HTTP 503 path -> NEVER marked verified!
  corruptDownload = false;
  failDownloadStatus = 503;
  const httpFailMig = await migrateSingleAsset({
    asset: assets[0],
    supaClient: mockSupa,
    fetchImpl: mockFetch,
    dryRun: false
  });
  assert.equal(httpFailMig.status, 'failed');
  assert.equal(httpFailMig.verified, false);
  assert.match(httpFailMig.reason, /HTTP 503/);
});

test('R4. Media inventory extracts all collections (lookbook videos, banners, reviews, legacy_data) & flags mismatched Supabase host', () => {
  const inventory = extractMediaInventoryFromStore({
    activeSupabaseUrl: 'https://activeproj.supabase.co',
    storedData: {
      products: [{ id: 'p1', imgs: [VALID_PNG_DATA_URL, 'https://i.ibb.co/x/pic.webp'] }],
      categories: [{ id: 'c1', img: VALID_PNG_DATA_URL }],
      lookbook: [{ id: 'lb1', videoUrl: 'https://files.catbox.moe/sample.mp4' }],
      accountConfig: { bannerImageUrl: 'https://i.postimg.cc/test/banner.jpg' },
      concoursState: { heroImageUrl: 'https://i.postimg.cc/test/hero.jpg' },
      reviews: [{ id: 'rv1', imageUrl: 'https://activeproj.supabase.co/storage/v1/object/public/review-images/r1.jpg' }],
      ft_: ['https://videotourl.com/videos/demo.mp4']
    },
    supabaseProducts: [
      {
        id: 'p_supa_1',
        images: [
          'https://activeproj.supabase.co/storage/v1/object/public/product-media/ok.webp',
          'https://otheroldproj.supabase.co/storage/v1/object/public/product-media/old.webp'
        ],
        legacy_data: {
          imgs: [VALID_PNG_DATA_URL]
        }
      }
    ],
    supabaseLookbook: [
      { id: 'lb_sb_1', video_url: 'https://ik.imagekit.io/demo/clip.mp4' }
    ]
  });

  // Base64 includes p1 + c1 + legacy_data.imgs mirror = 3
  assert.equal(inventory.filter((a) => a.kind === 'base64').length, 3);
  // Active project storage URLs = 2 (reviews + p_supa_1 ok.webp)
  assert.equal(inventory.filter((a) => a.kind === 'supabase_storage').length, 2);
  // Old/other Supabase host flagged as non-matching external_url needing migration/re-verification
  const mismatched = inventory.find((a) => a.originalUrl.includes('otheroldproj.supabase.co'));
  assert.ok(mismatched);
  assert.equal(mismatched.kind, 'external_url');
  assert.equal(mismatched.matchesConfiguredSupabase, false);
  // Lookbook videos, account banner, concours hero & ft_ all included (zero silent omissions)
  assert.ok(inventory.some((a) => a.entityType === 'lookbook' && a.source === 'firebase' && a.fieldPath === 'videoUrl'));
  assert.ok(inventory.some((a) => a.entityType === 'lookbook' && a.source === 'supabase' && a.fieldPath === 'video_url'));
  assert.ok(inventory.some((a) => a.entityType === 'accountConfig'));
  assert.ok(inventory.some((a) => a.entityType === 'concoursState'));
  assert.ok(inventory.some((a) => a.entityType === 'ft_'));
});

test('R5. CLI scripts strictly reject legacy project URL/JWTs, require explicit SUPABASE_URL, and allow guarded dry-run only for tiaejuuheqxvgxydugmn', async () => {
  const mkJwt = (payload) => {
    const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${h}.${p}.sig`;
  };
  const newAnonJwt = mkJwt({ iss: 'supabase', ref: OFFICIAL_NEW_SUPABASE_PROJECT_ID, role: 'anon' });
  const newServiceJwt = mkJwt({ iss: 'supabase', ref: OFFICIAL_NEW_SUPABASE_PROJECT_ID, role: 'service_role' });
  const oldAnonJwt = mkJwt({ iss: 'supabase', ref: 'qlddwmimgmrqnsfqrftd', role: 'anon' });
  const oldServiceJwt = mkJwt({ iss: 'supabase', ref: 'qlddwmimgmrqnsfqrftd', role: 'service_role' });

  // Unit guard checks
  assert.throws(() => validateMigrationTargetEnv({ env: {} }), /SUPABASE_URL est obligatoire/);
  assert.throws(
    () => validateMigrationTargetEnv({
      env: { SUPABASE_URL: 'https://qlddwmimgmrqnsfqrftd.supabase.co', SUPABASE_ANON_KEY: oldAnonJwt }
    }),
    /hostname Supabase 'qlddwmimgmrqnsfqrftd\.supabase\.co' refusé/
  );
  assert.throws(
    () => validateMigrationTargetEnv({
      env: { SUPABASE_URL: `https://${OFFICIAL_NEW_SUPABASE_HOST}`, SUPABASE_ANON_KEY: oldAnonJwt }
    }),
    /appartient au projet Supabase 'qlddwmimgmrqnsfqrftd'/
  );
  assert.throws(
    () => validateMigrationTargetEnv({
      env: { SUPABASE_URL: `https://${OFFICIAL_NEW_SUPABASE_HOST}`, SUPABASE_SERVICE_ROLE_KEY: oldServiceJwt },
      applyMode: true
    }),
    /appartient au projet Supabase 'qlddwmimgmrqnsfqrftd'/
  );
  assert.throws(
    () => validateMigrationTargetEnv({
      env: { SUPABASE_URL: `https://${OFFICIAL_NEW_SUPABASE_HOST}`, SUPABASE_ANON_KEY: newServiceJwt }
    }),
    /role='service_role'/
  );
  assert.throws(
    () => validateMigrationTargetEnv({
      env: { SUPABASE_URL: `https://${OFFICIAL_NEW_SUPABASE_HOST}`, SUPABASE_ANON_KEY: newAnonJwt },
      applyMode: true
    }),
    /requiert explicitement SUPABASE_SERVICE_ROLE_KEY/
  );

  const okDry = validateMigrationTargetEnv({
    env: { SUPABASE_URL: `https://${OFFICIAL_NEW_SUPABASE_HOST}`, SUPABASE_ANON_KEY: newAnonJwt },
    applyMode: false
  });
  assert.equal(okDry.hostname, OFFICIAL_NEW_SUPABASE_HOST);
  assert.equal(okDry.projectId, OFFICIAL_NEW_SUPABASE_PROJECT_ID);

  // Backup script guard checks (explicit target allowed, no hardcoded default, JWT ref mismatch rejected)
  assert.throws(() => validateBackupSourceEnv({ env: {} }), /SUPABASE_URL doit être fourni/);
  assert.throws(
    () => validateBackupSourceEnv({ env: { SUPABASE_URL: 'https://qlddwmimgmrqnsfqrftd.supabase.co' } }),
    /SUPABASE_SERVICE_ROLE_KEY ou SUPABASE_ANON_KEY doit être fourni/
  );
  assert.throws(
    () => validateBackupSourceEnv({ env: { SUPABASE_URL: `https://${OFFICIAL_NEW_SUPABASE_HOST}`, SUPABASE_ANON_KEY: oldAnonJwt } }),
    /appartient au projet Supabase 'qlddwmimgmrqnsfqrftd'/
  );
  const okOldBackup = validateBackupSourceEnv({
    env: { SUPABASE_URL: 'https://qlddwmimgmrqnsfqrftd.supabase.co', SUPABASE_ANON_KEY: oldAnonJwt }
  });
  assert.equal(okOldBackup.hostname, 'qlddwmimgmrqnsfqrftd.supabase.co');

  // Subprocess CLI rejection tests (no network writes performed)
  const baseEnv = { PATH: process.env.PATH, HOME: process.env.HOME };
  const cliCases = [
    {
      script: 'scripts/reconcile-products.mjs',
      args: ['--dry-run'],
      env: { ...baseEnv },
      expectedErr: /SUPABASE_URL est obligatoire/
    },
    {
      script: 'scripts/reconcile-products.mjs',
      args: ['--dry-run'],
      env: { ...baseEnv, SUPABASE_URL: 'https://qlddwmimgmrqnsfqrftd.supabase.co', SUPABASE_ANON_KEY: oldAnonJwt },
      expectedErr: /qlddwmimgmrqnsfqrftd\.supabase\.co.*refusé/
    },
    {
      script: 'scripts/reconcile-products.mjs',
      args: ['--dry-run'],
      env: { ...baseEnv, SUPABASE_URL: `https://${OFFICIAL_NEW_SUPABASE_HOST}`, SUPABASE_ANON_KEY: oldAnonJwt },
      expectedErr: /appartient au projet Supabase 'qlddwmimgmrqnsfqrftd'/
    },
    {
      script: 'scripts/migrate-media.mjs',
      args: ['--dry-run'],
      env: { ...baseEnv, SUPABASE_URL: 'https://qlddwmimgmrqnsfqrftd.supabase.co', SUPABASE_ANON_KEY: oldAnonJwt },
      expectedErr: /qlddwmimgmrqnsfqrftd\.supabase\.co.*refusé/
    },
    {
      script: 'scripts/migrate-media.mjs',
      args: ['--apply'],
      env: { ...baseEnv, SUPABASE_URL: `https://${OFFICIAL_NEW_SUPABASE_HOST}`, SUPABASE_SERVICE_ROLE_KEY: oldServiceJwt },
      expectedErr: /appartient au projet Supabase 'qlddwmimgmrqnsfqrftd'/
    },
    {
      script: 'scripts/backup-production.mjs',
      args: [],
      env: { ...baseEnv },
      expectedErr: /SUPABASE_URL doit être fourni/
    }
  ];

  for (const c of cliCases) {
    await assert.rejects(
      () => execFileAsync(process.execPath, [path.join(ROOT_DIR, c.script), ...c.args], { env: c.env }),
      (err) => {
        assert.notEqual(err.code, 0, `${c.script} must exit non-zero on invalid target`);
        assert.match(String(err.stderr || err.message), c.expectedErr, `Unexpected stderr for ${c.script}`);
        return true;
      }
    );
  }
});


