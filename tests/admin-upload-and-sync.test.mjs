import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../backend/server.js';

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

function createMockSupabase() {
  const storageObjects = new Map(); // `${bucket}/${path}` -> { buffer, contentType }
  const productRows = new Map(); // id -> row
  const deletedLog = [];
  let forceStorageError = null;
  let forceDbError = null;

  const client = {
    setForceStorageError(msg) { forceStorageError = msg; },
    setForceDbError(msg) { forceDbError = msg; },
    getStorageKeys(bucket = 'product-media') {
      const prefix = `${bucket}/`;
      return [...storageObjects.keys()].filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length));
    },
    getDeletedLog() { return [...deletedLog]; },
    getProduct(id) { return productRows.get(String(id)) || null; },
    seedProduct(row) { productRows.set(String(row.id), row); },
    storage: {
      from(bucket) {
        return {
          async upload(objectPath, buffer, opts = {}) {
            if (forceStorageError) {
              return { data: null, error: { message: forceStorageError, statusCode: '500' } };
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
              const fullKey = `${bucket}/${p}`;
              storageObjects.delete(fullKey);
              deletedLog.push(fullKey);
            }
            return { data: paths, error: null };
          }
        };
      }
    },
    from(table) {
      if (table !== 'products') {
        return {
          select: async () => ({ data: [], error: null }),
          upsert: async () => ({ error: null })
        };
      }
      return {
        select() {
          const all = [...productRows.values()];
          const chain = {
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
          return chain;
        },
        async upsert(row) {
          if (forceDbError) return { error: { message: forceDbError } };
          productRows.set(String(row.id), JSON.parse(JSON.stringify(row)));
          return { data: row, error: null };
        },
        update(patch) {
          return {
            async eq(_col, val) {
              if (forceDbError) return { error: { message: forceDbError } };
              const existing = productRows.get(String(val));
              if (existing) productRows.set(String(val), { ...existing, ...patch });
              return { error: null };
            }
          };
        },
        delete() {
          return {
            async eq(_col, val) {
              if (forceDbError) return { error: { message: forceDbError } };
              productRows.delete(String(val));
              return { error: null };
            }
          };
        }
      };
    }
  };
  return client;
}

function createMockFirebaseAdminDb(initial = {}) {
  const store = { ...initial };
  return {
    getAll() { return JSON.parse(JSON.stringify(store)); },
    ref(refPath) {
      return {
        async once() {
          if (refPath === 'storedData/products') {
            return { val: () => JSON.parse(JSON.stringify(store)) };
          }
          return { val: () => null };
        },
        async set(val) {
          const prefix = 'storedData/products/';
          if (refPath.startsWith(prefix)) {
            const key = refPath.slice(prefix.length);
            store[key] = JSON.parse(JSON.stringify(val));
          }
        },
        async update(patch) {
          const prefix = 'storedData/products/';
          if (refPath.startsWith(prefix)) {
            const key = refPath.slice(prefix.length);
            if (store[key]) store[key] = { ...store[key], ...patch };
          }
        },
        async remove() {
          const prefix = 'storedData/products/';
          if (refPath.startsWith(prefix)) {
            const key = refPath.slice(prefix.length);
            delete store[key];
          }
        }
      };
    }
  };
}

async function withIsolatedUploadServer(options, fn) {
  const tempFile = path.join('/tmp', `emil-upload-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  const app = createServer({
    promoStateFile: tempFile,
    disableRateLimit: true,
    ...options
  });
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn({ baseUrl });
  } finally {
    await new Promise(resolve => server.close(resolve));
    await fs.rm(tempFile, { force: true }).catch(() => {});
  }
}

async function jsonReq(baseUrl, reqPath, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      Accept: 'application/json',
      ...headers
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

const VALID_JPEG = `data:image/jpeg;base64,${Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01]).toString('base64')}`;
const VALID_PNG = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D]).toString('base64')}`;
const VALID_WEBP = `data:image/webp;base64,${Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1').toString('base64')}`;

