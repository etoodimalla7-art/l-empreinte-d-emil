import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { createServer } from '../backend/server.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

const VALID_JPEG = `data:image/jpeg;base64,${Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01]).toString('base64')}`;
const VALID_PNG = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D]).toString('base64')}`;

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

function createFullMockSupabase() {
  const storeRows = new Map();
  const productRows = new Map();
  const storageObjects = new Map();
  let forceStorageError = null;
  let forceStorageErrorOnCall = null;
  let uploadCallCount = 0;

  return {
    setForceStorageError(msg) { forceStorageError = msg; forceStorageErrorOnCall = null; },
    setForceStorageErrorOnNthCall(n, msg) { forceStorageErrorOnCall = { n, msg }; forceStorageError = null; },
    getUploadCallCount() { return uploadCallCount; },
    getStoreRow(key) { return storeRows.get(String(key)) || null; },
    getProduct(id) { return productRows.get(String(id)) || null; },
    getAllProducts() { return [...productRows.values()]; },
    storage: {
      from(bucket) {
        return {
          async upload(objectPath, buffer, opts = {}) {
            uploadCallCount += 1;
            if (forceStorageError) {
              return { data: null, error: { message: forceStorageError, statusCode: '500' } };
            }
            if (forceStorageErrorOnCall && uploadCallCount === forceStorageErrorOnCall.n) {
              return { data: null, error: { message: forceStorageErrorOnCall.msg, statusCode: '500' } };
            }
            const fullKey = `${bucket}/${objectPath}`;
            if (storageObjects.has(fullKey) && !opts.upsert) {
              return { data: null, error: { message: 'The resource already exists', statusCode: '409', status: 409 } };
            }
            storageObjects.set(fullKey, { buffer: Buffer.from(buffer), contentType: opts.contentType || 'image/jpeg' });
            return { data: { path: objectPath }, error: null };
          },
          getPublicUrl(objectPath) {
            return {
              data: {
                publicUrl: `https://mock-project.supabase.co/storage/v1/object/public/${bucket}/${objectPath}`
              }
            };
          },
          async remove(paths) {
            for (const p of paths || []) {
              storageObjects.delete(`${bucket}/${p}`);
            }
            return { data: paths, error: null };
          }
        };
      }
    },
    from(table) {
      if (table === 'products') {
        return {
          select() {
            const all = [...productRows.values()];
            return {
              eq(_col, val) {
                return {
                  async maybeSingle() {
                    return { data: productRows.get(String(val)) || null, error: null };
                  }
                };
              },
              then(resolve, reject) {
                return Promise.resolve({ data: all, error: null }).then(resolve, reject);
              }
            };
          },
          async upsert(row) {
            productRows.set(String(row.id), structuredClone(row));
            return { data: row, error: null };
          },
          update(patch) {
            return {
              async eq(_col, val) {
                const cur = productRows.get(String(val));
                if (cur) productRows.set(String(val), { ...cur, ...patch });
                return { error: null };
              }
            };
          },
          delete() {
            return {
              async eq(_col, val) {
                productRows.delete(String(val));
                return { error: null };
              }
            };
          }
        };
      }

      if (table === 'store_data') {
        return {
          select() {
            const rows = [...storeRows.values()];
            return {
              eq(_col, key) {
                return {
                  async maybeSingle() {
                    return { data: storeRows.get(String(key)) || null, error: null };
                  }
                };
              },
              then(resolve, reject) {
                return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
              }
            };
          },
          upsert(row) {
            const stored = { ...structuredClone(row), updated_at: row.updated_at || new Date().toISOString() };
            storeRows.set(String(row.key), stored);
            return {
              select() {
                return {
                  async single() {
                    return { data: stored, error: null };
                  }
                };
              },
              then(resolve, reject) {
                return Promise.resolve({ data: stored, error: null }).then(resolve, reject);
              }
            };
          }
        };
      }

      return {
        select: () => ({
          eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
          then: (resolve, reject) => Promise.resolve({ data: [], error: null }).then(resolve, reject)
        }),
        upsert: async () => ({ error: null })
      };
    }
  };
}

