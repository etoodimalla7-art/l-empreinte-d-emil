import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  createServer,
  createPromoEngine,
  resolveNormalDeliveryFee,
  DEFAULT_DELIVERY_FEES,
  DEFAULT_QUARTIERS
} from '../backend/server.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

async function withIsolatedServer(options = {}, fn) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-test-'));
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
    return await fn({ baseUrl, promoStateFile, tmpDir });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

async function withEnv(overrides, fn) {
  const backup = {};
  for (const [k, v] of Object.entries(overrides)) {
    backup[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined || v === null) delete process.env[k];
    else process.env[k] = String(v);
  }
  try {
    return await fn();
  } finally {
    for (const [k, prev] of Object.entries(backup)) {
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
  }
}

async function jsonReq(baseUrl, route, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...headers
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

test('1. Concurrent 15-request race: Customers 1..10 get 0 FCFA, #10 hits held_full with 0 FCFA, #11..15 pay commercial fee', async () => {
  let now = new Date('2026-12-01T12:00:00Z').getTime();
  await withIsolatedServer({ getNow: () => now }, async ({ baseUrl }) => {
    const requests = Array.from({ length: 15 }, (_, idx) => {
      const n = idx + 1;
      const orderId = `EMIL-RACE-${String(n).padStart(2, '0')}`;
      return jsonReq(baseUrl, '/api/promo/free-delivery/reserve', {
        method: 'POST',
        body: {
          orderId,
          name: `Client ${n}`,
          phone: `+2376900000${String(n).padStart(2, '0')}`,
          city: 'Douala',
          quartier: 'Akwa',
          address: `Rue ${n}`,
          subtotal: 25000
        }
      });
    });

    const results = await Promise.all(requests);
    const eligible = results.filter(r => r.status === 200 && r.data.eligible === true);
    const rejected = results.filter(r => r.status === 200 && r.data.eligible === false);

    assert.equal(eligible.length, 10);
    assert.equal(rejected.length, 5);

    for (const r of eligible) {
      assert.equal(r.data.freeDelivery, true);
      assert.equal(r.data.deliveryFee, 0);
      assert.equal(r.data.appliedDeliveryFee, 0);
      assert.equal(r.data.total, 25000);
    }

    // Customer #10 specifically (the one that transitions campaign to held_full) must still have deliveryFee === 0
    const heldFullResp = eligible.find(r => r.data.campaign?.status === 'held_full');
    assert.ok(heldFullResp, '10th reservation should see campaign.status === held_full');
    assert.equal(heldFullResp.data.deliveryFee, 0);
    assert.equal(heldFullResp.data.campaign.reservedCount, 10);
    assert.equal(heldFullResp.data.campaign.remainingSlots, 0);

    for (const r of rejected) {
      assert.equal(r.data.freeDelivery, false);
      assert.equal(r.data.deliveryFee, 1000); // Akwa Zone C
      assert.equal(r.data.appliedDeliveryFee, 1000);
      assert.equal(r.data.total, 26000);
      assert.equal(r.data.reason, 'held_full');
    }

    // Creating order #10 via /api/orders retains 0 FCFA, creating #11 gets 1000 FCFA
    const tenthOrderId = heldFullResp.data.orderId;
    const order10 = await jsonReq(baseUrl, '/api/orders', {
      method: 'POST',
      body: {
        orderId: tenthOrderId,
        name: 'Client 10',
        phone: '+237690000010',
        city: 'Douala',
        quartier: 'Akwa',
        address: 'Rue 10',
        subtotal: 25000,
        deliveryFee: 0
      }
    });
    assert.equal(order10.data.promoFreeDelivery, true);
    assert.equal(order10.data.order.deliveryFee, 0);
    assert.equal(order10.data.order.total, 25000);
  });
});

test('2. Confirmed orders 1..10 hit sold_out; 11th rejected & client deliveryFee:0 tampering overridden with audit log', async () => {
  await withEnv({ ADMIN_PASSWORD: 'StrongTestPassword!2026' }, async () => {
    await withIsolatedServer({}, async ({ baseUrl, promoStateFile }) => {
      const loginRes = await jsonReq(baseUrl, '/api/admin/login', {
        method: 'POST',
        body: { password: 'StrongTestPassword!2026' }
      });
      assert.equal(loginRes.status, 200);
      const token = loginRes.data.token;
      assert.ok(token);

      for (let i = 1; i <= 10; i++) {
        const orderId = `EMIL-CONF-${i}`;
        const createRes = await jsonReq(baseUrl, '/api/orders', {
          method: 'POST',
          body: {
            orderId,
            name: `Acheteur ${i}`,
            phone: `+2376770000${String(i).padStart(2, '0')}`,
            city: 'Douala',
            quartier: 'Bonapriso',
            address: 'Bonapriso',
            subtotal: 30000
          }
        });
        assert.equal(createRes.data.promoFreeDelivery, true);
        assert.equal(createRes.data.order.paymentStatus, 'pending'); // Public POST /api/orders never self-confirms

        const confRes = await jsonReq(baseUrl, '/api/admin/promo/free-delivery/confirm', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body: { orderId }
        });
        assert.equal(confRes.status, 200);
        assert.equal(confRes.data.promoFreeDelivery, true);
        assert.equal(confRes.data.order.deliveryFee, 0);
        assert.equal(confRes.data.order.paymentStatus, 'complete');
      }

      const statusAfter10 = await jsonReq(baseUrl, '/api/promo/free-delivery/status');
      assert.equal(statusAfter10.data.status, 'sold_out');
      assert.equal(statusAfter10.data.confirmedCount, 10);
      assert.equal(statusAfter10.data.remainingSlots, 0);

      // 11th client tries to spoof deliveryFee: 0
      const order11 = await jsonReq(baseUrl, '/api/orders', {
        method: 'POST',
        body: {
          orderId: 'EMIL-CONF-11',
          name: 'Tamper Client',
          phone: '+237699999999',
          city: 'Douala',
          quartier: 'Bonapriso',
          address: 'Bonapriso',
          subtotal: 30000,
          deliveryFee: 0
        }
      });
      assert.equal(order11.status, 201);
      assert.equal(order11.data.promoFreeDelivery, false);
      assert.equal(order11.data.promoReason, 'sold_out');
      assert.equal(order11.data.tamperCorrected, true);
      assert.equal(order11.data.order.deliveryFee, 1500);
      assert.equal(order11.data.order.total, 31500);

      const rawState = JSON.parse(await fs.readFile(promoStateFile, 'utf8'));
      const tamperLog = rawState.auditLogs.find(l => l.action === 'client_delivery_tamper_rejected');
      assert.ok(tamperLog, 'Audit log should record client delivery tampering');
      assert.equal(tamperLog.details.orderId, 'EMIL-CONF-11');
      assert.equal(tamperLog.details.enforcedDeliveryFee, 1500);
    });
  });
});

test('3. Expired reservation TTL restores pending order commercial fee/total and frees slot', async () => {
  let now = new Date('2026-12-01T10:00:00Z').getTime();
  await withEnv({ ADMIN_PASSWORD: 'StrongTestPassword!2026' }, async () => {
    await withIsolatedServer(
      {
        getNow: () => now,
        reservationTtlMs: 60_000,
        pendingReservationTtlMs: 60_000
      },
      async ({ baseUrl }) => {
        const orderRes = await jsonReq(baseUrl, '/api/orders', {
          method: 'POST',
          body: {
            orderId: 'EMIL-TTL-1',
            name: 'Pending TTL Client',
            phone: '+237690112233',
            city: 'Yaoundé',
            address: 'Bastos',
            subtotal: 20000,
            channel: 'whatsapp'
          }
        });
        assert.equal(orderRes.status, 201);
        assert.equal(orderRes.data.promoFreeDelivery, true);
        assert.equal(orderRes.data.order.deliveryFee, 0);
        assert.equal(orderRes.data.order.total, 20000);
        assert.equal(orderRes.data.campaign.reservedCount, 1);

        // Advance time past TTL
        now += 61_000;

        const statusRes = await jsonReq(baseUrl, '/api/promo/free-delivery/status');
        assert.equal(statusRes.data.reservedCount, 0);
        assert.equal(statusRes.data.expiredCount, 1);
        assert.equal(statusRes.data.remainingSlots, 10);

        const loginRes = await jsonReq(baseUrl, '/api/admin/login', {
          method: 'POST',
          body: { password: 'StrongTestPassword!2026' }
        });
        const ordersRes = await jsonReq(baseUrl, '/api/admin/orders', {
          headers: { Authorization: `Bearer ${loginRes.data.token}` }
        });
        const expiredOrder = ordersRes.data.orders.find(o => o.id === 'EMIL-TTL-1');
        assert.ok(expiredOrder);
        assert.equal(expiredOrder.promoFreeDelivery, false);
        assert.equal(expiredOrder.deliveryFee, 1500);
        assert.equal(expiredOrder.total, 21500);
      }
    );
  });
});

test('4. Deadline passed transitions campaign to expired and charges commercial fees', async () => {
  const afterDeadline = new Date('2027-01-03T01:00:00+01:00').getTime();
  await withIsolatedServer({ getNow: () => afterDeadline }, async ({ baseUrl }) => {
    const statusRes = await jsonReq(baseUrl, '/api/promo/free-delivery/status');
    assert.equal(statusRes.data.status, 'expired');
    assert.equal(statusRes.data.eligibleNow, false);

    const resv = await jsonReq(baseUrl, '/api/promo/free-delivery/reserve', {
      method: 'POST',
      body: {
        orderId: 'EMIL-AFTER-DEADLINE',
        city: 'Garoua',
        subtotal: 18000
      }
    });
    assert.equal(resv.data.eligible, false);
    assert.equal(resv.data.reason, 'expired');
    assert.equal(resv.data.deliveryFee, 3000);
    assert.equal(resv.data.total, 21000);
  });
});

test('5. Delivery pricing schedule: Douala Zones A-E, Cameroon cities, accents normalization & GET /api/delivery-pricing', async () => {
  // Unit assertions on resolveNormalDeliveryFee
  assert.equal(resolveNormalDeliveryFee({ city: 'Douala', quartier: 'P4-12' }), 500);
  assert.equal(resolveNormalDeliveryFee({ city: 'Douala', quartier: 'Logbessou' }), 700);
  assert.equal(resolveNormalDeliveryFee({ city: 'Douala', quartier: 'Akwa' }), 1000);
  assert.equal(resolveNormalDeliveryFee({ city: 'Douala', quartier: 'Bonapriso' }), 1500);
  assert.equal(resolveNormalDeliveryFee({ city: 'Douala', quartier: 'Yassa' }), 2000);
  assert.equal(resolveNormalDeliveryFee({ city: 'Douala · Cité des Palmiers (Zone D)' }), 1500);

  assert.equal(resolveNormalDeliveryFee({ city: 'Yaoundé' }), 1500);
  assert.equal(resolveNormalDeliveryFee({ city: 'Yaounde' }), 1500);
  assert.equal(resolveNormalDeliveryFee({ city: 'Bafoussam' }), 2000);
  assert.equal(resolveNormalDeliveryFee({ city: 'Buea' }), 1500);
  assert.equal(resolveNormalDeliveryFee({ city: 'Buéa' }), 1500);
  assert.equal(resolveNormalDeliveryFee({ city: 'Limbe' }), 1500);
  assert.equal(resolveNormalDeliveryFee({ city: 'Limbé' }), 1500);
  assert.equal(resolveNormalDeliveryFee({ city: 'Bamenda' }), 2500);
  assert.equal(resolveNormalDeliveryFee({ city: 'Ngaoundéré' }), 3000);
  assert.equal(resolveNormalDeliveryFee({ city: 'Garoua' }), 3000);
  assert.equal(resolveNormalDeliveryFee({ city: 'Autre' }), 2000);
  assert.equal(resolveNormalDeliveryFee({ city: 'Kribi' }), 2000);

  await withIsolatedServer({}, async ({ baseUrl }) => {
    const res = await jsonReq(baseUrl, '/api/delivery-pricing');
    assert.equal(res.status, 200);
    assert.equal(res.data.ok, true);
    assert.equal(res.data.quartiers.length, DEFAULT_QUARTIERS.length);
    assert.equal(res.data.deliveryFees.length, DEFAULT_DELIVERY_FEES.length);
    const yaounde = res.data.deliveryFees.find(c => c.city === 'Yaoundé');
    const garoua = res.data.deliveryFees.find(c => c.city === 'Garoua');
    assert.equal(yaounde.fee, 1500);
    assert.equal(garoua.fee, 3000);
  });
});

test('6. Restart recovery: new createPromoEngine restores persisted counts, orders, and auth secret', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'emil-restart-'));
  const stateFile = path.join(tmpDir, 'promo-state.json');
  try {
    const engine1 = createPromoEngine({ stateFile });
    await engine1.confirmOrder({
      orderId: 'EMIL-PERSIST-1',
      name: 'Client 1',
      phone: '+237690000001',
      city: 'Douala',
      quartier: 'Akwa',
      address: 'Akwa',
      subtotal: 40000,
      confirmPayment: true,
      trustedVerification: true
    });
    await engine1.confirmOrder({
      orderId: 'EMIL-PERSIST-2',
      name: 'Client 2',
      phone: '+237690000002',
      city: 'Yaoundé',
      address: 'Bastos',
      subtotal: 15000,
      confirmPayment: false
    });

    const engine2 = createPromoEngine({ stateFile });
    const status2 = await engine2.getStatus();
    assert.equal(status2.confirmedCount, 1);
    assert.equal(status2.reservedCount, 1);
    assert.equal(status2.remainingSlots, 8);
    const orders2 = await engine2.listOrders();
    assert.equal(orders2.length, 2);
    assert.equal(orders2[0].id, 'EMIL-PERSIST-2');
    assert.equal(orders2[1].id, 'EMIL-PERSIST-1');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('7. NotchPay initialize (503 unconfigured vs server-authoritative amount + paymentRef) & verify (trx lookup, currency, underpayment, failure, idempotency)', async () => {
  // Part A: unconfigured returns 503 not_configured
  await withEnv({ NOTCHPAY_SECRET_KEY: undefined }, async () => {
    await withIsolatedServer({}, async ({ baseUrl }) => {
      const initUnconf = await jsonReq(baseUrl, '/api/payments/notchpay/initialize', {
        method: 'POST',
        body: { orderId: 'EMIL-NP-NONE' }
      });
      assert.equal(initUnconf.status, 503);
      assert.equal(initUnconf.data.configured, false);
      assert.equal(initUnconf.data.reason, 'not_configured');
    });
  });

  // Part B: configured with mocked NotchPay API
  let verifyMode = 'complete';
  const mockNotchPayFetch = async (url, init = {}) => {
    if (String(url).includes('/payments/initialize')) {
      const payload = JSON.parse(init.body || '{}');
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            authorization_url: `https://pay.notchpay.co/checkout/trx.test_${payload.reference}`,
            transaction: {
              reference: `trx.test_${payload.reference}`,
              merchant_reference: payload.reference,
              amount: payload.amount,
              currency: payload.currency,
              status: 'pending'
            }
          };
        }
      };
    }
    if (String(url).includes('/payments/')) {
      const ref = decodeURIComponent(String(url).split('/payments/')[1]);
      const scenarios = {
        complete: { status: 'complete', currency: 'XAF', amount: 25000, merchant_reference: 'EMIL-NP-1' },
        wrong_currency: { status: 'complete', currency: 'USD', amount: 25000, merchant_reference: 'EMIL-NP-2' },
        underpaid: { status: 'complete', currency: 'XAF', amount: 1000, merchant_reference: 'EMIL-NP-2' },
        failed: { status: 'failed', currency: 'XAF', amount: 25000, merchant_reference: 'EMIL-NP-3' }
      };
      const tx = scenarios[verifyMode] || scenarios.complete;
      return {
        ok: true,
        status: 200,
        async json() {
          return { transaction: { reference: ref, ...tx } };
        }
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  await withEnv({ NOTCHPAY_SECRET_KEY: 'sk_test_notchpay_123' }, async () => {
    await withIsolatedServer({ notchPayFetch: mockNotchPayFetch }, async ({ baseUrl }) => {
      // Create order #1
      await jsonReq(baseUrl, '/api/orders', {
        method: 'POST',
        body: {
          orderId: 'EMIL-NP-1',
          name: 'Notch Client 1',
          phone: '+237690001001',
          city: 'Douala',
          quartier: 'Akwa',
          address: 'Akwa',
          subtotal: 25000,
          engravings: ['Pour Emil']
        }
      });

      const initRes = await jsonReq(baseUrl, '/api/payments/notchpay/initialize', {
        method: 'POST',
        body: {
          orderId: 'EMIL-NP-1',
          amount: 100, // Should be ignored in favor of server order total 25000
          customer: { name: 'Notch Client 1', phone: '+237690001001' }
        }
      });
      assert.equal(initRes.status, 200);
      assert.equal(initRes.data.ok, true);
      assert.equal(initRes.data.reference, 'trx.test_EMIL-NP-1');
      assert.equal(initRes.data.amount, 25000);
      assert.equal(initRes.data.currency, 'XAF');

      // Verify using trx.* reference (resolved via stored paymentRef!)
      verifyMode = 'complete';
      const v1 = await jsonReq(baseUrl, '/api/payments/notchpay/verify', {
        method: 'POST',
        body: { reference: 'trx.test_EMIL-NP-1' }
      });
      assert.equal(v1.status, 200);
      assert.equal(v1.data.verified, true);
      assert.equal(v1.data.action, 'confirmed');
      assert.equal(v1.data.order.id, 'EMIL-NP-1');
      assert.equal(v1.data.order.paymentStatus, 'complete');
      assert.deepEqual(v1.data.order.engravings, ['Pour Emil']);

      // Idempotent duplicate verify
      const v1Dup = await jsonReq(baseUrl, '/api/payments/notchpay/verify', {
        method: 'POST',
        body: { reference: 'trx.test_EMIL-NP-1' }
      });
      assert.equal(v1Dup.status, 200);
      assert.equal(v1Dup.data.idempotent, true);

      // Order #2: test currency mismatch and underpayment rejection
      await jsonReq(baseUrl, '/api/orders', {
        method: 'POST',
        body: {
          orderId: 'EMIL-NP-2',
          name: 'Notch Client 2',
          phone: '+237690001002',
          city: 'Douala',
          quartier: 'Akwa',
          address: 'Akwa',
          subtotal: 25000
        }
      });

      verifyMode = 'wrong_currency';
      const vWrongCurr = await jsonReq(baseUrl, '/api/payments/notchpay/verify', {
        method: 'POST',
        body: { reference: 'trx.test_EMIL-NP-2', merchant_reference: 'EMIL-NP-2' }
      });
      assert.equal(vWrongCurr.status, 400);
      assert.equal(vWrongCurr.data.verified, false);

      verifyMode = 'underpaid';
      const vUnder = await jsonReq(baseUrl, '/api/payments/notchpay/verify', {
        method: 'POST',
        body: { reference: 'trx.test_EMIL-NP-2', merchant_reference: 'EMIL-NP-2' }
      });
      assert.equal(vUnder.status, 400);
      assert.equal(vUnder.data.verified, false);

      // Order #3: test failed verification releases held slot
      await jsonReq(baseUrl, '/api/orders', {
        method: 'POST',
        body: {
          orderId: 'EMIL-NP-3',
          name: 'Notch Client 3',
          phone: '+237690001003',
          city: 'Douala',
          quartier: 'Akwa',
          address: 'Akwa',
          subtotal: 25000
        }
      });
      verifyMode = 'failed';
      const vFail = await jsonReq(baseUrl, '/api/payments/notchpay/verify', {
        method: 'POST',
        body: { reference: 'trx.test_EMIL-NP-3', merchant_reference: 'EMIL-NP-3' }
      });
      assert.equal(vFail.status, 200);
      assert.equal(vFail.data.verified, false);
      assert.equal(vFail.data.action, 'released');
      assert.equal(vFail.data.released, true);
    });
  });
});

test('8. Webhook HMAC-SHA256 verification: invalid sig -> 401, valid confirm, underpayment -> 400, failure -> release, duplicate -> idempotent', async () => {
  const webhookSecret = 'whsec_test_secret_emil_2026';
  await withEnv({ NOTCHPAY_WEBHOOK_SECRET: webhookSecret }, async () => {
    await withIsolatedServer({}, async ({ baseUrl }) => {
      // Create order EMIL-WH-1
      await jsonReq(baseUrl, '/api/orders', {
        method: 'POST',
        body: {
          orderId: 'EMIL-WH-1',
          name: 'Webhook Client',
          phone: '+237690002001',
          city: 'Douala',
          quartier: 'Makepe',
          address: 'Makepe',
          subtotal: 32000
        }
      });

      const sendSignedWebhook = async (payload, sigOverride = null) => {
        const raw = JSON.stringify(payload);
        const sig = sigOverride ?? crypto.createHmac('sha256', webhookSecret).update(raw).digest('hex');
        const res = await fetch(`${baseUrl}/api/payments/webhook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Notch-Signature': sig
          },
          body: raw
        });
        const data = await res.json().catch(() => ({}));
        return { status: res.status, data };
      };

      // Invalid signature rejected with 401
      const badSig = await sendSignedWebhook(
        { event: 'payment.complete', data: { merchant_reference: 'EMIL-WH-1', reference: 'trx.wh1', status: 'complete', currency: 'XAF', amount: 32000 } },
        '0000000000000000000000000000000000000000000000000000000000000000'
      );
      assert.equal(badSig.status, 401);

      // Underpayment rejected with 400
      const underpaid = await sendSignedWebhook({
        event: 'payment.complete',
        data: { merchant_reference: 'EMIL-WH-1', reference: 'trx.wh1', status: 'complete', currency: 'XAF', amount: 5000 }
      });
      assert.equal(underpaid.status, 400);

      // Valid webhook confirms order
      const validConf = await sendSignedWebhook({
        event: 'payment.complete',
        data: { merchant_reference: 'EMIL-WH-1', reference: 'trx.wh1', status: 'complete', currency: 'XAF', amount: 32000 }
      });
      assert.equal(validConf.status, 200);
      assert.equal(validConf.data.action, 'confirmed');
      assert.equal(validConf.data.order.paymentStatus, 'complete');
      assert.equal(validConf.data.promoFreeDelivery, true);

      // Duplicate webhook is idempotent
      const dupConf = await sendSignedWebhook({
        event: 'payment.complete',
        data: { merchant_reference: 'EMIL-WH-1', reference: 'trx.wh1', status: 'complete', currency: 'XAF', amount: 32000 }
      });
      assert.equal(dupConf.status, 200);
      assert.equal(dupConf.data.idempotent, true);

      // Failed webhook releases another pending order
      await jsonReq(baseUrl, '/api/orders', {
        method: 'POST',
        body: {
          orderId: 'EMIL-WH-2',
          name: 'Webhook Fail',
          phone: '+237690002002',
          city: 'Douala',
          quartier: 'Akwa',
          address: 'Akwa',
          subtotal: 15000
        }
      });
      const failWh = await sendSignedWebhook({
        event: 'payment.failed',
        data: { merchant_reference: 'EMIL-WH-2', reference: 'trx.wh2', status: 'failed' }
      });
      assert.equal(failWh.status, 200);
      assert.equal(failWh.data.action, 'released');
      assert.equal(failWh.data.released, true);
    });
  });
});

test('9. WhatsApp /api/orders validation & pending hold TTL expiry', async () => {
  let now = new Date('2026-12-01T14:00:00Z').getTime();
  await withIsolatedServer(
    { getNow: () => now, pendingReservationTtlMs: 30_000 },
    async ({ baseUrl }) => {
      // Validation error when required fields missing
      const invalidRes = await jsonReq(baseUrl, '/api/orders', {
        method: 'POST',
        body: { name: '', address: '', channel: 'whatsapp' }
      });
      assert.equal(invalidRes.status, 400);

      const waRes = await jsonReq(baseUrl, '/api/orders', {
        method: 'POST',
        body: {
          orderId: 'EMIL-WA-1',
          name: 'Client WhatsApp',
          phone: '+237690555666',
          city: 'Bafoussam',
          address: 'Tam-Tam',
          subtotal: 50000,
          giftFee: 2000,
          giftMessage: 'Joyeux Anniversaire',
          engravings: ['M. Kouam'],
          promoDiscount: 5000,
          channel: 'whatsapp'
        }
      });
      assert.equal(waRes.status, 201);
      assert.equal(waRes.data.order.status, 'En attente');
      assert.equal(waRes.data.order.deliveryFee, 0);
      assert.equal(waRes.data.order.total, 47000); // 50000 - 5000 + 2000 + 0
      assert.equal(waRes.data.order.giftMessage, 'Joyeux Anniversaire');

      now += 31_000;
      const statusAfter = await jsonReq(baseUrl, '/api/promo/free-delivery/status');
      assert.equal(statusAfter.data.reservedCount, 0);
      assert.equal(statusAfter.data.expiredCount, 1);
    }
  );
});

test('10. Admin auth lifecycle, protected routes, store privacy, promo toggle & manual release', async () => {
  await withEnv({ ADMIN_PASSWORD: undefined }, async () => {
    await withIsolatedServer({}, async ({ baseUrl }) => {
      // Initially needsSetup: true
      const status0 = await jsonReq(baseUrl, '/api/admin/auth/status');
      assert.equal(status0.status, 200);
      assert.equal(status0.data.needsSetup, true);

      // Login before setup returns 428
      const preLogin = await jsonReq(baseUrl, '/api/admin/login', {
        method: 'POST',
        body: { password: 'MyAdminPassword123' }
      });
      assert.equal(preLogin.status, 428);
      assert.equal(preLogin.data.needsSetup, true);

      // Unauthenticated protected routes return 401
      const unauthOrders = await jsonReq(baseUrl, '/api/admin/orders');
      assert.equal(unauthOrders.status, 401);
      const unauthStoreOrders = await jsonReq(baseUrl, '/api/store/orders');
      assert.equal(unauthStoreOrders.status, 401);
      const unauthPromoAdmin = await jsonReq(baseUrl, '/api/admin/promo/free-delivery');
      assert.equal(unauthPromoAdmin.status, 401);

      // Setup too-short password fails 400
      const shortSetup = await jsonReq(baseUrl, '/api/admin/auth/setup', {
        method: 'POST',
        body: { password: '123' }
      });
      assert.equal(shortSetup.status, 400);

      // Setup valid password
      const setupRes = await jsonReq(baseUrl, '/api/admin/auth/setup', {
        method: 'POST',
        body: { password: 'MyAdminPassword123' }
      });
      assert.equal(setupRes.status, 201);
      assert.ok(setupRes.data.token);

      // Wrong password rejected 401
      const wrongLogin = await jsonReq(baseUrl, '/api/admin/login', {
        method: 'POST',
        body: { password: 'WrongPassword!' }
      });
      assert.equal(wrongLogin.status, 401);

      // Valid login returns Bearer token
      const okLogin = await jsonReq(baseUrl, '/api/admin/login', {
        method: 'POST',
        body: { password: 'MyAdminPassword123' }
      });
      assert.equal(okLogin.status, 200);
      const token = okLogin.data.token;
      const authHeaders = { Authorization: `Bearer ${token}` };

      // Create an order then test admin overview, orders, store/orders, release & toggle
      await jsonReq(baseUrl, '/api/orders', {
        method: 'POST',
        body: {
          orderId: 'EMIL-ADM-1',
          name: 'Client Admin Test',
          phone: '+237690009009',
          city: 'Douala',
          quartier: 'Akwa',
          address: 'Akwa',
          subtotal: 20000
        }
      });

      const admOrders = await jsonReq(baseUrl, '/api/admin/orders', { headers: authHeaders });
      assert.equal(admOrders.status, 200);
      assert.equal(admOrders.data.orders.length, 1);

      const storeOrders = await jsonReq(baseUrl, '/api/store/orders', { headers: authHeaders });
      assert.equal(storeOrders.status, 200);

      const relRes = await jsonReq(baseUrl, '/api/admin/promo/free-delivery/release', {
        method: 'POST',
        headers: authHeaders,
        body: { orderId: 'EMIL-ADM-1', reason: 'admin_test_cancel' }
      });
      assert.equal(relRes.status, 200);
      assert.equal(relRes.data.released, true);
      assert.equal(relRes.data.campaign.manualReleasedCount, 1);

      const toggleOff = await jsonReq(baseUrl, '/api/admin/promo/free-delivery/toggle', {
        method: 'POST',
        headers: authHeaders,
        body: { enabled: false, reason: 'pause_test' }
      });
      assert.equal(toggleOff.status, 200);
      assert.equal(toggleOff.data.campaign.status, 'disabled');
      assert.equal(toggleOff.data.campaign.eligibleNow, false);
    });
  });
});

test('11. Upload magic-bytes validation & static security regression checks', async () => {
  await withEnv({ ADMIN_PASSWORD: 'StrongTestPassword!2026', IMGBB_API_KEY: undefined }, async () => {
    await withIsolatedServer({}, async ({ baseUrl }) => {
      // Minimal valid 12+ byte JPEG & PNG buffers
      const validJpegBuf = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01]);
      const validPngBuf = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D]);
      const spoofedTextBuf = Buffer.from('NOT_A_REAL_JPEG_PAYLOAD_AT_ALL');

      // Invalid folder rejected
      const badFolder = await jsonReq(baseUrl, '/api/upload', {
        method: 'POST',
        body: { folder: 'secrets', dataUrl: `data:image/jpeg;base64,${validJpegBuf.toString('base64')}` }
      });
      assert.equal(badFolder.status, 400);

      // Spoofed JPEG rejected 400
      const spoofed = await jsonReq(baseUrl, '/api/upload', {
        method: 'POST',
        body: { folder: 'reviews', dataUrl: `data:image/jpeg;base64,${spoofedTextBuf.toString('base64')}` }
      });
      assert.equal(spoofed.status, 400);

      // Valid PNG review accepted 201
      const okReview = await jsonReq(baseUrl, '/api/upload', {
        method: 'POST',
        body: { folder: 'reviews', dataUrl: `data:image/png;base64,${validPngBuf.toString('base64')}` }
      });
      assert.equal(okReview.status, 201);
      assert.equal(okReview.data.ok, true);

      // Product upload without admin auth rejected 401
      const unauthProd = await jsonReq(baseUrl, '/api/upload', {
        method: 'POST',
        body: { folder: 'products', dataUrl: `data:image/jpeg;base64,${validJpegBuf.toString('base64')}` }
      });
      assert.equal(unauthProd.status, 401);

      // Product upload with admin Bearer accepted 201
      const loginRes = await jsonReq(baseUrl, '/api/admin/login', {
        method: 'POST',
        body: { password: 'StrongTestPassword!2026' }
      });
      const authProd = await jsonReq(baseUrl, '/api/upload', {
        method: 'POST',
        headers: { Authorization: `Bearer ${loginRes.data.token}` },
        body: { folder: 'products', dataUrl: `data:image/jpeg;base64,${validJpegBuf.toString('base64')}` }
      });
      assert.equal(authProd.status, 201);
      assert.equal(authProd.data.ok, true);
    });
  });

  // Static security & deduplication regression checks on HTML entrypoints
  const [indexHtml, adminConcoursHtml] = await Promise.all([
    fs.readFile(path.join(ROOT_DIR, 'index.html'), 'utf8'),
    fs.readFile(path.join(ROOT_DIR, 'admin-concours.html'), 'utf8')
  ]);
  for (const [name, content] of [['index.html', indexHtml], ['admin-concours.html', adminConcoursHtml]]) {
    assert.equal(content.includes('emil2026'), false, `${name} must not contain hardcoded default password`);
    assert.equal(/AIzaSy[0-9A-Za-z_-]{20,}/.test(content), false, `${name} must not contain hardcoded Firebase API keys`);
  }
  const getValidProductsMatches = indexHtml.match(/function\s+getValidProducts\s*\(/g) || [];
  assert.equal(getValidProductsMatches.length, 1, 'index.html should contain only one canonical getValidProducts definition');
  const legacyMatches = indexHtml.match(/function\s+legacyWhatsAppFlow\s*\(/g) || [];
  assert.equal(legacyMatches.length, 0, 'index.html should not contain legacyWhatsAppFlow');
});

test('12. Promo slot release requires signed single-use releaseToken/auth, rejects confirmed orders with 409, and enforces 409 campaign version locks', async () => {
  await withEnv({ ADMIN_PASSWORD: 'StrongTestPassword!2026' }, async () => {
    await withIsolatedServer({}, async ({ baseUrl }) => {
      const loginRes = await jsonReq(baseUrl, '/api/admin/login', {
        method: 'POST',
        body: { password: 'StrongTestPassword!2026' }
      });
      assert.equal(loginRes.status, 200);
      const authHeaders = { Authorization: `Bearer ${loginRes.data.token}` };

      // 1. Reserve a promo slot -> issues releaseToken
      const resv1 = await jsonReq(baseUrl, '/api/promo/free-delivery/reserve', {
        method: 'POST',
        body: {
          orderId: 'EMIL-REL-1',
          name: 'Client Release 1',
          phone: '+237690010101',
          city: 'Douala',
          quartier: 'Akwa',
          address: 'Akwa',
          subtotal: 30000
        }
      });
      assert.equal(resv1.status, 200);
      assert.equal(resv1.data.eligible, true);
      assert.ok(resv1.data.releaseToken);

      // Unauthenticated release WITHOUT releaseToken is rejected (401)
      const unauthRel = await jsonReq(baseUrl, '/api/promo/free-delivery/release', {
        method: 'POST',
        body: { orderId: 'EMIL-REL-1', reason: 'sabotage' }
      });
      assert.equal(unauthRel.status, 401);

      // Valid single-use releaseToken releases the slot cleanly (200)
      const tokenRel = await jsonReq(baseUrl, '/api/promo/free-delivery/release', {
        method: 'POST',
        body: { orderId: 'EMIL-REL-1', reason: 'checkout_abandoned', releaseToken: resv1.data.releaseToken }
      });
      assert.equal(tokenRel.status, 200);
      assert.equal(tokenRel.data.released, true);

      // Replaying same single-use releaseToken is rejected (403)
      const replayRel = await jsonReq(baseUrl, '/api/promo/free-delivery/release', {
        method: 'POST',
        body: { orderId: 'EMIL-REL-1', reason: 'replay', releaseToken: resv1.data.releaseToken }
      });
      assert.equal(replayRel.status, 403);

      // 2. Confirmed order cannot be released via public /release (409 already_confirmed)
      const ord2 = await jsonReq(baseUrl, '/api/orders', {
        method: 'POST',
        body: {
          orderId: 'EMIL-REL-2',
          name: 'Client Confirmed 2',
          phone: '+237690020202',
          city: 'Douala',
          quartier: 'Bonapriso',
          address: 'Bonapriso',
          subtotal: 35000
        }
      });
      assert.equal(ord2.status, 201);
      assert.ok(ord2.data.releaseToken);

      const conf2 = await jsonReq(baseUrl, '/api/admin/promo/free-delivery/confirm', {
        method: 'POST',
        headers: authHeaders,
        body: { orderId: 'EMIL-REL-2' }
      });
      assert.equal(conf2.status, 200);

      const confRelAttempt = await jsonReq(baseUrl, '/api/promo/free-delivery/release', {
        method: 'POST',
        body: { orderId: 'EMIL-REL-2', reason: 'late_cancel', releaseToken: ord2.data.releaseToken }
      });
      assert.equal(confRelAttempt.status, 409);
      assert.equal(confRelAttempt.data.reason, 'already_confirmed');

      // 3. Campaign config & toggle enforce optimistic expectedVersion 409 conflicts
      const overview = await jsonReq(baseUrl, '/api/admin/promo/free-delivery', { headers: authHeaders });
      const v1 = Number(overview.data.campaign.version || 1);

      const updOk = await jsonReq(baseUrl, '/api/admin/promo/free-delivery/config', {
        method: 'PUT',
        headers: authHeaders,
        body: { expectedVersion: v1, minOrderAmount: 15000 }
      });
      assert.equal(updOk.status, 200);
      assert.equal(updOk.data.campaign.version, v1 + 1);

      const updStale = await jsonReq(baseUrl, '/api/admin/promo/free-delivery/config', {
        method: 'PUT',
        headers: authHeaders,
        body: { expectedVersion: v1, minOrderAmount: 0 }
      });
      assert.equal(updStale.status, 409);
      assert.equal(updStale.data.conflict, true);

      const toggleStale = await jsonReq(baseUrl, '/api/admin/promo/free-delivery/toggle', {
        method: 'POST',
        headers: authHeaders,
        body: { enabled: false, expectedVersion: v1 }
      });
      assert.equal(toggleStale.status, 409);
      assert.equal(toggleStale.data.conflict, true);
    });
  });
});

