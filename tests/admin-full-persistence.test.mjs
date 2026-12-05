import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../backend/server.js';

// Valid 1x1 PNG pixel base64
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

async function startServerWithTempState(extraOptions = {}, existingTmpDir = null) {
  const tmpDir = existingTmpDir || (await fs.mkdtemp(path.join(os.tmpdir(), 'emil-full-persist-')));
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
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  return {
    baseUrl,
    tmpDir,
    promoStateFile,
    close,
    async cleanup() {
      await close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  };
}

async function setupOrLoginAdmin(baseUrl, password = 'AdminFullTest!2026') {
  const statusRes = await fetch(`${baseUrl}/api/admin/auth/status`);
  const statusJson = await statusRes.json();
  if (statusJson.needsSetup) {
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
  const data = await loginRes.json();
  assert.ok(data.token);
  return data.token;
}

function makeBrokenNetworkSupabaseClient() {
  const networkError = new TypeError('fetch failed');
  return {
    from() {
      return {
        select() {
          return {
            eq() {
              return {
                async maybeSingle() {
                  throw networkError;
                }
              };
            },
            async then(_resolve, reject) {
              if (reject) return reject(networkError);
              throw networkError;
            }
          };
        },
        upsert() {
          return {
            select() {
              return {
                async single() {
                  throw networkError;
                }
              };
            }
          };
        },
        delete() {
          return {
            async eq() {
              throw networkError;
            }
          };
        }
      };
    }
  };
}

test('F1. Store & promo banner degrade gracefully when Supabase throws fetch failed and survive restart', async () => {
  const prevAdminPwd = process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_PASSWORD;

  const brokenSupa = makeBrokenNetworkSupabaseClient();
  const srv = await startServerWithTempState({ supabaseClient: brokenSupa });
  try {
    // Public GET /api/store succeeds instead of HTTP 500 even when Supabase fails with TypeError: fetch failed
    const initStoreRes = await fetch(`${srv.baseUrl}/api/store`);
    assert.equal(initStoreRes.status, 200);
    const initStore = await initStoreRes.json();
    assert.equal(initStore.ok, true);

    const token = await setupOrLoginAdmin(srv.baseUrl);

    // Promo banner PUT succeeds via fallback store when Supabase throws fetch failed
    const bannerPayload = {
      visible: true,
      enabled: true,
      fr: {
        kicker: 'OFFRE TEST RESILIENTE',
        title: 'LIVRAISON OFFERTE',
        deadline: "Jusqu'au 10 avril 2027",
        note: 'Pour les 10 premières commandes.',
        counterLabel: 'PLACES RESTANTES',
        endedTitle: 'OFFRE TERMINÉE'
      },
      en: {
        kicker: 'RESILIENT TEST OFFER',
        title: 'FREE SHIPPING',
        deadline: 'Until April 10, 2027',
        note: 'For the first 10 orders.',
        counterLabel: 'SLOTS LEFT',
        endedTitle: 'OFFER ENDED'
      }
    };
    const bannerRes = await fetch(`${srv.baseUrl}/api/admin/promo/free-delivery/banner`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(bannerPayload)
    });
    assert.equal(bannerRes.status, 200);
    const bannerData = await bannerRes.json();
    assert.equal(bannerData.ok, true);
    assert.equal(bannerData.banner.fr.title, 'LIVRAISON OFFERTE');

    // Store keys write & public privacy redaction
    const catRes = await fetch(`${srv.baseUrl}/api/store/categories`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        value: [{ id: 'cat-oud', nameFR: 'Parfums Oud', nameEN: 'Oud Fragrances', image: 'https://example.com/oud.jpg' }]
      })
    });
    assert.equal(catRes.status, 200);

    // Restart server on the same tmpDir -> fallback store reloads both banner and store keys
    await srv.close();
    const srv2 = await startServerWithTempState({ supabaseClient: brokenSupa }, srv.tmpDir);
    try {
      const pubBannerRes = await fetch(`${srv2.baseUrl}/api/promo/free-delivery/status`);
      assert.equal(pubBannerRes.status, 200);
      const pubBanner = await pubBannerRes.json();
      assert.equal(pubBanner.banner.fr.title, 'LIVRAISON OFFERTE');
      assert.equal(pubBanner.banner.en.title, 'FREE SHIPPING');

      const pubStoreRes = await fetch(`${srv2.baseUrl}/api/store`);
      assert.equal(pubStoreRes.status, 200);
      const pubStore = await pubStoreRes.json();
      assert.equal(pubStore.data.categories[0].nameFR, 'Parfums Oud');
      assert.equal(pubStore.data.clientProfiles, undefined, 'Sensitive keys must stay redacted from public store');
      assert.equal(pubStore.data.adminPasswordHash, undefined, 'Admin password hash must never leak publicly');
    } finally {
      await srv2.close();
    }
  } finally {
    await srv.cleanup();
    if (prevAdminPwd !== undefined) process.env.ADMIN_PASSWORD = prevAdminPwd;
  }
});

