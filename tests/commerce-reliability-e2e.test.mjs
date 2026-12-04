import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import { createServer } from '../backend/server.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

async function startIsolatedServer(options = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-e2e-'));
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
  return {
    baseUrl,
    tmpDir,
    async close() {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  };
}

async function req(baseUrl, route, { method = 'GET', body, token, headers = {} } = {}) {
  const hdrs = { 'Content-Type': 'application/json', Accept: 'application/json', ...headers };
  if (token) hdrs.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: hdrs,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function setupAdmin(baseUrl, password = 'EmilE2ePassword!2026') {
  await req(baseUrl, '/api/admin/auth/setup', { method: 'POST', body: { password } });
  const login = await req(baseUrl, '/api/admin/login', { method: 'POST', body: { password } });
  assert.equal(login.status, 200);
  assert.ok(login.data.token);
  return login.data.token;
}

async function seedCatalog(baseUrl, token, products, extra = {}) {
  const rp = await req(baseUrl, '/api/store/products', {
    method: 'PUT',
    token,
    body: { value: products }
  });
  assert.equal(rp.status, 200, `seed products failed: ${JSON.stringify(rp.data)}`);
  if (extra.promoCodes) {
    const r = await req(baseUrl, '/api/store/promoCodes', {
      method: 'PUT',
      token,
      body: { value: extra.promoCodes }
    });
    assert.equal(r.status, 200);
  }
  if (extra.giftSettings) {
    const r = await req(baseUrl, '/api/store/giftSettings', {
      method: 'PUT',
      token,
      body: { value: extra.giftSettings }
    });
    assert.equal(r.status, 200);
  }
  if (extra.bundleRelations) {
    const r = await req(baseUrl, '/api/store/bundleRelations', {
      method: 'PUT',
      token,
      body: { value: extra.bundleRelations }
    });
    assert.equal(r.status, 200);
  }
}

const SAMPLE_PRODUCTS = [
  {
    id: 'parfum-oud',
    nameFR: 'Oud Impérial',
    nameEN: 'Imperial Oud',
    catId: 'parfums',
    price: 25000,
    stock: 12,
    active: true,
    volumes: [{ value: '50ml', price: 25000 }, { value: '100ml', price: 42000 }],
    engraving: { enabled: true, price: 2500, maxLength: 20 }
  },
  {
    id: 'sneaker-royal',
    nameFR: 'Sneakers Royal Noir',
    nameEN: 'Royal Black Sneakers',
    catId: 'chaussures',
    price: 35000,
    stock: 6,
    active: true,
    pointures: ['41', '42', '43'],
    colors: ['Noir', 'Or'],
    variants: {
      pointures: [{ value: '42', price: 38000 }, { value: '43', price: 39000 }]
    }
  },
  {
    id: 'ess-1',
    nameFR: 'Fiole Musc A',
    catId: 'essentiels',
    price: 500,
    stock: 20,
    active: true,
    isEssential: true
  },
  {
    id: 'ess-2',
    nameFR: 'Fiole Ambre B',
    catId: 'essentiels',
    price: 600,
    stock: 20,
    active: true,
    isEssential: true
  },
  {
    id: 'bracelet-or',
    nameFR: 'Bracelet Or Signature',
    catId: 'accessoires',
    price: 15000,
    stock: 8,
    active: true
  },
  {
    id: 'rupture-item',
    nameFR: 'Édition Épuisée',
    catId: 'accessoires',
    price: 20000,
    stock: 0,
    active: true
  },
  {
    id: 'inactive-item',
    nameFR: 'Produit Archivé',
    catId: 'accessoires',
    price: 18000,
    stock: 5,
    active: false
  }
];

test('E1. Server-side authoritative pricing: variants, pointures, engravings, 3-for-1000, gift fee & anti-tampering', async () => {
  const ctx = await startIsolatedServer();
  try {
    const token = await setupAdmin(ctx.baseUrl);
    await seedCatalog(ctx.baseUrl, token, SAMPLE_PRODUCTS, {
      promoCodes: [{ code: 'EMIL10', discount: 10, used: false }],
      giftSettings: { enabled: true, price: 2000 }
    });

    // Quote with 100ml variant (42000) + pointure 42 (38000) + engraving (2500) + 4 essentials (3x ess-2 @600 + 1x ess-1 @500 -> 1000 + 500 = 1500, savings 800) + gift (2000)
    const quoteRes = await req(ctx.baseUrl, '/api/pricing/quote', {
      method: 'POST',
      body: {
        city: 'Douala',
        quartier: 'Akwa',
        promoCode: 'EMIL10',
        giftSelected: true,
        engravings: {
          'parfum-oud|||100ml': { text: 'EMIL 2026' }
        },
        items: [
          { id: 'parfum-oud', qty: 1, volume: '100ml', lineKey: 'parfum-oud|||100ml', price: 1 },
          { id: 'sneaker-royal', qty: 1, pointure: '42', color: 'Noir', price: 1 },
          { id: 'ess-2', qty: 3 },
          { id: 'ess-1', qty: 1 }
        ]
      }
    });
    assert.equal(quoteRes.status, 200);
    const q = quoteRes.data;
    assert.equal(q.itemsSubtotal, 42000 + 38000 + 1500); // 81500
    assert.equal(q.engravingsTotal, 2500);
    assert.equal(q.subtotal, 84000);
    assert.equal(q.essentialsSavings, 800);
    assert.equal(q.giftFee, 2000);
    assert.equal(q.promoCode, 'EMIL10');
    assert.equal(q.promoDiscount, 8400);

    // Stock overflow blocked with 400
    const oosRes = await req(ctx.baseUrl, '/api/pricing/quote', {
      method: 'POST',
      body: { city: 'Douala', quartier: 'Akwa', items: [{ id: 'rupture-item', qty: 1 }] }
    });
    assert.equal(oosRes.status, 400);

    // Inactive product blocked with 400
    const inactRes = await req(ctx.baseUrl, '/api/pricing/quote', {
      method: 'POST',
      body: { city: 'Douala', quartier: 'Akwa', items: [{ id: 'inactive-item', qty: 1 }] }
    });
    assert.equal(inactRes.status, 400);

    // Tampered client prices & delivery fee overridden by POST /api/orders
    const orderRes = await req(ctx.baseUrl, '/api/orders', {
      method: 'POST',
      body: {
        orderId: 'EMIL-E2E-TAMPER-1',
        name: 'Client Honnête',
        phone: '+237690112233',
        city: 'Douala',
        quartier: 'Akwa',
        address: 'Rue Foch',
        subtotal: 500,
        deliveryFee: 0,
        giftSelected: true,
        giftMessage: 'Joyeux anniversaire',
        promoCode: 'EMIL10',
        promoDiscount: 50000,
        engravings: { 'parfum-oud|||100ml': { text: 'EMIL 2026' } },
        items: [{ id: 'parfum-oud', qty: 1, volume: '100ml', lineKey: 'parfum-oud|||100ml', price: 100 }],
        method: 'whatsapp',
        channel: 'whatsapp'
      }
    });
    assert.equal(orderRes.status, 201);
    assert.equal(orderRes.data.tamperCorrected, true);
    assert.equal(orderRes.data.order.itemsSubtotal, 42000);
    assert.equal(orderRes.data.order.engravingsTotal, 2500);
    assert.equal(orderRes.data.order.subtotal, 44500);
    assert.equal(orderRes.data.order.giftFee, 2000);
    assert.equal(orderRes.data.order.promoDiscount, 4450);
    assert.equal(orderRes.data.order.total, 44500 + 2000 - 4450);
  } finally {
    await ctx.close();
  }
});

test('E2. Free delivery configurable thresholds (minOrderAmount, eligibleCities, eligibleZones) & historical immutability', async () => {
  const now = new Date('2026-12-04T10:00:00Z').getTime();
  const ctx = await startIsolatedServer({ getNow: () => now });
  try {
    const token = await setupAdmin(ctx.baseUrl);
    await seedCatalog(ctx.baseUrl, token, SAMPLE_PRODUCTS);

    // Configure conditional campaign: min 30000 FCFA, Douala only, Zones A & C only
    const cfgRes = await req(ctx.baseUrl, '/api/admin/promo/free-delivery/config', {
      method: 'PUT',
      token,
      body: {
        enabled: true,
        maxSlots: 5,
        deadlineAt: '2027-02-01T23:59:59Z',
        minOrderAmount: 30000,
        eligibleCities: ['Douala'],
        eligibleZones: ['A', 'C']
      }
    });
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.data.campaign.minOrderAmount, 30000);

    // 1. Order below 30,000 FCFA in Akwa (Zone C, normal 1000 FCFA) -> pays 1000 FCFA
    const lowAmt = await req(ctx.baseUrl, '/api/orders', {
      method: 'POST',
      body: {
        orderId: 'EMIL-FD-LOW',
        name: 'Client Low',
        phone: '+237690100001',
        city: 'Douala',
        quartier: 'Akwa',
        address: 'Akwa',
        items: [{ id: 'bracelet-or', qty: 1 }], // 15000 < 30000
        method: 'whatsapp',
        channel: 'whatsapp'
      }
    });
    assert.equal(lowAmt.status, 201);
    assert.equal(lowAmt.data.promoFreeDelivery, false);
    assert.equal(lowAmt.data.order.deliveryFee, 1000);

    // 2. Order >= 30,000 FCFA in Yaoundé -> pays Yaoundé fee (1500)
    const wrongCity = await req(ctx.baseUrl, '/api/orders', {
      method: 'POST',
      body: {
        orderId: 'EMIL-FD-YDE',
        name: 'Client Yde',
        phone: '+237690100002',
        city: 'Yaoundé',
        address: 'Bastos',
        items: [{ id: 'parfum-oud', qty: 1, volume: '100ml' }], // 42000
        method: 'whatsapp',
        channel: 'whatsapp'
      }
    });
    assert.equal(wrongCity.status, 201);
    assert.equal(wrongCity.data.promoFreeDelivery, false);
    assert.equal(wrongCity.data.order.deliveryFee, 1500);

    // 3. Order >= 30,000 FCFA in Douala Bonapriso (Zone D) -> pays Zone D fee (1500)
    const wrongZone = await req(ctx.baseUrl, '/api/orders', {
      method: 'POST',
      body: {
        orderId: 'EMIL-FD-ZONE-D',
        name: 'Client Zone D',
        phone: '+237690100003',
        city: 'Douala',
        quartier: 'Bonapriso',
        address: 'Bonapriso',
        items: [{ id: 'parfum-oud', qty: 1, volume: '100ml' }],
        method: 'whatsapp',
        channel: 'whatsapp'
      }
    });
    assert.equal(wrongZone.status, 201);
    assert.equal(wrongZone.data.promoFreeDelivery, false);
    assert.equal(wrongZone.data.order.deliveryFee, 1500);

    // 4. Eligible order >= 30,000 FCFA in Douala Akwa (Zone C) -> FREE (0 FCFA)
    const okOrder = await req(ctx.baseUrl, '/api/orders', {
      method: 'POST',
      body: {
        orderId: 'EMIL-FD-OK',
        name: 'Client Akwa OK',
        phone: '+237690100004',
        city: 'Douala',
        quartier: 'Akwa',
        address: 'Akwa',
        items: [{ id: 'parfum-oud', qty: 1, volume: '100ml' }],
        method: 'whatsapp',
        channel: 'whatsapp'
      }
    });
    assert.equal(okOrder.status, 201);
    assert.equal(okOrder.data.promoFreeDelivery, true);
    assert.equal(okOrder.data.order.deliveryFee, 0);
    assert.equal(okOrder.data.order.normalDeliveryFee, 1000);

    // Confirm OK order and verify financial snapshot stays 0 FCFA even after campaign disabled & threshold changed
    await req(ctx.baseUrl, '/api/admin/promo/free-delivery/confirm', {
      method: 'POST',
      token,
      body: { orderId: 'EMIL-FD-OK' }
    });
    await req(ctx.baseUrl, '/api/admin/promo/free-delivery/config', {
      method: 'PUT',
      token,
      body: { enabled: false, minOrderAmount: 999999 }
    });
    const listAfter = await req(ctx.baseUrl, '/api/admin/orders', { token });
    const historical = listAfter.data.orders.find(o => o.id === 'EMIL-FD-OK');
    assert.equal(historical.deliveryFee, 0);
    assert.equal(historical.total, 42000);
  } finally {
    await ctx.close();
  }
});

test('E3. Deferred promo code consumption & deferred idempotent loyalty attribution across release and confirmation', async () => {
  const ctx = await startIsolatedServer();
  try {
    const token = await setupAdmin(ctx.baseUrl);
    await seedCatalog(ctx.baseUrl, token, SAMPLE_PRODUCTS, {
      promoCodes: [{ code: 'VIPONE', discount: 20, used: false }]
    });

    // Pending order reserves VIPONE, does NOT finalize uses=1 and awards 0 loyalty points
    const o1 = await req(ctx.baseUrl, '/api/orders', {
      method: 'POST',
      body: {
        orderId: 'EMIL-LOYAL-1',
        name: 'Klara',
        phone: '+237699111222',
        city: 'Douala',
        quartier: 'Akwa',
        address: 'Akwa',
        promoCode: 'VIPONE',
        items: [{ id: 'parfum-oud', qty: 1, volume: '50ml' }],
        method: 'whatsapp',
        channel: 'whatsapp'
      }
    });
    assert.equal(o1.status, 201);
    assert.equal(o1.data.order.promoDiscount, 5000);
    assert.equal(o1.data.order.loyaltyPointsAwarded || 0, 0);

    // Check loyalty balance is still 0 before confirmation
    const loyBefore = await req(ctx.baseUrl, '/api/store/loyaltyCustomers', { token });
    assert.equal(loyBefore.status, 200);
    assert.equal(Number(loyBefore.data?.value?.['+237699111222']?.points || 0), 0);

    // Second order while VIPONE is reserved for order 1 cannot use maxUses=1 promo
    const vBlocked = await req(ctx.baseUrl, '/api/promo-codes/validate', {
      method: 'POST',
      body: { code: 'VIPONE', orderId: 'EMIL-LOYAL-2', subtotal: 25000 }
    });
    assert.equal(vBlocked.data.valid, false);

    // Cancel / release order 1 -> promo code reservation released, points still 0!
    await req(ctx.baseUrl, '/api/admin/orders/EMIL-LOYAL-1/status', {
      method: 'PATCH',
      token,
      body: { status: 'cancelled' }
    });
    const vFreed = await req(ctx.baseUrl, '/api/promo-codes/validate', {
      method: 'POST',
      body: { code: 'VIPONE', orderId: 'EMIL-LOYAL-2', subtotal: 25000 }
    });
    assert.equal(vFreed.data.valid, true);
    assert.equal(vFreed.data.discount, 20);
    assert.equal(vFreed.data.discountAmount, 5000);

    // Place order 2 with VIPONE and confirm it -> promo permanently consumed & loyalty awarded ONCE
    const o2 = await req(ctx.baseUrl, '/api/orders', {
      method: 'POST',
      body: {
        orderId: 'EMIL-LOYAL-2',
        name: 'Klara',
        phone: '+237699111222',
        city: 'Douala',
        quartier: 'Akwa',
        address: 'Akwa',
        promoCode: 'VIPONE',
        items: [{ id: 'parfum-oud', qty: 1, volume: '50ml' }], // total = 20000 => 200 pts
        method: 'whatsapp',
        channel: 'whatsapp'
      }
    });
    assert.equal(o2.status, 201);

    const conf1 = await req(ctx.baseUrl, '/api/admin/orders/EMIL-LOYAL-2/status', {
      method: 'PATCH',
      token,
      body: { status: 'paid' }
    });
    assert.equal(conf1.status, 200);

    // Idempotent second status transition to delivered must NOT double credit points
    const conf2 = await req(ctx.baseUrl, '/api/admin/orders/EMIL-LOYAL-2/status', {
      method: 'PATCH',
      token,
      body: { status: 'delivered' }
    });
    assert.equal(conf2.status, 200);

    // Account dashboard / loyalty store checks exact once-credited points (total 20000 with free delivery: 10 ptsPerOrder + floor(20000/1000)*1 = 30 pts)
    await req(ctx.baseUrl, '/api/account/session', {
      method: 'POST',
      body: { name: 'Klara', phone: '+237699111222' }
    });
    const loyAfter = await req(ctx.baseUrl, '/api/store/loyaltyCustomers', { token });
    assert.equal(loyAfter.status, 200);
    assert.equal(Number(loyAfter.data?.value?.['+237699111222']?.points || 0), 30);

    // VIPONE now permanently exhausted -> 3rd order cannot use it
    const vExhausted = await req(ctx.baseUrl, '/api/promo-codes/validate', {
      method: 'POST',
      body: { code: 'VIPONE', orderId: 'EMIL-LOYAL-3', subtotal: 25000 }
    });
    assert.equal(vExhausted.data.valid, false);
  } finally {
    await ctx.close();
  }
});

test('E4. Insights (sales stats & configurable badges), Verified Reviews (anti-spoof & moderation) & Recommendations (co-purchase + manual + stock safety)', async () => {
  const ctx = await startIsolatedServer();
  try {
    const token = await setupAdmin(ctx.baseUrl);
    await seedCatalog(ctx.baseUrl, token, SAMPLE_PRODUCTS, {
      bundleRelations: [
        { fromId: 'parfum-oud', toId: 'bracelet-or', discount: 10 },
        { fromId: 'parfum-oud', toId: 'rupture-item', discount: 15 } // must be filtered out because stock=0
      ]
    });

    // Configure low thresholds for test clarity + mixed recommendations
    await req(ctx.baseUrl, '/api/admin/insights/config', {
      method: 'PUT',
      token,
      body: {
        badges: {
          bestseller: { enabled: true, minUnits: 2, labelFR: 'Best-Seller Maison' },
          mostOrdered: { enabled: true, minOrders: 1 },
          topRated: { enabled: true, minRating: 4.5, minReviews: 1 }
        },
        recommendations: {
          enabled: true,
          mode: 'mixed',
          maxSuggestions: 4
        }
      }
    });

    // Create 1 confirmed co-purchase order (parfum-oud x2 + ess-1 x1) and 1 cancelled order + 1 isTest order
    await req(ctx.baseUrl, '/api/orders', {
      method: 'POST',
      body: {
        orderId: 'EMIL-STAT-OK',
        name: 'Marc Verified',
        phone: '+237677889900',
        city: 'Douala',
        quartier: 'Akwa',
        address: 'Rue Jamot',
        items: [
          { id: 'parfum-oud', qty: 2, volume: '50ml' },
          { id: 'ess-1', qty: 1 }
        ],
        method: 'whatsapp',
        channel: 'whatsapp'
      }
    });
    await req(ctx.baseUrl, '/api/admin/orders/EMIL-STAT-OK/status', {
      method: 'PATCH',
      token,
      body: { status: 'delivered' }
    });

    await req(ctx.baseUrl, '/api/orders', {
      method: 'POST',
      body: {
        orderId: 'EMIL-STAT-CANCELLED',
        name: 'Fake Buyer',
        phone: '+237677000111',
        city: 'Douala',
        quartier: 'Akwa',
        address: 'Akwa',
        items: [{ id: 'parfum-oud', qty: 5, volume: '50ml' }],
        method: 'whatsapp',
        channel: 'whatsapp'
      }
    });
    await req(ctx.baseUrl, '/api/admin/orders/EMIL-STAT-CANCELLED/status', {
      method: 'PATCH',
      token,
      body: { status: 'cancelled' }
    });

    await req(ctx.baseUrl, '/api/orders', {
      method: 'POST',
      body: {
        orderId: 'EMIL-TEST-ORDER',
        name: 'Test Runner',
        phone: '+237677000222',
        city: 'Douala',
        quartier: 'Akwa',
        address: 'Akwa',
        isTest: true,
        items: [{ id: 'parfum-oud', qty: 9, volume: '50ml' }],
        method: 'whatsapp',
        channel: 'whatsapp'
      }
    });
    await req(ctx.baseUrl, '/api/admin/orders/EMIL-TEST-ORDER/status', {
      method: 'PATCH',
      token,
      body: { status: 'paid' }
    });

    // Review 1: tries to spoof verified:true without purchase -> server forces verified:false
    const spoofRev = await req(ctx.baseUrl, '/api/reviews', {
      method: 'POST',
      body: {
        name: 'Imposteur',
        phone: '+237600000099',
        productId: 'parfum-oud',
        stars: 2,
        comment: 'Je prétends avoir acheté',
        verified: true
      }
    });
    assert.equal(spoofRev.status, 201);
    assert.equal(spoofRev.data.review.verified, false);
    assert.equal(spoofRev.data.review.status, 'pending');

    // Reject spoofed review -> disappears from approved & public list
    const rej = await req(ctx.baseUrl, `/api/admin/reviews/${spoofRev.data.review.id}/status`, {
      method: 'PUT',
      token,
      body: { status: 'rejected' }
    });
    assert.equal(rej.status, 200);
    assert.equal(rej.data.review.status, 'rejected');

    // Review 2: Real buyer submits with matching orderId & phone -> verified:true & verifiedOrderId assigned by server
    const realRev = await req(ctx.baseUrl, '/api/reviews', {
      method: 'POST',
      body: {
        name: 'Marc Verified',
        phone: '+237677889900',
        orderId: 'EMIL-STAT-OK',
        productId: 'parfum-oud',
        stars: 5,
        comment: 'Tenue exceptionnelle et flacon magnifique.'
      }
    });
    assert.equal(realRev.status, 201);
    assert.equal(realRev.data.review.verified, true);
    assert.equal(realRev.data.review.verifiedOrderId, 'EMIL-STAT-OK');

    // Link spam blocked
    const linkSpam = await req(ctx.baseUrl, '/api/reviews', {
      method: 'POST',
      body: {
        name: 'Spammer',
        productId: 'parfum-oud',
        stars: 5,
        comment: 'Achetez moins cher sur https://spam.example.com'
      }
    });
    assert.equal(linkSpam.status, 400);

    // Approve real review
    await req(ctx.baseUrl, `/api/admin/reviews/${realRev.data.review.id}/status`, {
      method: 'PUT',
      token,
      body: { status: 'approved' }
    });

    // Check /api/store/insights: strictly 2 unitsSold, 1 order, avg 5.0, custom label badge
    const insights = await req(ctx.baseUrl, '/api/store/insights');
    assert.equal(insights.status, 200);
    const pInsight = insights.data.products['parfum-oud'];
    assert.equal(pInsight.unitsSold, 2);
    assert.equal(pInsight.confirmedOrdersCount, 1);
    assert.equal(pInsight.approvedReviewsCount, 1);
    assert.equal(pInsight.averageRating, 5);
    assert.ok(pInsight.badges.some(b => b.key === 'bestseller' && b.labelFR === 'Best-Seller Maison'));
    assert.ok(pInsight.badges.some(b => b.key === 'top_rated'));

    // Public reviews list excludes rejected review
    const pubReviews = await req(ctx.baseUrl, '/api/reviews');
    assert.equal(pubReviews.data.reviews.some(r => r.id === spoofRev.data.review.id), false);
    assert.equal(pubReviews.data.reviews.some(r => r.id === realRev.data.review.id && r.verified === true), true);

    // Complementary recommendations: includes manual bracelet-or & co-purchased ess-1, excludes out-of-stock rupture-item
    const recs = await req(ctx.baseUrl, '/api/recommendations/parfum-oud');
    assert.equal(recs.status, 200);
    const recIds = recs.data.recommendations.map(r => r.id);
    assert.ok(recIds.includes('bracelet-or'), 'manual association should be present');
    assert.ok(recIds.includes('ess-1'), 'co-purchased item should be present');
    assert.equal(recIds.includes('rupture-item'), false, 'out-of-stock item must be excluded');
    assert.equal(recIds.includes('inactive-item'), false, 'inactive item must be excluded');

    // Sneaker with pointures/colors returns requiresSelection:true
    await seedCatalog(ctx.baseUrl, token, SAMPLE_PRODUCTS, {
      bundleRelations: [
        { fromId: 'parfum-oud', toId: 'sneaker-royal', discount: 5 }
      ]
    });
    const recs2 = await req(ctx.baseUrl, '/api/recommendations/parfum-oud');
    const sneakerRec = recs2.data.recommendations.find(r => r.id === 'sneaker-royal');
    assert.equal(sneakerRec?.requiresSelection, true);
  } finally {
    await ctx.close();
  }
});

test('E5. Frontend WhatsApp order builder, multi-variant cart keys, mon-compte safety & real-time SSE broadcasts', async () => {
  const [indexHtml, accountHtml] = await Promise.all([
    fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8'),
    fs.readFile(path.join(ROOT_DIR, 'mon-compte.html'), 'utf8')
  ]);

  // 1. WhatsApp checkout no longer consumes promo or awards loyalty client-side before payment confirmation
  const waMatch = indexHtml.match(/function whatsappVariantLines\(item,product\)\{[\s\S]*?window\.sendWhatsApp=window\.openWhatsAppFallback;/);
  assert.ok(waMatch, 'openWhatsAppFallback should exist');
  assert.equal(/consumePromoCode/.test(waMatch[0]), false, 'openWhatsAppFallback must NOT pre-consume promo code');
  assert.equal(/awardLoyaltyPoints/.test(waMatch[0]), false, 'openWhatsAppFallback must NOT award loyalty points pre-confirmation');
  assert.ok(waMatch[0].includes('Montant économisé'), 'WhatsApp message must report Montant économisé');
  assert.ok(waMatch[0].includes('Frais de gravure'), 'WhatsApp message must report engraving fees');
  assert.ok(waMatch[0].includes('Réduction Pack 3 pour 1000 FCFA'), 'WhatsApp message must report 3-for-1000 discount');
  assert.ok(waMatch[0].includes('Option cadeau'), 'WhatsApp message must report gift option');
  assert.ok(waMatch[0].includes('TOTAL FINAL À PAYER'), 'WhatsApp message must report authoritative total');
  assert.ok(waMatch[0].includes("push('Pointure'"), 'WhatsApp message must include shoe size (pointure)');

  // 2. Cart line key separates pointure, size, color, volume cleanly
  const keyStart = indexHtml.indexOf('function getCartLineKey(');
  const keyEnd = indexHtml.indexOf('window.getCartLineKey = getCartLineKey;');
  assert.ok(keyStart > 0 && keyEnd > keyStart);
  const vmCtx = { window: {} };
  vm.createContext(vmCtx);
  vm.runInContext(indexHtml.slice(keyStart, keyEnd + 'window.getCartLineKey = getCartLineKey;'.length), vmCtx);
  const k1 = vmCtx.getCartLineKey('s1', { size: 'M', color: 'Noir', pointure: '42' });
  const k2 = vmCtx.getCartLineKey('s1', { size: 'M', color: 'Noir', pointure: '43' });
  assert.notEqual(k1, k2, 'Different pointures must produce distinct cart lineKeys');

  // 3. No duplicate legacy cart/product wrapper shadows left in index.html
  assert.equal(indexHtml.includes('const _origAddToCart ='), false);
  assert.equal(indexHtml.includes('const _origAddFromModal ='), false);
  assert.equal(indexHtml.includes('const _origRenderCart ='), false);

  // 4. mon-compte.html enforces variant/stock guards and security rules
  assert.equal(/window\.alert|window\.confirm/.test(accountHtml), false);
  assert.equal(/localStorage\.setItem\([^)]*token/i.test(accountHtml), false);
  assert.ok(accountHtml.includes('requiresSelection'));
  assert.ok(accountHtml.includes('insights_update'));

  // 5. Real-time SSE emits insights_update on admin config update
  const ctx = await startIsolatedServer();
  try {
    const token = await setupAdmin(ctx.baseUrl);
    const frames = [];
    const sseReq = await new Promise((resolve, reject) => {
      const r = http.get(`${ctx.baseUrl}/api/realtime/events`, (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk) => frames.push(chunk));
        resolve(r);
      });
      r.on('error', reject);
    });
    await new Promise(r => setTimeout(r, 80));
    await req(ctx.baseUrl, '/api/admin/insights/config', {
      method: 'PUT',
      token,
      body: { badges: { bestsellerLabelFR: 'Icône Maison' } }
    });
    await new Promise(r => setTimeout(r, 120));
    sseReq.destroy();
    const joined = frames.join('');
    assert.ok(joined.includes('"type":"insights_update"'), 'SSE stream should emit insights_update');
  } finally {
    await ctx.close();
  }
});
