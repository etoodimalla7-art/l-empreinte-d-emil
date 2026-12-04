import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { performance } from 'node:perf_hooks';
import { createServer } from '../backend/server.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

function extractBetween(source, startMarker, endMarker, label) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `Missing start marker for ${label}: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `Missing end marker for ${label}: ${endMarker}`);
  return source.slice(start, end);
}

function createMockElement(tagName = 'div', id = '') {
  const attrs = new Map();
  const classes = new Set();
  let _innerHTML = '';
  let _textContent = '';
  let _value = '';
  let _selectedIndex = 0;
  let _options = [];
  let _writeCount = 0;

  const parseOptionsFromHtml = (html) => {
    const opts = [];
    const optRegex = /<option\s+value="([^"]*)"([^>]*)>([\s\S]*?)<\/option>/gi;
    let m;
    while ((m = optRegex.exec(html))) {
      const value = m[1];
      const attrStr = m[2] || '';
      const label = m[3];
      const optAttrs = new Map();
      const attrRegex = /([a-z0-9_-]+)="([^"]*)"/gi;
      let a;
      while ((a = attrRegex.exec(attrStr))) {
        optAttrs.set(a[1], a[2]);
      }
      opts.push({
        value,
        text: label,
        getAttribute(name) {
          return optAttrs.has(name) ? optAttrs.get(name) : null;
        }
      });
    }
    return opts;
  };

  const el = {
    tagName: tagName.toUpperCase(),
    id,
    dataset: {},
    style: {},
    classList: {
      add(...tokens) {
        tokens.forEach((t) => classes.add(t));
      },
      remove(...tokens) {
        tokens.forEach((t) => classes.delete(t));
      },
      contains(t) {
        return classes.has(t);
      },
      toggle(t, force) {
        if (force === undefined) {
          if (classes.has(t)) classes.delete(t);
          else classes.add(t);
        } else if (force) {
          classes.add(t);
        } else {
          classes.delete(t);
        }
      }
    },
    get className() {
      return [...classes].join(' ');
    },
    set className(v) {
      classes.clear();
      String(v || '').split(/\s+/).filter(Boolean).forEach((t) => classes.add(t));
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    get innerHTML() {
      return _innerHTML;
    },
    set innerHTML(v) {
      _writeCount++;
      _innerHTML = String(v ?? '');
      if (this.tagName === 'SELECT') {
        _options = parseOptionsFromHtml(_innerHTML);
        _selectedIndex = _options.length ? 0 : -1;
        _value = _options[0]?.value ?? '';
      }
    },
    get textContent() {
      return _textContent;
    },
    set textContent(v) {
      _writeCount++;
      _textContent = String(v ?? '');
    },
    get options() {
      return _options;
    },
    get selectedIndex() {
      return _selectedIndex;
    },
    set selectedIndex(idx) {
      if (idx >= 0 && idx < _options.length) {
        _selectedIndex = idx;
        _value = _options[idx].value;
      }
    },
    get value() {
      return _value;
    },
    set value(v) {
      _value = String(v ?? '');
      const found = _options.findIndex((o) => o.value === _value);
      if (found >= 0) _selectedIndex = found;
    },
    get __writeCount() {
      return _writeCount;
    },
    resetWriteCount() {
      _writeCount = 0;
    }
  };
  return el;
}

function createMockDocument(initialElements = {}) {
  const byId = new Map();
  for (const [id, el] of Object.entries(initialElements)) {
    byId.set(id, el);
  }
  const body = createMockElement('body');
  const document = {
    readyState: 'interactive',
    body,
    documentElement: createMockElement('html'),
    getElementById(id) {
      return byId.get(id) || null;
    },
    querySelector(sel) {
      if (sel && sel.startsWith('#')) return byId.get(sel.slice(1)) || null;
      return null;
    },
    querySelectorAll() {
      return [];
    },
    addEventListener() {}
  };
  return { document, byId, body };
}

function createMockLocalStorage(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    getItem(k) {
      return store.has(k) ? store.get(k) : null;
    },
    setItem(k, v) {
      store.set(k, String(v));
    },
    removeItem(k) {
      store.delete(k);
    }
  };
}

async function withIsolatedServer(options = {}, fn) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-perf-'));
  const promoStateFile = path.join(tmpDir, 'promo-state.json');
  const app = createServer({
    promoStateFile,
    disableRateLimit: true,
    ...options
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn({ baseUrl, tmpDir });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

test('P1. Index.html non-blocking head, immediate Hero promo card + circular counter, GPU CSS & splash decoupling checks', async () => {
  const html = await fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8');

  // 1) External SDK scripts in <head> must all be deferred so body/hero parses immediately
  const headHtml = extractBetween(html, '<head>', '</head>', '<head>');
  const externalScripts = [...headHtml.matchAll(/<script\b([^>]*\bsrc="[^"]+"[^>]*)>/gi)];
  assert.ok(externalScripts.length >= 5, 'Expected Firebase/Supabase/NotchPay/OneSignal SDK scripts in <head>');
  for (const match of externalScripts) {
    assert.match(match[1], /\bdefer\b/i, `External <head> script must have defer: <script ${match[1]}>`);
  }

  // 2) Old scrolling top marquee banner is completely removed from DOM & CSS; #luxe-splash covers top: 0
  assert.equal(html.includes('id="free-delivery-banner"'), false, 'Old top scrolling #free-delivery-banner must be removed');
  assert.equal(html.includes('@keyframes emilMarquee'), false, 'Old marquee animation CSS must be removed');
  assert.match(html, /#luxe-splash\s*\{[\s\S]*?top:\s*0;/, '#luxe-splash must align at top: 0');
  assert.match(html, /__LUXE_SPLASH_ANIMATION_MS__\s*=\s*450\b/, 'Splash min animation window should be <= 450ms');
  assert.match(html, /setTimeout\(\(\)\s*=>\s*\{\s*if\s*\(typeof window\.closeLuxeSplash === 'function'\)\s*window\.closeLuxeSplash\(\);\s*\},\s*1500\)/, 'Splash safety fallback should be 1500ms');

  // 3) Luxury Hero promo card + circular counter exist inside #hero above hero-eyebrow with responsive breakpoints
  const heroHtml = extractBetween(html, '<section id="hero">', '</section>', '#hero');
  assert.match(heroHtml, /id="hero-promo-card"/, 'Hero must render #hero-promo-card');
  assert.match(heroHtml, /id="hero-promo-counter"/, 'Hero promo card must include circular counter #hero-promo-counter');
  assert.match(heroHtml, /id="hero-promo-count">—<\/span>/, 'Circular counter must not hardcode a fake slot count before backend hydration');
  assert.match(heroHtml, /OFFRE SPÉCIALE/, 'Hero promo card must display OFFRE SPÉCIALE');
  assert.match(heroHtml, /LIVRAISON GRATUITE/, 'Hero promo card must display LIVRAISON GRATUITE');
  assert.match(heroHtml, /Jusqu'au 2 janvier 2027/, 'Hero promo card must display deadline 2 janvier 2027');
  assert.match(heroHtml, /Réservée aux 10 premières commandes confirmées\./, 'Hero promo card must display confirmed orders condition');
  assert.match(heroHtml, /PLACES RESTANTES/, 'Circular counter must display PLACES RESTANTES label');
  assert.ok(heroHtml.indexOf('id="hero-promo-card"') < heroHtml.indexOf('class="hero-eyebrow"'), 'Promo card must sit above Hero eyebrow/title');
  assert.match(html, /\.hero-promo-card\{[^}]*contain:\s*layout style paint/, 'Hero promo card should isolate layout/paint');
  assert.match(html, /@media\(max-width:768px\)\{[\s\S]*?#hero\{margin-top:64px/, 'Mobile breakpoint must align #hero directly beneath mobile navbar');

  // 4) Startup guard decouples splash close from remote Firebase/Supabase network reads
  assert.match(html, /mark\('products'\);\s*mark\('images'\);\s*[\r\n\s]*\/\/\s*2\) Load Firebase \+ Supabase in the background/, 'criticalStartup must mark local products/images ready before background network catalogue sync');

  // 5) Delivery change handlers never block on reserveCheckoutPromoSlot network calls
  const onCityChangeBlock = extractBetween(html, 'function onCityChange()', 'function populateQuartiersSelect', 'onCityChange');
  assert.equal(onCityChangeBlock.includes('reserveCheckoutPromoSlot'), false, 'onCityChange must not issue reservation requests');
  assert.equal(onCityChangeBlock.includes('fetch('), false, 'onCityChange must not issue fetch calls');
});

test('P2. Hero promo card & circular counter reflect real backend confirmedRemaining, ignore unconfirmed holds, handle sold_out & deadline', async () => {
  const html = await fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8');

  const heroHtml = extractBetween(html, '<section id="hero">', '</section>', '#hero');
  const earlyPromoBlock = extractBetween(
    heroHtml,
    '<script>',
    '</script>',
    'inline hero promo bootstrap'
  ).replace(/^<script>/, '');
  const promoFuncsBlock = extractBetween(
    html,
    'window.__emilFreeDeliveryPromo = window.__emilFreeDeliveryPromo || null;',
    'function calcCartTotals',
    'promo functions'
  );

  const cardEl = createMockElement('div', 'hero-promo-card');
  cardEl.className = 'hero-promo-card is-active';
  const kickerEl = createMockElement('div', 'hero-promo-kicker');
  const titleEl = createMockElement('div', 'hero-promo-headline');
  titleEl.textContent = 'LIVRAISON GRATUITE';
  const deadlineEl = createMockElement('div', 'hero-promo-deadline');
  deadlineEl.textContent = "Jusqu'au 2 janvier 2027";
  const noteEl = createMockElement('div', 'hero-promo-note');
  noteEl.textContent = 'Réservée aux 10 premières commandes confirmées.';
  const counterEl = createMockElement('div', 'hero-promo-counter');
  const countEl = createMockElement('span', 'hero-promo-count');
  countEl.textContent = '—';
  const labelEl = createMockElement('div', 'hero-promo-counter-label');
  labelEl.textContent = 'PLACES RESTANTES';
  const ringEl = createMockElement('circle', 'hero-promo-ring-progress');
  const cartDrawerEl = createMockElement('div', 'cart-drawer');
  const checkoutModalEl = createMockElement('div', 'checkout-modal');

  const { document } = createMockDocument({
    'hero-promo-card': cardEl,
    'hero-promo-kicker': kickerEl,
    'hero-promo-headline': titleEl,
    'hero-promo-deadline': deadlineEl,
    'hero-promo-note': noteEl,
    'hero-promo-counter': counterEl,
    'hero-promo-count': countEl,
    'hero-promo-counter-label': labelEl,
    'hero-promo-ring-progress': ringEl,
    'cart-drawer': cartDrawerEl,
    'checkout-modal': checkoutModalEl
  });

  let fetchCount = 0;
  // Unconfirmed reservations (reservedCount: 3) MUST NOT decrease confirmedRemaining (stays 10)
  let delayedResponse = {
    ok: true,
    enabled: true,
    status: 'active',
    maxSlots: 10,
    confirmedCount: 0,
    reservedCount: 3,
    remainingSlots: 7,
    confirmedRemaining: 10,
    eligibleNow: true,
    deadlineAt: '2027-01-02T23:59:59+01:00'
  };

  const sandbox = {
    window: null,
    document,
    localStorage: createMockLocalStorage(),
    lang: 'fr',
    firebaseDb: undefined,
    supabaseClient: null,
    supabase: undefined,
    emilApiUrl: (p) => `http://mock.local${p}`,
    updateDeliveryFee: () => {},
    refreshCheckoutDeliveryNote: () => {},
    renderCart: () => {},
    fetch: async () => {
      fetchCount++;
      await new Promise((r) => setTimeout(r, 80));
      return {
        ok: true,
        async json() {
          return delayedResponse;
        }
      };
    },
    console,
    Date
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);

  const t0 = performance.now();
  vm.runInContext(earlyPromoBlock, sandbox);
  const bootstrapMs = performance.now() - t0;

  // Before slow backend responds: card renders immediately with loading dash (never hardcoded 10)
  assert.ok(bootstrapMs < 25, `Inline promo bootstrap should finish nearly instantaneously, took ${bootstrapMs.toFixed(3)}ms`);
  assert.equal(cardEl.classList.contains('is-active'), true);
  assert.equal(countEl.textContent, '—');
  assert.equal(fetchCount, 1, 'Early bootstrap kicks off background status fetch');

  // Pending reservations only (confirmedCount: 0, reservedCount: 3) -> counter remains 10
  vm.runInContext(promoFuncsBlock, sandbox);
  await sandbox.__emilEarlyPromoFetch;
  assert.equal(countEl.textContent, '10', 'Unconfirmed pending reservations must not reduce confirmedRemaining counter');
  assert.equal(titleEl.textContent, 'LIVRAISON GRATUITE');
  assert.equal(cardEl.classList.contains('is-active'), true);

  // Calling refreshFreeDeliveryPromo within 2000ms reuses __emilEarlyPromoFetch (0 extra fetch!)
  await sandbox.refreshFreeDeliveryPromo(false);
  assert.equal(fetchCount, 1, 'refreshFreeDeliveryPromo must reuse in-flight/recent early fetch');

  // Confirmed order reduces confirmedRemaining (e.g. 3 confirmed -> 7 remaining)
  delayedResponse = {
    ok: true,
    enabled: true,
    status: 'active',
    maxSlots: 10,
    confirmedCount: 3,
    reservedCount: 1,
    remainingSlots: 6,
    confirmedRemaining: 7,
    eligibleNow: true,
    deadlineAt: '2027-01-02T23:59:59+01:00'
  };
  await sandbox.refreshFreeDeliveryPromo(true);
  assert.equal(countEl.textContent, '7');
  assert.equal(titleEl.textContent, 'LIVRAISON GRATUITE');
  assert.equal(cardEl.classList.contains('is-active'), true);

  // When 10 confirmed orders reached -> 0 and OFFRE TERMINÉE
  delayedResponse = {
    ok: true,
    enabled: true,
    status: 'sold_out',
    maxSlots: 10,
    confirmedCount: 10,
    reservedCount: 0,
    remainingSlots: 0,
    confirmedRemaining: 0,
    eligibleNow: false,
    deadlineAt: '2027-01-02T23:59:59+01:00'
  };
  await sandbox.refreshFreeDeliveryPromo(true);
  assert.equal(countEl.textContent, '0');
  assert.equal(cardEl.classList.contains('is-ended'), true);
  assert.equal(cardEl.classList.contains('is-active'), false);
  assert.equal(titleEl.textContent, 'OFFRE TERMINÉE');

  // Deadline expired even if confirmedCount < 10 -> must show 0 and OFFRE TERMINÉE (never fake availability)
  delayedResponse = {
    ok: true,
    enabled: true,
    status: 'expired',
    maxSlots: 10,
    confirmedCount: 4,
    reservedCount: 0,
    remainingSlots: 6,
    confirmedRemaining: 6,
    eligibleNow: false,
    deadlineAt: '2020-01-01T00:00:00Z'
  };
  await sandbox.refreshFreeDeliveryPromo(true);
  assert.equal(countEl.textContent, '0');
  assert.equal(cardEl.classList.contains('is-ended'), true);
  assert.equal(titleEl.textContent, 'OFFRE TERMINÉE');

  // English UI check while active
  sandbox.lang = 'en';
  sandbox.__emilFreeDeliveryPromo = {
    ok: true,
    enabled: true,
    status: 'active',
    maxSlots: 10,
    confirmedCount: 1,
    reservedCount: 0,
    remainingSlots: 9,
    confirmedRemaining: 9,
    eligibleNow: true,
    deadlineAt: '2027-01-02T23:59:59+01:00'
  };
  sandbox.updateFreeDeliveryBanner();
  assert.equal(countEl.textContent, '9');
  assert.equal(titleEl.textContent, 'FREE DELIVERY');
  assert.equal(labelEl.textContent, 'SLOTS LEFT');
});

