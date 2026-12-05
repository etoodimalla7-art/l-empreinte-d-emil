import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createServer, DEFAULT_PROMO_BANNER } from '../backend/server.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

async function startTestServer(extraOptions = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-banner-test-'));
  const promoStateFile = path.join(tmpDir, 'promo-state.json');
  const app = createServer({
    promoStateFile,
    disableRateLimit: true,
    allowUnsignedWebhookForTest: true,
    ...extraOptions
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    tmpDir,
    promoStateFile,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
    async cleanup() {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  };
}

async function setupAndLoginAdmin(baseUrl, password = 'AdminTestPassword!2026') {
  const setupRes = await fetch(`${baseUrl}/api/admin/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password })
  });
  assert.equal(setupRes.status, 201);
  const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password })
  });
  assert.equal(loginRes.status, 200);
  const loginData = await loginRes.json();
  assert.ok(loginData.token);
  return loginData.token;
}

test('B1. Promo banner admin API enforces auth, validates/sanitizes FR/EN, persists across restart, and preserves smart counter', async () => {
  const prevAdminPwd = process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_PASSWORD;

  const srv = await startTestServer();
  try {
    // 1) Initial public status returns default banner & real counter 10/10
    const initRes = await fetch(`${srv.baseUrl}/api/promo/free-delivery/status`);
    assert.equal(initRes.status, 200);
    const initData = await initRes.json();
    assert.equal(initData.ok, true);
    assert.equal(initData.confirmedRemaining, 10);
    assert.equal(initData.banner.visible, true);
    assert.equal(initData.banner.fr.title, DEFAULT_PROMO_BANNER.fr.title);
    assert.equal(initData.banner.en.counterLabel, 'SLOTS LEFT');

    // 2) Unauthenticated PUT is strictly rejected (401)
    const unauthRes = await fetch(`${srv.baseUrl}/api/admin/promo/free-delivery/banner`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ visible: true, fr: { title: 'HACK' }, en: { title: 'HACK' } })
    });
    assert.equal(unauthRes.status, 401);

    const token = await setupAndLoginAdmin(srv.baseUrl);

    // 3) Empty required FR/EN fields are rejected (400)
    const badRes = await fetch(`${srv.baseUrl}/api/admin/promo/free-delivery/banner`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        visible: true,
        fr: { title: '   ', counterLabel: 'RESTANTES', endedTitle: 'FINI' },
        en: { title: 'FREE SHIPPING', counterLabel: 'SPOTS LEFT', endedTitle: 'ENDED' }
      })
    });
    assert.equal(badRes.status, 400);

    // 4) Valid bilingual update strips HTML brackets cleanly & updates persisted store
    const customPayload = {
      visible: true,
      enabled: true,
      fr: {
        kicker: 'ÉDITION PRIVÉE <script>',
        title: 'LIVRAISON VIP OFFERTE',
        deadline: "Jusqu'au 15 mars 2027",
        note: 'Valable sur les 10 premières commandes confirmées.',
        counterLabel: 'PLACES DISPONIBLES',
        endedTitle: 'CAMPAGNE CLÔTURÉE',
        expiredDeadline: 'Clôturée le 15 mars 2027',
        disabledDeadline: 'En pause temporaire',
        endedNote: 'Tarifs habituels actifs.',
        soldOutNote: 'Les 10 places VIP sont attribuées.',
        ariaLabel: 'Offre VIP livraison offerte'
      },
      en: {
        kicker: 'PRIVATE EDITION',
        title: 'COMPLIMENTARY VIP DELIVERY',
        deadline: 'Until March 15, 2027',
        note: 'Reserved for the first 10 confirmed orders.',
        counterLabel: 'SPOTS LEFT',
        endedTitle: 'CAMPAIGN CLOSED',
        expiredDeadline: 'Closed on March 15, 2027',
        disabledDeadline: 'Temporarily paused',
        endedNote: 'Standard rates apply.',
        soldOutNote: 'All 10 VIP slots have been claimed.',
        ariaLabel: 'Complimentary VIP delivery offer'
      }
    };

    const putRes = await fetch(`${srv.baseUrl}/api/admin/promo/free-delivery/banner`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(customPayload)
    });
    assert.equal(putRes.status, 200);
    const putData = await putRes.json();
    assert.equal(putData.ok, true);
    assert.equal(putData.banner.fr.kicker, 'ÉDITION PRIVÉE script');
    assert.equal(putData.banner.en.counterLabel, 'SPOTS LEFT');
    assert.ok(putData.banner.updatedAt);

    // 5) Pending order hold does NOT decrement confirmedRemaining; confirmed webhook DOES decrement counter while keeping custom banner
    const orderRes = await fetch(`${srv.baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderId: 'EMIL-BNR-1',
        name: 'Client Un',
        phone: '+237690000001',
        city: 'Douala',
        quartier: 'Akwa',
        address: 'Rue Akwa',
        subtotal: 25000
      })
    });
    assert.equal(orderRes.status, 201);
    const orderJson = await orderRes.json();
    assert.equal(orderJson.campaign.confirmedRemaining, 10, 'Pending order must NOT reduce confirmedRemaining');
    assert.equal(orderJson.campaign.banner.fr.title, 'LIVRAISON VIP OFFERTE');

    const whRes = await fetch(`${srv.baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderId: 'EMIL-BNR-1',
        status: 'complete',
        currency: 'XAF',
        amount: 25000
      })
    });
    assert.equal(whRes.status, 200);

    // Restart server pointing at same state directory -> both custom banner AND counter=9 survive restart
    await srv.close();
    const restartedApp = createServer({
      promoStateFile: srv.promoStateFile,
      disableRateLimit: true,
      allowUnsignedWebhookForTest: true
    });
    const server2 = await new Promise((resolve) => {
      const s = restartedApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const base2 = `http://127.0.0.1:${server2.address().port}`;
      const afterRestartRes = await fetch(`${base2}/api/promo/free-delivery/status`);
      assert.equal(afterRestartRes.status, 200);
      const afterRestart = await afterRestartRes.json();
      assert.equal(afterRestart.confirmedRemaining, 9);
      assert.equal(afterRestart.banner.fr.title, 'LIVRAISON VIP OFFERTE');
      assert.equal(afterRestart.banner.en.title, 'COMPLIMENTARY VIP DELIVERY');
      assert.equal(afterRestart.banner.en.counterLabel, 'SPOTS LEFT');

      // Toggle visible: false and enabled: false via admin banner endpoint (with current expectedVersion)
      const bannerV = Number(afterRestart.banner.version || 1);
      const staleBannerRes = await fetch(`${base2}/api/admin/promo/free-delivery/banner`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          expectedVersion: Math.max(1, bannerV - 1),
          visible: false,
          fr: afterRestart.banner.fr,
          en: afterRestart.banner.en
        })
      });
      if (bannerV > 1) {
        assert.equal(staleBannerRes.status, 409);
        const staleBannerJson = await staleBannerRes.json();
        assert.equal(staleBannerJson.conflict, true);
      }

      const hideRes = await fetch(`${base2}/api/admin/promo/free-delivery/banner`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          expectedVersion: bannerV,
          visible: false,
          enabled: false,
          fr: afterRestart.banner.fr,
          en: afterRestart.banner.en
        })
      });
      assert.equal(hideRes.status, 200);
      const hideData = await hideRes.json();
      assert.equal(hideData.banner.visible, false);
      assert.equal(hideData.banner.version, bannerV + 1);
      assert.equal(hideData.campaign.enabled, false);
      assert.equal(hideData.campaign.status, 'disabled');
    } finally {
      await new Promise((resolve) => server2.close(resolve));
    }
  } finally {
    await srv.cleanup();
    if (prevAdminPwd !== undefined) process.env.ADMIN_PASSWORD = prevAdminPwd;
  }
});

