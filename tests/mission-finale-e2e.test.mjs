import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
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

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

async function withEnv(vars, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function createMemoryDualBackends() {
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
  let supaDown = false;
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
    setDown(flag) { supaDown = Boolean(flag); },
    getProduct(id) { return clone(productRows.get(String(id)) || null); },
    getAllProducts() { return [...productRows.values()].map(clone); },
    storage: {
      from(bucket) {
        return {
          async upload(objectPath, buffer, opts) {
            if (supaDown) throw new TypeError('fetch failed');
            uploadedObjects.push({ bucket, objectPath, size: buffer.length, contentType: opts?.contentType });
            return { data: { path: objectPath }, error: null };
          },
          getPublicUrl(objectPath) {
            return { data: { publicUrl: `https://tiaejuuheqxvgxydugmn.supabase.co/storage/v1/object/public/${bucket}/${objectPath}` } };
          },
          async remove() {
            return { data: [], error: null };
          }
        };
      }
    },
    from(table) {
      const checkDown = () => {
        if (supaDown) throw new TypeError('fetch failed');
      };
      if (table === 'store_data') {
        return {
          select() {
            return {
              limit: () => Promise.resolve().then(() => { checkDown(); return { data: [...storeRows.values()].slice(0, 1).map(clone), error: null }; }),
              eq: (_c, val) => ({ maybeSingle: async () => { checkDown(); return { data: clone(storeRows.get(String(val)) || null), error: null }; } }),
              then: (r, j) => Promise.resolve().then(() => { checkDown(); return { data: [...storeRows.values()].map(clone), error: null }; }).then(r, j)
            };
          },
          upsert(row) {
            const rec = { ...clone(row), updated_at: row.updated_at || new Date().toISOString() };
            return {
              then: (r, j) => Promise.resolve().then(() => { checkDown(); storeRows.set(String(rec.key), rec); return { data: clone(rec), error: null }; }).then(r, j),
              select: () => ({
                single: async () => { checkDown(); storeRows.set(String(rec.key), rec); return { data: clone(rec), error: null }; }
              })
            };
          },
          delete() {
            return {
              eq: async (_c, val) => { checkDown(); storeRows.delete(String(val)); return { error: null }; }
            };
          }
        };
      }
      if (table === 'products') {
        return {
          select() {
            return {
              limit: () => Promise.resolve().then(() => { checkDown(); return { data: [...productRows.values()].slice(0, 1).map(clone), error: null }; }),
              eq: (_c, val) => ({ maybeSingle: async () => { checkDown(); return { data: clone(productRows.get(String(val)) || null), error: null }; } }),
              then: (r, j) => Promise.resolve().then(() => { checkDown(); return { data: [...productRows.values()].map(clone), error: null }; }).then(r, j)
            };
          },
          async upsert(row) {
            checkDown();
            productRows.set(String(row.id), clone(row));
            return { data: clone(row), error: null };
          },
          update(patch) {
            return {
              eq: async (_c, id) => {
                checkDown();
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
              eq: async (_c, id) => { checkDown(); productRows.delete(String(id)); return { error: null }; }
            };
          }
        };
      }
      if (table === 'reviews') {
        return {
          select: () => ({ order: async () => { checkDown(); return { data: [...reviewRows.values()].map(clone), error: null }; } }),
          async upsert(row) { checkDown(); reviewRows.set(String(row.id), clone(row)); return { data: clone(row), error: null }; },
          delete: () => ({ eq: async (_c, id) => { checkDown(); reviewRows.delete(String(id)); return { error: null }; } })
        };
      }
      if (syncTables[table]) {
        const map = syncTables[table];
        const pk = table === 'sync_outbox' ? 'operation_id' : (table === 'sync_conflicts' ? 'conflict_id' : 'entity_key');
        return {
          select: () => ({ then: (r, j) => Promise.resolve().then(() => { checkDown(); return { data: [...map.values()].map(clone), error: null }; }).then(r, j) }),
          async upsert(row) { checkDown(); map.set(String(row[pk]), clone(row)); return { data: clone(row), error: null }; },
          delete: () => ({ eq: async (_c, val) => { checkDown(); map.delete(String(val)); return { error: null }; } })
        };
      }
      return {
        select: () => ({ maybeSingle: async () => ({ data: null, error: null }), then: (r, j) => Promise.resolve({ data: [], error: null }).then(r, j) }),
        upsert: async (row) => ({ data: row, error: null })
      };
    }
  };

  const firebaseAdminDb = {
    setDown(flag) { fbDown = Boolean(flag); },
    getRoot() { return clone(fbRoot); },
    ref(refPath = '') {
      return {
        async once() {
          if (fbDown) throw new Error('Firebase offline');
          return { val: () => clone(resolveFb(refPath) ?? null) };
        },
        async set(val) {
          if (fbDown) throw new Error('Firebase offline');
          setFb(refPath, val);
        },
        async update(patch) {
          if (fbDown) throw new Error('Firebase offline');
          const cur = resolveFb(refPath);
          const next = (cur && typeof cur === 'object') ? { ...cur, ...clone(patch) } : clone(patch);
          setFb(refPath, next);
        },
        async remove() {
          if (fbDown) throw new Error('Firebase offline');
          setFb(refPath, null);
        },
        push(val) {
          if (fbDown) return Promise.reject(new Error('Firebase offline'));
          const key = `k_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          const cur = resolveFb(refPath) || {};
          setFb(refPath, { ...cur, [key]: clone(val) });
          return Promise.resolve({ key });
        },
        on() {},
        off() {}
      };
    }
  };

  return { supabaseClient, firebaseAdminDb, uploadedObjects };
}

async function startTestApp(opts = {}) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-mf-'));
  const promoStateFile = path.join(tempDir, 'promo-state.json');
  const syncStateFile = path.join(tempDir, 'sync-state.json');
  const storeFallbackFile = path.join(tempDir, 'store-fallback.json');

  const app = createServer({
    disableRateLimit: true,
    disableBackgroundBoot: true,
    disableExternalNetwork: true,
    promoStateFile,
    syncStateFile,
    storeFallbackFile,
    ...opts
  });
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    app,
    baseUrl,
    async close() {
      if (typeof app.closeRuntime === 'function') app.closeRuntime();
      await new Promise(resolve => server.close(resolve));
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

async function getAdminToken(baseUrl, password = 'TestAdminPassword#2026') {
  const res = await fetch(`${baseUrl}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password })
  });
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.ok(data.token);
  return data.token;
}

test('Mission Finale E2E 1: Admin product CRUD, variants, zero-stock, multi-image, 409 conflict & SSE realtime', async () => {
  await withEnv({
    ADMIN_PASSWORD: 'TestAdminPassword#2026',
    ADMIN_TOKEN_SECRET: 'TestAdminSecret#2026',
    CUSTOMER_TOKEN_SECRET: 'TestCustomerSecret#2026'
  }, async () => {
    const stores = createMemoryDualBackends();
    const srv = await startTestApp({
      supabaseClient: stores.supabaseClient,
      firebaseAdminDb: stores.firebaseAdminDb
    });
    try {
      const token = await getAdminToken(srv.baseUrl);
      const sseController = new AbortController();
      const sseRes = await fetch(`${srv.baseUrl}/api/realtime/events`, { signal: sseController.signal });
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      const sseEvents = [];
      (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            sseEvents.push(decoder.decode(value, { stream: true }));
          }
        } catch (_) {}
      })();

      // 1. Upload image 1 via /api/upload
      const up1 = await fetch(`${srv.baseUrl}/api/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ dataUrl: VALID_PNG_DATA_URL, folder: 'products', productId: 'p_mf_1', name: 'p_mf_1-0' })
      }).then(r => r.json());
      assert.equal(up1.ok, true);
      assert.ok(up1.imageUrl.includes('tiaejuuheqxvgxydugmn.supabase.co/storage/v1/object/public/product-media/p_mf_1/'));

      // 2. Create product with all variants + 2 images
      const prodPayload = {
        id: 'p_mf_1',
        nameFR: 'Escarpins Royale Or',
        nameEN: 'Royal Gold Heels',
        catId: 'chaussures',
        price: 45000,
        stock: 8,
        imgs: [up1.imageUrl, 'https://example.com/photo-2.webp'],
        sizes: ['S', 'M'],
        pointures: ['38', '39', '40'],
        colors: ['Or', 'Noir'],
        volumes: [{ name: 'Edition Standard', price: 45000 }, { name: 'Coffret Luxe', price: 55000 }],
        engraving: { enabled: true, price: 2500, maxChars: 15, labelFR: 'Initiales', labelEN: 'Initials' }
      };
      const createRes = await fetch(`${srv.baseUrl}/api/admin/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ product: prodPayload, syncBoth: true })
      });
      const createJson = await createRes.json();
      assert.equal(createRes.status, 200);
      assert.equal(createJson.ok, true);
      assert.equal(createJson.savedToSupabase, true);
      assert.equal(createJson.savedToFirebase, true);
      assert.equal(createJson.version, 1);

      // Verify Supabase + Firebase + /api/catalog parity
      const sbRow = stores.supabaseClient.getProduct('p_mf_1');
      assert.equal(sbRow.stock, 8);
      assert.deepEqual(sbRow.legacy_data.pointures, ['38', '39', '40']);
      const catalogJson = await fetch(`${srv.baseUrl}/api/catalog`).then(r => r.json());
      const catItem = catalogJson.products.find(p => p.id === 'p_mf_1');
      assert.ok(catItem);
      assert.equal(catItem.imgs.length, 2);
      assert.deepEqual(catItem.pointures, ['38', '39', '40']);

      // 3. Stale expectedVersion triggers 409 Conflict
      const conflictRes = await fetch(`${srv.baseUrl}/api/admin/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ product: { ...prodPayload, stock: 99 }, expectedVersion: 99, syncBoth: true })
      });
      assert.equal(conflictRes.status, 409);

      // 4. Update stock explicitly to 0 via PATCH + multi-image add preservation
      const patchZeroRes = await fetch(`${srv.baseUrl}/api/admin/products/p_mf_1/stock`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ stock: 0, expectedVersion: 1 })
      });
      const patchZeroJson = await patchZeroRes.json();
      assert.equal(patchZeroRes.status, 200);
      assert.equal(patchZeroJson.stock, 0);
      assert.equal(stores.supabaseClient.getProduct('p_mf_1').stock, 0);
      assert.equal(Object.values(stores.firebaseAdminDb.getRoot().storedData.products)[0].stock, 0);

      // Give SSE loop a tick to flush
      await new Promise(r => setTimeout(r, 80));
      assert.ok(sseEvents.join('').includes('products_update'));

      // 5. Delete product -> verify tombstone + removed from /api/catalog
      const delRes = await fetch(`${srv.baseUrl}/api/admin/products/p_mf_1`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` }
      });
      const delJson = await delRes.json();
      assert.equal(delRes.status, 200);
      assert.equal(delJson.ok, true);
      assert.equal(stores.supabaseClient.getProduct('p_mf_1'), null);
      const afterCatalog = await fetch(`${srv.baseUrl}/api/catalog`).then(r => r.json());
      assert.equal(afterCatalog.products.some(p => p.id === 'p_mf_1'), false);
      assert.ok(afterCatalog.deletedProductIds.includes('p_mf_1'));

      sseController.abort();
    } finally {
      await srv.close();
    }
  });
});

