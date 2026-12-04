import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';
import { createServer } from '../backend/server.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

function extractBetween(source, startMarker, endMarker, label) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `Missing start marker for ${label}: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `Missing end marker for ${label}: ${endMarker}`);
  return source.slice(start, end);
}

async function startIsolatedServer(options = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-rt-'));
  const promoStateFile = path.join(tmpDir, 'promo-state.json');
  const app = createServer({
    promoStateFile,
    disableRateLimit: true,
    allowUnsignedWebhookForTest: true,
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
    async cleanup() {
      if (typeof app.closeRealtimeClients === 'function') app.closeRealtimeClients();
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  };
}

async function setupAdmin(baseUrl, password = 'RealtimeTest!2026') {
  const statusRes = await fetch(`${baseUrl}/api/admin/auth/status`);
  const st = await statusRes.json();
  if (st.needsSetup) {
    const setupRes = await fetch(`${baseUrl}/api/admin/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password })
    });
    assert.equal(setupRes.status, 201);
  }
  const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password })
  });
  assert.equal(loginRes.status, 200);
  const json = await loginRes.json();
  assert.ok(json.token);
  return json.token;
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
          const next = { ...(cur && typeof cur === 'object' ? cur : {}), ...patch };
          setAt(p, next);
        },
        async remove() {
          setAt(p, null);
        }
      };
    }
  };
}

test('R1. SSE /api/realtime/events streams real-time updates on admin mutations without leaking sensitive keys', async () => {
  const ctx = await startIsolatedServer();
  try {
    const token = await setupAdmin(ctx.baseUrl);
    const receivedFrames = [];
    let connected = false;

    const sseReq = await new Promise((resolve, reject) => {
      const req = http.get(`${ctx.baseUrl}/api/realtime/events`, (res) => {
        assert.equal(res.statusCode, 200);
        assert.match(String(res.headers['content-type'] || ''), /text\/event-stream/i);
        res.setEncoding('utf8');
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk;
          if (buf.includes(': connected')) connected = true;
          const parts = buf.split('\n\n');
          buf = parts.pop() || '';
          for (const frame of parts) {
            const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
            if (dataLine) {
              receivedFrames.push(JSON.parse(dataLine.slice(6)));
            }
          }
        });
        resolve({ req, res });
      });
      req.on('error', reject);
    });

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(connected, true, 'SSE stream should emit initial connected comment');

    // 1) Public settings update -> should broadcast store_update
    const putSettings = await fetch(`${ctx.baseUrl}/api/store/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ value: { storeFR: 'Emil Realtime', updatedAt: new Date().toISOString() } })
    });
    assert.equal(putSettings.status, 200);

    // 2) Sensitive key update -> MUST NOT broadcast on public SSE stream
    const putSensitive = await fetch(`${ctx.baseUrl}/api/store/orders`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ value: [{ id: 'ORD-SECRET-1', phone: '+237600000000' }] })
    });
    assert.equal(putSensitive.status, 200);

    // 3) Promo free-delivery toggle -> should broadcast promo_update
    const togglePromo = await fetch(`${ctx.baseUrl}/api/admin/promo/free-delivery/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ enabled: true })
    });
    assert.equal(togglePromo.status, 200);

    await new Promise((r) => setTimeout(r, 80));
    sseReq.req.destroy();

    const settingsEvt = receivedFrames.find((f) => f.type === 'store_update' && f.key === 'settings');
    assert.ok(settingsEvt, 'SSE must emit store_update for settings');
    const promoEvt = receivedFrames.find((f) => f.type === 'promo_update');
    assert.ok(promoEvt, 'SSE must emit promo_update');
    const leakedOrders = receivedFrames.find((f) => f.key === 'orders' || JSON.stringify(f).includes('ORD-SECRET-1'));
    assert.equal(leakedOrders, undefined, 'Public SSE must never leak SENSITIVE_STORE_KEYS or PII');
  } finally {
    await ctx.cleanup();
  }
});