test('P3. Instant client-side delivery fee & total update across Douala Zones A-E + Cameroon cities with 0 network waits & stale-response safety', async () => {
  const html = await fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8');

  const normAndFeeBlock = extractBetween(html, 'function normalizeDeliveryLabel', 'async function syncDeliveryPricingFromServer', 'delivery fee');
  const defaultFeesBlock = extractBetween(html, 'const DEFAULT_DELIVERY_FEES = [', 'const DEFAULT_DELIVERY_RULES =', 'default delivery fees');
  const promoFuncsBlock = extractBetween(
    html,
    'window.__emilFreeDeliveryPromo = window.__emilFreeDeliveryPromo || null;',
    'function renderCart()',
    'promo + calcCartTotals'
  );
  const checkoutDeliveryBlock = extractBetween(
    html,
    'const DEFAULT_QUARTIERS = [',
    'function openReceiptModal',
    'quartiers + checkout delivery'
  );

  const ids = [
    'cart-drawer', 'checkout-modal', 'checkout-summary', 'delivery-note',
    'quartier-label', 'c-city', 'quartier-group', 'c-quartier', 'quartier-info',
    'c-name', 'c-phone', 'c-address', 'promo-code',
    'co-subtotal', 'co-delivery', 'co-delivery-original', 'co-delivery-promo-note', 'co-total',
    'hero-promo-card', 'hero-promo-headline', 'hero-promo-count'
  ];
  const elements = Object.fromEntries(ids.map((id) => {
    const tag = (id === 'c-city' || id === 'c-quartier') ? 'select' : (id === 'c-name' || id === 'c-phone' || id === 'c-address' || id === 'promo-code') ? 'input' : 'div';
    return [id, createMockElement(tag, id)];
  }));
  const { document, body } = createMockDocument(elements);

  let reserveCalls = 0;
  let resolveSlowReserve;
  const mockLocalStorage = createMockLocalStorage();

  const sandbox = {
    window: null,
    document,
    localStorage: mockLocalStorage,
    DB: {
      get: (_k, def) => def,
      set: () => {}
    },
    lang: 'fr',
    cart: [{ id: 'p1', qty: 2, price: 15000 }],
    giftSelected: false,
    giftSettings: { price: 2000 },
    getProd: (id) => ({ id, nameFR: 'Parfum Signature', price: 15000, isEssential: false }),
    prodName: (p) => p.nameFR,
    fmt: (n) => `${Math.round(Number(n || 0)).toLocaleString('fr-FR')} FCFA`,
    esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    closeCart: () => {},
    emilApiUrl: (p) => `http://mock.local${p}`,
    fetch: (url) => {
      if (String(url).includes('/reserve')) {
        reserveCalls++;
        return new Promise((resolve) => {
          resolveSlowReserve = (payload) => resolve({
            ok: true,
            async json() {
              return payload;
            }
          });
        });
      }
      return Promise.resolve({ ok: false, async json() { return null; } });
    },
    Date,
    console
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);

  vm.runInContext(
    `${normAndFeeBlock}\n${defaultFeesBlock}\nlet deliveryFees = DEFAULT_DELIVERY_FEES;\n${promoFuncsBlock}\n${checkoutDeliveryBlock}`,
    sandbox
  );

  // Hydrate active promo state (simulating early status already loaded)
  sandbox.__emilFreeDeliveryPromo = {
    ok: true,
    enabled: true,
    status: 'active',
    maxSlots: 10,
    confirmedCount: 2,
    reservedCount: 0,
    remainingSlots: 8,
    eligibleNow: true,
    deadlineAt: '2027-01-02T23:59:59+01:00'
  };

  sandbox.openCheckout();
  assert.equal(reserveCalls, 1, 'openCheckout starts one async promo slot check');
  assert.equal(elements['co-subtotal'].textContent, sandbox.fmt(30000));
  assert.equal(elements['co-delivery'].textContent, sandbox.fmt(0));
  assert.equal(elements['co-delivery-original'].textContent, sandbox.fmt(500));
  assert.equal(elements['co-total'].textContent, sandbox.fmt(30000));

  // Verify instant switching across Douala zones A-E & Cameroon cities during promo (0 extra network calls!)
  const doualaCases = [
    ['P4-12', 500],
    ['Logbessou', 700],
    ['Akwa', 1000],
    ['Bonapriso', 1500],
    ['Yassa', 2000]
  ];
  const switchTimesMs = [];
  for (const [quartier, expectedNormal] of doualaCases) {
    elements['c-city'].value = 'Douala';
    elements['c-quartier'].value = quartier;
    const t0 = performance.now();
    sandbox.updateDeliveryFee();
    switchTimesMs.push(performance.now() - t0);
    assert.equal(elements['co-delivery'].textContent, sandbox.fmt(0), `Promo active -> 0 FCFA for Douala ${quartier}`);
    assert.equal(elements['co-delivery-original'].textContent, sandbox.fmt(expectedNormal), `Original struck fee for ${quartier}`);
    assert.equal(elements['co-total'].textContent, sandbox.fmt(30000));
    assert.equal(sandbox.__emilCheckoutNormalDelivery, expectedNormal);
  }

  const cityCases = [
    ['Yaoundé', 1500],
    ['Bafoussam', 2000],
    ['Buea', 1500],
    ['Bamenda', 2500],
    ['Garoua', 3000],
    ['Autre', 2000]
  ];
  for (const [city, expectedNormal] of cityCases) {
    elements['c-city'].value = city;
    const t0 = performance.now();
    sandbox.onCityChange();
    switchTimesMs.push(performance.now() - t0);
    assert.equal(elements['quartier-group'].style.display, 'none');
    assert.equal(elements['co-delivery'].textContent, sandbox.fmt(0), `Promo active -> 0 FCFA for ${city}`);
    assert.equal(elements['co-delivery-original'].textContent, sandbox.fmt(expectedNormal), `Original struck fee for ${city}`);
    assert.equal(elements['co-total'].textContent, sandbox.fmt(30000));
  }

  const maxSwitchMs = Math.max(...switchTimesMs);
  assert.ok(maxSwitchMs < 15, `All city/quartier switches must be instant (<15ms), max was ${maxSwitchMs.toFixed(3)}ms`);
  assert.equal(reserveCalls, 1, 'Zero reserve requests triggered while changing cities/quartiers');

  // Stale-response protection: user switches to Garoua (3000 normal) while slow openCheckout reservation returns sold_out!
  // Resulting fee MUST become Garoua 3000 FCFA (never Douala P4-12 500 FCFA)
  elements['c-city'].value = 'Garoua';
  sandbox.onCityChange();
  resolveSlowReserve({
    ok: true,
    eligible: false,
    freeDelivery: false,
    normalDeliveryFee: 500, // server saw old P4-12 when openCheckout ran
    campaign: {
      ok: true,
      enabled: true,
      status: 'sold_out',
      maxSlots: 10,
      confirmedCount: 10,
      reservedCount: 0,
      remainingSlots: 0,
      eligibleNow: false,
      deadlineAt: '2027-01-02T23:59:59+01:00'
    }
  });
  await sandbox.__emilReservationPromise;

  assert.equal(elements['c-city'].value, 'Garoua');
  assert.equal(elements['co-delivery'].textContent, sandbox.fmt(3000), 'Garoua post-promo delivery fee must stay 3000 FCFA even when openCheckout reservation returns late');
  assert.equal(elements['co-total'].textContent, sandbox.fmt(33000));
  assert.equal(elements['co-delivery-original'].style.display, 'none');

  // Post-promo instant switching across Douala & other cities
  elements['c-city'].value = 'Douala';
  sandbox.onCityChange();
  for (const [quartier, expectedFee] of doualaCases) {
    elements['c-quartier'].value = quartier;
    sandbox.updateDeliveryFee();
    assert.equal(elements['co-delivery'].textContent, sandbox.fmt(expectedFee));
    assert.equal(elements['co-total'].textContent, sandbox.fmt(30000 + expectedFee));
  }
  for (const [city, expectedFee] of cityCases) {
    elements['c-city'].value = city;
    sandbox.onCityChange();
    assert.equal(elements['co-delivery'].textContent, sandbox.fmt(expectedFee));
    assert.equal(elements['co-total'].textContent, sandbox.fmt(30000 + expectedFee));
  }

  // Memoized DOM update guard: repeating updateDeliveryFee with unchanged selection writes 0 DOM nodes
  elements['co-delivery'].resetWriteCount();
  elements['co-total'].resetWriteCount();
  elements['c-quartier'].resetWriteCount();
  sandbox.updateDeliveryFee();
  sandbox.populateQuartiersSelect(false);
  assert.equal(elements['co-delivery'].__writeCount, 0, 'Unchanged fee must not dirty #co-delivery DOM');
  assert.equal(elements['co-total'].__writeCount, 0, 'Unchanged total must not dirty #co-total DOM');
  assert.equal(elements['c-quartier'].__writeCount, 0, 'Unchanged quartiers signature must not rebuild <option> DOM');
});