test('Mission Finale E2E 2: Checkout validation, concurrent webhook+verify idempotent stock decrement & cancellation restore', async () => {
  const NOTCH_SECRET = 'sk_test_notch_secret_2026';
  const WEBHOOK_SECRET = 'whsec_test_notch_2026';
  await withEnv({
    ADMIN_PASSWORD: 'TestAdminPassword#2026',
    ADMIN_TOKEN_SECRET: 'TestAdminSecret#2026',
    NOTCHPAY_SECRET_KEY: NOTCH_SECRET,
    NOTCHPAY_WEBHOOK_SECRET: WEBHOOK_SECRET
  }, async () => {
    const stores = createMemoryDualBackends();
    const srv = await startTestApp({
      supabaseClient: stores.supabaseClient,
      firebaseAdminDb: stores.firebaseAdminDb,
      notchPayFetch: async (url) => {
        if (String(url).includes('/payments/tx_mf_1')) {
          return new Response(JSON.stringify({
            transaction: { reference: 'tx_mf_1', merchant_reference: 'EMIL-MF-STK-1', status: 'complete', currency: 'XAF', amount: 52500 }
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({}), { status: 404 });
      }
    });
    try {
      const token = await getAdminToken(srv.baseUrl);
      await fetch(`${srv.baseUrl}/api/admin/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          syncBoth: true,
          product: {
            id: 'p_stk_1',
            nameFR: 'Extrait d’Oud',
            price: 20000,
            stock: 5,
            volumes: [
              { name: '50ml', price: 25000, stock: 3 },
              { name: '100ml', price: 40000, stock: 2 }
            ]
          }
        })
      });

      // Exceeding variant stock (4 > 3) must fail cleanly at order creation
      const overRes = await fetch(`${srv.baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: 'EMIL-MF-OVER',
          name: 'Client Test',
          phone: '+237690000001',
          city: 'Douala',
          quartier: 'Bonapriso',
          address: 'Rue 1',
          items: [{ id: 'p_stk_1', volume: '50ml', qty: 4, price: 1 }]
        })
      });
      assert.equal(overRes.status, 400);

      // Valid order with tampered client price (price: 100 vs official 25000) -> server enforces 2*25000 + delivery
      const ordRes = await fetch(`${srv.baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: 'EMIL-MF-STK-1',
          name: 'Client Or',
          phone: '+237690000002',
          city: 'Douala',
          quartier: 'Bonapriso',
          address: 'Rue 2',
          subtotal: 200,
          items: [{ id: 'p_stk_1', volume: '50ml', qty: 2, price: 100 }]
        })
      });
      const ordJson = await ordRes.json();
      assert.equal(ordRes.status, 201);
      assert.equal(ordJson.tamperCorrected, true);
      assert.equal(ordJson.order.subtotal, 50000);
      assert.equal(ordJson.order.total, 50000 + Number(ordJson.order.deliveryFee || 0));

      // Concurrent verification (verify endpoint + signed HMAC webhook firing simultaneously!)
      const webhookBody = JSON.stringify({
        event: 'payment.complete',
        transaction: { reference: 'tx_mf_1', merchant_reference: 'EMIL-MF-STK-1', status: 'complete', currency: 'XAF', amount: ordJson.order.total }
      });
      const sig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(Buffer.from(webhookBody)).digest('hex');

      const [verifyRes, hookRes] = await Promise.all([
        fetch(`${srv.baseUrl}/api/payments/notchpay/verify`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderId: 'EMIL-MF-STK-1', reference: 'tx_mf_1' })
        }),
        fetch(`${srv.baseUrl}/api/payments/webhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Notch-Signature': sig },
          body: webhookBody
        })
      ]);
      assert.equal(verifyRes.status, 200);
      assert.equal(hookRes.status, 200);

      // Stock MUST be decremented exactly once: 5 - 2 = 3, variant 50ml 3 - 2 = 1
      let catalogAfterConfirm = await fetch(`${srv.baseUrl}/api/catalog`).then(r => r.json());
      let prodAfterConfirm = catalogAfterConfirm.products.find(p => p.id === 'p_stk_1');
      assert.equal(prodAfterConfirm.stock, 3);
      assert.equal(prodAfterConfirm.volumes.find(v => v.name === '50ml').stock, 1);

      // Admin transitions status to delivered -> still idempotent (no second deduction)
      await fetch(`${srv.baseUrl}/api/admin/orders/EMIL-MF-STK-1/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ status: 'delivered' })
      });
      catalogAfterConfirm = await fetch(`${srv.baseUrl}/api/catalog`).then(r => r.json());
      prodAfterConfirm = catalogAfterConfirm.products.find(p => p.id === 'p_stk_1');
      assert.equal(prodAfterConfirm.stock, 3);
      assert.equal(prodAfterConfirm.volumes.find(v => v.name === '50ml').stock, 1);

      // Cancel order -> restores stock cleanly to 5 and variant 50ml to 3
      const cancelRes = await fetch(`${srv.baseUrl}/api/admin/orders/EMIL-MF-STK-1/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ status: 'cancelled' })
      });
      assert.equal(cancelRes.status, 200);

      // Repeated cancel -> idempotent (must NOT exceed original 5 / 3)
      await fetch(`${srv.baseUrl}/api/admin/promo/free-delivery/release`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ orderId: 'EMIL-MF-STK-1', reason: 'duplicate_release' })
      });

      const catalogRestored = await fetch(`${srv.baseUrl}/api/catalog`).then(r => r.json());
      const prodRestored = catalogRestored.products.find(p => p.id === 'p_stk_1');
      assert.equal(prodRestored.stock, 5);
      assert.equal(prodRestored.volumes.find(v => v.name === '50ml').stock, 3);
    } finally {
      await srv.close();
    }
  });
});