test('R2. Live Firebase RTDB overrides stale Supabase cache on readStoreValue and GET /api/store', async () => {
  const fakeFb = createFakeFirebaseRtdb({
    storedData: {
      settings: { storeFR: 'Version Firebase Officielle', updatedAt: '2026-12-04T10:00:00Z' },
      colors: { '--gold': '#E8C97A' }
    }
  });
  const staleSupabase = {
    from(table) {
      assert.equal(table, 'store_data');
      return {
        select() {
          return {
            eq(_col, key) {
              return {
                async maybeSingle() {
                  if (key === 'settings') {
                    return { data: { key: 'settings', value: { storeFR: 'Ancienne Copie Supabase' } }, error: null };
                  }
                  return { data: null, error: null };
                }
              };
            },
            async then(resolve) {
              resolve({
                data: [
                  { key: 'settings', value: { storeFR: 'Ancienne Copie Supabase' } },
                  { key: 'faqItems', value: [{ id: 'f1', fr: 'Question SB' }] }
                ],
                error: null
              });
            }
          };
        },
        upsert() {
          return { select() { return { async single() { return { data: {}, error: null }; } }; } };
        }
      };
    }
  };

  const ctx = await startIsolatedServer({
    firebaseAdminDb: fakeFb,
    supabaseClient: staleSupabase
  });
  try {
    const storeRes = await fetch(`${ctx.baseUrl}/api/store`);
    assert.equal(storeRes.status, 200);
    const json = await storeRes.json();
    assert.equal(json.ok, true);
    assert.equal(json.data.settings.storeFR, 'Version Firebase Officielle', 'Live Firebase RTDB must override stale Supabase cache');
    assert.equal(json.data.colors['--gold'], '#E8C97A');
    assert.equal(json.data.faqItems[0].fr, 'Question SB', 'Supabase-only keys remain merged gracefully');

    const singleRes = await fetch(`${ctx.baseUrl}/api/store/settings`);
    assert.equal(singleRes.status, 200);
    const singleJson = await singleRes.json();
    assert.equal(singleJson.value.storeFR, 'Version Firebase Officielle');
  } finally {
    await ctx.cleanup();
  }
});

test('R3. Tolerant lemil_lang normalization handles "fn", "fr", "en", and quoted JSON cleanly across all pages', async () => {
  const indexHtml = await fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8');
  const monCompteHtml = await fs.readFile(path.join(ROOT_DIR, 'mon-compte.html'), 'utf8');
  const concoursHtml = await fs.readFile(path.join(ROOT_DIR, 'concours.html'), 'utf8');
  const patchJs = await fs.readFile(path.join(ROOT_DIR, 'emil-patch.js'), 'utf8');
  const xmasJs = await fs.readFile(path.join(ROOT_DIR, 'christmas-theme.js'), 'utf8');

  // Verify index.html normalizeStoredLang + DB.get('lang') + cacheGet('lang') + inline hero readLang()
  const normBlock = extractBetween(indexHtml, 'function normalizeStoredLang(', 'function removeInlineImages(', 'normalizeStoredLang');
  const inlineReadLang = extractBetween(indexHtml, 'function readLang() {', 'function resolveBannerLocaleConfig(', 'inline readLang');

  const store = new Map([['lemil_lang', 'fn']]);
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v))
  };
  const warnings = [];
  const ctx = {
    PREFIX: 'lemil_',
    localStorage,
    console: { warn: (...args) => warnings.push(args.join(' ')) }
  };
  vm.createContext(ctx);
  vm.runInContext(`${normBlock}\n${inlineReadLang}\nvar DB = { get(k, d) { const v = localStorage.getItem('lemil_' + k); if (k === 'lang') { if (!v) return d || 'fr'; const n = normalizeStoredLang(v); if (v !== JSON.stringify(n)) localStorage.setItem('lemil_lang', JSON.stringify(n)); return n; } return v ? JSON.parse(v) : d; } };`, ctx);

  assert.equal(ctx.readLang(), 'fr', 'Hero inline readLang must tolerate "fn" without throwing');
  assert.equal(ctx.cacheGet('lang', 'fr'), 'fr', 'cacheGet must normalize "fn" to "fr"');
  assert.equal(store.get('lemil_lang'), '"fr"', 'cacheGet must repair corrupted "fn" into valid JSON "fr"');

  for (const [raw, expected] of [['en', 'en'], ['"en"', 'en'], ['fr', 'fr'], ['"fr"', 'fr'], ['fn', 'fr'], ['{bad', 'fr']]) {
    store.set('lemil_lang', raw);
    assert.equal(ctx.DB.get('lang', 'fr'), expected);
    assert.equal(ctx.readLang(), expected);
  }
  assert.equal(warnings.length, 0, 'Zero console warnings allowed when parsing lemil_lang="fn" or malformed values');

  for (const [label, src] of [['mon-compte.html', monCompteHtml], ['concours.html', concoursHtml], ['emil-patch.js', patchJs]]) {
    assert.match(src, /function readSafeLang\(/, `${label} must define readSafeLang()`);
  }
  const xmasLangFn = extractBetween(xmasJs, 'function readCurrentLang() {', 'function parseDateInTz(', 'christmas readCurrentLang');
  const xmasStore = new Map([['lemil_lang', 'fn']]);
  const xmasCtx = {
    window: {},
    localStorage: { getItem: (k) => (xmasStore.has(k) ? xmasStore.get(k) : null) }
  };
  vm.createContext(xmasCtx);
  vm.runInContext(xmasLangFn, xmasCtx);
  assert.equal(xmasCtx.readCurrentLang(), 'fr');
  xmasStore.set('lemil_lang', '"en"');
  assert.equal(xmasCtx.readCurrentLang(), 'en');
});

