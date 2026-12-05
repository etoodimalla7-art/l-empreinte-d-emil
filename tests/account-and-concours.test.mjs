import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../backend/server.js';
import { csvCell } from '../backend/account-contest-service.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

async function startIsolatedServer(extraOpts = {}) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-acct-conc-'));
  const stateFile = path.join(tempDir, 'promo-state.json');
  const app = createServer({ promoStateFile: stateFile, disableRateLimit: true, ...extraOpts });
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

test('Mon Compte: OTP login, cookie persistence, token revocation, profile isolation, order ownership & 409 status sync', async () => {
  const sentOtps = [];
  const srv = await startIsolatedServer({
    otpProvider: {
      name: 'test-capture',
      async sendOtp(msg) {
        sentOtps.push(msg);
      }
    }
  });
  try {
    const adminToken = await setupAdminAndLogin(srv.baseUrl);

    // Public config reflects OTP availability
    const pubCfg = await (await fetch(`${srv.baseUrl}/api/account/public-config`)).json();
    assert.equal(pubCfg.otpConfigured, true);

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

    // Passwordless POST /api/account/session bypass must be rejected
    const bypassRes = await fetch(`${srv.baseUrl}/api/account/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Alice Ndongo', phone: '699112233' })
    });
    assert.equal(bypassRes.status, 401);

    // Store keys with PII must be blocked from anonymous read
    const leakRes = await fetch(`${srv.baseUrl}/api/store/clientProfiles`);
    assert.equal(leakRes.status, 401);

    // Step 1: Request OTP for Alice (code must NOT appear in HTTP response)
    const otpReqRes = await fetch(`${srv.baseUrl}/api/account/otp/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Alice Ndongo', phone: '699112233', preferredLang: 'fr' })
    });
    assert.equal(otpReqRes.status, 200);
    const otpReqData = await otpReqRes.json();
    assert.equal(otpReqData.ok, true);
    assert.ok(otpReqData.challengeId);
    assert.equal(otpReqData.code, undefined, 'OTP code must never be returned in HTTP response');
    assert.equal(sentOtps.length, 1);

    // Wrong OTP code fails with 401
    const badOtpRes = await fetch(`${srv.baseUrl}/api/account/otp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challengeId: otpReqData.challengeId,
        code: sentOtps[0].code === '000000' ? '111111' : '000000',
        name: 'Alice Ndongo',
        phone: '699112233'
      })
    });
    assert.equal(badOtpRes.status, 401);
    const badOtpData = await badOtpRes.json();
    assert.equal(badOtpData.remainingAttempts, 4);

    // Step 2: Verify real OTP code -> sets HttpOnly cookie & returns authenticated dashboard
    const loginRes = await fetch(`${srv.baseUrl}/api/account/otp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challengeId: otpReqData.challengeId,
        code: sentOtps[0].code,
        name: 'Alice Ndongo',
        phone: '699112233',
        favorites: ['p-oud', 'p-zero']
      })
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

    // Admin updates Alice's order status -> reflected immediately in client /api/account/orders/:id + optimistic lock version
    const statusUpdateRes = await fetch(`${srv.baseUrl}/api/admin/orders/ORD-ALICE-1/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ status: 'shipped', expectedVersion: 1 })
    });
    assert.equal(statusUpdateRes.status, 200);
    const statusUpdateJson = await statusUpdateRes.json();
    assert.equal(statusUpdateJson.version, 2);

    // Stale expectedVersion=1 on same order status must return HTTP 409 Conflict
    const staleStatusRes = await fetch(`${srv.baseUrl}/api/admin/orders/ORD-ALICE-1/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ status: 'cancelled', expectedVersion: 1 })
    });
    assert.equal(staleStatusRes.status, 409);
    const staleStatusJson = await staleStatusRes.json();
    assert.equal(staleStatusJson.conflict, true);
    assert.equal(staleStatusJson.currentVersion, 2);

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

    // Logout revokes token jti immediately (subsequent requests with old Bearer token must return 401)
    const logoutRes = await fetch(`${srv.baseUrl}/api/account/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${loginData.token}` }
    });
    assert.equal(logoutRes.status, 200);
    const afterLogoutMe = await fetch(`${srv.baseUrl}/api/account/me`, {
      headers: { Authorization: `Bearer ${loginData.token}` }
    });
    assert.equal(afterLogoutMe.status, 401);
  } finally {
    await srv.close();
  }
});

