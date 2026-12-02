import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../backend/server.js';
import { csvCell } from '../backend/account-contest-service.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

async function startIsolatedServer() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-acct-conc-'));
  const stateFile = path.join(tempDir, 'promo-state.json');
  const app = createServer({ promoStateFile: stateFile, disableRateLimit: true });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  };
}

async function setupAdminAndLogin(baseUrl, password = 'TestAdminPassword!2026') {
  const setupRes = await fetch(`${baseUrl}/api/admin/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password })
  });
  const setupData = await setupRes.json();
  assert.equal(setupRes.status, 201);
  assert.ok(setupData.token);
  return setupData.token;
}

test('Mon Compte: client authentication, cookie persistence, profile isolation, order ownership & status sync', async () => {
  const srv = await startIsolatedServer();
  try {
    const adminToken = await setupAdminAndLogin(srv.baseUrl);

    // Seed products and two orders belonging to different customers via admin endpoints / promo reservation
    await fetch(`${srv.baseUrl}/api/store/products`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        value: [
          { id: 'p-oud', nameFR: 'Oud Royal', nameEN: 'Royal Oud', price: 45000, stock: 5, imgs: ['https://example.com/oud.jpg'] },
          { id: 'p-zero', nameFR: 'Cuir Épuisé', nameEN: 'Sold Out Leather', price: 65000, stock: 0, imgs: [] }
        ]
      })
    });

    const ordARes = await fetch(`${srv.baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'ORD-ALICE-1',
        name: 'Alice Ndongo',
        phone: '+237 699 11 22 33',
        city: 'Douala',
        quartier: 'Bonapriso',
        address: 'Rue des Cocotiers',
        items: [{ id: 'p-oud', name: 'Oud Royal', price: 45000, qty: 1 }],
        paymentProvider: 'whatsapp'
      })
    });
    assert.equal(ordARes.status, 201);

    const ordBRes = await fetch(`${srv.baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'ORD-BOB-2',
        name: 'Bob Kamga',
        phone: '677889900',
        city: 'Douala',
        quartier: 'Akwa',
        address: 'Boulevard de la Liberté',
        items: [{ id: 'p-oud', name: 'Oud Royal', price: 45000, qty: 2 }],
        paymentProvider: 'whatsapp'
      })
    });
    assert.equal(ordBRes.status, 201);

    // Unauthenticated client routes must reject
    const unauthMe = await fetch(`${srv.baseUrl}/api/account/me`);
    assert.equal(unauthMe.status, 401);

    // Store keys with PII must be blocked from anonymous read
    const leakRes = await fetch(`${srv.baseUrl}/api/store/clientProfiles`);
    assert.equal(leakRes.status, 401);

    // Login Alice
    const loginRes = await fetch(`${srv.baseUrl}/api/account/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Alice Ndongo', phone: '699112233', favorites: ['p-oud', 'p-zero'] })
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('set-cookie') || '';
    assert.match(setCookie, /lemil_customer_session=/);
    assert.match(setCookie, /HttpOnly/i);
    const cookieHeader = setCookie.split(';')[0];

    const loginData = await loginRes.json();
    assert.equal(loginData.ok, true);
    assert.ok(loginData.token);
    assert.equal(loginData.orders.length, 1);
    assert.equal(loginData.orders[0].id, 'ORD-ALICE-1');
    assert.equal(loginData.favoriteItems.length, 2);
    assert.equal(loginData.favoriteItems.find(f => f.id === 'p-zero').inStock, false);

    // Cookie-authenticated GET /api/account/me works without Authorization header
    const cookieMeRes = await fetch(`${srv.baseUrl}/api/account/me`, {
      headers: { Cookie: cookieHeader }
    });
    assert.equal(cookieMeRes.status, 200);

    // Profile update: allowed fields succeed, phone hijack is rejected
    const badPhoneRes = await fetch(`${srv.baseUrl}/api/account/profile`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ fullName: 'Alice Ndongo', phone: '677889900' })
    });
    assert.equal(badPhoneRes.status, 400);

    const goodProfRes = await fetch(`${srv.baseUrl}/api/account/profile`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${loginData.token}` },
      body: JSON.stringify({
        fullName: 'Alice Ndongo-Mbarga',
        email: 'alice@example.com',
        city: 'Douala',
        quartier: 'Bonanjo',
        address: 'Avenue du Général de Gaulle',
        preferredLang: 'en'
      })
    });
    assert.equal(goodProfRes.status, 200);
    const goodProfData = await goodProfRes.json();
    assert.equal(goodProfData.profile.email, 'alice@example.com');
    assert.equal(goodProfData.profile.quartier, 'Bonanjo');

    // Cross-account order detail access is forbidden / not found
    const crossOrderRes = await fetch(`${srv.baseUrl}/api/account/orders/ORD-BOB-2`, {
      headers: { Authorization: `Bearer ${loginData.token}` }
    });
    assert.equal(crossOrderRes.status, 404);

    // Admin updates Alice's order status -> reflected immediately in client /api/account/orders/:id
    const statusUpdateRes = await fetch(`${srv.baseUrl}/api/admin/orders/ORD-ALICE-1/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ status: 'shipped' })
    });
    assert.equal(statusUpdateRes.status, 200);

    const ownOrderRes = await fetch(`${srv.baseUrl}/api/account/orders/ORD-ALICE-1`, {
      headers: { Authorization: `Bearer ${loginData.token}` }
    });
    assert.equal(ownOrderRes.status, 200);
    const ownOrderData = await ownOrderRes.json();
    assert.equal(ownOrderData.order.statusKey, 'shipped');
    assert.equal(ownOrderData.order.statusLabelFR, 'Expédiée / En livraison');

    // Admin account config update + overview PII strip check
    const cfgRes = await fetch(`${srv.baseUrl}/api/admin/account/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        bannerTitleFR: 'Salon Privé Emil',
        noticeActive: true,
        noticeFR: 'Nouvelle collection disponible.'
      })
    });
    assert.equal(cfgRes.status, 200);

    const adminOverviewRes = await fetch(`${srv.baseUrl}/api/admin/account/overview`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(adminOverviewRes.status, 200);
    const adminOverview = await adminOverviewRes.json();
    assert.equal(adminOverview.config.bannerTitleFR, 'Salon Privé Emil');
    assert.ok(adminOverview.customers.length >= 2);
    adminOverview.customers.forEach(c => {
      assert.equal(c.passwordHash, undefined);
      assert.equal(c.token, undefined);
    });
  } finally {
    await srv.close();
  }
});

test('Concours: public sanitization, duplicate rejection, date gating, admin lots/winners & safe CSV export', async () => {
  const srv = await startIsolatedServer();
  try {
    const adminToken = await setupAdminAndLogin(srv.baseUrl);

    // Unauthorized admin endpoints blocked
    const unauthConc = await fetch(`${srv.baseUrl}/api/admin/concours/overview`);
    assert.equal(unauthConc.status, 401);

    // Public contest endpoint returns visible lots, quiz WITHOUT correct answer index, and zero winners before publication
    const pubRes = await fetch(`${srv.baseUrl}/api/concours/public`);
    assert.equal(pubRes.status, 200);
    const pubData = await pubRes.json();
    assert.equal(pubData.acceptingEntries, true);
    assert.ok(pubData.lots.length >= 1);
    pubData.quiz.forEach(q => {
      assert.equal(q.correct, undefined, 'Public quiz must not expose correct answer index');
    });
    assert.deepEqual(pubData.winners, []);

    // Invalid entry (missing consent) rejected
    const noConsentRes = await fetch(`${srv.baseUrl}/api/concours/participate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Jean Test',
        phone: '690000111',
        city: 'Douala',
        consent: false,
        quizAnswers: [0]
      })
    });
    assert.equal(noConsentRes.status, 400);

    // Valid participation succeeds and scores server-side
    const okRes = await fetch(`${srv.baseUrl}/api/concours/participate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Claire Fotso',
        phone: '+237 690 000 111',
        email: 'claire@example.com',
        city: 'Douala',
        consent: true,
        quizAnswers: [0]
      })
    });
    assert.equal(okRes.status, 201);
    const okData = await okRes.json();
    assert.equal(okData.receipt.score, 1);
    assert.equal(okData.receipt.qualified, true);

    // Duplicate phone blocked (409)
    const dupPhoneRes = await fetch(`${srv.baseUrl}/api/concours/participate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Claire F.',
        phone: '690000111',
        email: 'other@example.com',
        city: 'Douala',
        consent: true,
        quizAnswers: [0]
      })
    });
    assert.equal(dupPhoneRes.status, 409);

    // Duplicate email blocked (409)
    const dupEmailRes = await fetch(`${srv.baseUrl}/api/concours/participate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Autre Personne',
        phone: '691234567',
        email: 'CLAIRE@EXAMPLE.COM',
        city: 'Yaoundé',
        consent: true,
        quizAnswers: [0]
      })
    });
    assert.equal(dupEmailRes.status, 409);

    // Formula-injection test entry + CSV export check
    await fetch(`${srv.baseUrl}/api/concours/participate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '=cmd|calc',
        phone: '695554433',
        city: 'Yaoundé',
        consent: true,
        quizAnswers: [0]
      })
    });
    const csvRes = await fetch(`${srv.baseUrl}/api/admin/concours/participants/export`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.match(csvText, /'=cmd\|calc/);
    assert.equal(csvCell('=1+1'), '"\'=1+1"');

    // Admin updates lots (hide 2nd lot, reorder)
    const lotsRes = await fetch(`${srv.baseUrl}/api/admin/concours/lots`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        lots: [
          { id: 'lot-a', nameFR: 'Sac Cuir Signature', rank: 'first', visible: true },
          { id: 'lot-b', nameFR: 'Lot Caché', rank: 'second', visible: false }
        ]
      })
    });
    assert.equal(lotsRes.status, 200);

    // Draw & publish winners
    const drawRes = await fetch(`${srv.baseUrl}/api/admin/concours/winners`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ action: 'draw', count: 1, publishResults: true })
    });
    assert.equal(drawRes.status, 200);

    // Public endpoint now displays only visible lots and masked winners without PII
    const pubAfter = await (await fetch(`${srv.baseUrl}/api/concours/public`)).json();
    assert.equal(pubAfter.lots.length, 1);
    assert.equal(pubAfter.lots[0].nameFR, 'Sac Cuir Signature');
    assert.equal(pubAfter.winners.length, 1);
    assert.equal(pubAfter.winners[0].phone, undefined);
    assert.equal(pubAfter.winners[0].email, undefined);

    // Close campaign -> participation rejected
    await fetch(`${srv.baseUrl}/api/admin/concours/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ active: false, resultsPublished: false })
    });
    const closedRes = await fetch(`${srv.baseUrl}/api/concours/participate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Pauline M.',
        phone: '698776655',
        city: 'Douala',
        consent: true,
        quizAnswers: [0]
      })
    });
    assert.equal(closedRes.status, 403);
  } finally {
    await srv.close();
  }
});