test('F2. Upload folders (categories, account-banner, concours-hero, concours-lots, showcase, reviews)', async () => {
  const prevAdminPwd = process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_PASSWORD;

  const srv = await startServerWithTempState();
  try {
    const token = await setupOrLoginAdmin(srv.baseUrl);

    // Admin folders require admin auth
    const unauthCatUpload = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder: 'categories', dataUrl: TINY_PNG_DATA_URL, name: 'cat-1' })
    });
    assert.equal(unauthCatUpload.status, 401);

    for (const folder of ['categories', 'account-banner', 'concours-hero', 'concours-lots', 'showcase']) {
      const upRes = await fetch(`${srv.baseUrl}/api/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ folder, dataUrl: TINY_PNG_DATA_URL, name: `${folder}-test` })
      });
      assert.equal(upRes.status, 201, `Folder ${folder} should accept valid PNG upload`);
      const upData = await upRes.json();
      assert.equal(upData.ok, true);
      assert.ok(upData.imageUrl || upData.url);
    }

    // Public reviews folder does not require admin auth
    const revUpRes = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder: 'reviews', dataUrl: TINY_PNG_DATA_URL, name: 'client-review' })
    });
    assert.equal(revUpRes.status, 201);

    // Invalid folder is strictly rejected
    const badFolderRes = await fetch(`${srv.baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ folder: '../etc', dataUrl: TINY_PNG_DATA_URL })
    });
    assert.equal(badFolderRes.status, 400);
  } finally {
    await srv.cleanup();
    if (prevAdminPwd !== undefined) process.env.ADMIN_PASSWORD = prevAdminPwd;
  }
});