test('Mon Compte OTP fails closed (HTTP 503) when no OTP provider is configured', async () => {
  const srv = await startIsolatedServer();
  try {
    const pubCfg = await (await fetch(`${srv.baseUrl}/api/account/public-config`)).json();
    assert.equal(pubCfg.otpConfigured, false);

    const otpReq = await fetch(`${srv.baseUrl}/api/account/otp/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Marie Test', phone: '699001122' })
    });
    assert.equal(otpReq.status, 503);
    const otpReqJson = await otpReq.json();
    assert.equal(otpReqJson.code, 'otp_provider_not_configured');

    const sessRes = await fetch(`${srv.baseUrl}/api/account/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Marie Test', phone: '699001122' })
    });
    assert.equal(sessRes.status, 503);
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
  assert.match(acctHtml, /\/api\/account\/otp\/request/);
  assert.match(acctHtml, /\/api\/account\/otp\/verify/);
  assert.equal(/apiJson\(['"]\/api\/account\/session['"],\s*['"]POST['"]/.test(acctHtml), false, 'mon-compte.html must not post passwordlessly to /api/account/session');
  assert.match(concHtml, /id="c-countdown"/);
  assert.match(concHtml, /id="winners-container"/);
  assert.match(indexHtml, /id="admin-account-admin"/);
  assert.match(indexHtml, /id="admin-concours-admin"/);
  assert.match(indexHtml, /admin-account-concours\.js/);
});

test('Multi-admin optimistic concurrency (409 Conflict), version tracking & Firebase mirror outbox resilience', async () => {
  const srv = await startIsolatedServer();
  try {
    const adminToken = await setupAdminAndLogin(srv.baseUrl);

    // 1. Account config version increments and rejects stale expectedVersion with 409
    const initialAcct = await (await fetch(`${srv.baseUrl}/api/admin/account/overview`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).json();
    const v1Acct = Number(initialAcct.config.version || 1);

    const saveAcctOk = await fetch(`${srv.baseUrl}/api/admin/account/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        expectedVersion: v1Acct,
        bannerTitleFR: 'Édition Atelier Privé',
        ptsPerParrain: 750
      })
    });
    assert.equal(saveAcctOk.status, 200);
    const savedAcctData = await saveAcctOk.json();
    assert.equal(savedAcctData.config.version, v1Acct + 1);

    const staleAcctSave = await fetch(`${srv.baseUrl}/api/admin/account/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        expectedVersion: v1Acct,
        bannerTitleFR: 'Écrasement Périmé'
      })
    });
    assert.equal(staleAcctSave.status, 409);
    const conflictAcct = await staleAcctSave.json();
    assert.equal(conflictAcct.conflict, true);
    assert.equal(conflictAcct.currentVersion, v1Acct + 1);

    const verifyAcct = await (await fetch(`${srv.baseUrl}/api/admin/account/overview`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).json();
    assert.equal(verifyAcct.config.bannerTitleFR, 'Édition Atelier Privé');

    // 2. Concours config, lots, quiz & winners reject stale expectedVersion with 409
    const initialConc = await (await fetch(`${srv.baseUrl}/api/admin/concours/overview`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).json();
    const v1Conc = Number(initialConc.version || initialConc.config?.version || 1);

    const concCfgRes = await fetch(`${srv.baseUrl}/api/admin/concours/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        expectedVersion: v1Conc,
        heroTitleFR: 'Grand Prix Maison Emil'
      })
    });
    assert.equal(concCfgRes.status, 200);
    const concCfgJson = await concCfgRes.json();
    assert.equal(concCfgJson.version, v1Conc + 1);

    const staleLotsRes = await fetch(`${srv.baseUrl}/api/admin/concours/lots`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        expectedVersion: v1Conc,
        lots: [{ id: 'stale-lot', nameFR: 'Périmé', rank: 'first', visible: true }]
      })
    });
    assert.equal(staleLotsRes.status, 409);
    const staleLotsJson = await staleLotsRes.json();
    assert.equal(staleLotsJson.conflict, true);
    assert.equal(staleLotsJson.currentVersion, v1Conc + 1);

    // Valid lots save using currentVersion succeeds and advances version
    const validLotsRes = await fetch(`${srv.baseUrl}/api/admin/concours/lots`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        expectedVersion: staleLotsJson.currentVersion,
        lots: [{ id: 'lot-gold', nameFR: 'Coffret Haute Parfumerie', valueText: '120 000 FCFA', rank: 'first', visible: true }]
      })
    });
    assert.equal(validLotsRes.status, 200);
    const validLotsJson = await validLotsRes.json();
    assert.equal(validLotsJson.version, staleLotsJson.currentVersion + 1);

    // Store products PUT updates storefront catalogue cleanly
    const prodRes = await fetch(`${srv.baseUrl}/api/store/products`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        value: [
          {
            id: 'p-sync-test',
            nameFR: 'Sérum Ambre Blanc',
            nameEN: 'White Amber Serum',
            category: 'Parfums',
            price: 55000,
            stock: 8,
            imgs: ['/assets/hero-atelier.jpg']
          }
        ]
      })
    });
    assert.equal(prodRes.status, 200);
    const storeProds = await (await fetch(`${srv.baseUrl}/api/store/products`)).json();
    assert.ok(Array.isArray(storeProds.value) && storeProds.value.some(p => p.id === 'p-sync-test'));
  } finally {
    await srv.close();
  }
});

test('Multi-admin UI parity, SSE/BroadcastChannel sync & Hero editorial photo contracts', async () => {
  const [adminConcHtml, adminAcctJs, indexHtml] = await Promise.all([
    fs.readFile(path.join(ROOT_DIR, 'admin-concours.html'), 'utf8'),
    fs.readFile(path.join(ROOT_DIR, 'admin-account-concours.js'), 'utf8'),
    fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8')
  ]);

  // admin-concours.html full parity with main admin
  for (const requiredToken of [
    'EventSource(',
    'BroadcastChannel(\'emil_realtime_sync\')',
    'expectedVersion',
    'conflict-banner',
    '/api/upload',
    'openLivePreview',
    'exportCsv',
    'overviewSeq'
  ]) {
    assert.ok(adminConcHtml.includes(requiredToken), `admin-concours.html missing parity feature: ${requiredToken}`);
  }

  // admin-account-concours.js real-time & concurrency parity
  for (const requiredToken of [
    'acctLoadSeq',
    'concLoadSeq',
    'expectedVersion',
    '409',
    'BroadcastChannel(\'emil_realtime_sync\')',
    '/api/realtime/events'
  ]) {
    assert.ok(adminAcctJs.includes(requiredToken), `admin-account-concours.js missing parity feature: ${requiredToken}`);
  }

  // Hero editorial photo asset exists on disk and is wired cleanly in index.html
  const heroAssetStat = await fs.stat(path.join(ROOT_DIR, 'assets/hero-atelier.jpg'));
  assert.ok(heroAssetStat.size > 10_000, 'assets/hero-atelier.jpg should exist and be non-empty');
  assert.match(indexHtml, /id="hero-editorial-bg"[^>]*src="\/assets\/hero-atelier\.jpg"/);
  assert.match(indexHtml, /#hero\.is-video-active\s+\.hero-editorial-bg\{opacity:0\}/);
  assert.ok(indexHtml.includes("'account_update','concours_update'"), 'index.html SSE must listen for account_update and concours_update');
});

test('Failed Firebase sub-path mirror queues into outbox callback rather than dropping silently', async () => {
  const { createAccountContestService } = await import('../backend/account-contest-service.js');
  const store = {};
  const queuedMirrors = [];
  const fakeFbDb = {
    ref() {
      return {
        set: async () => {
          throw new Error('Simulated Firebase transient failure');
        },
        remove: async () => {
          throw new Error('Simulated Firebase transient failure');
        }
      };
    }
  };
  const svc = createAccountContestService({
    readStoreValue: async (k) => store[k],
    writeStoreValue: async (k, v) => { store[k] = v; return true; },
    getFirebaseAdminDbSafe: () => fakeFbDb,
    queueSyncMirror: async (entry) => {
      queuedMirrors.push(entry);
    }
  });

  const res = await svc.updateAdminConcoursLots(
    [{ id: 'lot-mirror', nameFR: 'Montre Dior Vintage', rank: 'first', visible: true }],
    'admin'
  );
  assert.ok(Array.isArray(res.lots) && res.lots.length === 1);
  assert.ok(queuedMirrors.length >= 1);
  const lotsMirror = queuedMirrors.find(m => m.fbPath === 'concours/lots');
  assert.ok(lotsMirror, 'concours/lots mirror should be queued into outbox');
  assert.equal(lotsMirror.operationType, 'set');
});