test('Frontend HTML contracts: no alert/confirm dialogs, no localStorage tokens, and bilingual toggles present', async () => {
  const [acctHtml, concHtml, adminConcHtml, indexHtml] = await Promise.all([
    fs.readFile(path.join(ROOT_DIR, 'mon-compte.html'), 'utf8'),
    fs.readFile(path.join(ROOT_DIR, 'concours.html'), 'utf8'),
    fs.readFile(path.join(ROOT_DIR, 'admin-concours.html'), 'utf8'),
    fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8')
  ]);

  for (const [label, html] of [['mon-compte.html', acctHtml], ['concours.html', concHtml], ['admin-concours.html', adminConcHtml]]) {
    assert.equal(/\b(window\.)?alert\s*\(/.test(html), false, `${label} should not use alert()`);
    assert.equal(/\b(window\.)?confirm\s*\(/.test(html), false, `${label} should not use confirm()`);
    assert.equal(/localStorage\.setItem\([^)]*token/i.test(html), false, `${label} must not store tokens in localStorage`);
  }

  assert.match(acctHtml, /id="lang-fr"/);
  assert.match(acctHtml, /id="lang-en"/);
  assert.match(acctHtml, /id="order-modal"/);
  assert.match(concHtml, /id="c-countdown"/);
  assert.match(concHtml, /id="winners-container"/);
  assert.match(indexHtml, /id="admin-account-admin"/);
  assert.match(indexHtml, /id="admin-concours-admin"/);
  assert.match(indexHtml, /admin-account-concours\.js/);
});
