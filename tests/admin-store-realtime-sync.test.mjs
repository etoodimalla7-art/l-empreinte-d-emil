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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const VALID_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+fX8AAAAASUVORK5CYII=';
const VALID_PNG_DATA_URL_2 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAQAAADZc7J/AAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function createE2EStores() {
  const storeRows = new Map();
  const productRows = new Map();
  const reviewRows = new Map();
  const syncTables = {
    sync_outbox: new Map(),
    sync_conflicts: new Map(),
    sync_tombstones: new Map(),
    sync_metadata: new Map()
  };
  const uploadedObjects = [];
  let supaMode = 'ok'; // 'ok' | 'network_down' | 'sql_error'
  let fbDown = false;
  const fbRoot = { storedData: { products: {} } };

  function resolveFb(refPath) {
    const parts = String(refPath || '').split('/').filter(Boolean);
    let cur = fbRoot;
    for (const p of parts) {
      if (!cur || typeof cur !== 'object') return undefined;
      cur = cur[p];
    }
    return cur;
  }

  function setFb(refPath, val) {
    const parts = String(refPath || '').split('/').filter(Boolean);
    if (!parts.length) return;
    let cur = fbRoot;
    for (let i = 0; i < parts.length - 1; i += 1) {
      if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    const last = parts[parts.length - 1];
    if (val === null || val === undefined) delete cur[last];
    else cur[last] = clone(val);
  }

  const supabaseClient = {
    setMode(mode) { supaMode = mode; },
    getProduct(id) { return clone(productRows.get(String(id)) || null); },
    getStoreRow(k) { return clone(storeRows.get(String(k)) || null); },
    getOutboxRows() { return [...syncTables.sync_outbox.values()].map(clone); },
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
          return { code: '23514', message: 'check constraint failed' };
        }
        return null;
      };
      if (table === 'store_data') {
        return {
          select() {
            return {
              limit: () => Promise.resolve().then(() => { checkErr(false); return { data: [...storeRows.values()].slice(0, 1).map(clone), error: null }; }),
              eq: (_c, val) => ({ maybeSingle: async () => { checkErr(false); return { data: clone(storeRows.get(String(val)) || null), error: null }; } }),
              then: (r, j) => Promise.resolve().then(() => { checkErr(false); return { data: [...storeRows.values()].map(clone), error: null }; }).then(r, j)
            };
          },
          upsert(row) {
            const rec = { ...clone(row), updated_at: row.updated_at || new Date().toISOString() };
            return {
              then: (r, j) => Promise.resolve().then(() => {
                const e = checkErr(true);
                if (e) return { data: null, error: e };
                storeRows.set(String(rec.key), rec);
                return { data: clone(rec), error: null };
              }).then(r, j),
              select() {
                return {
                  async single() {
                    const e = checkErr(true);
                    if (e) return { data: null, error: e };
                    storeRows.set(String(rec.key), rec);
                    return { data: clone(rec), error: null };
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
              limit: () => Promise.resolve().then(() => { checkErr(false); return { data: [...productRows.values()].slice(0, 1).map(clone), error: null }; }),
              eq: (_c, val) => ({ maybeSingle: async () => { checkErr(false); return { data: clone(productRows.get(String(val)) || null), error: null }; } }),
              then: (r, j) => Promise.resolve().then(() => { checkErr(false); return { data: [...productRows.values()].map(clone), error: null }; }).then(r, j)
            };
          },
          async upsert(row) {
            const e = checkErr(true);
            if (e) return { data: null, error: e };
            productRows.set(String(row.id), clone(row));
            return { data: clone(row), error: null };
          },
          update(patch) {
            return {
              eq: async (_c, id) => {
                const e = checkErr(true);
                if (e) return { data: null, error: e };
                const cur = productRows.get(String(id));
                if (cur) {
                  const next = { ...cur, ...clone(patch) };
                  productRows.set(String(id), next);
                  return { data: [clone(next)], error: null };
                }
                return { data: [], error: null };
              }
            };
          },
          delete() {
            return {
              eq: async (_c, id) => {
                const e = checkErr(true);
                if (e) return { error: e };
                productRows.delete(String(id));
                return { error: null };
              }
            };
          }
        };
      }
      if (table === 'reviews') {
        return {
          select: () => ({ order: async () => { checkErr(false); return { data: [...reviewRows.values()].map(clone), error: null }; } }),
          async upsert(row) {
            const e = checkErr(true);
            if (e) return { data: null, error: e };
            reviewRows.set(String(row.id), clone(row));
            return { data: clone(row), error: null };
          }
        };
      }
      if (syncTables[table]) {
        const map = syncTables[table];
        const pk = table === 'sync_outbox' ? 'operation_id' : (table === 'sync_conflicts' ? 'conflict_id' : 'entity_key');
        return {
          select() {
            return {
              limit: () => Promise.resolve().then(() => { checkErr(false); return { data: [...map.values()].slice(0, 1).map(clone), error: null }; }),
              eq: (col, val) => ({ maybeSingle: async () => { checkErr(false); return { data: clone([...map.values()].find(r => r[col] === val) || null), error: null }; } }),
              in: (col, vals) => Promise.resolve().then(() => { checkErr(false); return { data: [...map.values()].filter(r => (vals || []).includes(r[col])).map(clone), error: null }; }),
              then: (r, j) => Promise.resolve().then(() => { checkErr(false); return { data: [...map.values()].map(clone), error: null }; }).then(r, j)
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
        select: () => ({ limit: async () => ({ data: [], error: null }), order: async () => ({ data: [], error: null }), eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
        upsert: async () => ({ data: null, error: null })
      };
    }
  };

  const firebaseAdminDb = {
    setDown(v) { fbDown = Boolean(v); },
    getRoot() { return clone(fbRoot); },
    setRaw(p, v) { setFb(p, v); },
    ref(refPath) {
      return {
        async once() {
          if (fbDown) throw new Error('Firebase unavailable');
          return { val: () => clone(resolveFb(refPath) ?? null) };
        },
        async set(val) {
          if (fbDown) throw new Error('Firebase unavailable');
          setFb(refPath, val);
        },
        async update(patch) {
          if (fbDown) throw new Error('Firebase unavailable');
          const cur = resolveFb(refPath);
          const next = (cur && typeof cur === 'object') ? { ...clone(cur), ...clone(patch) } : clone(patch);
          setFb(refPath, next);
        },
        async remove() {
          if (fbDown) throw new Error('Firebase unavailable');
          setFb(refPath, null);
        },
        async transaction(updater) {
          if (fbDown) throw new Error('Firebase unavailable');
          const cur = clone(resolveFb(refPath) ?? null);
          const next = updater(cur);
          if (next === undefined) return { committed: false, snapshot: { val: () => cur } };
          setFb(refPath, next);
          return { committed: true, snapshot: { val: () => clone(next) } };
        }
      };
    }
  };

  return { supabaseClient, firebaseAdminDb, uploadedObjects };
}

async function bootServer({ supabaseClient, firebaseAdminDb, sharedDir }) {
  const tmpDir = sharedDir || await fs.mkdtemp(path.join(os.tmpdir(), 'emil-e2e-sync-'));
  const syncStateFile = path.join(tmpDir, 'sync-state.json');
  const promoStateFile = path.join(tmpDir, 'promo-state.json');
  const storeFallbackFile = path.join(tmpDir, 'store-fallback.json');

  const prevEnv = {
    ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
    ADMIN_TOKEN_SECRET: process.env.ADMIN_TOKEN_SECRET,
    PUBLIC_SITE_URL: process.env.PUBLIC_SITE_URL,
    SUPABASE_URL: process.env.SUPABASE_URL
  };
  process.env.ADMIN_PASSWORD = 'E2eSyncPassword#2026';
  process.env.ADMIN_TOKEN_SECRET = 'e2e-hmac-secret-2026';
  process.env.PUBLIC_SITE_URL = 'https://lempreinte-demil.onrender.com';
  process.env.SUPABASE_URL = 'https://tiaejuuheqxvgxydugmn.supabase.co';

  const syncService = createSyncService({
    syncStateFile,
    getSupabaseClient: () => supabaseClient,
    getFirebaseAdminDb: () => firebaseAdminDb,
    forceSupabaseConfigured: true,
    forceFirebaseConfigured: true
  });

  const app = createServer({
    supabaseClient,
    firebaseAdminDb,
    syncService,
    promoStateFile,
    storeFallbackFile
  });
  const srv = http.createServer(app);
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    tmpDir,
    syncService,
    async loginAdmin() {
      const r = await fetch(`${baseUrl}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'E2eSyncPassword#2026' })
      });
      const j = await r.json();
      assert.equal(r.status, 200);
      return j.token;
    },
    async close(keepDir = false) {
      await new Promise(resolve => srv.close(resolve));
      if (!keepDir) await fs.rm(tmpDir, { recursive: true, force: true });
      Object.entries(prevEnv).forEach(([k, v]) => {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      });
    }
  };
}

function collectSseEvents(url) {
  const controller = new AbortController();
  const events = [];
  const waiters = [];
  const ready = (async () => {
    const res = await fetch(url, { headers: { Accept: 'text/event-stream' }, signal: controller.signal });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split('\n\n');
          buf = frames.pop() || '';
          for (const frame of frames) {
            const dataLines = frame
              .split('\n')
              .filter(l => l.startsWith('data:'))
              .map(l => l.slice(5).trim());
            if (!dataLines.length) continue;
            try {
              const parsed = JSON.parse(dataLines.join('\n'));
              events.push(parsed);
              waiters.splice(0).forEach(fn => fn());
            } catch (_) {}
          }
        }
      } catch (_) {}
    })();
  })();

  return {
    events,
    ready,
    async waitFor(predicate, timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = events.find(predicate);
        if (hit) return hit;
        await new Promise(res => {
          const timer = setTimeout(res, 60);
          waiters.push(() => { clearTimeout(timer); res(); });
        });
      }
      throw new Error('SSE timeout waiting for event; received: ' + JSON.stringify(events));
    },
    close() {
      controller.abort();
    }
  };
}

test('E2E Index.html Syntax: tous les blocs <script> se compilent proprement sans erreur syntaxique', async () => {
  const html = await fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length >= 3, 'index.html doit contenir les scripts attendus');
  scripts.forEach((m, idx) => {
    const code = m[1].trim();
    if (!code) return;
    assert.doesNotThrow(() => new vm.Script(code), `Script block #${idx} valide en JS`);
  });

  // Vérifie la présence explicite des 6 états français de synchronisation dans setSyncStatus
  for (const label of [
    'Enregistrement en cours',
    'Enregistrement réussi',
    "Échec d'enregistrement",
    'Synchronisation en cours',
    'Synchronisation réussie',
    'Synchronisation en attente après une interruption réseau'
  ]) {
    assert.equal(html.includes(label), true, `Le statut "${label}" doit être présent dans index.html`);
  }
});

test('E2E Scénarios 1 à 12: Cycle complet Admin → Firebase RTDB / Supabase → Storefront /api/catalog + SSE + 409 + Offline Recovery', async () => {
  const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-e2e-shared-'));
  const { supabaseClient, firebaseAdminDb, uploadedObjects } = createE2EStores();

  let srv = await bootServer({ supabaseClient, firebaseAdminDb, sharedDir });
  const sse = collectSseEvents(`${srv.baseUrl}/api/realtime/events`);

  try {
    const token = await srv.loginAdmin();
    await sse.ready;

    // 1. Créer un produit avec upload multi-images & variantes (tailles, pointures, couleurs, volumes, gravure)
    const uploadImg1 = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ folder: 'products', productId: 'p-e2e-1', name: 'img-1', dataUrl: VALID_PNG_DATA_URL })
    }).then(r => r.json());
    const uploadImg2 = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ folder: 'products', productId: 'p-e2e-1', name: 'img-2', dataUrl: VALID_PNG_DATA_URL_2 })
    }).then(r => r.json());
    assert.equal(uploadImg1.ok, true);
    assert.equal(uploadImg2.ok, true);
    assert.equal(uploadedObjects.length, 2);

    const productCreatePayload = {
      id: 'p-e2e-1',
      nameFR: 'Oud Impérial Édition Or',
      nameEN: 'Imperial Oud Gold Edition',
      catId: 'c1',
      type: 'single',
      price: 45000,
      stock: 12,
      descFR: 'Description initiale luxe Douala.',
      descEN: 'Initial luxury description.',
      sizes: ['M', 'L'],
      pointures: ['40', '42'],
      colors: ['Or', 'Noir'],
      volumes: [{ name: '50ml', price: 45000 }, { name: '100ml', price: 75000 }],
      engraving: { enabled: true, price: 3000, maxChars: 15, labelFR: 'Initiales', labelEN: 'Initials' },
      imgs: [uploadImg1.url, uploadImg2.url]
    };

    const createRes = await fetch(`${srv.baseUrl}/api/admin/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        syncBoth: true,
        idempotencyKey: 'e2e-create-p1',
        product: productCreatePayload
      })
    });
    const createJson = await createRes.json();
    assert.equal(createRes.status, 200);
    assert.equal(createJson.ok, true);
    assert.equal(createJson.savedToFirebase, true);
    assert.equal(createJson.savedToSupabase, true);
    assert.equal(createJson.version, 1);

    // Retry avec le même idempotencyKey -> aucun doublon et version reste à 1
    const dupRetry = await fetch(`${srv.baseUrl}/api/admin/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        syncBoth: true,
        idempotencyKey: 'e2e-create-p1',
        product: productCreatePayload
      })
    }).then(r => r.json());
    assert.equal(dupRetry.ok, true);
    assert.equal(dupRetry.deduplicated, true);
    assert.equal(dupRetry.version, 1);

    // 2. Vérifier le SSE products_update + apparition immédiate dans /api/catalog (avec variantes & 2 images)
    await sse.waitFor(e => e.type === 'products_update' && e.action === 'upsert');
    const catalog1 = await fetch(`${srv.baseUrl}/api/catalog`).then(r => r.json());
    assert.equal(catalog1.ok, true);
    assert.equal(catalog1.products.length, 1);
    assert.equal(catalog1.products[0].price, 45000);
    assert.deepEqual(catalog1.products[0].imgs, [uploadImg1.url, uploadImg2.url]);
    assert.deepEqual(catalog1.products[0].sizes, ['M', 'L']);
    assert.deepEqual(catalog1.products[0].pointures, ['40', '42']);
    assert.deepEqual(catalog1.products[0].colors, ['Or', 'Noir']);

    // 3 & 4 & 6. Modifier prix, description, variantes et REMPLACER les images (supprimer l'ancienne image #2)
    sse.events.length = 0;
    const editRes = await fetch(`${srv.baseUrl}/api/admin/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        syncBoth: true,
        expectedVersion: 1,
        removedImageUrls: [uploadImg2.url],
        product: {
          ...createJson.product,
          price: 52000,
          descFR: 'Nouvelle description mise à jour.',
          imgs: [uploadImg1.url]
        }
      })
    });
    const editJson = await editRes.json();
    assert.equal(editRes.status, 200);
    assert.equal(editJson.version, 2);
    await sse.waitFor(e => e.type === 'products_update' && e.action === 'upsert');

    // Vérifier qu'une ancienne copie Supabase ne peut PAS ressusciter l'image supprimée
    const fbListAfterEdit = Object.values(firebaseAdminDb.getRoot().storedData.products || {});
    assert.deepEqual(fbListAfterEdit[0].imgs, [uploadImg1.url]);
    const cat2 = await fetch(`${srv.baseUrl}/api/catalog`).then(r => r.json());
    assert.equal(cat2.products[0].price, 52000);
    assert.equal(cat2.products[0].descFR, 'Nouvelle description mise à jour.');
    assert.deepEqual(cat2.products[0].imgs, [uploadImg1.url]);

    // 5. Modifier le stock (PATCH /api/admin/products/:id/stock) -> vérifier version=3, /api/catalog & recordId correct dans sync
    sse.events.length = 0;
    const stockRes = await fetch(`${srv.baseUrl}/api/admin/products/p-e2e-1/stock`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ stock: 0, expectedVersion: 2 })
    });
    const stockJson = await stockRes.json();
    assert.equal(stockRes.status, 200);
    assert.equal(stockJson.version, 3);
    assert.equal(stockJson.product.stock, 0);
    assert.equal(supabaseClient.getProduct('p-e2e-1').stock, 0);
    await sse.waitFor(e => e.type === 'products_update' && e.action === 'stock');

    const cat3 = await fetch(`${srv.baseUrl}/api/catalog`).then(r => r.json());
    assert.equal(cat3.products[0].stock, 0);

    // 7 & 11. Concurrence : deux sessions Admin éditent v3 -> session A passe à v4, session B avec expectedVersion: 3 reçoit 409!
    const stockA = await fetch(`${srv.baseUrl}/api/admin/products/p-e2e-1/stock`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ stock: 7, expectedVersion: 3 })
    });
    assert.equal(stockA.status, 200);

    const stockStaleB = await fetch(`${srv.baseUrl}/api/admin/products/p-e2e-1/stock`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ stock: 99, expectedVersion: 3 })
    });
    const stockStaleBJson = await stockStaleB.json();
    assert.equal(stockStaleB.status, 409);
    assert.equal(stockStaleBJson.conflict, true);
    assert.equal(stockStaleBJson.currentVersion, 4);
    assert.equal((await fetch(`${srv.baseUrl}/api/catalog`).then(r => r.json())).products[0].stock, 7);

    // Concurrence catégories / promos / paramètres : v1 -> v2 -> stale v1 = 409 + SSE store_update
    sse.events.length = 0;
    const catPut1 = await fetch(`${srv.baseUrl}/api/store/categories`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ value: [{ id: 'c1', nameFR: 'Parfums Luxe', icon: '💎' }] })
    }).then(r => r.json());
    assert.equal(catPut1.version, 1);
    await sse.waitFor(e => e.type === 'store_update' && e.key === 'categories');

    const staleCatPut = await fetch(`${srv.baseUrl}/api/store/categories`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ expectedVersion: 0, value: [{ id: 'c-stale', nameFR: 'Écrasé' }] })
    });
    assert.equal(staleCatPut.status, 409);

    // 10. Interruption réseau Supabase -> Enregistrement Firebase réussi + outbox pending -> reprise auto -> Supabase synchronisé + SSE
    supabaseClient.setMode('network_down');
    const netDownRes = await fetch(`${srv.baseUrl}/api/admin/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        syncBoth: true,
        expectedVersion: 4,
        product: {
          ...editJson.product,
          version: 4,
          price: 61000,
          stock: 15
        }
      })
    });
    const netDownJson = await netDownRes.json();
    assert.equal(netDownRes.status, 200);
    assert.equal(netDownJson.savedToFirebase, true);
    assert.equal(netDownJson.savedToSupabase, false);
    assert.equal(netDownJson.syncState, 'accepted_pending_sync');
    assert.equal(netDownJson.outboxQueued.length, 1);

    // Vérifie statut frontend emilApplySyncResponseStatus -> "Synchronisation en attente après une interruption réseau"
    const html = await fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8');
    const syncUiSliceMatch = html.match(/function setSyncStatus\(state\)[\s\S]*?window\.emilApplySyncResponseStatus = function\(payload\)[\s\S]*?return 'ok';\n\};/);
    assert.ok(syncUiSliceMatch, 'Bloc setSyncStatus + emilApplySyncResponseStatus présent');
    const statusTxt = { textContent: '' };
    const statusDot = { style: {} };
    const uiCtx = {
      window: null,
      navigator: { onLine: true },
      adminLoggedIn: true,
      emilApiUrl: (p) => p,
      setTimeout: () => 1,
      clearTimeout() {},
      document: {
        getElementById: (id) => (id === 'sync-status-txt-top' ? statusTxt : id === 'sync-status-dot-top' ? statusDot : null)
      }
    };
    uiCtx.window = uiCtx;
    vm.runInNewContext(syncUiSliceMatch[0], uiCtx);
    uiCtx.setSyncStatus('saving');
    assert.equal(statusTxt.textContent, 'Enregistrement en cours');
    uiCtx.setSyncStatus('saved');
    assert.equal(statusTxt.textContent, 'Enregistrement réussi');
    uiCtx.emilApplySyncResponseStatus(netDownJson);
    assert.equal(statusTxt.textContent, 'Synchronisation en attente après une interruption réseau');

    // Rétablissement réseau Supabase + relance outbox -> Supabase rattrape price=61000, stock=15 et statut passe à "Synchronisation réussie"
    supabaseClient.setMode('ok');
    sse.events.length = 0;
    const retryRes = await fetch(`${srv.baseUrl}/api/admin/sync/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ includeDeadLetter: false })
    });
    const retryJson = await retryRes.json();
    assert.equal(retryRes.status, 200);
    assert.equal(retryJson.summary.outbox.pending, 0);
    assert.equal(supabaseClient.getProduct('p-e2e-1').price, 61000);
    assert.equal(supabaseClient.getProduct('p-e2e-1').stock, 15);
    await sse.waitFor(e => e.type === 'products_update' && e.action === 'upsert');
    uiCtx.emilApplySyncResponseStatus({ syncState: 'synced', outboxQueued: [] });
    assert.equal(statusTxt.textContent, 'Synchronisation réussie');

    // 8 & 9. Suppression du produit + tombstone + redémarrage serveur simulé : produit supprimé ne ressuscite JAMAIS
    sse.events.length = 0;
    const delRes = await fetch(`${srv.baseUrl}/api/admin/products/p-e2e-1`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(delRes.status, 200);
    await sse.waitFor(e => e.type === 'products_update' && e.action === 'delete');

    // Injecte volontairement un produit fantôme périmé dans Supabase (simulation réplique stale)
    await supabaseClient.from('products').upsert({
      id: 'p-e2e-1',
      title: 'Fantôme Stale',
      nameFR: 'Fantôme Stale',
      price: 1000,
      stock: 5,
      active: true
    });

    // Redémarre un nouveau serveur sur le même répertoire d'état
    sse.close();
    await srv.close(true);
    srv = await bootServer({ supabaseClient, firebaseAdminDb, sharedDir });

    const catAfterRestart = await fetch(`${srv.baseUrl}/api/catalog`).then(r => r.json());
    assert.equal(catAfterRestart.ok, true);
    assert.equal(catAfterRestart.products.some(p => p.id === 'p-e2e-1'), false, 'Le produit supprimé reste supprimé après redémarrage malgré copie Supabase périmée');
    assert.equal(catAfterRestart.deletedProductIds.includes('p-e2e-1'), true);

    const storeAfterRestart = await fetch(`${srv.baseUrl}/api/store/categories`).then(r => r.json());
    assert.equal(storeAfterRestart.ok, true);
    assert.equal(storeAfterRestart.value[0].nameFR, 'Parfums Luxe');

    // 12. Vérifier emilSyncOpenProductModal() rafraîchit et ferme une modale ouverte si produit supprimé
    const modalClassSet = new Set(['open']);
    const pmTitle = { textContent: '' };
    const pmBody = { innerHTML: '' };
    const modalToasts = [];
    const modalSliceMatch = html.match(/window\.emilSyncOpenProductModal = function\(\)[\s\S]*?return true;\n\};/);
    assert.ok(modalSliceMatch, 'emilSyncOpenProductModal présent dans index.html');
    const modalCtx = {
      window: null,
      lang: 'fr',
      pmQty: 1,
      selectedSize: null,
      selectedPointure: null,
      selectedColor: null,
      selectedVolume: null,
      products: [],
      getProd: (id) => modalCtx.products.find(p => String(p.id) === String(id)) || null,
      openProduct: (id) => {
        const p = modalCtx.getProd(id);
        pmTitle.textContent = p.nameFR;
        pmBody.innerHTML = String(p.price);
      },
      getProductVariantConfig: () => ({ sizes: [], pointures: [], colors: [], volumes: [] }),
      closeModal: () => modalClassSet.delete('open'),
      showToast: (msg) => modalToasts.push(msg),
      document: {
        getElementById: (id) => (
          id === 'product-modal'
            ? {
                classList: {
                  contains: (c) => modalClassSet.has(c),
                  add: (c) => modalClassSet.add(c),
                  remove: (c) => modalClassSet.delete(c)
                }
              }
            :
          id === 'pm-qty' ? { textContent: '' } :
          id === 'pm-title' ? pmTitle :
          id === 'pm-body' ? pmBody : null
        )
      }
    };
    modalCtx.window = modalCtx;
    vm.runInNewContext(modalSliceMatch[0], modalCtx);
    modalCtx.__emilModalProductId = 'p-live';
    modalCtx.products = [{ id: 'p-live', nameFR: 'Parfum Live', price: 32000, stock: 4, active: true }];
    assert.equal(modalCtx.emilSyncOpenProductModal(), true);
    assert.equal(pmBody.innerHTML, '32000');

    // Suppression -> modale ouverte se ferme proprement avec toast
    modalCtx.products = [];
    assert.equal(modalCtx.emilSyncOpenProductModal(), false);
    assert.equal(modalClassSet.has('open'), false);
    assert.ok(modalToasts.length >= 1);
  } finally {
    sse.close();
    await srv.close();
  }
});