test('U1. Authenticated server-side upload to product-media, SHA-256 retry deduplication & unauth/malformed rejection', async () => {
  const mockSb = createMockSupabase();
  await withEnv({
    ADMIN_PASSWORD: 'StrongAdminPassword#2026',
    ADMIN_TOKEN_SECRET: 'test-secret-key-2026',
    SUPABASE_URL: 'https://mock-project.supabase.co',
    IMGBB_API_KEY: undefined
  }, async () => {
    await withIsolatedUploadServer({ supabaseClient: mockSb }, async ({ baseUrl }) => {
      // Unauthenticated rejected 401
      const unauth = await jsonReq(baseUrl, '/api/upload', {
        method: 'POST',
        body: { folder: 'products', productId: 'p999', dataUrl: VALID_JPEG }
      });
      assert.equal(unauth.status, 401);

      // Login admin
      const login = await jsonReq(baseUrl, '/api/admin/login', {
        method: 'POST',
        body: { password: 'StrongAdminPassword#2026' }
      });
      assert.equal(login.status, 200);
      assert.ok(login.data.token);
      const authHeader = { Authorization: `Bearer ${login.data.token}` };

      // Spoofed/non-image rejected 400
      const spoofed = await jsonReq(baseUrl, '/api/upload', {
        method: 'POST',
        headers: authHeader,
        body: { folder: 'products', productId: 'p999', dataUrl: `data:image/png;base64,${Buffer.from('not-a-png-payload').toString('base64')}` }
      });
      assert.equal(spoofed.status, 400);

      // Path traversal productId sanitized, WebP accepted 201 via supabase-storage
      const up1 = await jsonReq(baseUrl, '/api/upload', {
        method: 'POST',
        headers: authHeader,
        body: { folder: 'products', productId: '../../etc/passwd', name: '../img', dataUrl: VALID_WEBP }
      });
      assert.equal(up1.status, 201);
      assert.equal(up1.data.provider, 'supabase-storage');
      assert.equal(up1.data.bucket, 'product-media');
      assert.ok(up1.data.url.startsWith('https://mock-project.supabase.co/storage/v1/object/public/product-media/'));
      assert.equal(up1.data.path.includes('..'), false);
      assert.equal(mockSb.getStorageKeys('product-media').length, 1);

      // Retry exact same image -> deduplicated, still 1 file in storage!
      const upRetry = await jsonReq(baseUrl, '/api/upload', {
        method: 'POST',
        headers: authHeader,
        body: { folder: 'products', productId: '../../etc/passwd', name: '../img', dataUrl: VALID_WEBP }
      });
      assert.equal(upRetry.status, 201);
      assert.equal(upRetry.data.deduplicated, true);
      assert.equal(upRetry.data.url, up1.data.url);
      assert.equal(mockSb.getStorageKeys('product-media').length, 1);

      // Storage error -> returns 502 explicitly (never fake inline fallback when cloud storage fails)
      mockSb.setForceStorageError('Bucket unavailable');
      const failedUp = await jsonReq(baseUrl, '/api/upload', {
        method: 'POST',
        headers: authHeader,
        body: { folder: 'products', productId: 'p1000', dataUrl: VALID_PNG }
      });
      assert.equal(failedUp.status, 502);
      assert.equal(failedUp.data.ok, false);
    });
  });
});