test('R4. OneSignalSDKWorker.js registers top-level synchronous message listener before importScripts', async () => {
  const swSrc = await fs.readFile(path.join(ROOT_DIR, 'OneSignalSDKWorker.js'), 'utf8');
  const registered = new Map();
  let importScriptsCalls = 0;
  let listenerRegisteredBeforeImport = false;
  let delayedSdkHandlerCalledWith = null;

  const selfMock = {
    addEventListener(type, fn, opts) {
      if (!registered.has(type)) registered.set(type, []);
      registered.get(type).push({ fn, opts });
    }
  };
  const ctx = {
    self: selfMock,
    addEventListener: selfMock.addEventListener,
    importScripts() {
      importScriptsCalls += 1;
      listenerRegisteredBeforeImport = registered.has('message');
      // Simulate OneSignal SDK registering its own message handler asynchronously during importScripts
      ctx.self.addEventListener('message', (ev) => {
        delayedSdkHandlerCalledWith = ev.data;
      });
    }
  };
  vm.createContext(ctx);
  vm.runInContext(swSrc, ctx);

  assert.equal(importScriptsCalls, 1, 'importScripts should run once');
  assert.equal(listenerRegisteredBeforeImport, true, 'message listener MUST be registered on initial top-level evaluation before importScripts');
  assert.equal(registered.get('message').length, 1, 'Top-level wrapper must register single synchronous native message listener');

  // Verify buffered message before SDK handler doesn't crash and forwards once ready
  registered.get('message')[0].fn({ data: { ping: 'early' } });
  assert.equal(delayedSdkHandlerCalledWith?.ping, 'early', 'Queued early message must forward to OneSignal listener');
});

