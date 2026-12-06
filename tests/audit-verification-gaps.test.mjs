import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createServer } from '../backend/server.js';
import { createSyncService } from '../backend/sync-service.js';
import { createPromoEngine } from '../backend/promo-engine.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const VALID_1X1_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+fX8AAAAASUVORK5CYII=';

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

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function createAuditStores() {
  const storeRows = new Map();
  const productRows = new Map();
  const reviewRows = new Map();
  const syncTables = {
    sync_outbox: new Map(),
    sync_conflicts: new Map(),
    sync_tombstones: new Map(),
    sync_metadata: new Map()
  };
  const promoCampaigns = new Map([
    [
      'free-delivery-2027',
      {
        id: 'free-delivery-2027',
        name: 'Campagne Supabase Prioritaire',
        enabled: true,
        max_slots: 10,
        deadline_at: '2026-12-31T23:59:59.000Z',
        timezone: 'Africa/Douala',
        updated_at: new Date().toISOString()
      }
    ]
  ]);
  const promoReservations = [];
  const promoAuditLogs = [];
  const uploadedObjects = [];

  let supaMode = 'ok'; // 'ok' | 'network_down' | 'sql_error'
  let fbDown = false;
  const fbRoot = {
    storedData: { products: {} },
    promoEngine: {}
  };

  function resolveFbPath(refPath) {
    const parts = String(refPath || '').split('/').filter(Boolean);
    let cur = fbRoot;
    for (const p of parts) {
      if (!cur || typeof cur !== 'object') return undefined;
      cur = cur[p];
    }
    return cur;
  }

  function setFbPath(refPath, val) {
    const parts = String(refPath || '').split('/').filter(Boolean);
    if (!parts.length) return;
    let cur = fbRoot;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const p = parts[i];
      if (!cur[p] || typeof cur[p] !== 'object') cur[p] = {};
      cur = cur[p];
    }
    const last = parts[parts.length - 1];
    if (val === null || val === undefined) delete cur[last];
    else cur[last] = clone(val);
  }

  const supabaseClient = {
    setMode(mode) { supaMode = mode; },
    getStoreRow(k) { return clone(storeRows.get(String(k)) || null); },
    setStoreRow(k, value) {
      storeRows.set(String(k), { key: String(k), value: clone(value), updated_at: new Date().toISOString() });
    },
    getProduct(id) { return clone(productRows.get(String(id)) || null); },
    getUploadedObjects() { return clone(uploadedObjects); },
    storage: {
      from(bucket) {
        return {
          async upload(objectPath, buffer, opts) {
            if (supaMode === 'network_down') throw new TypeError('fetch failed');
            uploadedObjects.push({ bucket, objectPath, size: buffer.length, contentType: opts?.contentType });
            return { data: { path: objectPath }, error: null };
          },
          getPublicUrl(objectPath) {
            return { data: { publicUrl: `https://example.supabase.co/storage/v1/object/public/${bucket}/${objectPath}` } };
          },
          async remove() {
            return { data: [], error: null };
          }
        };
      }
    },
    from(table) {
      const checkErr = (forWrite = false) => {
        if (supaMode === 'network_down') throw new TypeError('fetch failed');
        if (forWrite && supaMode === 'sql_error') {
          return { code: '23514', message: 'new row violates check constraint "products_price_check"' };
        }
        return null;
      };

      if (table === 'store_data') {
        return {
          select() {
            return {
              limit() {
                return Promise.resolve().then(() => {
                  const e = checkErr(false);
                  if (e) return { data: null, error: e };
                  return { data: [...storeRows.values()].slice(0, 1).map(clone), error: null };
                });
              },
              eq(_col, val) {
                return {
                  async maybeSingle() {
                    const e = checkErr(false);
                    if (e) throw e;
                    return { data: clone(storeRows.get(String(val)) || null), error: null };
                  }
                };
              },
              then(resolve, reject) {
                return Promise.resolve().then(() => {
                  checkErr(false);
                  return { data: [...storeRows.values()].map(clone), error: null };
                }).then(resolve, reject);
              }
            };
          },
          upsert(record) {
            const row = { ...clone(record), updated_at: record.updated_at || new Date().toISOString() };
            return {
              async then(resolve, reject) {
                return Promise.resolve().then(() => {
                  const e = checkErr(true);
                  if (e) return { data: null, error: e };
                  storeRows.set(String(row.key), row);
                  return { data: clone(row), error: null };
                }).then(resolve, reject);
              },
              select() {
                return {
                  async single() {
                    const e = checkErr(true);
                    if (e) return { data: null, error: e };
                    storeRows.set(String(row.key), row);
                    return { data: clone(row), error: null };
                  }
                };
              }
            };
          }
        };
      }

      if (table === 'products') {
        return {
          select() {
            return {
              limit() {
                return Promise.resolve().then(() => {
                  checkErr(false);
                  return { data: [...productRows.values()].slice(0, 1).map(clone), error: null };
                });
              },
              eq(_col, val) {
                return {
                  async maybeSingle() {
                    checkErr(false);
                    return { data: clone(productRows.get(String(val)) || null), error: null };
                  }
                };
              },
              then(resolve, reject) {
                return Promise.resolve().then(() => {
                  checkErr(false);
                  return { data: [...productRows.values()].map(clone), error: null };
                }).then(resolve, reject);
              }
            };
          },
          async upsert(row) {
            const e = checkErr(true);
            if (e) return { data: null, error: e };
            productRows.set(String(row.id), clone(row));
            return { data: clone(row), error: null };
          }
        };
      }

      if (table === 'reviews') {
        return {
          select() {
            return {
              order() {
                return Promise.resolve().then(() => {
                  checkErr(false);
                  return { data: [...reviewRows.values()].map(clone), error: null };
                });
              }
            };
          },
          async upsert(row) {
            const e = checkErr(true);
            if (e) return { data: null, error: e };
            reviewRows.set(String(row.id), clone(row));
            return { data: clone(row), error: null };
          }
        };
      }

      if (table === 'promo_campaigns') {
        return {
          select() {
            return {
              eq(_c, val) {
                return {
                  async maybeSingle() {
                    checkErr(false);
                    return { data: clone(promoCampaigns.get(String(val)) || null), error: null };
                  }
                };
              }
            };
          }
        };
      }

      if (table === 'promo_reservations') {
        return {
          select() {
            return {
              eq() {
                return {
                  order() {
                    return Promise.resolve().then(() => {
                      checkErr(false);
                      return { data: clone(promoReservations), error: null };
                    });
                  }
                };
              }
            };
          }
        };
      }

      if (table === 'promo_audit_logs') {
        return {
          async insert(row) {
            promoAuditLogs.push(clone(row));
            return { data: row, error: null };
          }
        };
      }

      if (syncTables[table]) {
        const map = syncTables[table];
        const pk = table === 'sync_outbox' ? 'operation_id' : (table === 'sync_conflicts' ? 'conflict_id' : 'entity_key');
        return {
          select() {
            return {
              limit() {
                return Promise.resolve().then(() => {
                  checkErr(false);
                  return { data: [...map.values()].slice(0, 1).map(clone), error: null };
                });
              },
              eq(col, val) {
                return {
                  async maybeSingle() {
                    checkErr(false);
                    const found = [...map.values()].find(r => r[col] === val) || null;
                    return { data: clone(found), error: null };
                  }
                };
              },
              in(col, values) {
                return Promise.resolve().then(() => {
                  checkErr(false);
                  const allowed = new Set(Array.isArray(values) ? values : []);
                  return { data: [...map.values()].filter(r => allowed.has(r[col])).map(clone), error: null };
                });
              },
              then(resolve, reject) {
                return Promise.resolve().then(() => {
                  checkErr(false);
                  return { data: [...map.values()].map(clone), error: null };
                }).then(resolve, reject);
              }
            };
          },
          async upsert(rows) {
            const e = checkErr(true);
            if (e) return { data: null, error: e };
            const list = Array.isArray(rows) ? rows : [rows];
            list.forEach(r => map.set(String(r[pk]), clone(r)));
            return { data: list, error: null };
          }
        };
      }

      return {
        select() {
          return {
            limit: async () => ({ data: [], error: null }),
            order: async () => ({ data: [], error: null }),
            eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) })
          };
        },
        upsert: async () => ({ data: null, error: null })
      };
    }
  };

  const firebaseAdminDb = {
    setDown(flag) { fbDown = Boolean(flag); },
    getRoot() { return clone(fbRoot); },
    setRaw(refPath, val) { setFbPath(refPath, val); },
    ref(refPath) {
      return {
        async once() {
          if (fbDown) throw new Error('Firebase RTDB unreachable');
          return { val: () => clone(resolveFbPath(refPath) ?? null) };
        },
        async set(val) {
          if (fbDown) throw new Error('Firebase RTDB unreachable');
          setFbPath(refPath, val);
        },
        async remove() {
          if (fbDown) throw new Error('Firebase RTDB unreachable');
          setFbPath(refPath, null);
        },
        async transaction(updater) {
          if (fbDown) throw new Error('Firebase RTDB unreachable');
          const cur = clone(resolveFbPath(refPath) ?? null);
          const next = updater(cur);
          if (next === undefined) return { committed: false, snapshot: { val: () => cur } };
          setFbPath(refPath, next);
          return { committed: true, snapshot: { val: () => clone(next) } };
        }
      };
    }
  };

  return { supabaseClient, firebaseAdminDb, fbRoot, storeRows, productRows };
}

