import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseAttributes(rawAttrs) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(rawAttrs)) !== null) {
    const name = m[1].toLowerCase();
    if (m[2] !== undefined) attrs[name] = decodeHtmlEntities(m[2]);
    else if (m[3] !== undefined) attrs[name] = decodeHtmlEntities(m[3]);
    else if (m[4] !== undefined) attrs[name] = decodeHtmlEntities(m[4]);
    else attrs[name] = '';
  }
  return attrs;
}

function createFakeElement(tagName, attrs = {}) {
  const classSet = new Set(String(attrs.class || '').split(/\s+/).filter(Boolean));
  const dataset = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      dataset[camel] = v;
    }
  }
  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    id: attrs.id || '',
    attrs: { ...attrs },
    dataset,
    disabled: Object.prototype.hasOwnProperty.call(attrs, 'disabled'),
    style: {},
    children: [],
    parentElement: null,
    parentNode: null,
    _textContent: '',
    _innerHTML: '',
    classList: {
      add(...cls) { cls.forEach(c => classSet.add(c)); },
      remove(...cls) { cls.forEach(c => classSet.delete(c)); },
      toggle(c, force) {
        if (force === true) classSet.add(c);
        else if (force === false) classSet.delete(c);
        else if (classSet.has(c)) classSet.delete(c);
        else classSet.add(c);
      },
      contains(c) { return classSet.has(c); }
    },
    setAttribute(name, value) {
      const k = String(name).toLowerCase();
      this.attrs[k] = String(value);
      if (k === 'id') this.id = String(value);
      if (k === 'disabled') this.disabled = true;
      if (k === 'class') {
        classSet.clear();
        String(value).split(/\s+/).filter(Boolean).forEach(c => classSet.add(c));
      }
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = String(value);
      }
    },
    getAttribute(name) {
      const k = String(name).toLowerCase();
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
    },
    get textContent() {
      if (this._innerHTML && !this._textContent) {
        return decodeHtmlEntities(this._innerHTML.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
      }
      return this._textContent;
    },
    set textContent(v) {
      this._textContent = String(v ?? '');
      this._innerHTML = '';
      this.children = [];
    },
    get innerHTML() {
      return this._innerHTML;
    },
    set innerHTML(html) {
      this._innerHTML = String(html ?? '');
      this._textContent = '';
      this.children = [];
      rebuildTreeFromHtml(this, this._innerHTML);
    },
    querySelectorAll(selector) {
      return matchDescendants(this, selector);
    },
    querySelector(selector) {
      return matchDescendants(this, selector)[0] || null;
    },
    closest(selector) {
      let cur = this;
      while (cur) {
        if (matchesSimpleSelector(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
  };
  return el;
}

function matchesSimpleSelector(el, sel) {
  const s = sel.trim();
  if (!s) return false;
  if (s.startsWith('#')) return el.id === s.slice(1);
  // Support combined class/tag/attribute selectors like `.variant-opt[data-variant-type="size"]`
  const parts = s.match(/(^[a-zA-Z0-9_-]+|\.[a-zA-Z0-9_-]+|#[a-zA-Z0-9_-]+|\[[^\]]+\])/g);
  if (!parts) return false;
  for (const part of parts) {
    if (part.startsWith('.')) {
      if (!el.classList.contains(part.slice(1))) return false;
    } else if (part.startsWith('#')) {
      if (el.id !== part.slice(1)) return false;
    } else if (part.startsWith('[')) {
      const inner = part.slice(1, -1);
      const containsIdx = inner.indexOf('*=');
      if (containsIdx !== -1) {
        const attrName = inner.slice(0, containsIdx).trim();
        const attrVal = inner.slice(containsIdx + 2).trim().replace(/^["']|["']$/g, '');
        const actual = el.getAttribute(attrName);
        if (actual === null || !actual.includes(attrVal)) return false;
      } else {
        const eq = inner.indexOf('=');
        if (eq === -1) {
          if (el.getAttribute(inner) === null) return false;
        } else {
          const attrName = inner.slice(0, eq).trim();
          const attrVal = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
          if (el.getAttribute(attrName) !== attrVal) return false;
        }
      }
    } else {
      if (el.tagName !== part.toUpperCase()) return false;
    }
  }
  return true;
}

function matchDescendants(root, selector) {
  const out = [];
  const visit = (node) => {
    for (const child of node.children || []) {
      if (matchesSimpleSelector(child, selector)) out.push(child);
      visit(child);
    }
  };
  visit(root);
  return out;
}

// Parse HTML fragment preserving element hierarchy for buttons, divs, spans, variant-options
function rebuildTreeFromHtml(rootEl, html) {
  const tokenRe = /<(\/?)([a-zA-Z0-9]+)([^>]*)>|([^<]+)/g;
  const stack = [rootEl];
  const voidTags = new Set(['img', 'br', 'hr', 'input', 'meta', 'link']);
  let m;
  while ((m = tokenRe.exec(html)) !== null) {
    if (m[4] !== undefined) {
      const top = stack[stack.length - 1];
      top._textContent += decodeHtmlEntities(m[4]);
      continue;
    }
    const isClose = m[1] === '/';
    const tag = m[2].toLowerCase();
    const rawAttrs = m[3] || '';
    if (isClose) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName === tag.toUpperCase()) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const attrs = parseAttributes(rawAttrs);
    const node = createFakeElement(tag, attrs);
    const parent = stack[stack.length - 1];
    node.parentElement = parent;
    node.parentNode = parent;
    parent.children.push(node);
    const selfClosing = rawAttrs.trim().endsWith('/') || voidTags.has(tag);
    if (!selfClosing) {
      stack.push(node);
    }
  }
}

function sliceBetweenMarkers(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.notEqual(start, -1, `Missing start marker: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  assert.notEqual(end, -1, `Missing end marker: ${endMarker}`);
  return src.slice(start, end);
}

async function createStorefrontHarness(initialProducts = [], initialCart = []) {
  const html = await fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8');

  const escFn = sliceBetweenMarkers(html, 'function esc(str) {', '/* Localised payment selector');
  const helpersAndProductCode = sliceBetweenMarkers(
    html,
    'function parseVariantListClient(value) {',
    'function renderInsightBadgesHtml(p) {'
  );
  const renderCardCode = sliceBetweenMarkers(
    html,
    'function renderProductCard(p, cardIndex = 99) {',
    'function patchProductCardInPlace('
  );
  const modalAndCartCode = sliceBetweenMarkers(
    html,
    'function getCartLineKey(id, opts = {}) {',
    'window.__emilFreeDeliveryPromo = window.__emilFreeDeliveryPromo || null;'
  );
  const renderCartCode = sliceBetweenMarkers(
    html,
    'function renderCart() {',
    'function openCart() {'
  );

  const elementsById = new Map();
  const ids = [
    'pm-title', 'pm-body', 'product-modal', 'cart-items-list', 'cart-footer',
    'cart-subtotal', 'cart-engravings-row', 'cart-engravings', 'cart-promo-savings-row',
    'cart-promo-savings', 'cart-total-savings-row', 'cart-total-savings', 'cart-delivery',
    'cart-delivery-original', 'cart-delivery-promo-note', 'cart-total', 'cart-drawer',
    'cart-overlay', 'cart-count', 'toast', 'toast-msg'
  ];
  for (const id of ids) {
    const el = createFakeElement('div', { id });
    if (id === 'toast') {
      const icon = createFakeElement('span', { class: 'toast-icon' });
      icon.parentElement = el;
      el.children.push(icon);
    }
    elementsById.set(id, el);
  }

  const localStorageMap = new Map();
  if (initialCart.length) {
    localStorageMap.set('cart', JSON.stringify(initialCart));
  }

  const toasts = [];
  const storageApi = {
    get(k, fallback) {
      if (!localStorageMap.has(k)) return fallback;
      try { return JSON.parse(localStorageMap.get(k)); } catch { return fallback; }
    },
    set(k, v) {
      localStorageMap.set(k, JSON.stringify(v));
    }
  };

  const sandbox = {
    console,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    JSON,
    Infinity,
    isNaN,
    parseFloat,
    parseInt,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout,
    clearTimeout,
    lang: 'fr',
    PRODUCT_IMAGE_FALLBACK: '/fallback.png',
    categories: [{ id: 'parfums', nameFR: 'Parfums', nameEN: 'Perfumes' }, { id: 'chaussures', nameFR: 'Chaussures', nameEN: 'Shoes' }, { id: 'mode', nameFR: 'Mode', nameEN: 'Fashion' }],
    products: initialProducts,
    cart: storageApi.get('cart', []),
    pmQty: 1,
    selectedSize: null,
    selectedPointure: null,
    selectedColor: null,
    selectedVolume: null,
    DB: storageApi,
    localStorage: {
      getItem: (k) => (localStorageMap.has(k) ? localStorageMap.get(k) : null),
      setItem: (k, v) => { localStorageMap.set(k, String(v)); },
      removeItem: (k) => { localStorageMap.delete(k); }
    },
    window: null,
    document: {
      getElementById(id) {
        if (elementsById.has(id)) return elementsById.get(id);
        // Also search inside pm-body and cart-items-list dynamically
        for (const root of [elementsById.get('pm-body'), elementsById.get('cart-items-list')]) {
          if (!root) continue;
          const found = root.querySelector(`#${id}`);
          if (found) return found;
        }
        return null;
      },
      querySelector(sel) {
        for (const el of elementsById.values()) {
          if (matchesSimpleSelector(el, sel)) return el;
          const found = el.querySelector(sel);
          if (found) return found;
        }
        return null;
      },
      querySelectorAll(sel) {
        const res = [];
        for (const el of elementsById.values()) {
          if (matchesSimpleSelector(el, sel)) res.push(el);
          res.push(...el.querySelectorAll(sel));
        }
        return res;
      },
      body: { style: {} }
    },
    getCat: (id) => sandbox.categories.find(c => String(c.id) === String(id)),
    getProd: (id) => sandbox.products.find(p => String(p.id) === String(id)),
    catName: (c) => c.nameFR,
    prodName: (p) => p.title_fr || p.nameFR || p.name || 'Produit',
    prodDesc: (p) => p.description_fr || p.descFR || p.desc || '',
    getProductDisplayImage: (p) => (Array.isArray(p.images) && p.images[0]) || (Array.isArray(p.imgs) && p.imgs[0]) || '/img.png',
    fmt: (v) => `${Number(v || 0).toLocaleString('fr-FR')} FCFA`,
    t: (k) => ({
      add_cart: 'Ajouter',
      view_product: '👁',
      bundle_badge: 'PACK',
      new_badge: 'NOUVEAU',
      qty_label: 'Quantité',
      toast_added: 'Produit ajouté au panier !',
      toast_removed: 'Produit retiré.',
      cart_empty: 'Votre panier est vide',
      cart_empty_sub: 'Ajoutez des produits pour commencer'
    }[k] || k),
    showToast: (msg, icon = '✅') => { toasts.push({ msg, icon }); },
    saveCart: () => {
      storageApi.set('cart', sandbox.cart);
      elementsById.get('cart-count').textContent = String(sandbox.cart.reduce((s, i) => s + Number(i.qty || 0), 0));
    },
    openCart: () => {
      sandbox.renderCart();
      elementsById.get('cart-drawer').classList.add('open');
    },
    closeModal: (id) => {
      elementsById.get(id)?.classList.remove('open');
    },
    renderProductModalRecommendations: async () => {},
    renderCartRecommendations: async () => {},
    renderInsightBadgesHtml: () => '',
    renderInsightMetaHtml: () => '',
    getEngravingConfig: () => null,
    getEngravingText: () => '',
    getLineEngravingInfo: (item, p) => {
      if (!item.engravingText) return null;
      return { text: item.engravingText, price: Number(item.engravingPrice || p?.engraving?.price || 0), lineKey: sandbox.getCartLineKey(item.id, item) };
    },
    calcCartTotals: () => {
      const subtotal = sandbox.cart.reduce((s, item) => {
        const p = sandbox.getProd(item.id);
        const unit = item.price !== undefined && item.price !== null ? Number(item.price) : Number(p?.price || 0);
        return s + unit * Math.max(1, Number(item.qty || 1));
      }, 0);
      return {
        subtotal,
        engravingsTotal: 0,
        promoSavings: 0,
        delivery: 1500,
        normalDelivery: 1500,
        freeDeliveryApplied: false,
        totalSavings: 0,
        total: subtotal + 1500
      };
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);

  const combinedScript = [
    escFn,
    helpersAndProductCode,
    renderCardCode,
    modalAndCartCode,
    renderCartCode
  ].join('\n;\n');

  vm.runInContext(combinedScript, sandbox, { filename: 'index-variant-harness.js' });

  // Simulate real browser click on an HTML element inside #pm-body or #cart-items-list:
  // checks disabled state and executes the decoded inline `onclick` attribute as `Function.call(el)`.
  function clickElement(el) {
    assert.ok(el, 'Element to click must exist');
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') {
      return false; // native <button disabled> ignores clicks
    }
    const handler = el.getAttribute('onclick');
    if (!handler) return false;
    // Wrap inside `with (globalThis)` style call via vm so browser inline onclick semantics run faithfully
    sandbox.__clickedEl = el;
    vm.runInContext(`(function() { ${handler} }).call(__clickedEl)`, sandbox);
    return true;
  }

  return {
    html,
    sandbox,
    elementsById,
    toasts,
    localStorageMap,
    clickElement,
    getPmBody: () => elementsById.get('pm-body'),
    getCartList: () => elementsById.get('cart-items-list')
  };
}

test('Static HTML & CSS checks: variant buttons use safe <button> markup and mobile touch CSS without broken onclick JSON.stringify', async () => {
  const html = await fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8');

  // Ensure openProduct no longer puts ${JSON.stringify(...)} inside onclick="selectVariant(...)"
  assert.equal(
    /onclick="selectVariant\(this,[^"]*JSON\.stringify/.test(html),
    false,
    'Variant buttons must never embed JSON.stringify inside double-quoted onclick HTML attribute'
  );

  assert.match(html, /class="variant-opt" data-variant-type="size" data-variant-value="\$\{esc\(String\(s\)\)\}" aria-pressed="false" onclick="selectVariant\(this\)"/);
  assert.match(html, /class="variant-opt" data-variant-type="pointure" data-variant-value="\$\{esc\(String\(pt\)\)\}" aria-pressed="false" onclick="selectVariant\(this\)"/);
  assert.match(html, /class="variant-opt" data-variant-type="color" data-variant-value="\$\{esc\(String\(c\)\)\}" aria-pressed="false" onclick="selectVariant\(this\)"/);
  assert.match(html, /touch-action:manipulation;-webkit-tap-highlight-color:transparent;user-select:none/);
  assert.match(html, /\.variant-opt\.is-disabled,\.variant-opt:disabled\{/);
});

test('1. Product with multiple colors (including quotes, apostrophes, accents) selects and switches cleanly', async () => {
  const products = [
    {
      id: 'p-colors-1',
      catId: 'mode',
      title_fr: 'Sac Cuir Luxe',
      price: 25000,
      stock: 10,
      colors: ['BLANC', 'NOIR', "Marron d'Or", 'ROSE "Edition"', 'Bleu Ciel & Or']
    }
  ];
  const h = await createStorefrontHarness(products);
  const { sandbox, clickElement, getPmBody } = h;

  sandbox.openProduct('p-colors-1');
  const colorButtons = getPmBody().querySelectorAll('.variant-opt[data-variant-type="color"]');
  assert.equal(colorButtons.length, 5);

  // Clicking first color selects it and updates DOM + state
  clickElement(colorButtons[0]);
  assert.equal(sandbox.selectedColor, 'BLANC');
  assert.equal(colorButtons[0].classList.contains('active'), true);
  assert.equal(colorButtons[0].getAttribute('aria-pressed'), 'true');

  // Switching repeatedly across colors including apostrophe and double-quotes
  clickElement(colorButtons[2]);
  assert.equal(sandbox.selectedColor, "Marron d'Or");
  assert.equal(colorButtons[0].classList.contains('active'), false);
  assert.equal(colorButtons[0].getAttribute('aria-pressed'), 'false');
  assert.equal(colorButtons[2].classList.contains('active'), true);
  assert.equal(colorButtons[2].getAttribute('aria-pressed'), 'true');

  clickElement(colorButtons[3]);
  assert.equal(sandbox.selectedColor, 'ROSE "Edition"');
  assert.equal(colorButtons[2].classList.contains('active'), false);
  assert.equal(colorButtons[3].classList.contains('active'), true);

  clickElement(colorButtons[4]);
  assert.equal(sandbox.selectedColor, 'Bleu Ciel & Or');

  sandbox.addFromModal('p-colors-1');
  assert.equal(sandbox.cart.length, 1);
  assert.equal(sandbox.cart[0].color, 'Bleu Ciel & Or');
  assert.match(h.getCartList().innerHTML, /Bleu Ciel &amp; Or/);

  // Clicking increment on rendered cart line uses data-line-key safely
  const plusBtn = h.getCartList().querySelector('.qty-btn[onclick*="changeQtyByLineKey(this.dataset.lineKey,1)"]');
  assert.ok(plusBtn);
  clickElement(plusBtn);
  assert.equal(sandbox.cart[0].qty, 2);
});

test('2. Product with multiple pointures enforces selection, allows switching, and creates distinct cart lines', async () => {
  const products = [
    {
      id: 'p-shoes-1',
      catId: 'chaussures',
      title_fr: 'Escarpins Dorés',
      price: 32000,
      stock: 8,
      pointures: ['37', '38', '39', '40', '41', '42']
    }
  ];
  const h = await createStorefrontHarness(products);
  const { sandbox, clickElement, getPmBody, toasts } = h;

  sandbox.openProduct('p-shoes-1');
  // Trying to add before selecting pointure should fail cleanly
  sandbox.addFromModal('p-shoes-1');
  assert.equal(sandbox.cart.length, 0);
  assert.match(toasts[toasts.length - 1].msg, /pointure/i);

  const ptButtons = getPmBody().querySelectorAll('.variant-opt[data-variant-type="pointure"]');
  assert.equal(ptButtons.length, 6);

  clickElement(ptButtons[1]); // 38
  assert.equal(sandbox.selectedPointure, '38');
  clickElement(ptButtons[4]); // 41
  assert.equal(sandbox.selectedPointure, '41');
  assert.equal(ptButtons[1].classList.contains('active'), false);
  assert.equal(ptButtons[4].classList.contains('active'), true);

  sandbox.addFromModal('p-shoes-1');
  assert.equal(sandbox.cart.length, 1);
  assert.equal(sandbox.cart[0].pointure, '41');

  // Reopen modal and add pointure 39 -> should create second separate cart line
  sandbox.openProduct('p-shoes-1');
  const ptButtons2 = getPmBody().querySelectorAll('.variant-opt[data-variant-type="pointure"]');
  clickElement(ptButtons2[2]); // 39
  sandbox.addFromModal('p-shoes-1');

  assert.equal(sandbox.cart.length, 2);
  assert.equal(sandbox.cart[0].pointure, '41');
  assert.equal(sandbox.cart[1].pointure, '39');

  // Remove first line via rendered cart remove button
  const removeButtons = h.getCartList().querySelectorAll('.cart-item-remove');
  assert.equal(removeButtons.length, 2);
  clickElement(removeButtons[0]);
  assert.equal(sandbox.cart.length, 1);
  assert.equal(sandbox.cart[0].pointure, '39');
});

test('3. Sizes and volumes (with empty p.variants: [], price updates, stock clamping, and out-of-stock volume lock)', async () => {
  const products = [
    {
      id: 'p-perfume-1',
      catId: 'parfums',
      title_fr: 'Oud Impérial',
      price: 15000,
      stock: 12,
      sizes: ['Coffret Classique', 'Coffret Prestige'],
      variants: [], // Must NOT shadow volumes!
      volumes: [
        { name: '50ml', price: 15000, stock: 2 },
        { name: '100ml', price: 25000, stock: 5 },
        { name: '200ml', price: 45000, stock: 0 }
      ]
    },
    {
      id: 'p-perfume-all-oos',
      catId: 'parfums',
      title_fr: 'Ambre Épuisé',
      price: 20000,
      stock: 5,
      volumes: [
        { name: '50ml', price: 20000, stock: 0 },
        { name: '100ml', price: 32000, stock: 0 }
      ]
    }
  ];

  const h = await createStorefrontHarness(products);
  const { sandbox, clickElement, getPmBody, elementsById } = h;

  // All-OOS volume product must be treated as unavailable
  assert.equal(sandbox.isProductAvailableForCart(products[1]), false);
  assert.equal(sandbox.addToCart('p-perfume-all-oos', 1, null, null, '50ml'), false);

  sandbox.openProduct('p-perfume-1');
  const sizeButtons = getPmBody().querySelectorAll('.variant-opt[data-variant-type="size"]');
  const volButtons = getPmBody().querySelectorAll('.variant-opt[data-variant-type="volume"]');
  assert.equal(sizeButtons.length, 2);
  assert.equal(volButtons.length, 3);

  // Verify 200ml is disabled and ignored on click
  assert.equal(volButtons[2].disabled, true);
  assert.equal(volButtons[2].classList.contains('is-disabled'), true);
  assert.equal(clickElement(volButtons[2]), false);
  assert.equal(sandbox.selectedVolume, null);

  // Select 50ml -> price updates to 15 000 FCFA, stock updates to 2, qty clamped at 2
  assert.equal(clickElement(volButtons[0]), true);
  assert.equal(sandbox.selectedVolume, '50ml');
  assert.match(sandbox.document.getElementById('pm-price').textContent, /15\s?000 FCFA/);
  assert.match(sandbox.document.getElementById('pm-stock-status').textContent, /2/);

  sandbox.changePMQty(5);
  assert.equal(sandbox.pmQty, 2, 'Modal quantity must be clamped to variant stock (2)');

  // Switch to 100ml -> price updates to 25 000 FCFA, stock updates to 5
  assert.equal(clickElement(volButtons[1]), true);
  assert.equal(sandbox.selectedVolume, '100ml');
  assert.match(sandbox.document.getElementById('pm-price').textContent, /25\s?000 FCFA/);
  assert.match(sandbox.document.getElementById('pm-stock-status').textContent, /5/);

  // Direct addToCart with out-of-stock 200ml must also fail
  assert.equal(sandbox.addToCart('p-perfume-1', 1, 'Coffret Classique', null, '200ml'), false);

  // Select size + 50ml and add 2 units -> 3rd unit rejected by variant stock cap
  clickElement(sizeButtons[1]); // Coffret Prestige
  clickElement(volButtons[0]); // 50ml (stock 2)
  assert.equal(sandbox.pmQty, 2);
  sandbox.addFromModal('p-perfume-1');
  assert.equal(sandbox.cart.length, 1);
  assert.equal(sandbox.cart[0].size, 'Coffret Prestige');
  assert.equal(sandbox.cart[0].volume, '50ml');
  assert.equal(sandbox.cart[0].price, 15000);
  assert.equal(sandbox.cart[0].qty, 2);

  // Trying to increase cart quantity past variant stock (2) must be rejected
  const lineKey = sandbox.getCartLineKey('p-perfume-1', sandbox.cart[0]);
  sandbox.changeQtyByLineKey(lineKey, 1);
  assert.equal(sandbox.cart[0].qty, 2);
  assert.equal(elementsById.get('cart-count').textContent, '2');
});

test('4. Combined multiple variants (pointures + colors), persistence in localStorage, and live SSE re-sync preservation', async () => {
  const products = [
    {
      id: 'p-combo-1',
      catId: 'chaussures',
      title_fr: 'Sandales Élégance',
      price: 28000,
      stock: 15,
      pointures: ['38', '39', '40'],
      colors: ['Bordeaux', "Noir d'Ébène"]
    }
  ];
  const h = await createStorefrontHarness(products);
  const { sandbox, clickElement, getPmBody } = h;

  sandbox.openProduct('p-combo-1');
  const ptBtns = getPmBody().querySelectorAll('.variant-opt[data-variant-type="pointure"]');
  const colorBtns = getPmBody().querySelectorAll('.variant-opt[data-variant-type="color"]');

  clickElement(ptBtns[1]); // 39
  clickElement(colorBtns[1]); // Noir d'Ébène

  // Selecting color must NOT clear pointure .active
  assert.equal(ptBtns[1].classList.contains('active'), true);
  assert.equal(colorBtns[1].classList.contains('active'), true);

  // Simulate live SSE product update while modal is open: price updates, selections remain active in DOM
  products[0].price = 29500;
  const resynced = sandbox.window.emilSyncOpenProductModal();
  assert.equal(resynced, true);
  const ptAfter = getPmBody().querySelectorAll('.variant-opt[data-variant-type="pointure"]');
  const colorAfter = getPmBody().querySelectorAll('.variant-opt[data-variant-type="color"]');
  assert.equal(ptAfter[1].classList.contains('active'), true);
  assert.equal(ptAfter[1].getAttribute('aria-pressed'), 'true');
  assert.equal(colorAfter[1].classList.contains('active'), true);
  assert.equal(colorAfter[1].getAttribute('aria-pressed'), 'true');
  assert.match(sandbox.document.getElementById('pm-price').textContent, /29\s?500 FCFA/);

  sandbox.addFromModal('p-combo-1');
  assert.equal(sandbox.cart.length, 1);
  assert.equal(sandbox.cart[0].pointure, '39');
  assert.equal(sandbox.cart[0].color, "Noir d'Ébène");
  assert.equal(sandbox.cart[0].price, 29500);

  // Simulate page reload / new session reading saved cart from localStorage
  const savedCart = JSON.parse(h.localStorageMap.get('cart'));
  const hReloaded = await createStorefrontHarness(products, savedCart);
  hReloaded.sandbox.renderCart();
  assert.equal(hReloaded.sandbox.cart.length, 1);
  assert.equal(hReloaded.sandbox.cart[0].pointure, '39');
  assert.equal(hReloaded.sandbox.cart[0].color, "Noir d'Ébène");
  assert.match(hReloaded.getCartList().innerHTML, /Pointure: 39 · Couleur: Noir d&#039;Ébène/);
});

test('5. Product with NO variants adds directly without requiring variant selection', async () => {
  const products = [
    {
      id: 'p-simple-1',
      catId: 'mode',
      title_fr: 'Brume Corporelle Simple',
      price: 9000,
      stock: 10,
      sizes: [],
      pointures: [],
      colors: [],
      volumes: []
    }
  ];
  const h = await createStorefrontHarness(products);
  const { sandbox, getPmBody } = h;

  const cardHtml = sandbox.renderProductCard(products[0], 0);
  assert.match(cardHtml, /addToCart\('p-simple-1'\)/);

  sandbox.quickAddOrOpenProduct('p-simple-1');
  assert.equal(sandbox.cart.length, 1);
  assert.equal(sandbox.cart[0].id, 'p-simple-1');
  assert.equal(sandbox.cart[0].qty, 1);

  // Also test opening modal + clicking addFromModal on a no-variant product
  sandbox.openProduct('p-simple-1');
  assert.equal(getPmBody().querySelectorAll('.variant-opt').length, 0);
  sandbox.addFromModal('p-simple-1');
  assert.equal(sandbox.cart.length, 1);
  assert.equal(sandbox.cart[0].qty, 2);
});