test('F3. Reviews submission, pending isolation, admin moderation & deletion', async () => {
  const prevAdminPwd = process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_PASSWORD;

  const srv = await startServerWithTempState();
  try {
    const token = await setupOrLoginAdmin(srv.baseUrl);

    // Public client submits a review -> starts pending
    const postRes = await fetch(`${srv.baseUrl}/api/reviews`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        productId: 'p-1',
        name: 'Claire M.',
        rating: 5,
        comment: 'Parfum exceptionnel et tenue remarquable.',
        imageUrl: TINY_PNG_DATA_URL
      })
    });
    assert.equal(postRes.status, 201);
    const postData = await postRes.json();
    assert.equal(postData.ok, true);
    assert.equal(postData.review.pending, true);
    assert.equal(postData.review.approved, false);
    const revId = postData.review.id;

    // Public GET /api/reviews must exclude pending review
    const pubBeforeRes = await fetch(`${srv.baseUrl}/api/reviews`);
    assert.equal(pubBeforeRes.status, 200);
    const pubBefore = await pubBeforeRes.json();
    assert.equal(pubBefore.reviews.some(r => r.id === revId), false);

    // Admin GET /api/reviews includes pending review
    const admListRes = await fetch(`${srv.baseUrl}/api/reviews`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(admListRes.status, 200);
    const admList = await admListRes.json();
    assert.equal(admList.reviews.some(r => r.id === revId), true);

    // Admin approves review -> appears publicly
    const modRes = await fetch(`${srv.baseUrl}/api/admin/reviews`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        review: { ...postData.review, status: 'approved', approved: true, pending: false }
      })
    });
    assert.equal(modRes.status, 200);

    const pubAfterRes = await fetch(`${srv.baseUrl}/api/reviews`);
    assert.equal(pubAfterRes.status, 200);
    const pubAfter = await pubAfterRes.json();
    assert.equal(pubAfter.reviews.some(r => r.id === revId && r.approved === true), true);

    // Admin deletes review -> removed from both admin & public views
    const delRes = await fetch(`${srv.baseUrl}/api/admin/reviews/${encodeURIComponent(revId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(delRes.status, 200);

    const pubFinalRes = await fetch(`${srv.baseUrl}/api/reviews`);
    const pubFinal = await pubFinalRes.json();
    assert.equal(pubFinal.reviews.some(r => r.id === revId), false);
  } finally {
    await srv.cleanup();
    if (prevAdminPwd !== undefined) process.env.ADMIN_PASSWORD = prevAdminPwd;
  }
});

test('F4. Promo codes single-use consumption & referral claim sync', async () => {
  const prevAdminPwd = process.env.ADMIN_PASSWORD;
  delete process.env.ADMIN_PASSWORD;

  const sentOtps = [];
  const srv = await startServerWithTempState({
    otpProvider: {
      name: 'test-capture',
      async sendOtp(msg) {
        sentOtps.push(msg);
      }
    }
  });
  try {
    const token = await setupOrLoginAdmin(srv.baseUrl);

    // Admin seeds single-use promo code
    const seedRes = await fetch(`${srv.baseUrl}/api/store/promoCodes`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        value: [{ code: 'VIP2027', discount: 15, used: false }]
      })
    });
    assert.equal(seedRes.status, 200);

    // First consumption succeeds with discount=15
    const use1 = await fetch(`${srv.baseUrl}/api/promo-codes/consume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: ' vip2027 ' })
    });
    assert.equal(use1.status, 200);
    const use1Data = await use1.json();
    assert.equal(use1Data.ok, true);
    assert.equal(use1Data.discount, 15);

    // Replay is rejected (400)
    const use2 = await fetch(`${srv.baseUrl}/api/promo-codes/consume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'VIP2027' })
    });
    assert.equal(use2.status, 400);

    const loginViaOtp = async (name, phone) => {
      const reqRes = await fetch(`${srv.baseUrl}/api/account/otp/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, phone })
      });
      assert.equal(reqRes.status, 200);
      const reqData = await reqRes.json();
      const otpMsg = sentOtps.find(m => m.challengeId === reqData.challengeId);
      assert.ok(otpMsg);
      const verRes = await fetch(`${srv.baseUrl}/api/account/otp/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: reqData.challengeId, code: otpMsg.code, name, phone })
      });
      assert.equal(verRes.status, 200);
      return verRes.json();
    };

    // Referral claim sync across two OTP-verified customer accounts
    const parrainData = await loginViaOtp('Jean Parrain', '690111222');
    const filleulData = await loginViaOtp('Paul Filleul', '690333444');

    const claimRes = await fetch(`${srv.baseUrl}/api/account/referral-claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${filleulData.token}` },
      body: JSON.stringify({ refCode: parrainData.referrals.code })
    });
    assert.equal(claimRes.status, 200);
    const claimData = await claimRes.json();
    assert.equal(claimData.claimed, true);
    assert.equal(claimData.pointsAwarded, 200);

    // Second claim on same account returns alreadyClaimed without duplicating points
    const claimAgain = await fetch(`${srv.baseUrl}/api/account/referral-claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${filleulData.token}` },
      body: JSON.stringify({ refCode: parrainData.referrals.code })
    });
    assert.equal(claimAgain.status, 200);
    const claimAgainData = await claimAgain.json();
    assert.equal(claimAgainData.alreadyClaimed, true);
  } finally {
    await srv.cleanup();
    if (prevAdminPwd !== undefined) process.env.ADMIN_PASSWORD = prevAdminPwd;
  }
});