async function startTestServer({ supabaseClient, firebaseAdminDb, extraEnv = {} } = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-audit-gap-'));
  const syncStateFile = path.join(tmpDir, 'sync-state.json');
  const promoStateFile = path.join(tmpDir, 'promo-state.json');
  const storeFallbackFile = path.join(tmpDir, 'store-fallback.json');

  const syncService = createSyncService({
    syncStateFile: syncStateFile,
    getSupabaseClient: () => supabaseClient,
    getFirebaseAdminDb: () => firebaseAdminDb,
    forceSupabaseConfigured: true,
    forceFirebaseConfigured: true
  });

  const promoEngine = createPromoEngine({
    stateFile: promoStateFile,
    getSupabaseClient: () => supabaseClient,
    getFirebaseAdminDb: () => firebaseAdminDb
  });

  const prevEnv = {
    ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
    ADMIN_TOKEN_SECRET: process.env.ADMIN_TOKEN_SECRET,
    PUBLIC_SITE_URL: process.env.PUBLIC_SITE_URL
  };
  process.env.ADMIN_PASSWORD = 'AuditSecretPassword#2026';
  process.env.ADMIN_TOKEN_SECRET = 'audit-hmac-secret-2026';
  process.env.PUBLIC_SITE_URL = 'https://lempreinte-demil.onrender.com';
  Object.entries(extraEnv).forEach(([k, v]) => {
    prevEnv[k] = process.env[k];
    process.env[k] = String(v);
  });

  const app = createServer({
    supabaseClient,
    firebaseAdminDb,
    syncService,
    promoEngine,
    storeFallbackFile
  });
  const srv = http.createServer(app);
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    syncService,
    promoEngine,
    tmpDir,
    async loginAdmin() {
      const r = await fetch(`http://127.0.0.1:${port}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'AuditSecretPassword#2026' })
      });
      const j = await r.json();
      assert.equal(r.status, 200);
      return j.token;
    },
    async close() {
      await new Promise(resolve => srv.close(resolve));
      await fs.rm(tmpDir, { recursive: true, force: true });
      Object.entries(prevEnv).forEach(([k, v]) => {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      });
    }
  };
}

test('Audit 1: Firebase RTDB prioritaire sur readStoreValue("products") & /api/catalog, et anti-résurrection frontend', async () => {
  const { supabaseClient, firebaseAdminDb } = createAuditStores();
  firebaseAdminDb.setRaw('storedData/products', [{ id: 'p-fb', nameFR: 'Produit Firebase', imgs: ['https://cdn.example/new.jpg'] }]);
  supabaseClient.setStoreRow('products', [{ id: 'p-sb', nameFR: 'Produit Supabase Stale', imgs: ['https://cdn.example/stale.jpg'] }]);
  firebaseAdminDb.setRaw('promoEngine/state', {
    campaign: { id: 'free-delivery-2027', name: 'Campagne Firebase', enabled: false, maxSlots: 5, version: 3 },
    reservations: [],
    orders: [],
    auditLogs: []
  });

  const srv = await startTestServer({ supabaseClient, firebaseAdminDb });
  try {
    // 1. GET /api/store/products and GET /api/catalog prioritize Firebase RTDB over stale Supabase store_data
    const storeProdRes = await fetch(`${srv.baseUrl}/api/store/products`);
    const storeProdJson = await storeProdRes.json();
    assert.equal(storeProdRes.status, 200);
    assert.equal(storeProdJson.value[0].id, 'p-fb', 'readStoreValue("products") sert Firebase en priorité');

    const catalogRes = await fetch(`${srv.baseUrl}/api/catalog`);
    const catalogJson = await catalogRes.json();
    assert.equal(catalogRes.status, 200);
    assert.equal(catalogJson.ok, true);
    assert.equal(catalogJson.products.some(p => p.id === 'p-fb'), true);
    assert.equal(catalogJson.products.some(p => p.id === 'p-sb'), false, 'Supabase stale ne réinjecte pas p-sb quand Firebase a le catalogue');

    // 2. promoEngine.getStatus() still prioritizes Supabase promo_campaigns over Firebase promoEngine/state
    const promoStatus = await srv.promoEngine.getStatus();
    assert.equal(promoStatus.name, 'Campagne Supabase Prioritaire');
    assert.equal(promoStatus.maxSlots, 10);
    assert.equal(promoStatus.enabled, true);

    // 3. Frontend mergeHybridProducts respects firebaseAuthoritative & authoritativePrimaryImgs
    const indexHtml = await fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8');
    const mergeMatch = indexHtml.match(/function dedupeProductImgs[\s\S]*?window\.mergeHybridProducts = mergeHybridProducts;/);
    assert.ok(mergeMatch, 'mergeHybridProducts doit exister dans index.html');
    const ctx = { window: {} };
    vm.runInNewContext(mergeMatch[0], ctx);
    const mergedAuth = ctx.window.mergeHybridProducts(
      [{ id: 'p-fb', title: 'FB', updatedAt: '2026-12-05T10:00:00Z', imgs: ['https://a.test/new.jpg'] }],
      [
        { id: 'p-fb', title: 'SB Stale', imgs: ['https://b.test/old-removed.jpg'] },
        { id: 'p-sb-only', title: 'SB Only', imgs: ['https://b.test/2.jpg'] }
      ],
      { firebaseAuthoritative: true, authoritativePrimaryImgs: true }
    );
    assert.equal(mergedAuth.some(p => p.id === 'p-sb-only'), false, 'firebaseAuthoritative bloque l’injection de produits Supabase-only');
    assert.deepEqual(Array.from(mergedAuth.find(p => p.id === 'p-fb').imgs), ['https://a.test/new.jpg'], 'Les anciennes images Supabase ne ressuscitent pas');
  } finally {
    await srv.close();
  }
});

test('Audit 2: Protection de concurrence 409 sur PATCH /api/store, PUT /api/admin/reviews & UI expectedVersion', async () => {
  const { supabaseClient, firebaseAdminDb } = createAuditStores();
  const srv = await startTestServer({ supabaseClient, firebaseAdminDb });
  try {
    const token = await srv.loginAdmin();

    // 1. Seed a key at v1 -> v2 via PUT /api/store/:key
    const put1 = await fetch(`${srv.baseUrl}/api/store/faq`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ value: [{ q: 'Q1', a: 'A1' }] })
    });
    assert.equal(put1.status, 200);
    const put2 = await fetch(`${srv.baseUrl}/api/store/faq`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ value: [{ q: 'Q2', a: 'A2' }], expectedVersion: 1 })
    });
    assert.equal(put2.status, 200);

    // PATCH /api/store MUST reject stale expectedVersion: 1 with 409 Conflict
    const patchConflict = await fetch(`${srv.baseUrl}/api/store`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ expectedVersion: 1, value: { faq: [{ q: 'STALE', a: 'OVERWRITE' }] } })
    });
    const patchConflictJson = await patchConflict.json();
    assert.equal(patchConflict.status, 409, 'PATCH /api/store doit bloquer avec 409 SYNC_CONFLICT');
    assert.equal(patchConflictJson.conflict, true);

    // 2. PUT /api/admin/reviews rejects stale expectedVersion with 409 Conflict
    const revCreate1 = await fetch(`${srv.baseUrl}/api/admin/reviews`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        reviews: [{ id: 'rev-1', name: 'Client 1', rating: 5, comment: 'Premier avis', status: 'pending' }]
      })
    });
    assert.equal(revCreate1.status, 200);
    const revCreate1Json = await revCreate1.json();
    assert.equal(revCreate1Json.version, 1);

    const revBump2 = await fetch(`${srv.baseUrl}/api/admin/reviews`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        expectedVersion: 1,
        reviews: [{ id: 'rev-1', name: 'Client 1', rating: 5, comment: 'Approuvé', status: 'approved' }]
      })
    });
    assert.equal(revBump2.status, 200);

    const revConcurrentStale = await fetch(`${srv.baseUrl}/api/admin/reviews`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        expectedVersion: 1,
        reviews: [{ id: 'rev-2', name: 'Client 2', rating: 4, comment: 'Écrasement périmé', status: 'approved' }]
      })
    });
    const revStaleJson = await revConcurrentStale.json();
    assert.equal(revConcurrentStale.status, 409, 'PUT /api/admin/reviews doit bloquer une version périmée avec 409');
    assert.equal(revStaleJson.conflict, true);

    // 3. Frontend contracts: persistAdminStoreKey & participant DELETE UI now send expectedVersion
    const [indexHtml, adminJs, adminConcHtml] = await Promise.all([
      fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8'),
      fs.readFile(path.join(ROOT_DIR, 'admin-account-concours.js'), 'utf8'),
      fs.readFile(path.join(ROOT_DIR, 'admin-concours.html'), 'utf8')
    ]);
    const persistMatch = indexHtml.match(/async function persistAdminStoreKey[\s\S]*?return true;\n\}/);
    assert.ok(persistMatch);
    assert.equal(/expectedVersion/.test(persistMatch[0]), true, 'persistAdminStoreKey envoie expectedVersion');
    const delPartJs = adminJs.match(/async function adminDeleteConcoursParticipant[\s\S]*?\n  \}/);
    assert.ok(delPartJs);
    assert.equal(/expectedVersion/.test(delPartJs[0]), true, 'adminDeleteConcoursParticipant envoie expectedVersion');
    const delPartHtml = adminConcHtml.match(/async function delPart[\s\S]*?\n\}/);
    assert.ok(delPartHtml);
    assert.equal(/expectedVersion/.test(delPartHtml[0]), true, 'admin-concours.html delPart envoie expectedVersion');
  } finally {
    await srv.close();
  }
});

test('Audit 3: Outbox SyncService — déduplication idempotencyKey & suppression replay périmé', async () => {
  const { supabaseClient, firebaseAdminDb } = createAuditStores();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-outbox-gap-'));
  try {
    let fakeNow = Date.now();
    const syncFile = path.join(tmpDir, 'sync.json');
    const svc = createSyncService({
      syncStateFile: syncFile,
      getSupabaseClient: () => supabaseClient,
      getFirebaseAdminDb: () => firebaseAdminDb,
      getNow: () => fakeNow,
      forceSupabaseConfigured: true,
      forceFirebaseConfigured: true
    });

    // 1. Duplicate calls with the exact same idempotencyKey deduplicate without bumping version
    let applyCalls = 0;
    const res1 = await svc.executeDualWrite({
      collectionName: 'products',
      recordId: 'p-idem',
      operationType: 'upsert',
      payload: { id: 'p-idem', nameFR: 'Oud Royal' },
      idempotencyKey: 'same-idem-key-123',
      applySupabase: async () => { applyCalls += 1; return true; },
      applyFirebase: async () => { applyCalls += 1; return true; }
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.version, 1);

    const res2 = await svc.executeDualWrite({
      collectionName: 'products',
      recordId: 'p-idem',
      operationType: 'upsert',
      payload: { id: 'p-idem', nameFR: 'Oud Royal' },
      idempotencyKey: 'same-idem-key-123',
      applySupabase: async () => { applyCalls += 1; return true; },
      applyFirebase: async () => { applyCalls += 1; return true; }
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.deduplicated, true);
    assert.equal(res2.version, 1, 'idempotencyKey identique dédupliqué sans incrémenter version');
    assert.equal(applyCalls, 2);

    // 2. Stale outbox op is suppressed when targetCurrentVersion >= opVersion across restart
    firebaseAdminDb.setDown(true);
    const partialRes = await svc.executeDualWrite({
      collectionName: 'products',
      recordId: 'p-replay',
      operationType: 'upsert',
      payload: { id: 'p-replay', nameFR: 'V1' },
      applySupabase: async () => true,
      applyFirebase: async () => { throw new Error('FB down'); }
    });
    assert.equal(partialRes.ok, true);
    assert.equal(partialRes.version, 1);

    firebaseAdminDb.setDown(false);
    fakeNow += 5000;
    const newerRes = await svc.executeDualWrite({
      collectionName: 'products',
      recordId: 'p-replay',
      operationType: 'upsert',
      payload: { id: 'p-replay', nameFR: 'V2' },
      applySupabase: async () => true,
      applyFirebase: async () => true
    });
    assert.equal(newerRes.version, 2);

    // Simulate Render restart by creating a new SyncService instance against the same disk/DB
    const restartedSvc = createSyncService({
      syncStateFile: syncFile,
      getSupabaseClient: () => supabaseClient,
      getFirebaseAdminDb: () => firebaseAdminDb,
      getNow: () => fakeNow,
      forceSupabaseConfigured: true,
      forceFirebaseConfigured: true
    });
    await restartedSvc.recoverPendingOutbox();
    let fbWriteCalls = 0;
    restartedSvc.registerCollectionHandler('products', {
      upsertFirebase: async () => { fbWriteCalls += 1; }
    });
    const processed = await restartedSvc.processOutboxBatch();
    assert.equal(fbWriteCalls, 0, 'Un item outbox v1 ne doit pas écraser v2');
    assert.equal(processed.results.some(op => op.recordId === 'p-replay' && op.metadata?.superseded === true), true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Audit 4: Sécurité — POST /api/upload dossier "reviews" accepte un upload anonyme sans authentification', async () => {
  const { supabaseClient, firebaseAdminDb } = createAuditStores();
  const srv = await startTestServer({ supabaseClient, firebaseAdminDb });
  try {
    // 1. folder='products' without token -> 401
    const unauthProduct = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder: 'products', productId: 'p1', name: 'pic', dataUrl: VALID_1X1_PNG_DATA_URL })
    });
    assert.equal(unauthProduct.status, 401);

    // 2. folder='reviews' without any auth or review submission -> 201 (security gap confirmed)
    const anonReviewUpload = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder: 'reviews', name: 'anon-probe', dataUrl: VALID_1X1_PNG_DATA_URL })
    });
    assert.equal(anonReviewUpload.status, 201);
    const uploaded = supabaseClient.getUploadedObjects();
    assert.equal(uploaded.length, 1);
    assert.equal(uploaded[0].bucket, 'review-images');

    // 3. /api/admin/auth/setup rejects re-initialization with 409 when configured
    const setupRes = await fetch(`${srv.baseUrl}/api/admin/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'HijackPassword123!' })
    });
    assert.equal(setupRes.status, 409);

    // 4. /api/account/session fails closed
    const getSess = await fetch(`${srv.baseUrl}/api/account/session`);
    assert.equal(getSess.status, 200);
    assert.equal((await getSess.json()).authenticated, false);
    const postSess = await fetch(`${srv.baseUrl}/api/account/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '699000000', name: 'Bypass' })
    });
    assert.equal(postSess.status >= 400, true);
  } finally {
    await srv.close();
  }
});

test('Audit 5: Mon compte — onglet Parrainage (data-tab, #panel-parrainage, switchTab, lien & solde) et normalisation ?tab=referral', async () => {
  const html = await fs.readFile(path.join(ROOT_DIR, 'mon-compte.html'), 'utf8');
  assert.match(html, /class="tab-btn"[^>]*data-tab="parrainage"[^>]*onclick="switchTab\('parrainage'\)"/);
  assert.match(html, /<div class="tab-panel" id="panel-parrainage">/);
  assert.equal(/id="panel-referral"/.test(html), false, 'Aucun #panel-referral n’existe');

  // Execute real DOM/script slice for switchTab() & renderDashboard() referral section
  const scriptMatches = [...html.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/gi)];
  const inlineScript = scriptMatches.map(m => m[1]).filter(s => s.includes('function switchTab(')).join('\n');
  assert.ok(inlineScript, 'Script Mon compte trouvé');

  const mkEl = (id, tag = 'div', dataset = {}) => {
    const classes = new Set();
    return {
      id,
      tagName: tag.toUpperCase(),
      dataset: { ...dataset },
      value: '',
      textContent: '',
      innerHTML: '',
      classList: {
        add: (...c) => c.forEach(x => classes.add(x)),
        remove: (...c) => c.forEach(x => classes.delete(x)),
        toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
        contains: (c) => classes.has(c)
      },
      focus() {},
      addEventListener() {}
    };
  };

  const tabBtns = [
    mkEl('', 'button', { tab: 'favorites' }),
    mkEl('', 'button', { tab: 'orders' }),
    mkEl('', 'button', { tab: 'parrainage' }),
    mkEl('', 'button', { tab: 'reviews' }),
    mkEl('', 'button', { tab: 'profile' })
  ];
  tabBtns[0].classList.add('active');
  const panels = [
    mkEl('panel-favorites'),
    mkEl('panel-orders'),
    mkEl('panel-parrainage'),
    mkEl('panel-reviews'),
    mkEl('panel-profile')
  ];
  panels[0].classList.add('active');

  const ids = new Map([
    ...panels.map(p => [p.id, p]),
    ['acc-avatar', mkEl('acc-avatar')],
    ['acc-name', mkEl('acc-name')],
    ['acc-phone', mkEl('acc-phone')],
    ['acc-favs', mkEl('acc-favs')],
    ['acc-orders', mkEl('acc-orders')],
    ['acc-reviews', mkEl('acc-reviews')],
    ['acc-pts', mkEl('acc-pts')],
    ['prof-name', mkEl('prof-name', 'input')],
    ['prof-email', mkEl('prof-email', 'input')],
    ['prof-city', mkEl('prof-city', 'input')],
    ['prof-quartier', mkEl('prof-quartier', 'input')],
    ['prof-address', mkEl('prof-address', 'input')],
    ['ref-points-big', mkEl('ref-points-big')],
    ['ref-val-label', mkEl('ref-val-label')],
    ['ref-link-input', mkEl('ref-link-input', 'input')],
    ['ref-info-box', mkEl('ref-info-box')],
    ['ref-history', mkEl('ref-history')],
    ['fav-content', mkEl('fav-content')],
    ['orders-content', mkEl('orders-content')],
    ['reviews-content', mkEl('reviews-content')]
  ]);

  const storage = new Map();
  const context = {
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: k => storage.delete(k) },
    document: {
      readyState: 'complete',
      documentElement: { lang: 'fr' },
      getElementById: id => ids.get(id) || null,
      querySelector: sel => {
        const m = sel.match(/\.tab-btn\[data-tab="([^"]+)"\]/);
        return m ? tabBtns.find(b => b.dataset.tab === m[1]) || null : null;
      },
      querySelectorAll: sel => (sel === '.tab-btn' ? tabBtns : sel === '.tab-panel' ? panels : []),
      addEventListener() {}
    },
    window: {
      location: { origin: 'https://lempreinte-demil.onrender.com', pathname: '/mon-compte.html', search: '', hash: '' },
      history: { state: null, replaceState() {}, pushState() {}, back() {} },
      addEventListener() {}
    }
  };
  context.window.document = context.document;
  const vmCtx = vm.createContext(context);
  vm.runInContext(inlineScript, vmCtx);
  context.__seed = {
    profile: { id: 'CUST-99', initials: 'JN', fullName: 'Jean Ndongo', phone: '699001122', email: '', city: 'Douala', quartier: '', address: '' },
    stats: { favoritesCount: 0, totalOrders: 0, reviewsCount: 0, points: 1500, pointsValueFcfa: 3000 },
    favoriteItems: [],
    orders: [],
    reviews: [],
    config: { showReferrals: true, welcomeBonusInfoFR: 'Bonus doublé ce mois-ci' },
    referrals: {
      code: 'EMIL-JEAN99',
      points: 1500,
      config: { ptsParrain: 500, ptsFilleul: 200, valPts: 2000 },
      history: [{ filleulName: 'Paul', date: '2026-12-01T10:00:00Z', ptsParrain: 500 }]
    }
  };
  vm.runInContext('dashboardData = __seed; renderDashboard(); switchTab("parrainage");', vmCtx);

  assert.equal(tabBtns.find(b => b.dataset.tab === 'parrainage').classList.contains('active'), true);
  assert.equal(ids.get('panel-parrainage').classList.contains('active'), true);
  assert.equal(ids.get('ref-points-big').textContent, 1500);
  assert.match(ids.get('ref-val-label').textContent, /3\s?000\s*FCFA/);
  assert.equal(ids.get('ref-link-input').value, 'https://lempreinte-demil.onrender.com/?ref=EMIL-JEAN99');
  assert.match(ids.get('ref-info-box').innerHTML, /500 points/);
  assert.match(ids.get('ref-history').innerHTML, /Paul/);

  // ?tab=referral normalizes cleanly to parrainage
  vm.runInContext('switchTab("favorites"); switchTab("referral");', vmCtx);
  assert.equal(tabBtns.find(b => b.dataset.tab === 'parrainage').classList.contains('active'), true, 'switchTab("referral") active le bouton parrainage');
  assert.equal(ids.get('panel-parrainage').classList.contains('active'), true, 'switchTab("referral") active #panel-parrainage');
});

test('Audit 6: Sauvegarde produits syncBoth:true — pannes partielles et faux 502 si Supabase échoue en SQL après succès Firebase', async () => {
  const { supabaseClient, firebaseAdminDb } = createAuditStores();
  const srv = await startTestServer({ supabaseClient, firebaseAdminDb });
  try {
    const token = await srv.loginAdmin();

    // Case A: Firebase OK + Supabase network outage -> 200 + outbox['supabase']
    supabaseClient.setMode('network_down');
    const resA = await fetch(`${srv.baseUrl}/api/admin/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        syncBoth: true,
        product: { id: 'p-case-a', nameFR: 'Parfum A', price: 25000, stock: 3 }
      })
    });
    const jsonA = await resA.json();
    assert.equal(resA.status, 200);
    assert.equal(jsonA.savedToFirebase, true);
    assert.equal(jsonA.savedToSupabase, false);
    assert.deepEqual(jsonA.outboxQueued.map(op => op.targetSystem), ['supabase']);

    // Case B: Supabase OK + Firebase down -> 200 + outbox['firebase'] (present in Supabase, absent in Firebase)
    supabaseClient.setMode('ok');
    firebaseAdminDb.setDown(true);
    const resB = await fetch(`${srv.baseUrl}/api/admin/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        syncBoth: true,
        product: { id: 'p-case-b', nameFR: 'Parfum B', price: 30000, stock: 5 }
      })
    });
    const jsonB = await resB.json();
    assert.equal(resB.status, 200);
    assert.equal(jsonB.savedToSupabase, true);
    assert.equal(jsonB.savedToFirebase, false);
    assert.deepEqual(jsonB.outboxQueued.map(op => op.targetSystem), ['firebase']);
    assert.ok(supabaseClient.getProduct('p-case-b'));

    // Case C: Firebase OK + Supabase non-fallbackable SQL error -> 502 AND atomic rollback on Firebase!
    firebaseAdminDb.setDown(false);
    supabaseClient.setMode('sql_error');
    const resC = await fetch(`${srv.baseUrl}/api/admin/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        syncBoth: true,
        product: { id: 'p-case-c', nameFR: 'Parfum C', price: 35000, stock: 2 }
      })
    });
    assert.equal(resC.status, 502);
    const fbProducts = Object.values(firebaseAdminDb.getRoot().storedData.products || {});
    assert.equal(fbProducts.some(p => p && p.id === 'p-case-c'), false, 'Rollback atomique confirmé: Firebase ne conserve pas p-case-c après 502');
  } finally {
    await srv.close();
  }
});