test('P4. Backend authoritative total & tariff validation matches client calculations across Douala & Cameroon cities', async () => {
  // Promo active -> client sends subtotal 45000 + delivery 0 -> backend confirms 0 FCFA
  await withIsolatedServer({}, async ({ baseUrl }) => {
    const resPromo = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderId: 'EMIL-PERF-PROMO-1',
        name: 'Client Douala',
        phone: '+237690123456',
        city: 'Douala',
        quartier: 'Bonapriso',
        address: 'Rue Toyota',
        subtotal: 45000,
        deliveryFee: 0
      })
    });
    const dataPromo = await resPromo.json();
    assert.equal(resPromo.status, 201);
    assert.equal(dataPromo.promoFreeDelivery, true);
    assert.equal(dataPromo.order.normalDeliveryFee, 1500);
    assert.equal(dataPromo.order.deliveryFee, 0);
    assert.equal(dataPromo.order.total, 45000);
  });

  // Promo expired -> client computes commercial tariffs (Douala Yassa 2000, Yaoundé 1500, Garoua 3000) and backend matches
  const expiredNow = new Date('2027-01-05T12:00:00Z').getTime();
  await withIsolatedServer({ getNow: () => expiredNow }, async ({ baseUrl }) => {
    const scenarios = [
      { city: 'Douala', quartier: 'P4-12', expectedFee: 500 },
      { city: 'Douala', quartier: 'Yassa', expectedFee: 2000 },
      { city: 'Yaoundé', quartier: '', expectedFee: 1500 },
      { city: 'Garoua', quartier: '', expectedFee: 3000 }
    ];
    for (let i = 0; i < scenarios.length; i++) {
      const s = scenarios[i];
      const res = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: `EMIL-PERF-STD-${i}`,
          name: `Client ${i}`,
          phone: `+23769000010${i}`,
          city: s.city,
          quartier: s.quartier,
          address: 'Adresse test',
          subtotal: 20000,
          deliveryFee: s.expectedFee
        })
      });
      const json = await res.json();
      assert.equal(res.status, 201);
      assert.equal(json.promoFreeDelivery, false);
      assert.equal(json.order.deliveryFee, s.expectedFee);
      assert.equal(json.order.total, 20000 + s.expectedFee);
    }
  });
});

