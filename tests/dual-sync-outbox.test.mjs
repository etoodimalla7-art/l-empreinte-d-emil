import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../backend/server.js';
import { createSyncService } from '../backend/sync-service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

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

function createDualMockStores() {
  const storeRows = new Map();
  const productRows = new Map();
  const syncTables = {
    sync_outbox: new Map(),
    sync_conflicts: new Map(),
    sync_tombstones: new Map(),
    sync_metadata: new Map()
  };

  let supaDown = false;
  let fbDown = false;

  const fbRoot = {
    storedData: {
      products: {}
    }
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
    if (val === null || val === undefined) {
      delete cur[last];
    } else {
      cur[last] = JSON.parse(JSON.stringify(val));
    }
  }

  function clone(v) {
    return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  }

  const supabaseClient = {
    setDown(flag) { supaDown = Boolean(flag); },
    getStoreRow(k) { return clone(storeRows.get(String(k)) || null); },
    getProduct(id) { return clone(productRows.get(String(id)) || null); },
    from(table) {
      const checkDown = () => {
        if (supaDown) {
          throw new TypeError('fetch failed');
        }
      };

      if (table === 'store_data') {
        return {
          select() {
            const chain = {
              limit() {
                return Promise.resolve().then(() => {
                  checkDown();
                  return { data: [...storeRows.values()].slice(0, 1).map(clone), error: null };
                });
              },
              eq(_col, val) {
                return {
                  async maybeSingle() {
                    checkDown();
                    return { data: clone(storeRows.get(String(val)) || null), error: null };
                  }
                };
              },
              then(resolve, reject) {
                return Promise.resolve().then(() => {
                  checkDown();
                  return { data: [...storeRows.values()].map(clone), error: null };
                }).then(resolve, reject);
              }
            };
            return chain;
          },
          upsert(row) {
            return {
              select() {
                return {
                  async single() {
                    checkDown();
                    const saved = clone(row);
                    storeRows.set(String(row.key), saved);
                    return { data: saved, error: null };
                  }
                };
              },
              async then(resolve, reject) {
                return Promise.resolve().then(() => {
                  checkDown();
                  storeRows.set(String(row.key), clone(row));
                  return { data: clone(row), error: null };
                }).then(resolve, reject);
              }
            };
          },
          delete() {
            return {
              async eq(_col, val) {
                checkDown();
                storeRows.delete(String(val));
                return { error: null };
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
                  checkDown();
                  return { data: [...productRows.values()].slice(0, 1).map(clone), error: null };
                });
              },
              eq(_col, val) {
                return {
                  async maybeSingle() {
                    checkDown();
                    return { data: clone(productRows.get(String(val)) || null), error: null };
                  }
                };
              },
              then(resolve, reject) {
                return Promise.resolve().then(() => {
                  checkDown();
                  return { data: [...productRows.values()].map(clone), error: null };
                }).then(resolve, reject);
              }
            };
          },
          async upsert(row) {
            checkDown();
            productRows.set(String(row.id), clone(row));
            return { data: clone(row), error: null };
          },
          update(patch) {
            return {
              async eq(_col, val) {
                checkDown();
                const prev = productRows.get(String(val));
                if (prev) productRows.set(String(val), { ...prev, ...clone(patch) });
                return { error: null };
              }
            };
          },
          delete() {
            return {
              async eq(_col, val) {
                checkDown();
                productRows.delete(String(val));
                return { error: null };
              }
            };
          }
        };
      }

      if (syncTables[table]) {
        const tblMap = syncTables[table];
        const keyCol = table === 'sync_outbox'
          ? 'operation_id'
          : (table === 'sync_metadata' ? 'entity_key' : (table === 'sync_tombstones' ? 'record_id' : 'id'));
        return {
          select() {
            return {
              limit() {
                return Promise.resolve().then(() => {
                  checkDown();
                  return { data: [...tblMap.values()].slice(0, 1).map(clone), error: null };
                });
              },
              in(_col, vals) {
                return Promise.resolve().then(() => {
                  checkDown();
                  const list = [...tblMap.values()].filter(r => vals.includes(r.status)).map(clone);
                  return { data: list, error: null };
                });
              },
              then(resolve, reject) {
                return Promise.resolve().then(() => {
                  checkDown();
                  return { data: [...tblMap.values()].map(clone), error: null };
                }).then(resolve, reject);
              }
            };
          },
          async upsert(row) {
            checkDown();
            const k = table === 'sync_tombstones' ? `${row.collection_name}:${row.record_id}` : String(row[keyCol]);
            tblMap.set(k, clone(row));
            return { data: clone(row), error: null };
          }
        };
      }

      return {
        select: () => ({
          limit: async () => ({ data: [], error: null }),
          then: (resolve) => Promise.resolve({ data: [], error: null }).then(resolve)
        }),
        upsert: async () => ({ error: null }),
        delete: () => ({ eq: async () => ({ error: null }) })
      };
    }
  };

  const firebaseAdminDb = {
    setDown(flag) { fbDown = Boolean(flag); },
    getRoot() { return clone(fbRoot); },
    ref(refPath) {
      return {
        async once() {
          if (fbDown) throw new Error('Firebase RTDB ECONNREFUSED');
          const val = resolveFbPath(refPath);
          return { val: () => clone(val ?? null) };
        },
        async set(val) {
          if (fbDown) throw new Error('Firebase RTDB ECONNREFUSED');
          setFbPath(refPath, val);
        },
        async update(patch) {
          if (fbDown) throw new Error('Firebase RTDB ECONNREFUSED');
          const prev = resolveFbPath(refPath);
          setFbPath(refPath, { ...(prev && typeof prev === 'object' ? prev : {}), ...clone(patch) });
        },
        async remove() {
          if (fbDown) throw new Error('Firebase RTDB ECONNREFUSED');
          setFbPath(refPath, null);
        }
      };
    }
  };

  return { supabaseClient, firebaseAdminDb, storeRows, productRows, syncTables, fbRoot };
}