function createFakeFirebaseRtdb(seed = {}) {
  const root = structuredClone(seed);
  const getAt = (p) => {
    const parts = String(p || '').split('/').filter(Boolean);
    let cur = root;
    for (const part of parts) {
      if (cur == null || typeof cur !== 'object') return null;
      cur = cur[part];
    }
    return cur === undefined ? null : structuredClone(cur);
  };
  const setAt = (p, v) => {
    const parts = String(p || '').split('/').filter(Boolean);
    if (!parts.length) return;
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    if (v === null) delete cur[parts[parts.length - 1]];
    else cur[parts[parts.length - 1]] = structuredClone(v);
  };
  return {
    root,
    getAt,
    ref(p) {
      return {
        async once() {
          return { val: () => getAt(p) };
        },
        async set(val) {
          setAt(p, val);
        },
        async update(patch) {
          const cur = getAt(p);
          setAt(p, { ...(cur && typeof cur === 'object' ? cur : {}), ...patch });
        },
        async remove() {
          setAt(p, null);
        }
      };
    }
  };
}

async function startServer(options = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-auth-rec-'));
  const promoStateFile = options.promoStateFile || path.join(tmpDir, 'promo-state.json');
  const app = createServer({
    promoStateFile,
    disableRateLimit: true,
    ...options
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    app,
    server,
    baseUrl,
    tmpDir,
    promoStateFile,
    async stop({ removeTmp = true } = {}) {
      if (typeof app.closeRealtimeClients === 'function') app.closeRealtimeClients();
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      if (removeTmp) await fs.rm(tmpDir, { recursive: true, force: true });
    }
  };
}

function makeFakeJwt(payload, secret = 'wrong-or-any-secret') {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const b = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const s = crypto.createHmac('sha256', secret).update(`${h}.${b}`).digest('base64url');
  return `${h}.${b}.${s}`;
}

function extractBetween(source, startMarker, endMarker, label) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `Missing start marker for ${label}: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `Missing end marker for ${label}: ${endMarker}`);
  return source.slice(start, end);
}

test('AR1. Ephemeral disk restart without ADMIN_TOKEN_SECRET preserves admin JWT signing secret via Supabase & Firebase mirrors', async () => {
  // Subcase A: Supabase-only mirror (no Firebase RTDB) even after local promo-state.json is wiped
  const mockSb = createFullMockSupabase();
  await withEnv({
    ADMIN_PASSWORD: 'StrongRestartPass#2026',
    ADMIN_TOKEN_SECRET: undefined,
    SUPABASE_URL: 'https://mock-project.supabase.co'
  }, async () => {
    const ctx1 = await startServer({ supabaseClient: mockSb, firebaseAdminDb: null });
    let tokenBeforeRestart = '';
    try {
      const login1 = await fetch(`${ctx1.baseUrl}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'StrongRestartPass#2026' })
      });
      assert.equal(login1.status, 200);
      const loginJson = await login1.json();
      tokenBeforeRestart = loginJson.token;
      assert.ok(tokenBeforeRestart);
      assert.ok(mockSb.getStoreRow('_serverAdminAuth')?.value?.tokenSecret, 'tokenSecret must be persisted to Supabase _serverAdminAuth');

      const postCfg1 = await fetch(`${ctx1.baseUrl}/api/admin/insights/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenBeforeRestart}` },
        body: JSON.stringify({ freeDeliveryTarget: 30000 })
      });
      assert.equal(postCfg1.status, 200);
    } finally {
      await ctx1.stop({ removeTmp: true }); // Wipes promoStateFile completely!
    }

    // Boot fresh server with brand-new empty promoStateFile -> must recover tokenSecret from Supabase!
    const ctx2 = await startServer({ supabaseClient: mockSb, firebaseAdminDb: null });
    try {
      const getCfg2 = await fetch(`${ctx2.baseUrl}/api/admin/insights/config`, {
        headers: { Authorization: `Bearer ${tokenBeforeRestart}` }
      });
      assert.equal(getCfg2.status, 200, 'Previously issued admin token must remain valid after Render cold start');
      const up2 = await fetch(`${ctx2.baseUrl}/api/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenBeforeRestart}` },
        body: JSON.stringify({ folder: 'products', productId: 'p_restart', name: 'img0', dataUrl: VALID_JPEG })
      });
      assert.equal(up2.status, 201);
    } finally {
      await ctx2.stop();
    }
  });

  // Subcase B: Firebase RTDB mirror when local stateFile is deleted
  const fakeFb = createFakeFirebaseRtdb();
  await withEnv({
    ADMIN_PASSWORD: 'StrongRestartPass#2026',
    ADMIN_TOKEN_SECRET: undefined
  }, async () => {
    const ctx1 = await startServer({ supabaseClient: null, firebaseAdminDb: fakeFb });
    let tokenFb = '';
    try {
      const login = await fetch(`${ctx1.baseUrl}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'StrongRestartPass#2026' })
      });
      tokenFb = (await login.json()).token;
      assert.ok(fakeFb.getAt('promoEngine/adminAuth')?.tokenSecret);
    } finally {
      await ctx1.stop({ removeTmp: true });
    }

    const ctx2 = await startServer({ supabaseClient: null, firebaseAdminDb: fakeFb });
    try {
      const putCfg = await fetch(`${ctx2.baseUrl}/api/admin/insights/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenFb}` },
        body: JSON.stringify({ whatsappDirectEnabled: true })
      });
      assert.equal(putCfg.status, 200);
    } finally {
      await ctx2.stop();
    }
  });
});

test('AR2. Strict server security: _serverAdminAuth blocked on /api/store*, POST/PUT insights/config auth+locking, and non-admin tokens rejected 401', async () => {
  const mockSb = createFullMockSupabase();
  await withEnv({
    ADMIN_PASSWORD: 'StrongSecurityPass#2026',
    ADMIN_TOKEN_SECRET: 'fixed-sec-test-2026',
    SUPABASE_URL: 'https://mock-project.supabase.co'
  }, async () => {
    const ctx = await startServer({ supabaseClient: mockSb });
    try {
      const login = await fetch(`${ctx.baseUrl}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'StrongSecurityPass#2026' })
      });
      const adminToken = (await login.json()).token;

      // _serverAdminAuth must NEVER leak in GET /api/store (even to admin) and direct read/write returns 403
      const pubStore = await fetch(`${ctx.baseUrl}/api/store`);
      const pubJson = await pubStore.json();
      assert.equal(pubJson.data?._serverAdminAuth, undefined);

      const admStore = await fetch(`${ctx.baseUrl}/api/store`, { headers: { Authorization: `Bearer ${adminToken}` } });
      const admJson = await admStore.json();
      assert.equal(admJson.data?._serverAdminAuth, undefined);

      for (const reqInit of [
        [`${ctx.baseUrl}/api/store/_serverAdminAuth`, { method: 'GET', headers: { Authorization: `Bearer ${adminToken}` } }],
        [`${ctx.baseUrl}/api/store/_serverAdminAuth`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ value: { hacked: true } }) }],
        [`${ctx.baseUrl}/api/store`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ value: { _serverAdminAuth: { tokenSecret: 'bad' } } }) }],
        [`${ctx.baseUrl}/api/store-node?path=storedData/_serverAdminAuth`, { method: 'GET', headers: { Authorization: `Bearer ${adminToken}` } }]
      ]) {
        const res = await fetch(reqInit[0], reqInit[1]);
        assert.equal(res.status, 403, `Expected 403 for internal key access on ${reqInit[0]}`);
      }

      // Non-admin role token (promo-release) signed with the same secret must still be rejected 401
      const nonAdminJwt = makeFakeJwt({ sub: 'release', role: 'promo-release', exp: Date.now() + 60000 }, 'fixed-sec-test-2026');
      const expiredAdminJwt = makeFakeJwt({ sub: 'admin', role: 'admin', exp: Date.now() - 10000 }, 'fixed-sec-test-2026');

      for (const badTok of ['', 'Bearer invalid.jwt.here', `Bearer ${nonAdminJwt}`, `Bearer ${expiredAdminJwt}`]) {
        const headers = { 'Content-Type': 'application/json', ...(badTok ? { Authorization: badTok } : {}) };
        assert.equal((await fetch(`${ctx.baseUrl}/api/upload`, { method: 'POST', headers, body: JSON.stringify({ folder: 'products', productId: 'p1', dataUrl: VALID_JPEG }) })).status, 401);
        assert.equal((await fetch(`${ctx.baseUrl}/api/admin/insights/config`, { method: 'POST', headers, body: JSON.stringify({ freeDeliveryTarget: 15000 }) })).status, 401);
        assert.equal((await fetch(`${ctx.baseUrl}/api/admin/insights/config`, { method: 'PUT', headers, body: JSON.stringify({ freeDeliveryTarget: 15000 }) })).status, 401);
        assert.equal((await fetch(`${ctx.baseUrl}/api/admin/products`, { method: 'POST', headers, body: JSON.stringify({ product: { nameFR: 'X', price: 1000 } }) })).status, 401);
        assert.equal((await fetch(`${ctx.baseUrl}/api/admin/sync/status`, { method: 'GET', headers })).status, 401);
      }

      // POST /api/admin/insights/config succeeds with valid token and enforces expectedVersion 409 lock
      const post1 = await fetch(`${ctx.baseUrl}/api/admin/insights/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ badges: { enabled: true }, reviews: { showVerifiedBadge: false }, recommendations: { maxSuggestions: 4 } })
      });
      assert.equal(post1.status, 200);
      const p1Json = await post1.json();
      assert.equal(p1Json.config.badges.enabled, true);
      assert.equal(p1Json.config.reviews.showVerifiedBadge, false);
      assert.equal(p1Json.config.recommendations.maxSuggestions, 4);
      const currentVer = p1Json.config.version;

      const conflictPost = await fetch(`${ctx.baseUrl}/api/admin/insights/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ badges: { enabled: false }, expectedVersion: Math.max(0, currentVer - 1) })
      });
      assert.equal(conflictPost.status, 409);
    } finally {
      await ctx.stop();
    }
  });
});