test('B2. Supabase + Firebase Admin dual-write persistence and explicit HTTP 500 failure on DB error', async () => {
  const prevAdminPwd = process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_PASSWORD;

  const supabaseRows = new Map();
  let failSupabaseUpsert = false;
  const mockSupabaseClient = {
    from(table) {
      return {
        select() {
          return {
            eq(_col, key) {
              return {
                async maybeSingle() {
                  return { data: supabaseRows.has(key) ? { value: supabaseRows.get(key) } : null, error: null };
                }
              };
            },
            async then(resolve) {
              return resolve({ data: [], error: null });
            }
          };
        },
        upsert(row) {
          return {
            select() {
              return {
                async single() {
                  if (failSupabaseUpsert) {
                    return { data: null, error: { message: 'Supabase unavailable for test' } };
                  }
                  supabaseRows.set(row.key, row.value);
                  return { data: row, error: null };
                }
              };
            }
          };
        }
      };
    }
  };

  const firebaseMirror = new Map();
  const mockFirebaseAdminDb = {
    ref(p) {
      return {
        async once() {
          return {
            val() {
              return firebaseMirror.has(p) ? firebaseMirror.get(p) : null;
            }
          };
        },
        async set(v) {
          firebaseMirror.set(p, v);
        },
        async remove() {
          firebaseMirror.delete(p);
        }
      };
    }
  };

  const srv = await startTestServer({
    supabaseClient: mockSupabaseClient,
    firebaseAdminDb: mockFirebaseAdminDb
  });

  try {
    const token = await setupAndLoginAdmin(srv.baseUrl);
    const saveRes = await fetch(`${srv.baseUrl}/api/admin/promo/free-delivery/banner`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        visible: true,
        enabled: true,
        fr: {
          kicker: 'PRIVILÈGE',
          title: 'EXPÉDITION OFFERTE',
          deadline: "Jusqu'au 2 janvier 2027",
          note: 'Pour nos 10 premières clientes.',
          counterLabel: 'PLACES',
          endedTitle: 'TERMINÉ'
        },
        en: {
          kicker: 'PRIVILEGE',
          title: 'GIFTED SHIPPING',
          deadline: 'Until January 2, 2027',
          note: 'For our first 10 clients.',
          counterLabel: 'SPOTS',
          endedTitle: 'ENDED'
        }
      })
    });
    assert.equal(saveRes.status, 200);
    const saveJson = await saveRes.json();
    assert.equal(saveJson.persistence.supabase, true);
    assert.equal(saveJson.persistence.firebase, true);
    assert.equal(supabaseRows.get('promoBanner')?.fr?.title, 'EXPÉDITION OFFERTE');
    assert.equal(firebaseMirror.get('storedData/promoBanner')?.en?.title, 'GIFTED SHIPPING');

    // Simulate Supabase write outage -> endpoint must return HTTP 500, NOT fake ok:true
    failSupabaseUpsert = true;
    const failRes = await fetch(`${srv.baseUrl}/api/admin/promo/free-delivery/banner`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        visible: true,
        fr: { title: 'SHOULD FAIL', counterLabel: 'PLACES', endedTitle: 'FIN' },
        en: { title: 'SHOULD FAIL', counterLabel: 'SPOTS', endedTitle: 'END' }
      })
    });
    assert.equal(failRes.status, 500);
    const failJson = await failRes.json();
    assert.equal(failJson.ok, false);
  } finally {
    await srv.close();
    await srv.cleanup();
    if (prevAdminPwd !== undefined) process.env.ADMIN_PASSWORD = prevAdminPwd;
  }
});