test('R5. Hero video has single canonical applyHeroVideo(), layered scrim/fallback, error recovery, and reduced-motion pause', async () => {
  const html = await fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8');

  const applyMatches = html.match(/function applyHeroVideo\s*\(/g) || [];
  assert.equal(applyMatches.length, 1, 'Index.html must have exactly ONE applyHeroVideo() definition');
  assert.match(html, /id="hero-video-fallback"/, 'Hero must contain #hero-video-fallback backdrop');
  assert.match(html, /id="hero-video-overlay"/, 'Hero must contain #hero-video-overlay contrast scrim');
  assert.match(html, /#hero\.is-video-active #hero-video-overlay\{opacity:1\}/, 'CSS must activate scrim when .is-video-active is set');
  assert.match(html, /body #hero\.is-video-active #xmas-hero-backdrop \.xmas-hero-bg-img\{opacity:0!important\}/, 'CSS must coordinate Christmas hero image with active Hero video');

  const fnCode = extractBetween(html, 'function applyHeroVideo() {', '// ── COUNTDOWN FIX', 'applyHeroVideo');

  const mkNode = () => ({
    style: {},
    attrs: new Map(),
    classes: new Set(),
    paused: false,
    loaded: 0,
    played: 0,
    classList: {
      add(c) { this._owner.classes.add(c); },
      remove(c) { this._owner.classes.delete(c); },
      toggle(c, f) { if (f) this._owner.classes.add(c); else this._owner.classes.delete(c); },
      contains(c) { return this._owner.classes.has(c); }
    },
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; },
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    removeAttribute(k) { this.attrs.delete(k); },
    load() { this.loaded += 1; },
    pause() { this.paused = true; },
    play() { this.played += 1; return Promise.resolve(); }
  });

  const runHeroTest = (reducedMotion) => {
    const hero = mkNode(); hero.classList._owner = hero;
    const video = mkNode(); video.classList._owner = video;
    const overlay = mkNode(); overlay.classList._owner = overlay;
    const ftMap = {
      'ft_ft-video-enabled': true,
      'ft_hero-video-url': 'https://cdn.example.com/hero.mp4',
      'ft_hero-video-opacity': '0.55'
    };

    const ctx = {
      FT: {
        bool: (k, d) => (Object.prototype.hasOwnProperty.call(ftMap, 'ft_' + k) ? ftMap['ft_' + k] : d),
        get: (k) => (Object.prototype.hasOwnProperty.call(ftMap, 'ft_' + k) ? ftMap['ft_' + k] : null)
      },
      window: { matchMedia: () => ({ matches: reducedMotion }) },
      document: {
        getElementById: (id) => (id === 'hero' ? hero : id === 'hero-video-bg' ? video : id === 'hero-video-overlay' ? overlay : null)
      }
    };
    vm.createContext(ctx);
    vm.runInContext(fnCode, ctx);
    ctx.applyHeroVideo();
    return { ctx, hero, video, overlay, ftMap };
  };

  // Normal motion: video active, overlay visible, autoplay + play called
  const normal = runHeroTest(false);
  assert.equal(normal.hero.classes.has('is-video-active'), true);
  assert.equal(normal.overlay.style.opacity, '1');
  assert.equal(normal.video.style.display, 'block');
  assert.equal(normal.video.style.objectFit, 'cover');
  assert.equal(normal.video.style.opacity, '0.55');
  assert.equal(normal.video.autoplay, true);
  assert.equal(normal.video.played, 1);

  // Video error -> graceful fallback restores #hero-video-fallback cleanly
  assert.equal(typeof normal.video.onerror, 'function');
  normal.video.onerror();
  assert.equal(normal.hero.classes.has('is-video-active'), false);
  assert.equal(normal.video.style.display, 'none');
  assert.equal(normal.overlay.style.opacity, '0');

  // Reduced motion -> paused, no autoplay
  const reduced = runHeroTest(true);
  assert.equal(reduced.video.autoplay, false);
  assert.equal(reduced.video.paused, true);
  assert.equal(reduced.video.played, 0);
});

test('R6. Media/data separation patches price/name in place without replacing existing <img> nodes', async () => {
  const html = await fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8');
  const patchCode = extractBetween(html, 'function patchProductCardInPlace(', '// HOME PAGE', 'patchOrRenderProductGrid');

  const createImgNode = (src) => ({ tagName: 'IMG', src, marker: Symbol('stable-img') });
  const createCard = (id, imgSrc, priceText) => {
    const imgNode = createImgNode(imgSrc);
    const priceNode = { textContent: priceText };
    const nameNode = { textContent: 'Parfum Initial' };
    const descNode = { textContent: 'Desc' };
    const catNode = { textContent: 'Parfums' };
    return {
      dataset: { productId: id, productImg: imgSrc },
      classList: { contains: (c) => c === 'product-card' },
      firstChild: imgNode,
      imgNode,
      priceNode,
      nameNode,
      querySelector(sel) {
        if (sel === '.product-price') return priceNode;
        if (sel === '.product-name') return nameNode;
        if (sel === '.product-desc') return descNode;
        if (sel === '.product-cat') return catNode;
        return null;
      }
    };
  };

  const card1 = createCard('p1', 'https://cdn.example.com/p1.jpg', '25 000 FCFA');
  card1.insertBefore = () => {};
  const originalImgRef = card1.imgNode;
  let fullInnerHtmlWrites = 0;
  const grid = {
    children: [card1],
    set innerHTML(_v) { fullInnerHtmlWrites += 1; }
  };

  const ctx = {
    products: [{ id: 'p1', catId: 'c1', nameFR: 'Parfum Maj', price: 32000, imgs: ['https://cdn.example.com/p1.jpg'] }],
    window: {},
    document: { createElement: (tag) => ({ tagName: tag.toUpperCase(), className: '', textContent: '' }) },
    PRODUCT_IMAGE_FALLBACK: 'fallback',
    getCat: () => ({ id: 'c1', nameFR: 'Parfums' }),
    catName: (c) => c.nameFR,
    prodName: (p) => p.nameFR,
    prodDesc: () => 'Desc Maj',
    fmt: (n) => `${n} FCFA`,
    t: (k) => k,
    esc: (v) => String(v),
    getProductDisplayImage: (p) => p.imgs[0],
    renderProductCard: () => '<div>rebuilt</div>'
  };
  vm.createContext(ctx);
  vm.runInContext(patchCode, ctx);

  const wasPatched = ctx.patchOrRenderProductGrid(grid, ctx.products, 0);
  assert.equal(wasPatched, true, 'Grid with identical product ID and image URL must patch in place');
  assert.equal(fullInnerHtmlWrites, 0, 'grid.innerHTML must NOT be rewritten on price/name update');
  assert.equal(card1.imgNode, originalImgRef, 'Existing <img> element must remain untouched without re-download');
  assert.equal(card1.priceNode.textContent, '32000 FCFA');
  assert.equal(card1.nameNode.textContent, 'Parfum Maj');
});

test('R7. Strict SSE public allowlist blocks non-allowlisted keys/events/fields and API routes enforce no-store caching', async () => {
  const ctx = await startIsolatedServer();
  try {
    const token = await setupAdmin(ctx.baseUrl);
    const receivedFrames = [];

    const sseReq = await new Promise((resolve, reject) => {
      const req = http.get(`${ctx.baseUrl}/api/realtime/events`, (res) => {
        assert.equal(res.statusCode, 200);
        assert.match(String(res.headers['cache-control'] || ''), /no-cache/i);
        res.setEncoding('utf8');
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk;
          const parts = buf.split('\n\n');
          buf = parts.pop() || '';
          for (const frame of parts) {
            const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
            if (dataLine) receivedFrames.push(JSON.parse(dataLine.slice(6)));
          }
        });
        resolve({ req, res });
      });
      req.on('error', reject);
    });

    await new Promise((r) => setTimeout(r, 40));

    // Attempt forbidden/non-allowlisted events, keys, and extra fields directly via hub
    ctx.app.broadcastRealtimeEvent({ type: 'admin_internal_event', key: 'settings', secret: 'leak' });
    ctx.app.broadcastRealtimeEvent({ type: 'store_update', key: 'videoLibrary', action: 'upsert' });
    ctx.app.broadcastRealtimeEvent({ type: 'store_update', key: 'unknownCustomKey', action: 'upsert' });
    ctx.app.broadcastRealtimeEvent({ type: 'store_update', key: 'orders', action: 'upsert' });
    ctx.app.broadcastRealtimeEvent({
      type: 'products_update',
      id: 'PROD-INTERNAL',
      keys: ['secret'],
      action: 'evil_action',
      value: { price: 1 },
      extra: 'leak'
    });

    // Put non-allowlisted key via HTTP API
    const putVideoLib = await fetch(`${ctx.baseUrl}/api/store/videoLibrary`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ value: [{ id: 'v1', name: 'PrivateDraft' }] })
    });
    assert.equal(putVideoLib.status, 200);

    // Put allowlisted key via HTTP API
    const putColors = await fetch(`${ctx.baseUrl}/api/store/colors`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ value: { '--gold': '#D4AF37' } })
    });
    assert.equal(putColors.status, 200);

    await new Promise((r) => setTimeout(r, 80));
    sseReq.req.destroy();

    assert.equal(
      receivedFrames.some((f) => f.type === 'admin_internal_event' || f.key === 'videoLibrary' || f.key === 'unknownCustomKey' || f.key === 'orders'),
      false,
      'Non-allowlisted event types and store keys must NEVER be emitted on /api/realtime/events'
    );

    const prodEvt = receivedFrames.find((f) => f.type === 'products_update');
    assert.ok(prodEvt, 'Allowlisted products_update should be emitted');
    assert.equal(prodEvt.id, undefined, 'Product internal id must not be forwarded');
    assert.equal(prodEvt.keys, undefined, 'keys array must not be forwarded');
    assert.equal(prodEvt.value, undefined, 'raw value must not be forwarded');
    assert.equal(prodEvt.extra, undefined, 'extra fields must not be forwarded');
    assert.equal(prodEvt.action, undefined, 'non-allowlisted action must be stripped');

    const colorsEvt = receivedFrames.find((f) => f.type === 'store_update' && f.key === 'colors');
    assert.ok(colorsEvt, 'Allowlisted colors store_update should be emitted');
    assert.deepEqual(Object.keys(colorsEvt).sort(), ['action', 'key', 'seq', 'ts', 'type']);

    // Verify Cache-Control: no-store on all dynamic public API routes
    for (const apiPath of [
      '/api/store',
      '/api/store/settings',
      '/api/delivery-pricing',
      '/api/reviews',
      '/api/concours/public',
      '/api/account/public-config'
    ]) {
      const res = await fetch(`${ctx.baseUrl}${apiPath}`);
      assert.equal(res.status, 200, `${apiPath} should respond 200`);
      const cc = String(res.headers.get('cache-control') || '');
      assert.match(cc, /no-store/i, `${apiPath} must return Cache-Control containing no-store (got: ${cc})`);
    }
  } finally {
    await ctx.cleanup();
  }
});