test('AR3. Global escapeHtml + loadAdminSyncDashboard() and runAdminDryAudit() run without ReferenceError', async () => {
  const html = await fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8');
  const headHelpers = extractBetween(html, 'const EMIL_API_BASE =', '/* Localised payment selector', 'headHelpers');
  const syncFns = extractBetween(html, 'window.emilAdminSyncApi = async function', 'function renderSyncAdmin()', 'syncFns');

  const elements = new Map([
    ['sync-admin-dashboard', { innerHTML: '' }],
    ['sync-admin-panel', { innerHTML: '' }],
    ['sync-audit-output', { innerHTML: '' }]
  ]);

  const sandbox = {
    location: { hostname: '127.0.0.1' },
    navigator: { onLine: true },
    window: null,
    document: {
      head: { appendChild() {} },
      createElement: () => ({}),
      getElementById: (id) => elements.get(id) || null
    },
    setTimeout,
    clearTimeout,
    setSyncStatus() {},
    showToast() {},
    initSupabaseClient() {},
    loadCombinedCatalogue: async () => {},
    fetch: async (url) => {
      if (String(url).includes('/health')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            supabase: { configured: true, reachable: true, error: null },
            firebaseAdmin: { configured: true, reachable: true, error: '<script>fb</script>' }
          })
        };
      }
      if (String(url).includes('/api/admin/sync/status')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            summary: { outbox: { pending: 1, deadLetter: 0 }, lastSuccessfulSyncAt: '2026-12-05T08:00:00Z' }
          })
        };
      }
      if (String(url).includes('/api/admin/sync/outbox')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            items: [{ operationId: 'op"1', collectionName: 'products<xss>', recordId: 'p&1', targetSystem: 'supabase', status: 'pending', attemptCount: 1, maxAttempts: 8, lastError: 'Err <img src=x>' }]
          })
        };
      }
      if (String(url).includes('/api/admin/sync/conflicts')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, conflicts: [] }) };
      }
      if (String(url).includes('/api/admin/sync/tombstones')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, tombstones: [] }) };
      }
      if (String(url).includes('/api/admin/reconcile/products')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            firebaseSummary: { rawArrayLength: 5, nonNullCount: 4, nullSlotCount: 1, uniqueProductIds: 4, duplicateGroupCount: 0, materialConflictCount: 0 },
            crossDb: { supabaseRowCount: 4, onlyInSupabaseCount: 0 }
          })
        };
      }
      if (String(url).includes('/api/admin/media/audit')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            totalReferences: 8,
            base64Validation: { valid: 1, invalid: 0 },
            byKind: { supabaseStorage: 7, externalUrl: 1 }
          })
        };
      }
      return { ok: false, status: 500, json: async () => ({ error: '<err>' }) };
    }
  };
  sandbox.window = sandbox;

  vm.runInNewContext(headHelpers + '\n' + syncFns, sandbox);

  assert.equal(typeof sandbox.escapeHtml, 'function');
  assert.equal(sandbox.escapeHtml, sandbox.window.escapeHtml);
  assert.equal(sandbox.escapeHtml('<script>"a"&\'b\'</script>'), '&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/script&gt;');

  sandbox.__emilAdminToken = makeFakeJwt({ sub: 'admin', role: 'admin', exp: Date.now() + 3600_000 });
  sandbox.emilIsAdminSessionValid = () => true;

  await sandbox.loadAdminSyncDashboard();
  const dashHtml = elements.get('sync-admin-dashboard').innerHTML;
  assert.ok(dashHtml.includes('products&lt;xss&gt;'), 'loadAdminSyncDashboard must escape HTML safely');
  assert.ok(!dashHtml.includes('<script>'), 'XSS tag must never render raw');

  await sandbox.runAdminDryAudit('reconcile');
  assert.ok(elements.get('sync-audit-output').innerHTML.includes('Audit Catalogue (Dry-Run)'));
  await sandbox.runAdminDryAudit('media');
  assert.ok(elements.get('sync-audit-output').innerHTML.includes('Audit Médias'));
});