test('B3. Frontend Hero banner presentation renders custom FR/EN, switches immediately without mixing, hides when visible=false, and handles stale updates', async () => {
  const html = await fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8');
  const heroStart = html.indexOf('<section id="hero">');
  const heroEnd = html.indexOf('</section>', heroStart);
  const heroHtml = html.slice(heroStart, heroEnd);
  const scriptStart = heroHtml.indexOf('<script>') + '<script>'.length;
  const scriptEnd = heroHtml.indexOf('</script>', scriptStart);
  const inlineScript = heroHtml.slice(scriptStart, scriptEnd);

  const elements = {};
  const makeEl = (id) => {
    const attrs = new Map();
    const classes = new Set();
    return {
      id,
      hidden: false,
      style: {},
      textContent: '',
      classList: {
        toggle(c, f) { if (f === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); } else if (f) classes.add(c); else classes.delete(c); },
        contains(c) { return classes.has(c); },
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); }
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; }
    };
  };
  [
    'hero-promo-card', 'hero-promo-kicker', 'hero-promo-headline',
    'hero-promo-deadline', 'hero-promo-note', 'hero-promo-counter',
    'hero-promo-count', 'hero-promo-counter-label', 'hero-promo-ring-progress'
  ].forEach(id => { elements[id] = makeEl(id); });

  const sandbox = {
    window: null,
    document: { getElementById: (id) => elements[id] || null },
    localStorage: {
      _m: new Map(),
      getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
      setItem(k, v) { this._m.set(k, String(v)); }
    },
    lang: 'fr',
    emilApiUrl: (p) => `http://mock.local${p}`,
    fetch: async () => ({ ok: false }),
    console,
    Date
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(inlineScript, sandbox);

  const customState = {
    ok: true,
    enabled: true,
    status: 'active',
    maxSlots: 10,
    confirmedCount: 3,
    confirmedRemaining: 7,
    deadlineAt: '2027-01-02T23:59:59+01:00',
    banner: {
      version: 1,
      visible: true,
      updatedAt: '2026-12-02T12:00:00.000Z',
      fr: {
        kicker: 'PRIVILÈGE DOUALA',
        title: 'LIVRAISON VIP OFFERTE',
        deadline: "Jusqu'au 31 mars 2027",
        note: 'Pour nos 10 premières commandes confirmées.',
        counterLabel: 'PLACES DISPO',
        endedTitle: 'CLÔTURÉ',
        expiredDeadline: 'Expiré',
        disabledDeadline: 'Suspendu',
        endedNote: 'Tarifs normaux.',
        soldOutNote: 'Complet !',
        ariaLabel: 'Offre FR'
      },
      en: {
        kicker: 'DOUALA PRIVILEGE',
        title: 'COMPLIMENTARY DELIVERY',
        deadline: 'Until March 31, 2027',
        note: 'For our first 10 confirmed orders.',
        counterLabel: 'SPOTS LEFT',
        endedTitle: 'CLOSED',
        expiredDeadline: 'Expired',
        disabledDeadline: 'Suspended',
        endedNote: 'Regular fees.',
        soldOutNote: 'All claimed!',
        ariaLabel: 'Offer EN'
      }
    }
  };

  // FR render
  sandbox.__emilApplyPromoPresentation(customState);
  assert.equal(elements['hero-promo-kicker'].textContent, 'PRIVILÈGE DOUALA');
  assert.equal(elements['hero-promo-headline'].textContent, 'LIVRAISON VIP OFFERTE');
  assert.equal(elements['hero-promo-deadline'].textContent, "Jusqu'au 31 mars 2027");
  assert.equal(elements['hero-promo-counter-label'].textContent, 'PLACES DISPO');
  assert.equal(elements['hero-promo-count'].textContent, '7');
  assert.equal(elements['hero-promo-card'].hidden, false);

  // Instant switch to EN -> zero FR text leakage
  sandbox.lang = 'en';
  sandbox.__emilApplyPromoPresentation(customState);
  assert.equal(elements['hero-promo-kicker'].textContent, 'DOUALA PRIVILEGE');
  assert.equal(elements['hero-promo-headline'].textContent, 'COMPLIMENTARY DELIVERY');
  assert.equal(elements['hero-promo-deadline'].textContent, 'Until March 31, 2027');
  assert.equal(elements['hero-promo-counter-label'].textContent, 'SPOTS LEFT');
  assert.equal(elements['hero-promo-count'].textContent, '7');

  // Ended (sold_out) uses custom endedTitle & counter = 0
  sandbox.__emilApplyPromoPresentation({ ...customState, status: 'sold_out', confirmedCount: 10, confirmedRemaining: 0 });
  assert.equal(elements['hero-promo-headline'].textContent, 'CLOSED');
  assert.equal(elements['hero-promo-note'].textContent, 'All claimed!');
  assert.equal(elements['hero-promo-count'].textContent, '0');
  assert.equal(elements['hero-promo-card'].classList.contains('is-ended'), true);

  // Disabled uses custom disabledDeadline & counter = 0
  sandbox.lang = 'fr';
  sandbox.__emilApplyPromoPresentation({ ...customState, enabled: false, status: 'disabled' });
  assert.equal(elements['hero-promo-headline'].textContent, 'CLÔTURÉ');
  assert.equal(elements['hero-promo-deadline'].textContent, 'Suspendu');
  assert.equal(elements['hero-promo-count'].textContent, '0');

  // Hidden banner sets hidden + display:none + is-hidden + aria-hidden=true
  sandbox.__emilApplyPromoPresentation({
    ...customState,
    banner: { ...customState.banner, visible: false }
  });
  assert.equal(elements['hero-promo-card'].hidden, true);
  assert.equal(elements['hero-promo-card'].style.display, 'none');
  assert.equal(elements['hero-promo-card'].classList.contains('is-hidden'), true);
  assert.equal(elements['hero-promo-card'].getAttribute('aria-hidden'), 'true');
});