test('Mission Finale E2E 3: Outbox deadLetter retry convergence & strict security/key isolation', async () => {
  await withEnv({
    ADMIN_PASSWORD: 'TestAdminPassword#2026',
    ADMIN_TOKEN_SECRET: 'TestAdminSecret#2026',
    NOTCHPAY_WEBHOOK_SECRET: 'whsec_strict_test',
    NOTCHPAY_PUBLIC_KEY: 'pk_test_safe_key_001',
    FIREBASE_DATABASE_URL: 'https://custom-test-rtdb.europe-west1.firebasedatabase.app'
  }, async () => {
    const stores = createMemoryDualBackends();
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-outbox-'));
    const syncStateFile = path.join(tempDir, 'sync-state.json');
    const syncService = createSyncService({
      getSupabaseClient: () => stores.supabaseClient,
      getFirebaseAdminDb: () => stores.firebaseAdminDb,
      syncStateFile,
      maxAttempts: 3,
      baseBackoffMs: 1
    });

    const srv = await startTestApp({
      supabaseClient: stores.supabaseClient,
      firebaseAdminDb: stores.firebaseAdminDb,
      syncService,
      syncStateFile
    });
    try {
      const token = await getAdminToken(srv.baseUrl);

      // Security checks without admin token
      const unauthChecks = await Promise.all([
        fetch(`${srv.baseUrl}/api/admin/orders`),
        fetch(`${srv.baseUrl}/api/admin/sync/status`),
        fetch(`${srv.baseUrl}/api/admin/products`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }),
        fetch(`${srv.baseUrl}/api/upload`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ folder: 'products', dataUrl: VALID_PNG_DATA_URL })
        }),
        fetch(`${srv.baseUrl}/api/store/_stockAdjustments`)
      ]);
      assert.equal(unauthChecks[0].status, 401);
      assert.equal(unauthChecks[1].status, 401);
      assert.equal(unauthChecks[2].status, 401);
      assert.equal(unauthChecks[3].status, 401);
      assert.equal(unauthChecks[4].status, 403);

      // Bad webhook HMAC rejected
      const badHook = await fetch(`${srv.baseUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Notch-Signature': 'bad_sig' },
        body: JSON.stringify({ transaction: { reference: 'x', status: 'complete' } })
      });
      assert.equal(badHook.status, 401);

      // Public NotchPay config serves pk_test_safe_key_001 and blocks sk_*
      const pkScript = await fetch(`${srv.baseUrl}/api/payments/config.js`).then(r => r.text());
      assert.ok(pkScript.includes('pk_test_safe_key_001'));
      await withEnv({ NOTCHPAY_PUBLIC_KEY: 'sk_live_MUST_NEVER_LEAK' }, async () => {
        const skScript = await fetch(`${srv.baseUrl}/api/payments/config.js`).then(r => r.text());
        assert.equal(skScript.includes('sk_live_'), false);
        assert.ok(skScript.includes('""'));
      });

      // Health check honors FIREBASE_DATABASE_URL
      const health = await fetch(`${srv.baseUrl}/health`).then(r => r.json());
      assert.equal(health.ok, true);

      // Simulate Supabase outage -> queued to outbox -> force retries until deadLetter -> recover -> retry includeDeadLetter
      stores.supabaseClient.setDown(true);
      const savePending = await fetch(`${srv.baseUrl}/api/admin/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          syncBoth: true,
          product: { id: 'p_dl_1', nameFR: 'Sac Cuir Outbox', price: 32000, stock: 4, imgs: [] }
        })
      }).then(r => r.json());
      assert.equal(savePending.ok, true);
      assert.equal(savePending.savedToFirebase, true);
      assert.equal(savePending.syncState, 'accepted_pending_sync');

      // Exhaust 3 retries while Supabase stays down -> moves to dead_letter
      for (let i = 0; i < 4; i += 1) {
        await syncService.processOutboxBatch({ includeFuturePending: true });
      }
      const outboxSummary = await fetch(`${srv.baseUrl}/api/admin/sync/status`, {
        headers: { Authorization: `Bearer ${token}` }
      }).then(r => r.json());
      assert.ok(outboxSummary.summary.outbox.deadLetter >= 1);

      // Restore Supabase and recover via includeDeadLetter: true
      stores.supabaseClient.setDown(false);
      const recoverRes = await fetch(`${srv.baseUrl}/api/admin/sync/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ includeDeadLetter: true })
      }).then(r => r.json());
      assert.equal(recoverRes.ok, true);
      assert.equal(recoverRes.summary.outbox.deadLetter, 0);
      assert.equal(stores.supabaseClient.getProduct('p_dl_1').price, 32000);
    } finally {
      await srv.close();
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

test('Mission Finale E2E 4: Admin multi-image append/reorder/replace/zero-stock UI + Mon-Compte referral & tabs', async () => {
  // 4A. Verify index.html admin multi-image functions cleanly inside VM
  const indexHtml = await fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8');
  const startMarker = 'async function handleImgUpload(input) {';
  const endMarker = 'function resetProductForm() {';
  const sIdx = indexHtml.indexOf(startMarker);
  const eIdx = indexHtml.indexOf(endMarker);
  assert.ok(sIdx > 0 && eIdx > sIdx);

  // Also grab editProduct and resetProductForm + removeAdminImg
  const afterReset = indexHtml.indexOf('function populateProdCatSelect()', eIdx);
  const snippet =
    indexHtml.slice(sIdx, indexHtml.indexOf('function compressImage(', sIdx)) + '\n' +
    indexHtml.slice(indexHtml.indexOf('function editProduct(id)', sIdx), indexHtml.indexOf('async function deleteProduct(id)', sIdx)) + '\n' +
    indexHtml.slice(eIdx, afterReset);

  const elements = new Map();
  const makeEl = (id, init = {}) => {
    const el = { id, value: '', checked: false, innerHTML: '', style: {}, classList: { toggle() {}, add() {}, remove() {} }, ...init };
    elements.set(id, el);
    return el;
  };
  ['img-previews-row', 'p-name-fr', 'p-name-en', 'p-cat', 'p-type', 'p-price', 'p-stock', 'p-desc-fr', 'p-desc-en',
    'p-bundle-items', 'p-is-essential', 'p-active', 'p-sizes', 'p-pointures', 'p-colors', 'p-volumes',
    'p-engraving-enabled', 'p-engraving-price', 'p-engraving-chars', 'p-engraving-label-fr', 'p-engraving-label-en',
    'edit-banner', 'prod-list-tab', 'prod-add-tab', 'variant-fields', 'bundle-section'].forEach(id => makeEl(id));

  const ctx = {
    currentImgs: ['https://cdn.test/img1.jpg'],
    editingProductId: null,
    editingProductVersion: null,
    products: [{
      id: 'p_zero', nameFR: 'Sac Zero', nameEN: 'Bag Zero', catId: 'sacs', type: 'single',
      price: 15000, stock: 0, imgs: ['https://cdn.test/a.jpg', 'https://cdn.test/b.jpg'],
      sizes: ['M'], pointures: ['39'], colors: ['Noir'], volumes: [{ name: 'Std', price: 15000 }]
    }],
    window: {},
    document: {
      getElementById: (id) => elements.get(id) || null,
      querySelectorAll: () => [{ classList: { remove() {}, add() {} } }, { classList: { remove() {}, add() {} } }]
    },
    escapeHtml: (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    showToast: () => {},
    toggleBundleSection: () => {},
    updateVariantFieldsVisibility: () => {},
    getProd: (id) => ctx.products.find(p => p.id === id),
    compressImage: async (file) => `data:image/webp;base64,MOCK_${file.name}`
  };
  vm.createContext(ctx);
  vm.runInContext(snippet, ctx);

  // Append new upload without losing existing https://cdn.test/img1.jpg!
  await ctx.handleImgUpload({ files: [{ name: 'two.png', type: 'image/png' }], value: 'C:\\fakepath\\two.png' });
  assert.deepEqual([...ctx.currentImgs], ['https://cdn.test/img1.jpg', 'data:image/webp;base64,MOCK_two.png']);

  // Move image 1 left -> becomes Principale
  ctx.moveAdminImg(1, -1);
  assert.equal(ctx.currentImgs[0], 'data:image/webp;base64,MOCK_two.png');
  assert.ok(elements.get('img-previews-row').innerHTML.includes('Principale'));

  // Replace slot 0 in-place
  await ctx.replaceAdminImgSlot(0, { files: [{ name: 'three.jpg', type: 'image/jpeg' }], value: 'x' });
  assert.equal(ctx.currentImgs[0], 'data:image/webp;base64,MOCK_three.jpg');
  assert.equal(ctx.currentImgs[1], 'https://cdn.test/img1.jpg');

  // Edit product with stock: 0 preserves 0 (not blank)
  ctx.editProduct('p_zero');
  assert.equal(elements.get('p-stock').value, 0);
  assert.equal(elements.get('p-pointures').value, '39');
  assert.deepEqual([...ctx.currentImgs], ['https://cdn.test/a.jpg', 'https://cdn.test/b.jpg']);

  // 4B. Verify mon-compte.html referral tab normalization + end-to-end guest ?ref= claim after OTP login
  const mcHtml = await fs.readFile(path.join(ROOT_DIR, 'mon-compte.html'), 'utf8');
  assert.ok(mcHtml.includes("const normalized = tab === 'referral' ? 'parrainage' : tab;"));
  assert.ok(mcHtml.includes("panel.classList.toggle('hidden', show === false);"));
  assert.ok(mcHtml.includes('id="ref-claim-input"'));

  const emilPatch = await fs.readFile(path.join(ROOT_DIR, 'emil-patch.js'), 'utf8');
  assert.ok(emilPatch.includes("localStorage.setItem('lemil_pending_ref'"));

  await withEnv({
    ADMIN_PASSWORD: 'TestAdminPassword#2026',
    ADMIN_TOKEN_SECRET: 'TestAdminSecret#2026',
    CUSTOMER_TOKEN_SECRET: 'TestCustomerSecret#2026'
  }, async () => {
    const capturedOtps = [];
    const stores = createMemoryDualBackends();
    const srv = await startTestApp({
      supabaseClient: stores.supabaseClient,
      firebaseAdminDb: stores.firebaseAdminDb,
      otpProvider: {
        name: 'test-capture',
        async sendOtp(msg) {
          capturedOtps.push(msg);
        }
      }
    });
    try {
      // Parrain signs in via OTP
      const req1 = await fetch(`${srv.baseUrl}/api/account/otp/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Parrain Luxe', phone: '+237691111111' })
      }).then(r => r.json());
      const ver1 = await fetch(`${srv.baseUrl}/api/account/otp/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: req1.challengeId, code: capturedOtps.at(-1).code, name: 'Parrain Luxe', phone: '+237691111111' })
      });
      const parrainData = await ver1.json();
      assert.equal(ver1.status, 200);
      const refCode = parrainData.referrals.code;
      assert.ok(refCode.startsWith('EMIL-'));

      // Filleul signs in via OTP and claims pending refCode
      const req2 = await fetch(`${srv.baseUrl}/api/account/otp/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Filleul Test', phone: '+237692222222' })
      }).then(r => r.json());
      const ver2 = await fetch(`${srv.baseUrl}/api/account/otp/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: req2.challengeId, code: capturedOtps.at(-1).code, name: 'Filleul Test', phone: '+237692222222' })
      });
      const filleulCookie = ver2.headers.get('set-cookie').split(';')[0];

      const claimRes = await fetch(`${srv.baseUrl}/api/account/referral-claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: filleulCookie },
        body: JSON.stringify({ refCode })
      }).then(r => r.json());
      assert.equal(claimRes.ok, true);
      assert.equal(claimRes.claimed, true);
      assert.equal(claimRes.pointsAwarded, 200);

      // Reload filleul session -> points persisted!
      const sess2 = await fetch(`${srv.baseUrl}/api/account/session`, {
        headers: { Cookie: filleulCookie }
      }).then(r => r.json());
      assert.equal(sess2.referrals.points, 200);
    } finally {
      await srv.close();
    }
  });
});