async function withDualServer(options, fn) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-dual-sync-'));
  const promoStateFile = path.join(tmpDir, 'promo-state.json');
  const app = createServer({
    promoStateFile,
    disableRateLimit: true,
    allowUnsignedWebhookForTest: true,
    ...options
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn({ baseUrl, app, tmpDir });
  } finally {
    app.syncService?.stopSyncWorker?.();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

async function reqJson(baseUrl, pathname, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

test('D1. SyncService queues outbox on single-DB outage, prevents loops, survives restart & promotes dead-letter', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-sync-unit-'));
  const stateFile = path.join(tmpDir, 'sync-state.json');
  let clockMs = 1_700_000_000_000;
  let supaUp = false;
  let fbUp = true;
  const appliedSupa = new Map();
  const appliedFb = new Map();

  try {
    const createSvc = () => {
      const svc = createSyncService({
        forceSupabaseConfigured: true,
        forceFirebaseConfigured: true,
        syncStateFile: stateFile,
        getNow: () => clockMs,
        baseBackoffMs: 1000,
        maxAttempts: 3,
        getSupabaseClient: () => (supaUp ? {
          from: () => ({
            upsert: async () => ({ error: null }),
            select: () => ({ in: async () => ({ data: [], error: null }) })
          })
        } : null),
        getFirebaseAdminDb: () => (fbUp ? {
          ref: () => ({
            once: async () => ({ val: () => null }),
            set: async () => {}
          })
        } : null)
      });

      svc.registerCollectionHandler('products', {
        async upsertSupabase(id, payload) {
          if (!supaUp) throw new Error('Supabase unreachable');
          appliedSupa.set(id, payload);
        },
        async upsertFirebase(id, payload) {
          if (!fbUp) throw new Error('Firebase unreachable');
          appliedFb.set(id, payload);
        }
      });
      return svc;
    };

    const svc1 = createSvc();
    assert.equal(svc1.computeBackoffMs(1, 1000, 900_000), 1000);
    assert.equal(svc1.computeBackoffMs(2, 1000, 900_000), 2000);
    assert.equal(svc1.computeBackoffMs(12, 1000, 900_000), 900_000);

    // 1. Write while Supabase is down -> succeeds on Firebase, queues Supabase retry in outbox
    const writeRes = await svc1.executeDualWrite({
      collectionName: 'products',
      recordId: 'p_sync_1',
      operationType: 'upsert',
      payload: { id: 'p_sync_1', nameFR: 'Extrait Doré', price: 65000 },
      sourceSystem: 'admin-api',
      actor: 'admin',
      applySupabase: async () => {
        if (!supaUp) throw new Error('Supabase ECONNREFUSED');
        appliedSupa.set('p_sync_1', { id: 'p_sync_1', nameFR: 'Extrait Doré', price: 65000 });
      },
      applyFirebase: async () => {
        if (!fbUp) throw new Error('Firebase ECONNREFUSED');
        appliedFb.set('p_sync_1', { id: 'p_sync_1', nameFR: 'Extrait Doré', price: 65000 });
      }
    });

    assert.equal(writeRes.ok, true);
    assert.equal(writeRes.status, 200);
    assert.equal(writeRes.syncStatus, 'degraded_outbox_queued');
    assert.equal(writeRes.syncState, 'accepted_pending_sync');
    assert.equal(writeRes.outboxQueued.length, 1);
    assert.equal(writeRes.outboxQueued[0].targetSystem, 'supabase');
    assert.equal(writeRes.outboxQueued[0].durability.firebase, true);
    assert.equal(writeRes.outboxQueued[0].durability.supabase, false);
    assert.equal(appliedFb.has('p_sync_1'), true);
    assert.equal(appliedSupa.has('p_sync_1'), false);

    // 2. Loop prevention: exact operationId replay must skip without double execution
    let replayed = false;
    const loopRes = await svc1.executeDualWrite({
      collectionName: 'products',
      recordId: 'p_sync_1',
      operationType: 'upsert',
      payload: { id: 'p_sync_1', nameFR: 'Extrait Doré', price: 65000 },
      syncMeta: { syncOpId: writeRes.operationId },
      applyFirebase: async () => { replayed = true; }
    });
    assert.equal(loopRes.skippedLoop, true);
    assert.equal(replayed, false);

    // 3. Restart simulation: create fresh SyncService instance reading persisted sync-state.json
    const svcRestarted = createSvc();
    await svcRestarted.recoverPendingOutbox();
    assert.equal(svcRestarted.getStatusSummary().outbox.pending, 1);

    // Advance clock past backoff retries while Supabase still down -> reaches dead_letter at attempt 3
    clockMs += 5000;
    await svcRestarted.processOutboxBatch(); // attempt 2 -> pending
    assert.equal(svcRestarted.getStatusSummary().outbox.pending, 1);

    clockMs += 10000;
    await svcRestarted.processOutboxBatch(); // attempt 3 >= maxAttempts(3) -> dead_letter!
    const deadSummary = svcRestarted.getStatusSummary();
    assert.equal(deadSummary.outbox.deadLetter, 1);
    assert.equal(deadSummary.outbox.pending, 0);

    // 4. Bring Supabase online and replay including dead_letter -> recovers cleanly
    supaUp = true;
    const replayRes = await svcRestarted.processOutboxBatch({ includeDeadLetter: true });
    assert.equal(replayRes.processed, 1);
    assert.equal(replayRes.results[0].status, 'completed');
    assert.equal(appliedSupa.get('p_sync_1')?.nameFR, 'Extrait Doré');
    assert.equal(svcRestarted.getStatusSummary().outbox.completed, 1);
    assert.equal(svcRestarted.getStatusSummary().outbox.deadLetter, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('D2. Full API dual-sync outages return HTTP 503, single-DB outages auto-queue & /health reports accurate state', async () => {
  const mocks = createDualMockStores();
  await withEnv({
    ADMIN_PASSWORD: 'StrongDualPassword!2026',
    ADMIN_TOKEN_SECRET: 'dual-secret-2026'
  }, async () => {
    await withDualServer({
      supabaseClient: mocks.supabaseClient,
      firebaseAdminDb: mocks.firebaseAdminDb
    }, async ({ baseUrl, app }) => {
      const login = await reqJson(baseUrl, '/api/admin/login', {
        method: 'POST',
        body: { password: 'StrongDualPassword!2026' }
      });
      assert.equal(login.status, 200);
      const auth = { Authorization: `Bearer ${login.data.token}` };

      // 1. Both DBs healthy -> /health returns 200 'healthy'
      const h1 = await reqJson(baseUrl, '/health');
      assert.equal(h1.status, 200);
      assert.equal(h1.data.status, 'healthy');

      // 2. Outage of Supabase ONLY during PUT /api/store/categories -> persists to Firebase, queues Supabase outbox
      mocks.supabaseClient.setDown(true);
      const catPayload = [{ id: 'c1', nameFR: 'Parfums', img: 'https://cdn.example.com/p.webp' }];
      const putCatDegraded = await reqJson(baseUrl, '/api/store/categories', {
        method: 'PUT',
        headers: auth,
        body: { value: catPayload }
      });
      assert.equal(putCatDegraded.status, 200);
      assert.equal(putCatDegraded.data.savedToFirebase, true);
      assert.equal(putCatDegraded.data.savedToSupabase, false);
      assert.equal(putCatDegraded.data.syncState, 'accepted_pending_sync');
      assert.equal(mocks.fbRoot.storedData.categories.length, 1);
      // Confirm surviving cloud DB (Firebase) persisted the outbox replication instruction
      assert.ok(Object.keys(mocks.fbRoot.storedData._syncOutbox || {}).length >= 1);

      const hDegraded = await reqJson(baseUrl, '/health');
      assert.equal(hDegraded.status, 200);
      assert.equal(hDegraded.data.status, 'degraded');

      // 3. Outage of BOTH Supabase AND Firebase -> /health returns 503 'unavailable' and writes fail with 503
      mocks.firebaseAdminDb.setDown(true);
      const hBothDown = await reqJson(baseUrl, '/health');
      assert.equal(hBothDown.status, 503);
      assert.equal(hBothDown.data.ok, false);
      assert.equal(hBothDown.data.status, 'unavailable');

      const putBothDown = await reqJson(baseUrl, '/api/store/lookbook', {
        method: 'PUT',
        headers: auth,
        body: { value: [{ id: 'lb_1', titleFR: 'Collection' }] }
      });
      assert.equal(putBothDown.status, 503);
      assert.equal(putBothDown.data.ok, false);

      const prodBothDown = await reqJson(baseUrl, '/api/admin/products', {
        method: 'POST',
        headers: auth,
        body: {
          syncBoth: true,
          product: { id: 'p_both_down', nameFR: 'Échec Total', price: 25000, imgs: [] }
        }
      });
      assert.equal(prodBothDown.status, 503);
      assert.equal(prodBothDown.data.ok, false);
      assert.equal(prodBothDown.data.syncState, 'failed');

      // 4. Restore both DBs & retry outbox via Admin API -> Supabase catches up with categories
      mocks.supabaseClient.setDown(false);
      mocks.firebaseAdminDb.setDown(false);

      // Force nextRetryAt on pending ops so retry endpoint processes immediately without waiting 1s backoff
      for (const op of app.syncService.listOutbox({ status: 'pending' })) {
        op.nextRetryAt = new Date(Date.now() - 1000).toISOString();
      }
      const retryRes = await reqJson(baseUrl, '/api/admin/sync/retry', {
        method: 'POST',
        headers: auth,
        body: { includeDeadLetter: true }
      });
      assert.equal(retryRes.status, 200);
      assert.ok(retryRes.data.processed >= 1);
      assert.equal(mocks.supabaseClient.getStoreRow('categories')?.value?.[0]?.nameFR, 'Parfums');
    });
  });
});

test('D3. Version conflicts return HTTP 409 without blind overwrite & tombstones block resurrection until restored', async () => {
  const mocks = createDualMockStores();
  await withEnv({
    ADMIN_PASSWORD: 'StrongDualPassword!2026',
    ADMIN_TOKEN_SECRET: 'dual-secret-2026'
  }, async () => {
    await withDualServer({
      supabaseClient: mocks.supabaseClient,
      firebaseAdminDb: mocks.firebaseAdminDb
    }, async ({ baseUrl }) => {
      const login = await reqJson(baseUrl, '/api/admin/login', {
        method: 'POST',
        body: { password: 'StrongDualPassword!2026' }
      });
      const auth = { Authorization: `Bearer ${login.data.token}` };

      // 1. Create product -> v1
      const c1 = await reqJson(baseUrl, '/api/admin/products', {
        method: 'POST',
        headers: auth,
        body: {
          syncBoth: true,
          product: { id: 'p_life_1', nameFR: 'Sérum Royal', price: 30000, stock: 10, imgs: [] }
        }
      });
      assert.equal(c1.status, 200);
      assert.equal(c1.data.version, 1);

      // 2. Update with valid expectedVersion=1 -> v2
      const c2 = await reqJson(baseUrl, '/api/admin/products', {
        method: 'POST',
        headers: auth,
        body: {
          syncBoth: true,
          expectedVersion: 1,
          product: { id: 'p_life_1', nameFR: 'Sérum Royal v2', price: 32000, stock: 8, imgs: [] }
        }
      });
      assert.equal(c2.status, 200);
      assert.equal(c2.data.version, 2);

      // 3. Stale write with expectedVersion=1 -> 409 SYNC_CONFLICT, DB stays at v2!
      const stale = await reqJson(baseUrl, '/api/admin/products', {
        method: 'POST',
        headers: auth,
        body: {
          syncBoth: true,
          expectedVersion: 1,
          product: { id: 'p_life_1', nameFR: 'Sérum Écrasé', price: 10000, stock: 1, imgs: [] }
        }
      });
      assert.equal(stale.status, 409);
      assert.equal(stale.data.code, 'SYNC_CONFLICT');
      assert.equal(mocks.supabaseClient.getProduct('p_life_1').price, 32000);

      // Resolve conflict via admin endpoint keeping target
      const conflictsRes = await reqJson(baseUrl, '/api/admin/sync/conflicts?status=open', { headers: auth });
      assert.equal(conflictsRes.status, 200);
      assert.equal(conflictsRes.data.conflicts.length, 1);
      const conflictId = conflictsRes.data.conflicts[0].id;

      const resolved = await reqJson(baseUrl, `/api/admin/sync/conflicts/${conflictId}/resolve`, {
        method: 'POST',
        headers: auth,
        body: { strategy: 'keep_target' }
      });
      assert.equal(resolved.status, 200);
      assert.equal(resolved.data.conflict.status, 'resolved_keep_target');

      // 4. Delete product -> creates tombstone & removes from both Supabase and Firebase
      const del = await reqJson(baseUrl, '/api/admin/products/p_life_1', {
        method: 'DELETE',
        headers: auth
      });
      assert.equal(del.status, 200);
      assert.equal(mocks.supabaseClient.getProduct('p_life_1'), null);

      const tombs = await reqJson(baseUrl, '/api/admin/sync/tombstones?active=true', { headers: auth });
      assert.equal(tombs.status, 200);
      assert.ok(tombs.data.tombstones.some((t) => t.recordId === 'p_life_1'));

      // 5. Stale background sync attempts to re-create deleted product -> 409 TOMBSTONE_CONFLICT
      const resurrectAttempt = await reqJson(baseUrl, '/api/admin/products', {
        method: 'POST',
        headers: auth,
        body: {
          syncBoth: true,
          product: { id: 'p_life_1', nameFR: 'Sérum Ressuscité', price: 32000, imgs: [] }
        }
      });
      assert.equal(resurrectAttempt.status, 409);
      assert.equal(resurrectAttempt.data.code, 'TOMBSTONE_CONFLICT');
      assert.equal(mocks.supabaseClient.getProduct('p_life_1'), null);

      // 6. Explicit admin restore -> product comes back across DBs & tombstone marked restored
      const restored = await reqJson(baseUrl, '/api/admin/sync/restore/products/p_life_1', {
        method: 'POST',
        headers: auth
      });
      assert.equal(restored.status, 200);
      assert.ok(restored.data.tombstone.restoredAt);
      assert.ok(mocks.supabaseClient.getProduct('p_life_1'));
    });
  });
});

test('D4. Security & architecture regression check: zero direct browser DB/storage writes & Admin Sync UI present', async () => {
  const clientFiles = [
    'index.html',
    'emil-patch.js',
    'admin-account-concours.js',
    'christmas-theme.js',
    'mon-compte.html',
    'concours.html',
    'admin-concours.html'
  ];

  for (const rel of clientFiles) {
    const content = await fs.readFile(path.join(ROOT_DIR, rel), 'utf8');
    // Must not perform direct Firebase RTDB writes from the browser
    assert.equal(
      /db\.ref\([^)]*\)\s*\.(set|update|remove|transaction|push)\(/.test(content),
      false,
      `${rel} must not contain direct browser Firebase RTDB writes`
    );
    // Must not perform direct Supabase REST/Storage writes from the browser
    assert.equal(
      /sb\.from\([^)]*\)\s*\.(insert|upsert|update|delete)\(/.test(content),
      false,
      `${rel} must not contain direct browser Supabase DB writes`
    );
    assert.equal(
      /\.storage\.from\([^)]*\)\s*\.(upload|remove)\(/.test(content),
      false,
      `${rel} must not contain direct browser Supabase Storage writes`
    );
    assert.equal(/SERVICE_ROLE/i.test(content), false, `${rel} must not reference SERVICE_ROLE`);
  }

  const indexHtml = await fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8');
  assert.ok(indexHtml.includes('data-section="sync-admin"'));
  assert.ok(indexHtml.includes('id="sync-admin-dashboard"'));
  assert.ok(indexHtml.includes('function loadAdminSyncDashboard'));
  assert.ok(indexHtml.includes('window.retryAdminSyncOutbox'));
  assert.ok(indexHtml.includes('window.resolveAdminSyncConflict'));
  assert.ok(indexHtml.includes('window.restoreAdminSyncTombstone'));
  assert.ok(indexHtml.includes('window.runAdminDryAudit'));

  // Non-public directories (migrations, scripts, tests, backups) must be blocked from HTTP static serving
  const mocks = createDualMockStores();
  await withDualServer({ supabaseClient: mocks.supabaseClient, firebaseAdminDb: mocks.firebaseAdminDb }, async ({ baseUrl }) => {
    for (const blocked of ['/supabase/migrations/20261204_unified_dual_sync_schema.sql', '/scripts/backup-production.mjs', '/tests/dual-sync-outbox.test.mjs', '/.env.example']) {
      const res = await fetch(`${baseUrl}${blocked}`);
      assert.equal(res.status, 404, `${blocked} must be blocked from static web serving`);
    }
  });
});

test('D5. Outbox recovery quarantines legacy/cross-project Firebase pending/processing ops without blind replay and allows reversible release', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-sync-quarantine-'));
  try {
    const mocks = createDualMockStores();
    const replayedToSupa = [];

    // Seed legacy ops in Firebase RTDB storedData/_syncOutbox before migrating to new Supabase host
    mocks.fbRoot.storedData._syncOutbox = {
      op_legacy_pending: {
        operationId: 'op_legacy_pending',
        idempotencyKey: 'legacy:1',
        collectionName: 'products',
        recordId: 'p_old_1',
        operationType: 'upsert',
        payload: { id: 'p_old_1', nameFR: 'Ancien Produit Pending' },
        sourceSystem: 'admin-api',
        targetSystem: 'supabase',
        version: 1,
        status: 'pending',
        attemptCount: 1,
        maxAttempts: 8,
        createdAt: '2026-11-30T10:00:00.000Z',
        updatedAt: '2026-11-30T10:00:00.000Z',
        metadata: { actor: 'admin' }
      },
      op_old_host_processing: {
        operationId: 'op_old_host_processing',
        idempotencyKey: 'legacy:2',
        collectionName: 'products',
        recordId: 'p_old_2',
        operationType: 'upsert',
        payload: { id: 'p_old_2', nameFR: 'Ancien Produit Processing' },
        sourceSystem: 'admin-api',
        targetSystem: 'supabase',
        version: 2,
        status: 'processing',
        attemptCount: 2,
        maxAttempts: 8,
        createdAt: '2026-11-30T11:00:00.000Z',
        updatedAt: '2026-11-30T11:00:00.000Z',
        metadata: { actor: 'admin', supabaseHost: 'qlddwmimgmrqnsfqrftd.supabase.co' }
      }
    };

    const syncStateFile = path.join(tmpDir, 'sync-state.json');
    const svc = createSyncService({
      getSupabaseClient: () => mocks.supabaseClient,
      getFirebaseAdminDb: () => mocks.firebaseAdminDb,
      getActiveSupabaseHost: () => 'tiaejuuheqxvgxydugmn.supabase.co',
      syncStateFile
    });

    svc.registerCollectionHandler('products', {
      async upsertSupabase(recordId, payload) {
        replayedToSupa.push({ recordId, payload });
        await mocks.supabaseClient.from('products').upsert({ id: recordId, title_fr: payload.nameFR });
      }
    });

    const recovery = await svc.recoverPendingOutbox();
    assert.equal(recovery.quarantinedCount, 2);
    assert.equal(recovery.activeSupabaseHost, 'tiaejuuheqxvgxydugmn.supabase.co');

    const summary = svc.getStatusSummary();
    assert.equal(summary.outbox.quarantined, 2);
    assert.equal(summary.outbox.pending, 0);
    assert.equal(summary.outbox.processing, 0);

    // Ensure automatic batch replay NEVER executes quarantined items blindly
    const batchRes = await svc.processOutboxBatch({ includeDeadLetter: true });
    assert.equal(batchRes.processed, 0);
    assert.equal(replayedToSupa.length, 0);

    // Direct forceRetry without explicit release must also refuse
    const blockedForce = await svc.processOutboxBatch({ forceRetryOpId: 'op_legacy_pending' });
    assert.equal(blockedForce.processed, 0);
    assert.equal(blockedForce.blockedQuarantined, true);

    // Non-destructive verification: payloads preserved in Firebase & sync-state
    const quarantinedList = svc.listOutbox({ status: 'quarantined' });
    assert.equal(quarantinedList.length, 2);
    const oldProc = quarantinedList.find((o) => o.operationId === 'op_old_host_processing');
    assert.equal(oldProc.metadata.originalStatus, 'processing');
    assert.equal(oldProc.metadata.sourceSupabaseHost, 'qlddwmimgmrqnsfqrftd.supabase.co');
    assert.equal(oldProc.payload.nameFR, 'Ancien Produit Processing');

    // Reversible release via API endpoint
    await withEnv({
      ADMIN_PASSWORD: 'QuarantinePassword!2026',
      ADMIN_TOKEN_SECRET: 'quarantine-secret-2026',
      SUPABASE_URL: 'https://tiaejuuheqxvgxydugmn.supabase.co'
    }, async () => {
      await withDualServer({
        supabaseClient: mocks.supabaseClient,
        firebaseAdminDb: mocks.firebaseAdminDb,
        syncService: svc
      }, async ({ baseUrl }) => {
        const login = await reqJson(baseUrl, '/api/admin/login', {
          method: 'POST',
          body: { password: 'QuarantinePassword!2026' }
        });
        assert.equal(login.status, 200);
        const auth = { Authorization: `Bearer ${login.data.token}` };

        // Attempting single-op retry while still quarantined returns HTTP 409
        const retryBlocked = await reqJson(baseUrl, '/api/admin/sync/retry/op_legacy_pending', {
          method: 'POST',
          headers: auth
        });
        assert.equal(retryBlocked.status, 409);

        // Explicit release of one quarantined item transitions it back to pending and allows execution
        const rel = await reqJson(baseUrl, '/api/admin/sync/quarantine/release', {
          method: 'POST',
          headers: auth,
          body: { operationId: 'op_legacy_pending' }
        });
        assert.equal(rel.status, 200);
        assert.equal(rel.data.releasedCount, 1);
        assert.equal(rel.data.summary.outbox.quarantined, 1);
        assert.equal(rel.data.summary.outbox.pending, 1);

        const afterRelease = await svc.processOutboxBatch();
        assert.equal(afterRelease.processed, 1);
        assert.equal(afterRelease.results[0].status, 'completed');
        assert.equal(mocks.supabaseClient.getProduct('p_old_1')?.title_fr, 'Ancien Produit Pending');
        assert.equal(mocks.supabaseClient.getProduct('p_old_2'), null);
      });
    });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('D6. Per-entity lock serializes concurrent dual-writes and suppresses stale outbox replays', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-sync-d6-'));
  try {
    const mocks = createDualMockStores();
    const syncStateFile = path.join(tmpDir, 'sync-state.json');
    const svc = createSyncService({
      getSupabaseClient: () => mocks.supabaseClient,
      getFirebaseAdminDb: () => mocks.firebaseAdminDb,
      syncStateFile
    });

    const supaApplied = [];
    svc.registerCollectionHandler('products', {
      async upsertSupabase(recordId, payload, meta) {
        supaApplied.push({ recordId, name: payload.nameFR, version: meta.version });
      }
    });

    // Simulate concurrent expectedVersion=null writes -> per-entity mutex serializes v1 -> v2 -> v3 cleanly
    const concurrentWrites = await Promise.all([
      svc.executeDualWrite({
        collectionName: 'products',
        recordId: 'p_mutex_1',
        operationType: 'upsert',
        payload: { id: 'p_mutex_1', nameFR: 'Write A' },
        applySupabase: async () => {},
        applyFirebase: async () => {}
      }),
      svc.executeDualWrite({
        collectionName: 'products',
        recordId: 'p_mutex_1',
        operationType: 'upsert',
        payload: { id: 'p_mutex_1', nameFR: 'Write B' },
        applySupabase: async () => {},
        applyFirebase: async () => {}
      }),
      svc.executeDualWrite({
        collectionName: 'products',
        recordId: 'p_mutex_1',
        operationType: 'upsert',
        payload: { id: 'p_mutex_1', nameFR: 'Write C' },
        applySupabase: async () => {},
        applyFirebase: async () => {}
      })
    ]);
    const versions = concurrentWrites.map(r => r.version).sort((a, b) => a - b);
    assert.deepEqual(versions, [1, 2, 3]);

    // Queue an outbox operation whose version=1 is strictly older than supabaseVersion=3
    const svcStale = createSyncService({
      getSupabaseClient: () => mocks.supabaseClient,
      getFirebaseAdminDb: () => mocks.firebaseAdminDb,
      syncStateFile
    });
    const staleReplayed = [];
    svcStale.registerCollectionHandler('products', {
      async upsertSupabase(recordId, payload) {
        staleReplayed.push({ recordId, payload });
      }
    });
    const staleOp = {
      operationId: 'op_stale_v1',
      idempotencyKey: 'products:p_mutex_1:v1',
      collectionName: 'products',
      recordId: 'p_mutex_1',
      operationType: 'upsert',
      payload: { id: 'p_mutex_1', nameFR: 'Stale v1' },
      sourceSystem: 'backend',
      targetSystem: 'supabase',
      version: 1,
      status: 'pending',
      attemptCount: 0,
      maxAttempts: 5,
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      updatedAt: new Date(Date.now() - 60_000).toISOString(),
      metadata: {}
    };
    mocks.fbRoot.storedData._syncOutbox = { op_stale_v1: staleOp };
    await svcStale.recoverPendingOutbox();
    // Explicitly seed pending stale op without legacy quarantine so processOutboxOperation evaluates version guard
    const svcDirect = createSyncService({
      getSupabaseClient: () => mocks.supabaseClient,
      getFirebaseAdminDb: () => mocks.firebaseAdminDb,
      allowLegacyOutboxReplay: true,
      syncStateFile
    });
    svcDirect.registerCollectionHandler('products', {
      async upsertSupabase(recordId, payload) {
        staleReplayed.push({ recordId, payload });
      }
    });
    await svcDirect.recoverPendingOutbox();
    const res = await svcDirect.processOutboxBatch({ forceRetryOpId: 'op_stale_v1', allowQuarantined: true });
    assert.equal(res.processed, 1);
    assert.equal(res.results[0].status, 'completed');
    assert.equal(res.results[0].metadata.superseded, true);
    assert.equal(staleReplayed.length, 0, 'Stale v1 outbox item must NOT overwrite target already at v3');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});