test('U2. Admin product create, edit with image replacement + safe orphan cleanup, rollback protection & Firebase key sync', async () => {
  const mockSb = createMockSupabase();
  const mockFb = createMockFirebaseAdminDb({
    '12': {
      id: 'fb_prod_12',
      nameFR: 'Oud Royal Firebase',
      nameEN: 'Royal Oud',
      descFR: 'Description FR originale',
      descEN: 'Original EN description',
      price: 45000,
      stock: 7,
      catId: 'parfums',
      imgs: ['https://cdn.example.com/old-fb.jpg'],
      source: 'firebase'
    }
  });

  await withEnv({
    ADMIN_PASSWORD: 'StrongAdminPassword#2026',
    ADMIN_TOKEN_SECRET: 'test-secret-key-2026',
    SUPABASE_URL: 'https://mock-project.supabase.co',
    IMGBB_API_KEY: undefined
  }, async () => {
    await withIsolatedUploadServer({ supabaseClient: mockSb, firebaseAdminDb: mockFb }, async ({ baseUrl }) => {
      // Unauth write rejected 401
      const unauthWrite = await jsonReq(baseUrl, '/api/admin/products', {
        method: 'POST',
        body: { product: { id: 'p_unauth', nameFR: 'Test', price: 1000, imgs: [] } }
      });
      assert.equal(unauthWrite.status, 401);

      const login = await jsonReq(baseUrl, '/api/admin/login', {
        method: 'POST',
        body: { password: 'StrongAdminPassword#2026' }
      });
      const authHeader = { Authorization: `Bearer ${login.data.token}` };

      // 1. Create new product with uploaded image
      const img1 = await jsonReq(baseUrl, '/api/upload', {
        method: 'POST',
        headers: authHeader,
        body: { folder: 'products', productId: 'p_new_1', name: 'main', dataUrl: VALID_JPEG }
      });
      assert.equal(img1.status, 201);

      const createRes = await jsonReq(baseUrl, '/api/admin/products', {
        method: 'POST',
        headers: authHeader,
        body: {
          product: {
            id: 'p_new_1',
            nameFR: 'Parfum Ébène',
            nameEN: 'Ebony Perfume',
            descFR: 'Notes boisées',
            descEN: 'Woody notes',
            price: 35000,
            stock: 5,
            catId: 'parfums',
            volumes: [{ name: '50ml', price: 35000 }, { name: '100ml', price: 55000 }],
            imgs: [img1.data.url]
          }
        }
      });
      assert.equal(createRes.status, 200);
      assert.equal(createRes.data.savedToSupabase, true);
      assert.equal(createRes.data.savedToFirebase, false);
      assert.deepEqual(mockSb.getProduct('p_new_1').images, [img1.data.url]);
      assert.equal(mockSb.getProduct('p_new_1').title_en, 'Ebony Perfume');
      assert.equal(mockSb.getProduct('p_new_1').volumes.length, 2);

      // Another product also references img1.data.url -> shared URL must NOT be deleted when p_new_1 replaces it
      mockSb.seedProduct({ id: 'p_other_shared', title: 'Shared', images: [img1.data.url] });

      // 2. Replace p_new_1 image with img2, but DB write fails -> old product stays intact
      const img2 = await jsonReq(baseUrl, '/api/upload', {
        method: 'POST',
        headers: authHeader,
        body: { folder: 'products', productId: 'p_new_1', name: 'main2', dataUrl: VALID_PNG }
      });
      assert.equal(img2.status, 201);

      mockSb.setForceDbError('DB write timeout');
      const failedSave = await jsonReq(baseUrl, '/api/admin/products', {
        method: 'POST',
        headers: authHeader,
        body: {
          product: { id: 'p_new_1', nameFR: 'Parfum Ébène', price: 35000, stock: 5, imgs: [img2.data.url] },
          removedImageUrls: [img1.data.url]
        }
      });
      assert.equal(failedSave.status, 502);
      // Old product and shared image remain untouched!
      assert.deepEqual(mockSb.getProduct('p_new_1').images, [img1.data.url]);
      assert.equal(mockSb.getDeletedLog().length, 0);

      // 3. Retry save succeeds -> img1 kept because shared by p_other_shared!
      mockSb.setForceDbError(null);
      const okEdit = await jsonReq(baseUrl, '/api/admin/products', {
        method: 'POST',
        headers: authHeader,
        body: {
          product: { id: 'p_new_1', nameFR: 'Parfum Ébène', nameEN: 'Ebony Perfume', price: 35000, stock: 5, imgs: [img2.data.url] },
          removedImageUrls: [img1.data.url]
        }
      });
      assert.equal(okEdit.status, 200);
      assert.deepEqual(mockSb.getProduct('p_new_1').images, [img2.data.url]);
      assert.equal(mockSb.getDeletedLog().length, 0, 'Shared image referenced by another product must not be deleted');

      // 4. Now remove unshared img2 with img3 -> img2 IS safely deleted from Storage
      const img3 = await jsonReq(baseUrl, '/api/upload', {
        method: 'POST',
        headers: authHeader,
        body: { folder: 'products', productId: 'p_new_1', name: 'main3', dataUrl: VALID_WEBP }
      });
      const okEdit2 = await jsonReq(baseUrl, '/api/admin/products', {
        method: 'POST',
        headers: authHeader,
        body: {
          product: { id: 'p_new_1', nameFR: 'Parfum Ébène', price: 35000, stock: 5, imgs: [img3.data.url] },
          removedImageUrls: [img2.data.url]
        }
      });
      assert.equal(okEdit2.status, 200);
      assert.equal(mockSb.getDeletedLog().length, 1);
      assert.ok(mockSb.getDeletedLog()[0].startsWith('product-media/p_new_1/'));

      // 5. Firebase-source product updates exact Firebase RTDB key without duplicating into Supabase
      const fbUpdate = await jsonReq(baseUrl, '/api/admin/products', {
        method: 'POST',
        headers: authHeader,
        body: {
          product: {
            id: 'fb_prod_12',
            nameFR: 'Oud Royal Firebase',
            nameEN: 'Royal Oud',
            descFR: 'Description FR originale',
            descEN: 'Original EN description',
            price: 48000,
            stock: 7,
            catId: 'parfums',
            imgs: [img3.data.url],
            source: 'firebase'
          }
        }
      });
      assert.equal(fbUpdate.status, 200);
      assert.equal(fbUpdate.data.savedToFirebase, true);
      assert.equal(fbUpdate.data.savedToSupabase, false);
      assert.equal(mockFb.getAll()['12'].price, 48000);
      assert.deepEqual(mockFb.getAll()['12'].imgs, [img3.data.url]);
      assert.equal(Object.keys(mockFb.getAll()).length, 1);
      assert.equal(mockSb.getProduct('fb_prod_12'), null);

      // 6. Stock update & delete
      const stockRes = await jsonReq(baseUrl, '/api/admin/products/p_new_1/stock', {
        method: 'PATCH',
        headers: authHeader,
        body: { stock: 19 }
      });
      assert.equal(stockRes.status, 200);
      assert.equal(mockSb.getProduct('p_new_1').stock, 19);

      const delRes = await jsonReq(baseUrl, '/api/admin/products/p_new_1', {
        method: 'DELETE',
        headers: authHeader
      });
      assert.equal(delRes.status, 200);
      assert.equal(mockSb.getProduct('p_new_1'), null);
    });
  });
});

test('U3. Static regressions: no direct browser product-media upload and no failing Supabase signInWithPassword call', async () => {
  const indexHtml = await fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8');
  assert.equal(/signInWithPassword\s*\(/.test(indexHtml), false, 'index.html must not trigger /auth/v1/token?grant_type=password');
  assert.equal(/uploadSupabaseMedia\([^)]*['"]product-media['"]/.test(indexHtml), false, 'index.html must not upload product-media directly from browser');
  assert.equal(/SERVICE_ROLE/i.test(indexHtml), false, 'index.html must never reference SUPABASE_SERVICE_ROLE_KEY');
  assert.equal(indexHtml.includes('__emilCatalogFetchSeq'), true, 'index.html must protect against stale catalogue responses');
});