test('AR4. Multi-image saveProduct() E2E: 401 re-auth without form loss, upload failure atomic rollback, retry deduplication, and Firebase+Supabase sync', async () => {
  const html = await fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8');
  const headHelpers = extractBetween(html, 'const EMIL_API_BASE =', '/* Localised payment selector', 'headHelpers');
  const productFns = extractBetween(html, 'function emilGetDataUrlCacheKey(', 'function updateVariantFieldsVisibility()', 'productFns');
  const authFns = extractBetween(html, 'function emilDecodeAdminToken(', '// Override openAdmin', 'authFns');

  const mockSb = createFullMockSupabase();
  const fakeFb = createFakeFirebaseRtdb({ storedData: { products: [] } });

  await withEnv({
    ADMIN_PASSWORD: 'ProductSavePass#2026',
    ADMIN_TOKEN_SECRET: 'product-save-secret-2026',
    SUPABASE_URL: 'https://mock-project.supabase.co',
    IMGBB_API_KEY: undefined
  }, async () => {
    const ctx = await startServer({ supabaseClient: mockSb, firebaseAdminDb: fakeFb });
    try {
      const makeInput = (value = '', checked = false) => ({
        value,
        checked,
        disabled: false,
        style: {},
        dataset: {},
        options: [],
        innerHTML: '',
        classList: {
          _set: new Set(['open']),
          add(c) { this._set.add(c); },
          remove(c) { this._set.delete(c); },
          contains(c) { return this._set.has(c); }
        },
        focus() {},
        addEventListener() {}
      });

      const dom = new Map([
        ['admin-panel', makeInput()],
        ['admin-login', makeInput()],
        ['admin-pwd', makeInput('')],
        ['admin-pwd-setup-confirm', makeInput('')],
        ['p-name-fr', makeInput('Robe Velours Or')],
        ['p-name-en', makeInput('Gold Velvet Dress')],
        ['p-price', makeInput('75000')],
        ['p-stock', makeInput('9')],
        ['p-cat', makeInput('robes')],
        ['prod-cat-filter', makeInput('')],
        ['p-type', makeInput('single')],
        ['p-active', makeInput('', true)],
        ['p-desc-fr', makeInput('Édition limitée Douala')],
        ['p-desc-en', makeInput('Limited edition')],
        ['p-bundle-items', makeInput('')],
        ['p-is-essential', makeInput('', true)],
        ['p-sizes', makeInput('S, M, L')],
        ['p-pointures', makeInput('')],
        ['p-colors', makeInput('Or, Noir')],
        ['p-volumes', makeInput('Standard:75000, Coffret:90000')],
        ['p-engraving-enabled', makeInput('', true)],
        ['p-engraving-price', makeInput('3500')],
        ['p-engraving-chars', makeInput('18')],
        ['p-engraving-label-fr', makeInput('Initiales')],
        ['p-engraving-label-en', makeInput('Initials')],
        ['save-product-btn', makeInput()],
        ['edit-banner', makeInput()],
        ['img-previews-row', makeInput()],
        ['bundle-section', makeInput()],
        ['variant-fields', makeInput()],
        ['prod-list-tab', makeInput()],
        ['prod-add-tab', makeInput()]
      ]);

      // Pre-populate #p-cat options so populateProdCatSelect preserves 'robes'
      dom.get('p-cat').options = [{ value: 'parfums' }, { value: 'robes' }];

      const toasts = [];
      let showAdminOptsSeen = null;
      const sandbox = {
        location: { hostname: '127.0.0.1' },
        navigator: { onLine: true },
        fetch: async (url, init) => {
          const target = String(url).startsWith('http') ? String(url) : `${ctx.baseUrl}${url}`;
          return fetch(target, init);
        },
        document: {
          head: { appendChild() {} },
          body: { style: {} },
          createElement: () => ({}),
          querySelector: () => null,
          querySelectorAll: () => [],
          getElementById: (id) => dom.get(id) || null
        },
        setTimeout,
        clearTimeout,
        requestAnimationFrame: (fn) => fn(),
        atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        IMAGE_HOSTING_CONFIG: { provider: 'supabase' },
        DB: { get: () => null, set() {} },
        adminLoggedIn: false,
        adminSessionStart: null,
        editingProductId: null,
        currentImgs: [VALID_JPEG, VALID_PNG],
        products: [],
        categories: [
          { id: 'parfums', icon: '🌸', nameFR: 'Parfums' },
          { id: 'robes', icon: '👗', nameFR: 'Robes' }
        ],
        getValidCategories: () => sandbox.categories,
        getProd: (id) => sandbox.products.find(p => String(p.id) === String(id)) || null,
        showToast: (msg, icon) => toasts.push({ msg, icon }),
        renderAdminImgs() {},
        renderAdminProducts() {},
        renderAdminDashboard() {},
        saveLocal() {},
        cacheSet() {},
        initSupabaseClient() {},
        startAdminSessionTimer() {},
        toggleBundleSection() {},
        updateVariantFieldsVisibility() {},
        showAdminPanel(opts = {}) {
          showAdminOptsSeen = opts;
          sandbox.populateProdCatSelect();
        },
        emilIsFirebaseConfigured: () => true,
        firebaseDb: {
          ref(refPath) {
            return {
              once: async () => ({ val: () => fakeFb.getAt(refPath) })
            };
          }
        }
      };
      sandbox.window = sandbox;
      sandbox.document.getElementById('admin-login').style.display = 'none';

      vm.runInNewContext(headHelpers + '\n' + authFns + '\n' + productFns, sandbox);

      // 1) Simulate expired token when admin clicks Save -> 401 / expired session triggers login modal WITHOUT losing fields or images
      sandbox.adminLoggedIn = true;
      sandbox.__emilAdminToken = makeFakeJwt({ sub: 'admin', role: 'admin', exp: Date.now() - 60_000 }, 'product-save-secret-2026');
      const blockedResult = await sandbox.saveProduct();
      assert.equal(blockedResult, false);
      assert.equal(dom.get('admin-login').style.display, '', 'Expired session must open admin re-login modal');
      assert.equal(dom.get('admin-panel').classList.contains('open'), true, 'Admin panel must stay open');
      assert.equal(dom.get('p-name-fr').value, 'Robe Velours Or', 'Form inputs must stay intact');
      assert.equal(sandbox.currentImgs.length, 2, 'Selected images must stay intact');
      assert.equal(mockSb.getAllProducts().length, 0, 'No partial product created');

      // 2) Admin logs back in via loginAdmin() -> form & category are preserved
      dom.get('admin-pwd').value = 'ProductSavePass#2026';
      await sandbox.loginAdmin();
      assert.ok(sandbox.__emilAdminToken, 'Token must be stored in window.__emilAdminToken after re-login');
      assert.equal(showAdminOptsSeen?.preserveProductForm, true, 'loginAdmin must preserve unsaved product form');
      assert.equal(dom.get('p-cat').value, 'robes', 'Category selection must stay on robes');
      assert.equal(dom.get('p-name-fr').value, 'Robe Velours Or');

      // 3) Simulate storage failure on 2nd image upload -> 1st image succeeds, 2nd fails, ZERO partial save in DB!
      mockSb.setForceStorageErrorOnNthCall(2, 'Simulated transient storage error on slot 2');
      const failedMulti = await sandbox.saveProduct();
      assert.equal(failedMulti, false);
      assert.equal(mockSb.getUploadCallCount(), 2);
      assert.ok(sandbox.currentImgs[0].startsWith('https://mock-project.supabase.co/storage/v1/object/public/product-media/'), 'Slot 1 uploaded URL saved in currentImgs[0]');
      assert.equal(sandbox.currentImgs[1], VALID_PNG, 'Slot 2 stays as dataUrl ready for retry');
      assert.equal(sandbox.products.length, 0, 'Local products list must NOT hold partial product');
      assert.equal(mockSb.getAllProducts().length, 0, 'Supabase must NOT contain partial product');
      assert.equal((fakeFb.getAt('storedData/products') || []).length, 0, 'Firebase RTDB must NOT contain partial product');
      const draftIdBeforeRetry = sandbox.__emilPendingNewProductDraft?.id;
      const draftKeyBeforeRetry = sandbox.__emilPendingNewProductDraft?.idempotencyKey;
      assert.ok(draftIdBeforeRetry && draftKeyBeforeRetry);

      // 4) Clear storage error and retry saveProduct() -> slot 1 NOT re-uploaded (total uploads becomes 3, not 4!), BOTH DBs populated!
      mockSb.setForceStorageError(null);
      const retrySuccess = await sandbox.saveProduct();
      assert.equal(retrySuccess, true);
      assert.equal(mockSb.getUploadCallCount(), 3, 'Retry must upload ONLY slot 2 without re-uploading slot 1');

      const sbAll = mockSb.getAllProducts();
      assert.equal(sbAll.length, 1, 'Exactly 1 product in Supabase (zero duplicates)');
      assert.equal(sbAll[0].id, draftIdBeforeRetry);
      assert.equal(sbAll[0].images.length, 2);
      assert.equal(sbAll[0].price, 75000);
      assert.equal(sbAll[0].stock, 9);
      assert.equal(sbAll[0].category_id, 'robes');
      assert.deepEqual(sbAll[0].sizes, ['S', 'M', 'L']);
      assert.deepEqual(sbAll[0].colors, ['Or', 'Noir']);
      assert.equal(sbAll[0].volumes.length, 2);
      assert.equal(sbAll[0].engraving.enabled, true);

      const fbProds = fakeFb.getAt('storedData/products');
      const fbKeys = fbProds && typeof fbProds === 'object' ? Object.keys(fbProds).filter(k => fbProds[k]) : [];
      assert.equal(fbKeys.length, 1, 'Firebase RTDB must also persist the new product when syncBoth: true');
      assert.equal(fbProds[fbKeys[0]].id, draftIdBeforeRetry);
      assert.equal(fbProds[fbKeys[0]].imgs.length, 2);
      assert.equal(sandbox.__emilPendingNewProductDraft, null, 'Draft clears cleanly after confirmed save');

      // 5) Explicit idempotent API retry with same idempotencyKey must not duplicate
      const dupRes = await fetch(`${ctx.baseUrl}/api/admin/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sandbox.__emilAdminToken}` },
        body: JSON.stringify({
          product: { id: draftIdBeforeRetry, nameFR: 'Robe Velours Or', price: 75000, stock: 9, catId: 'robes', imgs: sbAll[0].images },
          syncBoth: true,
          idempotencyKey: draftKeyBeforeRetry
        })
      });
      assert.equal(dupRes.status, 200);
      assert.equal(mockSb.getAllProducts().length, 1);
      const fbAfterDup = fakeFb.getAt('storedData/products');
      assert.equal(Object.keys(fbAfterDup).filter(k => fbAfterDup[k]).length, 1);
    } finally {
      await ctx.stop();
    }
  });
});

