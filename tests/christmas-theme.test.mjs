import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createServer } from '../backend/server.js';
import {
  computeChristmasEffectiveState,
  parseDateInTimeZone,
  DEFAULT_CHRISTMAS_THEME
} from '../backend/christmas-theme-service.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

async function startTestServer(options = {}) {
  const tmpDir = options.tmpDir || (await fs.mkdtemp(path.join(os.tmpdir(), 'emil-xmas-')));
  const ownsTmpDir = !options.tmpDir;
  const promoStateFile = path.join(tmpDir, 'promo-state.json');
  const app = createServer({
    promoStateFile,
    adminPassword: options.adminPassword || 'TestAdmin2026!',
    disableRateLimit: true,
    ...options
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    tmpDir,
    async close() {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      if (ownsTmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
    }
  };
}

async function loginAdmin(baseUrl, password = 'TestAdmin2026!') {
  let res = await fetch(`${baseUrl}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password })
  });
  let json = await res.json();
  if (res.status === 428) {
    res = await fetch(`${baseUrl}/api/admin/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password })
    });
    json = await res.json();
    assert.equal(res.status, 201);
  } else {
    assert.equal(res.status, 200);
  }
  assert.ok(json.token, 'Expected admin JWT token');
  return json.token;
}

test('X1. Default theme is disabled, admin endpoints reject unauthenticated access & draft is hidden from /api/store', async () => {
  assert.equal(DEFAULT_CHRISTMAS_THEME.enabled, false);
  const srv = await startTestServer();
  try {
    const pubTheme = await (await fetch(`${srv.baseUrl}/api/christmas-theme`)).json();
    assert.equal(pubTheme.ok, true);
    assert.equal(pubTheme.isActiveNow, false);

    const endpoints = [
      ['GET', '/api/admin/christmas-theme'],
      ['PUT', '/api/admin/christmas-theme/draft'],
      ['POST', '/api/admin/christmas-theme/publish'],
      ['POST', '/api/admin/christmas-theme/restore-normal'],
      ['POST', '/api/admin/christmas-theme/discard-draft']
    ];
    for (const [method, endpoint] of endpoints) {
      const res = await fetch(`${srv.baseUrl}${endpoint}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: method === 'GET' ? undefined : JSON.stringify({})
      });
      assert.equal(res.status, 401, `${method} ${endpoint} must require admin auth`);
    }

    const draftStoreRes = await fetch(`${srv.baseUrl}/api/store/christmasThemeDraft`);
    assert.equal(draftStoreRes.status, 401, '/api/store/christmasThemeDraft must require admin auth');

    const storeRes = await fetch(`${srv.baseUrl}/api/store`);
    const storeJson = await storeRes.json();
    assert.equal(storeRes.status, 200);
    assert.equal(
      Object.prototype.hasOwnProperty.call(storeJson.data || {}, 'christmasThemeDraft'),
      false,
      'Anonymous /api/store must never expose christmasThemeDraft'
    );
  } finally {
    await srv.close();
  }
});

test('X2. Draft isolation, bilingual customization, publish sync, concurrency conflict & server restart persistence', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-xmas-persist-'));
  let srv = await startTestServer({ tmpDir });
  try {
    const token = await loginAdmin(srv.baseUrl);
    const initialRes = await fetch(`${srv.baseUrl}/api/admin/christmas-theme`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const initialData = await initialRes.json();
    assert.equal(initialRes.status, 200);
    assert.equal(initialData.hasUnpublishedChanges, false);
    const v1 = initialData.draft.version;

    // 1) Save draft with FR/EN changes, element toggles, custom colors & product badge assignment
    const nextDraft = {
      ...initialData.draft,
      enabled: true,
      animationsEnabled: false,
      elements: {
        ...initialData.draft.elements,
        snowflakes: false,
        garlands: true,
        productBadges: true
      },
      style: {
        ...initialData.draft.style,
        accentColor: '#D4AF37',
        intensity: 'subtle'
      },
      heroBanner: {
        ...initialData.draft.heroBanner,
        fr: {
          ...initialData.draft.heroBanner.fr,
          title: 'Collection Féerie de Douala',
          ctaLabel: 'Voir la sélection Noël'
        },
        en: {
          ...initialData.draft.heroBanner.en,
          title: 'Douala Winter Gold Collection',
          ctaLabel: 'Shop Holiday Selection'
        }
      },
      productAssignments: {
        prod_oud_royal: {
          badgeKey: 'ideal_gift',
          customFR: 'Coup de Cœur Noël',
          customEN: 'Holiday Favorite'
        }
      }
    };

    const saveDraftRes = await fetch(`${srv.baseUrl}/api/admin/christmas-theme/draft`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ expectedVersion: v1, draft: nextDraft })
    });
    const savedDraftJson = await saveDraftRes.json();
    assert.equal(saveDraftRes.status, 200);
    assert.equal(savedDraftJson.ok, true);
    assert.equal(savedDraftJson.hasUnpublishedChanges, true);
    assert.equal(savedDraftJson.draft.version, v1 + 1);

    // Public site MUST NOT see unpublished draft!
    const publicBeforeRes = await fetch(`${srv.baseUrl}/api/christmas-theme`);
    const publicBefore = await publicBeforeRes.json();
    assert.equal(publicBefore.theme.heroBanner.fr.title, DEFAULT_CHRISTMAS_THEME.heroBanner.fr.title);
    assert.equal(publicBefore.theme.animationsEnabled, true);

    // 2) Concurrent save with stale expectedVersion v1 MUST return HTTP 409 Conflict
    const conflictRes = await fetch(`${srv.baseUrl}/api/admin/christmas-theme/draft`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ expectedVersion: v1, draft: nextDraft })
    });
    const conflictJson = await conflictRes.json();
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictJson.code, 'VERSION_CONFLICT');

    // 3) Discard draft test? Wait: first test publish directly!
    const pubRes = await fetch(`${srv.baseUrl}/api/admin/christmas-theme/publish`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ expectedVersion: savedDraftJson.draft.version })
    });
    const pubJson = await pubRes.json();
    assert.equal(pubRes.status, 200);
    assert.equal(pubJson.hasUnpublishedChanges, false);

    const publicAfterRes = await fetch(`${srv.baseUrl}/api/christmas-theme`);
    const publicAfter = await publicAfterRes.json();
    assert.equal(publicAfter.isActiveNow, true);
    assert.equal(publicAfter.theme.heroBanner.fr.title, 'Collection Féerie de Douala');
    assert.equal(publicAfter.theme.heroBanner.en.title, 'Douala Winter Gold Collection');
    assert.equal(publicAfter.theme.elements.snowflakes, false);
    assert.equal(publicAfter.theme.animationsEnabled, false);
    assert.equal(publicAfter.theme.style.accentColor, '#D4AF37');
    assert.equal(publicAfter.theme.productAssignments.prod_oud_royal.customFR, 'Coup de Cœur Noël');

    // 4) Restart server & verify persistence
    await srv.close();
    srv = await startTestServer({ tmpDir });

    const publicAfterRestartRes = await fetch(`${srv.baseUrl}/api/christmas-theme`);
    const publicAfterRestart = await publicAfterRestartRes.json();
    assert.equal(publicAfterRestartRes.status, 200);
    assert.equal(publicAfterRestart.theme.heroBanner.fr.title, 'Collection Féerie de Douala');
    assert.equal(publicAfterRestart.theme.productAssignments.prod_oud_royal.badgeKey, 'ideal_gift');

    // 5) Test discard draft after making an unsaved draft edit, then test restore-normal
    const token2 = await loginAdmin(srv.baseUrl);
    const adminCheck = await (await fetch(`${srv.baseUrl}/api/admin/christmas-theme`, {
      headers: { Authorization: `Bearer ${token2}` }
    })).json();
    const editRes = await fetch(`${srv.baseUrl}/api/admin/christmas-theme/draft`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token2}` },
      body: JSON.stringify({
        expectedVersion: adminCheck.draft.version,
        draft: { ...adminCheck.draft, heroBanner: { ...adminCheck.draft.heroBanner, fr: { ...adminCheck.draft.heroBanner.fr, title: 'Brouillon Temporaire' } } }
      })
    });
    const editJson = await editRes.json();
    assert.equal(editJson.hasUnpublishedChanges, true);

    const discardRes = await fetch(`${srv.baseUrl}/api/admin/christmas-theme/discard-draft`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token2}` },
      body: JSON.stringify({})
    });
    const discardJson = await discardRes.json();
    assert.equal(discardRes.status, 200);
    assert.equal(discardJson.hasUnpublishedChanges, false);
    assert.equal(discardJson.draft.heroBanner.fr.title, 'Collection Féerie de Douala');

    // Restore normal theme in one click
    const restoreRes = await fetch(`${srv.baseUrl}/api/admin/christmas-theme/restore-normal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token2}` },
      body: JSON.stringify({ expectedVersion: discardJson.draft.version })
    });
    const restoreJson = await restoreRes.json();
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreJson.effective.isActiveNow, false);
    assert.equal(restoreJson.effective.scheduleStatus, 'disabled');

    const publicRestored = await (await fetch(`${srv.baseUrl}/api/christmas-theme`)).json();
    assert.equal(publicRestored.isActiveNow, false);
  } finally {
    await srv.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('X3. Scheduling & Africa/Douala timezone evaluation + invalid date range rejection', async () => {
  // Africa/Douala is UTC+1 -> 2026-12-20T10:00 in Africa/Douala === 2026-12-20T09:00:00Z
  const parsedDouala = parseDateInTimeZone('2026-12-20T10:00', 'Africa/Douala');
  assert.equal(parsedDouala, Date.parse('2026-12-20T09:00:00Z'));

  const scheduledTheme = {
    ...DEFAULT_CHRISTMAS_THEME,
    enabled: false,
    schedule: {
      autoActivate: true,
      autoDeactivate: true,
      startAt: '2026-12-20T10:00',
      endAt: '2027-01-05T23:00',
      timezone: 'Africa/Douala'
    }
  };

  // Before start -> scheduled (inactive)
  const before = computeChristmasEffectiveState(scheduledTheme, Date.parse('2026-12-20T08:59:00Z'));
  assert.equal(before.isActiveNow, false);
  assert.equal(before.scheduleStatus, 'scheduled');

  // Inside window -> scheduled_active (active)
  const during = computeChristmasEffectiveState(scheduledTheme, Date.parse('2026-12-20T09:05:00Z'));
  assert.equal(during.isActiveNow, true);
  assert.equal(during.scheduleStatus, 'scheduled_active');

  // After end -> expired (auto deactivated)
  const after = computeChristmasEffectiveState(scheduledTheme, Date.parse('2027-01-05T22:01:00Z'));
  assert.equal(after.isActiveNow, false);
  assert.equal(after.scheduleStatus, 'expired');

  // Backend rejects endAt <= startAt with HTTP 400
  const srv = await startTestServer();
  try {
    const token = await loginAdmin(srv.baseUrl);
    const badRes = await fetch(`${srv.baseUrl}/api/admin/christmas-theme/draft`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        draft: {
          schedule: {
            autoActivate: true,
            autoDeactivate: true,
            startAt: '2026-12-25T10:00',
            endAt: '2026-12-24T10:00',
            timezone: 'Africa/Douala'
          }
        }
      })
    });
    assert.equal(badRes.status, 400);
  } finally {
    await srv.close();
  }
});

test('X4. Christmas static assets & upload folder allowlist work', async () => {
  const srv = await startTestServer();
  try {
    const heroAssetRes = await fetch(`${srv.baseUrl}/assets/christmas/hero-noel.jpg`);
    assert.equal(heroAssetRes.status, 200);
    assert.match(String(heroAssetRes.headers.get('content-type') || ''), /image\/jpeg/i);

    const coffretAssetRes = await fetch(`${srv.baseUrl}/assets/christmas/coffret-noel.jpg`);
    assert.equal(coffretAssetRes.status, 200);

    // Test invalid upload rejection on folder: 'christmas'
    const token = await loginAdmin(srv.baseUrl);
    const badUpload = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ folder: 'christmas', dataUrl: 'data:image/png;base64,invalid', name: 'bad.png' })
    });
    assert.equal(badUpload.status, 400);
  } finally {
    await srv.close();
  }
});

test('X5. Frontend DOM structure, zero native dialogs & bilingual product badge rendering in isolated VM', async () => {
  const [indexHtml, concoursHtml, compteHtml, xmasJs] = await Promise.all([
    fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8'),
    fs.readFile(path.join(ROOT_DIR, 'concours.html'), 'utf8'),
    fs.readFile(path.join(ROOT_DIR, 'mon-compte.html'), 'utf8'),
    fs.readFile(path.join(ROOT_DIR, 'christmas-theme.js'), 'utf8')
  ]);

  assert.match(indexHtml, /data-section="christmas-manager"/);
  assert.match(indexHtml, /id="admin-christmas-manager"/);
  assert.match(indexHtml, /id="xmas-hero-edition-card"/);
  assert.match(indexHtml, /id="xmas-preview-modal"/);
  assert.match(indexHtml, /id="xmas-concours-highlight"/);
  assert.match(indexHtml, /src="christmas-theme\.js"/);
  assert.match(concoursHtml, /src="christmas-theme\.js"/);
  assert.match(compteHtml, /src="christmas-theme\.js"/);

  // Zero alert / confirm / prompt in christmas-theme.js
  assert.equal(/\b(alert|confirm|prompt)\s*\(/.test(xmasJs), false, 'christmas-theme.js must not call native alert/confirm/prompt');

  // Execute christmas-theme.js in isolated sandbox to verify bilingual badge & DOM state behavior
  const bodyClasses = new Set();
  const body = {
    classList: {
      toggle(cls, force) {
        if (force) bodyClasses.add(cls);
        else bodyClasses.delete(cls);
      },
      contains(cls) {
        return bodyClasses.has(cls);
      }
    },
    appendChild() {}
  };
  const sandbox = {
    window: null,
    document: {
      readyState: 'complete',
      body,
      head: { appendChild() {} },
      documentElement: { style: { setProperty() {} } },
      getElementById: () => null,
      querySelector: () => null,
      createElement: () => ({ style: {}, dataset: {}, setAttribute() {} }),
      addEventListener() {}
    },
    localStorage: { getItem: () => '"fr"' },
    location: { search: '', origin: 'http://127.0.0.1:3000' },
    fetch: async () => ({ ok: false, async json() { return null; } }),
    lang: 'fr',
    setTimeout,
    clearTimeout,
    URLSearchParams,
    Intl,
    Date,
    console,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {} })
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(xmasJs, sandbox);

  sandbox.applyChristmasTheme({
    ...DEFAULT_CHRISTMAS_THEME,
    enabled: true,
    productAssignments: {
      p_custom: { badgeKey: 'ideal_gift', customFR: 'Coffret Prestige', customEN: 'Prestige Gift' }
    }
  }, { isActiveNow: true, rerenderCatalog: false });

  assert.equal(body.classList.contains('emil-xmas-active'), true);
  assert.equal(body.classList.contains('xmas-el-garlands'), true);

  const badgeFr = sandbox.window.renderChristmasProductBadge({ id: 'p_custom', type: 'single' }, 10);
  assert.match(badgeFr, /Coffret Prestige/);

  sandbox.lang = 'en';
  const badgeEn = sandbox.window.renderChristmasProductBadge({ id: 'p_custom', type: 'single' }, 10);
  assert.match(badgeEn, /Prestige Gift/);

  // Auto bundle highlight in EN
  const bundleBadgeEn = sandbox.window.renderChristmasProductBadge({ id: 'p_pack', type: 'bundle' }, 10);
  assert.match(bundleBadgeEn, /Gift Idea/);

  // Restoring disabled theme suppresses all product badges
  sandbox.applyChristmasTheme({ ...DEFAULT_CHRISTMAS_THEME, enabled: false }, { isActiveNow: false, rerenderCatalog: false });
  assert.equal(body.classList.contains('emil-xmas-active'), false);
  assert.equal(sandbox.window.renderChristmasProductBadge({ id: 'p_custom', type: 'single' }, 0), '');
});

test('X6. Cloud dual-sync (Supabase + Firebase), degraded Supabase fallback, split-brain coherence, upload & Render API fallback', async () => {
  const supaKv = new Map();
  const fbKv = new Map();
  let failSupabase = false;

  const mockSupabaseClient = {
    from() {
      return {
        select() {
          return {
            eq(_col, key) {
              return {
                async maybeSingle() {
                  if (failSupabase) throw new TypeError('fetch failed');
                  const val = supaKv.get(key);
                  return { data: val !== undefined ? { key, value: val } : null, error: null };
                }
              };
            },
            limit(n) {
              return {
                async then(resolve) {
                  if (failSupabase) return resolve({ data: null, error: new TypeError('fetch failed') });
                  const rows = [...supaKv.entries()].slice(0, n).map(([key, value]) => ({ key, value }));
                  return resolve({ data: rows, error: null });
                }
              };
            },
            async then(resolve) {
              if (failSupabase) return resolve({ data: null, error: new TypeError('fetch failed') });
              const rows = [...supaKv.entries()].map(([key, value]) => ({ key, value, updated_at: new Date().toISOString() }));
              return resolve({ data: rows, error: null });
            }
          };
        },
        upsert(record) {
          return {
            select() {
              return {
                async single() {
                  if (failSupabase) throw new TypeError('fetch failed');
                  supaKv.set(record.key, record.value);
                  return { data: record, error: null };
                }
              };
            }
          };
        }
      };
    },
    storage: {
      from(bucket) {
        return {
          async upload(objectPath) {
            return { data: { path: `${bucket}/${objectPath}` }, error: null };
          },
          getPublicUrl(objectPath) {
            return { data: { publicUrl: `https://example.supabase.co/storage/v1/object/public/${bucket}/${objectPath}` } };
          }
        };
      }
    }
  };

  const mockFirebaseAdminDb = {
    ref(refPath) {
      return {
        async once() {
          if (refPath === 'storedData') {
            return { val: () => Object.fromEntries(fbKv.entries()) };
          }
          const key = refPath.replace(/^storedData\//, '');
          return { val: () => (fbKv.has(key) ? fbKv.get(key) : null) };
        },
        async set(val) {
          const key = refPath.replace(/^storedData\//, '');
          fbKv.set(key, val);
        }
      };
    }
  };

  const srv = await startTestServer({
    supabaseClient: mockSupabaseClient,
    firebaseAdminDb: mockFirebaseAdminDb
  });

  try {
    const token = await loginAdmin(srv.baseUrl);

    // 1) Valid publish writes identically to both Supabase and Firebase
    const pub1 = await fetch(`${srv.baseUrl}/api/admin/christmas-theme/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        expectedVersion: 1,
        draft: { ...DEFAULT_CHRISTMAS_THEME, enabled: true, heroBanner: { ...DEFAULT_CHRISTMAS_THEME.heroBanner, fr: { ...DEFAULT_CHRISTMAS_THEME.heroBanner.fr, title: 'Sync v1' } } }
      })
    });
    const pub1Json = await pub1.json();
    assert.equal(pub1.status, 200);
    assert.equal(pub1Json.persistence.supabase, true);
    assert.equal(pub1Json.persistence.firebase, true);
    assert.equal(supaKv.get('christmasThemePublished')?.heroBanner?.fr?.title, 'Sync v1');
    assert.equal(fbKv.get('christmasThemePublished')?.heroBanner?.fr?.title, 'Sync v1');

    const adm1 = await (await fetch(`${srv.baseUrl}/api/admin/christmas-theme`, {
      headers: { Authorization: `Bearer ${token}` }
    })).json();
    assert.equal(adm1.storageHealth.coherent, true);

    // 2) Simulate Supabase temporary outage -> degrades cleanly to Firebase
    failSupabase = true;
    const pub2 = await fetch(`${srv.baseUrl}/api/admin/christmas-theme/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        expectedVersion: pub1Json.draft.version,
        draft: { ...pub1Json.draft, heroBanner: { ...pub1Json.draft.heroBanner, fr: { ...pub1Json.draft.heroBanner.fr, title: 'Firebase Only v2' } } }
      })
    });
    const pub2Json = await pub2.json();
    assert.equal(pub2.status, 200);
    assert.equal(pub2Json.persistence.supabase, false);
    assert.equal(pub2Json.persistence.firebase, true);
    assert.equal(fbKv.get('christmasThemePublished')?.heroBanner?.fr?.title, 'Firebase Only v2');

    // 3) Supabase comes back online with stale v1 -> admin storageHealth flags incoherence & selects newer v2
    failSupabase = false;
    const admSplit = await (await fetch(`${srv.baseUrl}/api/admin/christmas-theme`, {
      headers: { Authorization: `Bearer ${token}` }
    })).json();
    assert.equal(admSplit.storageHealth.coherent, false);
    assert.equal(admSplit.published.heroBanner.fr.title, 'Firebase Only v2');

    // 4) Valid PNG upload into folder 'christmas' -> Supabase Storage public URL
    const validPngBuf = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D]);
    const upRes = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        folder: 'christmas',
        name: 'hero-xmas.png',
        dataUrl: `data:image/png;base64,${validPngBuf.toString('base64')}`
      })
    });
    const upJson = await upRes.json();
    assert.equal(upRes.status, 201);
    assert.equal(upJson.provider, 'supabase-storage');
    assert.match(upJson.url, /\/product-media\/christmas\//);

    // 5) Verify christmas-theme.js falls back to Render backend origin on static lempreinte-demil.onrender.com
    const xmasJs = await fs.readFile(path.join(ROOT_DIR, 'christmas-theme.js'), 'utf8');
    let fetchedUrl = '';
    const renderSandbox = {
      window: null,
      document: {
        readyState: 'complete',
        body: { classList: { toggle() {} }, appendChild() {} },
        head: { appendChild() {} },
        documentElement: { style: { setProperty() {} } },
        getElementById: () => null,
        querySelector: () => null,
        createElement: () => ({ style: {}, dataset: {}, setAttribute() {} }),
        addEventListener() {}
      },
      localStorage: { getItem: () => '"fr"' },
      location: { search: '', hostname: 'lempreinte-demil.onrender.com', origin: 'https://lempreinte-demil.onrender.com' },
      fetch: async (url) => {
        fetchedUrl = String(url);
        return { ok: false, async json() { return null; } };
      },
      setTimeout,
      clearTimeout,
      URLSearchParams,
      Intl,
      Date,
      console,
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {} })
    };
    renderSandbox.window = renderSandbox;
    vm.createContext(renderSandbox);
    vm.runInContext(xmasJs, renderSandbox);
    await renderSandbox.window.loadChristmasPublicTheme();
    assert.equal(fetchedUrl, 'https://l-empreinte-d-emil-1.onrender.com/api/christmas-theme');

    // 6) Verify /health returns live reachability probe accurately
    failSupabase = false;
    const hOk = await (await fetch(`${srv.baseUrl}/health`)).json();
    assert.equal(hOk.ok, true);
    assert.equal(hOk.dataProvider, 'supabase');
    assert.equal(hOk.supabase.reachable, true);
    assert.equal(hOk.firebaseAdmin.reachable, true);
    assert.equal(hOk.christmasTheme.routesEnabled, true);

    failSupabase = true;
    const hDeg = await (await fetch(`${srv.baseUrl}/health`)).json();
    assert.equal(hDeg.ok, true);
    assert.equal(hDeg.dataProvider, 'firebase-fallback');
    assert.equal(hDeg.supabase.reachable, false);
    assert.match(String(hDeg.supabase.error || ''), /fetch failed/i);
  } finally {
    await srv.close();
  }
});