test('P5. Cross-origin /api/firebase-config.js MIME/CORP headers and zero relative static script tags across HTML pages', async () => {
  await withIsolatedServer({}, async ({ baseUrl }) => {
    const res = await fetch(`${baseUrl}/api/firebase-config.js`);
    assert.equal(res.status, 200);
    assert.match(String(res.headers.get('content-type') || ''), /application\/javascript/i);
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await res.text();
    assert.match(body, /window\.__EMIL_FIREBASE_API_KEY__\s*=/);
  });

  for (const file of ['index.html', 'mon-compte.html', 'concours.html', 'admin-concours.html']) {
    const content = await fs.readFile(path.join(ROOT_DIR, file), 'utf8');
    assert.equal(
      /<script[^>]+src="\/api\/firebase-config\.js"/i.test(content),
      false,
      `${file} must not contain static relative <script src="/api/firebase-config.js">`
    );
    assert.match(
      content,
      /emilApiUrl\(['"]\/api\/firebase-config\.js['"]\)/,
      `${file} should load /api/firebase-config.js via emilApiUrl()`
    );
  }
});

test('P6. Catalog hybrid dedup/REST fallback, IndexedDB cache hooks, lookbook reconciliation & active product filters', async () => {
  const html = await fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8');

  // IndexedDB helpers + saveLocal wiring
  assert.match(html, /window\.emilWriteIdbProducts\s*=/);
  assert.match(html, /window\.emilReadIdbProducts\s*=/);
  assert.match(html, /syncPublicNodesFromFirebaseRest/);

  // Deduplication & image prioritization check via isolated VM
  const dedupeBlock = extractBetween(html, 'function dedupeProductImgs(', 'window.mergeHybridProducts = mergeHybridProducts;', 'mergeHybridProducts');
  const mergeCtx = { window: {} };
  vm.createContext(mergeCtx);
  vm.runInContext(`${dedupeBlock}\nwindow.mergeHybridProducts = mergeHybridProducts;`, mergeCtx);
  const merged = mergeCtx.window.mergeHybridProducts(
    [
      { id: 'p1', title_fr: 'Parfum FB', imgs: ['data:image/jpeg;base64,AAA'] },
      { id: 'p1', title_fr: 'Parfum FB', imgs: ['data:image/jpeg;base64,AAA'] }
    ],
    [
      { id: 'p1', title_fr: 'Parfum SB', imgs: ['https://cdn.example.com/p1.webp'] },
      { id: 'p2', title_fr: 'Sac SB', imgs: ['https://cdn.example.com/p2.webp'] }
    ]
  );
  assert.equal(merged.length, 2, 'Strict deduplication must yield 2 unique IDs');
  assert.equal(merged[0].title_fr, 'Parfum FB', 'Firebase retains priority on shared ID');
  assert.deepStrictEqual(Array.from(merged[0].imgs), ['https://cdn.example.com/p1.webp', 'data:image/jpeg;base64,AAA'], 'HTTPS URL prioritized ahead of base64 without duplicates');

  // Lookbook reconciliation union check
  const lookbookBlock = extractBetween(html, 'window.__emilLookbookSources =', 'function renderReviewsDirect', 'reconcileLookbook');
  const lbCtx = { window: {}, lookbook: [], adminLoggedIn: false, cacheSet: () => {}, renderLookbook: () => {} };
  vm.createContext(lbCtx);
  vm.runInContext(lookbookBlock, lbCtx);
  lbCtx.window.reconcileLookbook('firebase', [{ id: 'fb1', videoUrl: 'https://fb/1.mp4' }, { id: 'fb2', videoUrl: 'https://fb/2.mp4' }]);
  const unioned = lbCtx.window.reconcileLookbook('supabase', [{ id: 'sb1', videoUrl: 'https://sb/1.mp4' }]);
  assert.equal(unioned.length, 3, 'Supabase lookbook load must merge with Firebase lookbook items without overwriting');

  // Home/shop filtering & handleKeyUpdate checks
  assert.match(html, /else if \(key === 'promoCodes'\)/, 'handleKeyUpdate must assign promoCodes');
  assert.match(html, /resolveFirebaseProductKey/, 'Sparse RTDB key resolution helper must exist');
  const filterBlock = extractBetween(html, 'function filterProducts()', 'function initInfiniteScroll', 'filterProducts');
  assert.match(filterBlock, /getValidProducts\(\)\.filter\(p => p\.active !== false\)/, 'filterProducts must exclude invalid/inactive products');
});

test('P7. Dynamic /api/supabase-config.js serving, JWT safety filtering & zero hardcoded legacy project in index.html', async () => {
  const mkJwt = (payload) => {
    const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${h}.${p}.sig`;
  };
  const validNewAnon = mkJwt({ iss: 'supabase', ref: 'tiaejuuheqxvgxydugmn', role: 'anon' });
  const wrongRefAnon = mkJwt({ iss: 'supabase', ref: 'qlddwmimgmrqnsfqrftd', role: 'anon' });
  const leakedPrivileged = mkJwt({ iss: 'supabase', ref: 'tiaejuuheqxvgxydugmn', role: 'service_' + 'role' });

  const prevUrl = process.env.SUPABASE_URL;
  const prevAnon = process.env.SUPABASE_ANON_KEY;
  try {
    // 1. Valid new project public config
    process.env.SUPABASE_URL = 'https://tiaejuuheqxvgxydugmn.supabase.co';
    process.env.SUPABASE_ANON_KEY = validNewAnon;
    await withIsolatedServer({}, async ({ baseUrl }) => {
      const res = await fetch(`${baseUrl}/api/supabase-config.js`);
      assert.equal(res.status, 200);
      assert.match(String(res.headers.get('content-type') || ''), /application\/javascript/i);
      assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const body = await res.text();
      assert.ok(body.includes('https://tiaejuuheqxvgxydugmn.supabase.co'));
      assert.ok(body.includes(validNewAnon));
      assert.ok(body.includes('__emilApplySupabaseConfig'));
    });

    // 2. Privileged JWT accidentally placed in SUPABASE_ANON_KEY must NEVER be emitted
    process.env.SUPABASE_ANON_KEY = leakedPrivileged;
    await withIsolatedServer({}, async ({ baseUrl }) => {
      const res = await fetch(`${baseUrl}/api/supabase-config.js`);
      const body = await res.text();
      assert.equal(body.includes(leakedPrivileged), false, 'Privileged key must never be emitted to browser');
      assert.match(body, /window\.__EMIL_SUPABASE_ANON_KEY__\s*=\s*""/);
    });

    // 3. Mismatched old project anon JWT must NEVER be emitted alongside new SUPABASE_URL
    process.env.SUPABASE_ANON_KEY = wrongRefAnon;
    await withIsolatedServer({}, async ({ baseUrl }) => {
      const res = await fetch(`${baseUrl}/api/supabase-config.js`);
      const body = await res.text();
      assert.equal(body.includes(wrongRefAnon), false, 'Old project anon key must be blocked when SUPABASE_URL targets new project');
      assert.match(body, /window\.__EMIL_SUPABASE_ANON_KEY__\s*=\s*""/);
    });
  } finally {
    if (prevUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevUrl;
    if (prevAnon === undefined) delete process.env.SUPABASE_ANON_KEY;
    else process.env.SUPABASE_ANON_KEY = prevAnon;
  }

  const indexHtml = await fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8');
  assert.equal(indexHtml.includes('qlddwmimgmrqnsfqrftd'), false, 'index.html must not contain legacy Supabase project ID');
  assert.equal(/<script[^>]+src="\/api\/supabase-config\.js"/i.test(indexHtml), false, 'index.html must not contain static relative /api/supabase-config.js');
  assert.match(indexHtml, /emilApiUrl\(['"]\/api\/supabase-config\.js['"]\)/);
  assert.match(indexHtml, /ensureSupabaseConfigLoaded/);
});