test('AR5. Network helpers, config script promise reset on failure, and non-destructive Hero video recovery', async () => {
  const html = await fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8');
  const headHelpers = extractBetween(html, 'const EMIL_API_BASE =', '/* Localised payment selector', 'headHelpers');
  const videoFn = extractBetween(html, 'function applyHeroVideo()', '// ── COUNTDOWN FIX', 'videoFn');

  const onlineListeners = [];
  const headScripts = [];
  const heroClasses = new Set();
  const videoEl = {
    style: {},
    attrs: new Map(),
    setAttribute(k, v) { this.attrs.set(k, v); },
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    removeAttribute(k) { this.attrs.delete(k); },
    load() { this.loadCalls = (this.loadCalls || 0) + 1; },
    play() { return Promise.resolve(); },
    pause() {}
  };
  const overlayEl = { style: {} };
  const heroEl = {
    style: {},
    classList: {
      add: (c) => heroClasses.add(c),
      remove: (c) => heroClasses.delete(c),
      contains: (c) => heroClasses.has(c)
    }
  };

  const sandbox = {
    location: { hostname: 'lempreinte-demil.onrender.com' },
    navigator: { onLine: true },
    window: null,
    addEventListener(ev, fn) {
      if (ev === 'online') onlineListeners.push(fn);
    },
    document: {
      head: {
        appendChild(s) {
          headScripts.push(s);
          // Simulate initial network failure for /api/firebase-config.js & /api/supabase-config.js
          if (typeof s.onerror === 'function') s.onerror(new Error('ERR_NETWORK_CHANGED'));
        }
      },
      createElement: () => ({ remove() {} }),
      getElementById: (id) => {
        if (id === 'hero') return heroEl;
        if (id === 'hero-video-bg') return videoEl;
        if (id === 'hero-video-overlay') return overlayEl;
        return null;
      }
    },
    setTimeout,
    clearTimeout,
    initSupabaseClient() {},
    FT: {
      bool: () => true,
      get: (k) => (k === 'hero-video-url' ? 'https://files.catbox.moe/demo.mp4' : '0.45')
    }
  };
  sandbox.window = sandbox;

  vm.runInNewContext(headHelpers + '\n' + videoFn, sandbox);

  assert.match(sandbox.emilFormatNetworkError(new TypeError('Failed to fetch')), /temporairement indisponible/i);
  assert.match(sandbox.emilFormatNetworkError(new Error('net::ERR_NAME_NOT_RESOLVED')), /temporairement indisponible/i);

  // ensureSupabaseConfigLoaded resolved false when first script failed, and cleared promise so subsequent call retries!
  const firstAttempt = await sandbox.ensureSupabaseConfigLoaded(200);
  assert.equal(firstAttempt, false);

  // Now simulate config script succeeding on retry
  sandbox.document.head.appendChild = (s) => {
    sandbox.__EMIL_SUPABASE_URL__ = 'https://tiaejuuheqxvgxydugmn.supabase.co';
    sandbox.__EMIL_SUPABASE_ANON_KEY__ = 'anon-key';
    if (typeof s.onload === 'function') s.onload();
  };
  const retryAttempt = await sandbox.ensureSupabaseConfigLoaded(200);
  assert.equal(retryAttempt, true, 'ensureSupabaseConfigLoaded must recover on retry after transient failure');

  // applyHeroVideo sets src and shows video UI, falls back non-destructively on error, and reloads on online event
  sandbox.applyHeroVideo();
  assert.equal(heroClasses.has('is-video-active'), true);
  assert.equal(videoEl.getAttribute('data-src'), 'https://files.catbox.moe/demo.mp4');
  const initialLoads = videoEl.loadCalls;

  // Simulate ERR_NETWORK_CHANGED on video while offline -> gracefully falls back without deleting config
  sandbox.navigator.onLine = false;
  videoEl.onerror();
  assert.equal(heroClasses.has('is-video-active'), false, 'Backdrop fallback activates cleanly on video error');
  assert.equal(videoEl.style.display, 'none');

  // Network returns -> online handler clears data-src & reloads video!
  sandbox.navigator.onLine = true;
  onlineListeners.forEach(fn => fn());
  assert.equal(heroClasses.has('is-video-active'), true);
  assert.ok(videoEl.loadCalls > initialLoads, 'Online recovery must reload video');
});

test('AR6. All inline <script> blocks across HTML pages have valid JavaScript syntax', async () => {
  for (const relPath of ['index.html', 'mon-compte.html', 'concours.html', 'admin-concours.html']) {
    const html = await fs.readFile(path.join(ROOT_DIR, relPath), 'utf8');
    const scriptRegex = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let match;
    let idx = 0;
    while ((match = scriptRegex.exec(html)) !== null) {
      const attrs = match[1] || '';
      const body = match[2] || '';
      if (/\bsrc\s*=/i.test(attrs) && !body.trim()) continue;
      if (/type\s*=\s*["']application\/ld\+json["']/i.test(attrs)) continue;
      idx += 1;
      assert.doesNotThrow(
        () => new vm.Script(body, { filename: `${relPath}#script-${idx}` }),
        `Inline script #${idx} in ${relPath} must compile without SyntaxError`
      );
    }
    assert.ok(idx > 0, `Expected at least 1 inline script in ${relPath}`);
  }
});
