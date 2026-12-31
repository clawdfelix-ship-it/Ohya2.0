/**
 * test/payme-v012.test.js — PayMe for Business v0.12 整合測試
 *
 *   1. statusCode 判斷（PR005 付款成功 / 001 交易成功）
 *   2. v0.12 交易／退款查詢（getTransactionDetail / listTransactions / postRefund）＋ cancel 用 PUT
 *   3. webhook 驗簽策略（冇簽名唔再 401，改為主動對賬）
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');

const paymeClient = require('../utils/paymeClient');
const registerPayme = require('../routes/payme');

const SIGNING_KEY_B64 = Buffer.from('test-signing-secret').toString('base64');
const BASE = 'https://sandbox.example.test';

function setEnv({ withKey = true } = {}) {
  process.env.PAYME_CLIENT_ID = 'cid';
  process.env.PAYME_CLIENT_SECRET = 'csecret';
  process.env.PAYME_SIGNING_KEY_ID = 'kid-123';
  process.env.PAYME_API_URL = BASE;
  process.env.PAYME_API_VERSION = '0.12';
  if (withKey) process.env.PAYME_SIGNING_KEY = SIGNING_KEY_B64;
  else delete process.env.PAYME_SIGNING_KEY;
  delete process.env.PAYME_WEBHOOK_SKIP_SIGNATURE;
}

// 攔截 fetch：token 端點回 token，其餘回 handler 指定 JSON。
function mockFetch(handler) {
  const calls = [];
  const orig = global.fetch;
  global.fetch = async (url, opts = {}) => {
    const rec = {
      url: String(url),
      method: (opts.method || 'GET').toUpperCase(),
      headers: opts.headers || {},
      body: opts.body,
    };
    calls.push(rec);
    if (/\/oauth2\/token$/.test(rec.url)) {
      return { ok: true, status: 200, async text() { return JSON.stringify({ accessToken: 'tok-1', expiresOn: Date.now() + 3600_000 }); } };
    }
    const out = handler ? handler(rec) : {};
    return {
      ok: out.status === undefined ? true : out.status < 400,
      status: out.status || 200,
      async text() { return JSON.stringify(out.data === undefined ? {} : out.data); },
    };
  };
  return { calls, restore: () => { global.fetch = orig; } };
}

function signingStringOf(rec) {
  const params = {};
  for (const m of String(rec.headers.Signature).matchAll(/([A-Za-z-]+)="([^"]*)"/g)) params[m[1]] = m[2];
  const pathWithQuery = rec.url.slice(BASE.length);
  const lc = {};
  for (const [k, v] of Object.entries(rec.headers)) lc[k.toLowerCase()] = v;
  return params.headers.split(/\s+/).map((n) => (n === '(request-target)'
    ? `(request-target): ${rec.method.toLowerCase()} ${pathWithQuery}`
    : `${n.toLowerCase()}: ${lc[n.toLowerCase()]}`)).join('\n');
}

function expectedSignature(rec) {
  return crypto.createHmac('sha256', Buffer.from(SIGNING_KEY_B64, 'base64'))
    .update(signingStringOf(rec), 'utf8').digest('base64');
}

// ─────────────────────────── 1. statusCode 判斷 ───────────────────────────

test('statusCode：付款請求 PR005 才算收到錢', () => {
  assert.equal(paymeClient.isPaymentRequestPaid({ statusCode: 'PR005' }), true);
  assert.equal(paymeClient.isPaymentRequestPaid({ statusCode: 'pr005' }), true);
  for (const code of ['PR001', 'PR004', 'PR007', undefined, null, '']) {
    assert.equal(paymeClient.isPaymentRequestPaid({ statusCode: code }), false);
  }
});

test('statusCode：交易 001 才算成功', () => {
  assert.equal(paymeClient.isTransactionSuccess({ statusCode: '001' }), true);
  for (const code of ['002', '003', 'PR005', undefined]) {
    assert.equal(paymeClient.isTransactionSuccess({ statusCode: code }), false);
  }
});

test('extractTransactionId：優先取 type=003 收款交易，否則 fallback', () => {
  const remote = {
    paymentRequestId: 'pr-1',
    transactions: [
      { transactionId: 'tx-refund', transactionType: '004' },
      { transactionId: 'tx-collect', transactionType: '003' },
    ],
  };
  assert.equal(paymeClient.extractTransactionId(remote, 'pr-1'), 'tx-collect');
  assert.equal(paymeClient.extractTransactionId({ transactions: [{ transactionId: 'tx-x', transactionType: '004' }] }, 'fb'), 'tx-x');
  assert.equal(paymeClient.extractTransactionId({}, 'fb'), 'fb');
  assert.equal(paymeClient.extractTransactionId(null, 'fb'), 'fb');
});

test('routes/payme.js 嘅 isPaymeSuccess 以官方 statusCode 為準', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'payme.js'), 'utf8');
  assert.match(src, /isPaymentRequestPaid\(obj\)/);
  assert.match(src, /isTransactionSuccess\(obj\)/);
});

// ──────────────── 2. v0.12 交易／退款查詢 + cancel 用 PUT ────────────────

test('createPaymentRequest：POST /payments/paymentrequests，簽名正確', async () => {
  setEnv();
  const m = mockFetch(() => ({ status: 201, data: { paymentRequestId: 'pr-9', statusCode: 'PR001' } }));
  try {
    const out = await paymeClient.createPaymentRequest({ totalAmount: 120, merchantData: { orderId: 'A1' } });
    assert.equal(out.paymentRequestId, 'pr-9');
    const req = m.calls.find((c) => c.url.includes('/payments/paymentrequests'));
    assert.equal(req.method, 'POST');
    assert.equal(req.headers.Signature.includes('keyId="kid-123"'), true);
    assert.equal(req.headers.Signature.includes('headers="(request-target) Api-Version Request-Date-Time Content-Type Digest Accept Trace-Id Authorization"'), true);
    assert.equal('signature="' + expectedSignature(req) + '"', req.headers.Signature.match(/signature="[^"]+"/)[0]);
    assert.match(String(req.headers.Digest), /^SHA-256=/);
  } finally {
    m.restore();
  }
});

test('cancelPaymentRequest：官方 v0.12 用 PUT（唔係 POST）', async () => {
  setEnv();
  const m = mockFetch(() => ({ data: { paymentRequestId: 'pr-9', statusCode: 'PR004' } }));
  try {
    await paymeClient.cancelPaymentRequest('pr-9');
    const req = m.calls.find((c) => c.url.includes('/cancel'));
    assert.equal(req.method, 'PUT');
    assert.equal(req.url, `${BASE}/payments/paymentrequests/pr-9/cancel`);
  } finally {
    m.restore();
  }
});

test('getTransactionDetail：GET /payments/transactions/{id}', async () => {
  setEnv();
  const m = mockFetch(() => ({ data: { transactions: [{ transactionId: 'tx-1', statusCode: '001' }] } }));
  try {
    const out = await paymeClient.getTransactionDetail('tx-1');
    assert.equal(out.transactions[0].transactionId, 'tx-1');
    const req = m.calls.find((c) => c.url.includes('/payments/transactions/'));
    assert.equal(req.method, 'GET');
    assert.equal(req.url, `${BASE}/payments/transactions/tx-1`);
    assert.equal('signature="' + expectedSignature(req) + '"', req.headers.Signature.match(/signature="[^"]+"/)[0]);
  } finally {
    m.restore();
  }
});

test('listTransactions：帶 query 且 query 併入簽名 request-target', async () => {
  setEnv();
  const m = mockFetch(() => ({ data: { transactions: [] } }));
  try {
    await paymeClient.listTransactions({ from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z', limit: 50 });
    const req = m.calls.find((c) => c.url.includes('/payments/transactions?'));
    assert.equal(req.method, 'GET');
    assert.match(req.url, /from=2026-01-01T00%3A00%3A00Z/);
    assert.match(req.url, /limit=50/);
    assert.match(signingStringOf(req), /\(request-target\): get \/payments\/transactions\?/);
    assert.equal('signature="' + expectedSignature(req) + '"', req.headers.Signature.match(/signature="[^"]+"/)[0]);
  } finally {
    m.restore();
  }
});

test('postRefund：POST /payments/transactions/{id}/refunds，帶齊官方必填欄位', async () => {
  setEnv();
  const m = mockFetch(() => ({ status: 201, data: { refundId: 'rf-1', transactionId: 'tx-1' } }));
  try {
    const out = await paymeClient.postRefund('tx-1', {
      amount: 120.03, reasonCode: '00', reasonMessage: 'Damaged stock returned', reference: 'REF-1',
    });
    assert.equal(out.refundId, 'rf-1');
    const req = m.calls.find((c) => c.url.includes('/refunds'));
    assert.equal(req.method, 'POST');
    const payload = JSON.parse(String(req.body));
    assert.deepEqual(payload, {
      amount: 120.03, currencyCode: 'HKD', reasonCode: '00', reasonMessage: 'Damaged stock returned', reference: 'REF-1',
    });
  } finally {
    m.restore();
  }
});

// ─────────────────────────── 3. webhook 驗簽策略 ───────────────────────────

function makeApp(pool, session) {
  const app = express();
  if (session) app.use((req, res, next) => { req.session = session; next(); });
  app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));
  registerPayme(app, pool);
  return app;
}

async function listen(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) };
}

const emptyPool = { async query() { return { rows: [] }; } };

function validSignatureHeader() {
  const signingString = '(request-target): post /webhooks/payme';
  const sig = crypto.createHmac('sha256', Buffer.from(SIGNING_KEY_B64, 'base64')).update(signingString, 'utf8').digest('base64');
  return `keyId="kid-123",algorithm="hmac-sha256",headers="(request-target)",signature="${sig}"`;
}

test('webhook：有簽名但未設 PAYME_SIGNING_KEY → 401', async () => {
  setEnv({ withKey: false });
  const local = await listen(makeApp(emptyPool));
  try {
    const res = await fetch(`${local.url}/webhooks/payme`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Signature: 'keyId="kid",algorithm="hmac-sha256",headers="(request-target)",signature="AAAA"' },
      body: JSON.stringify({ paymentRequestId: 'pr-1' }),
    });
    assert.equal(res.status, 401);
  } finally {
    await local.close();
  }
});

test('webhook：有簽名但簽名唔對 → 401', async () => {
  setEnv();
  const local = await listen(makeApp(emptyPool));
  try {
    const res = await fetch(`${local.url}/webhooks/payme`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Signature: 'keyId="kid-123",algorithm="hmac-sha256",headers="(request-target)",signature="AAAA"' },
      body: JSON.stringify({ paymentRequestId: 'pr-1' }),
    });
    assert.equal(res.status, 401);
  } finally {
    await local.close();
  }
});

test('webhook：簽名正確 → 驗證通過（訂單查唔到 → ignored）', async () => {
  setEnv();
  const local = await listen(makeApp(emptyPool));
  try {
    const res = await fetch(`${local.url}/webhooks/payme`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Signature: validSignatureHeader() },
      body: JSON.stringify({ paymentRequestId: 'pr-1' }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.ignored, 'order not found');
  } finally {
    await local.close();
  }
});

test('webhook：冇 Signature header → 唔再 401（改為主動對賬）', async () => {
  setEnv();
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (String(url).startsWith('http://127.0.0.1')) return origFetch(url, opts);
    throw new Error('webhook 唔應該喺訂單查唔到之前打 PayMe');
  };
  const local = await listen(makeApp(emptyPool));
  try {
    const res = await fetch(`${local.url}/webhooks/payme`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paymentRequestId: 'pr-1', eventType: 'payment.success' }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.ignored, 'order not found');
  } finally {
    await local.close();
    global.fetch = origFetch;
  }
});

test('webhook：冇簽名 + 訂單存在 → 用 PayMe 查詢結果對賬（唔信 body 嘅 success）', async () => {
  setEnv();
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1')) return origFetch(url, opts);
    if (/\/oauth2\/token$/.test(u)) {
      return { ok: true, status: 200, async text() { return JSON.stringify({ accessToken: 't', expiresOn: Date.now() + 3600_000 }); } };
    }
    // 付款請求仍然 PR001（未付款）→ 唔可以因 body 話 success 就當已付款。
    return { ok: true, status: 200, async text() { return JSON.stringify({ paymentRequestId: 'pr-7', statusCode: 'PR001', totalAmount: 100 }); } };
  };
  const orderPool = {
    async query(sql) {
      if (/FROM orders/i.test(sql)) {
        return { rows: [{ id: 7, payment_status: 'pending', payme_payment_request_id: 'pr-7', total_amount: 100 }] };
      }
      return { rows: [] };
    },
  };
  const local = await listen(makeApp(orderPool));
  try {
    const res = await fetch(`${local.url}/webhooks/payme`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paymentRequestId: 'pr-7', eventType: 'payment.success', status: 'success' }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.reconciled, true);
    assert.equal(json.success, false);
    assert.equal(json.applied, false);
  } finally {
    await local.close();
    global.fetch = origFetch;
  }
});

test('webhook：PAYME_WEBHOOK_SKIP_SIGNATURE=1 → 跳過驗簽', async () => {
  setEnv();
  process.env.PAYME_WEBHOOK_SKIP_SIGNATURE = '1';
  const local = await listen(makeApp(emptyPool));
  try {
    const res = await fetch(`${local.url}/webhooks/payme`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paymentRequestId: 'pr-1' }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ignored, 'order not found');
  } finally {
    await local.close();
    delete process.env.PAYME_WEBHOOK_SKIP_SIGNATURE;
  }
});

// ─────────────── 4. GET 輪詢狀態 + 前端 Test Pack 對齊 ───────────────

// 同 mockFetch 一樣，但放行本機請求（測試 client 自己打 localhost 唔應該被攔）。
function mockPaymeFetch(handler) {
  const calls = [];
  const orig = global.fetch;
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1')) return orig(url, opts);
    const rec = {
      url: u,
      method: (opts.method || 'GET').toUpperCase(),
      headers: opts.headers || {},
      body: opts.body,
    };
    calls.push(rec);
    if (/\/oauth2\/token$/.test(u)) {
      return { ok: true, status: 200, async text() { return JSON.stringify({ accessToken: 'tok', expiresOn: Date.now() + 3600_000 }); } };
    }
    const out = handler ? handler(rec) : {};
    return {
      ok: out.status === undefined ? true : out.status < 400,
      status: out.status || 200,
      async text() { return JSON.stringify(out.data === undefined ? {} : out.data); },
    };
  };
  return { calls, restore: () => { global.fetch = orig; } };
}

const pendingOrder = {
  id: 7,
  payment_status: 'pending',
  payme_payment_request_id: 'pr-7',
  total_amount: 100,
  payme_web_link: 'https://payme.example/pr-7',
  payme_app_link: null,
  payme_request_expires_at: null,
};

function orderPool(order) {
  return {
    async query(sql) {
      if (/FROM orders/i.test(sql)) return { rows: [order] };
      return { rows: [] };
    },
  };
}

test('GET /api/orders/:id/payme：PayMe 查狀態 500 → remoteQueryFailed（沙盒 45 情境）', async () => {
  setEnv();
  const m = mockPaymeFetch(() => ({ status: 500, data: { error: 'boom' } }));
  const local = await listen(makeApp(orderPool(pendingOrder), { userId: 7 }));
  try {
    const res = await fetch(`${local.url}/api/orders/7/payme`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.remoteQueryFailed, true);
    assert.equal(json.remote, null);
    assert.equal(json.payme.webLink, 'https://payme.example/pr-7');
  } finally {
    await local.close();
    m.restore();
  }
});

test('GET /api/orders/:id/payme：PayMe 回 PR001 → 唔算查詢失敗，帶出 remote.statusCode', async () => {
  setEnv();
  const m = mockPaymeFetch(() => ({ data: { paymentRequestId: 'pr-7', statusCode: 'PR001' } }));
  const local = await listen(makeApp(orderPool(pendingOrder), { userId: 7 }));
  try {
    const res = await fetch(`${local.url}/api/orders/7/payme`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.remoteQueryFailed, false);
    assert.equal(json.remote.statusCode, 'PR001');
  } finally {
    await local.close();
    m.restore();
  }
});

test('前端 order-confirm.ejs 對齊 Test Pack：60 秒後才輪詢、每 10 秒一次、各狀態文案', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'views', 'order-confirm.ejs'), 'utf8');
  // 輪詢時序（SandboxTC_1009 / LiveTC_1012）
  assert.match(src, /POLL_START_DELAY_MS\s*=\s*60000/);
  assert.match(src, /POLL_INTERVAL_MS\s*=\s*10000/);
  // PayMe 官方指定文案
  assert.ok(src.includes('Customer has initiated a payment'));
  assert.ok(src.includes('Congratulations! The payment is successful'));
  assert.ok(src.includes('Oops! Something went wrong. Payment is unsuccessful'));
  // 44 / 45 / 過期情境
  assert.ok(src.includes('未能確認付款狀態，請聯絡商店'));
  assert.match(src, /PR007/);
  assert.ok(src.includes('remoteQueryFailed'));
  // 唔可以再即時 5 秒輪詢
  assert.doesNotMatch(src, /setInterval\([^)]*,\s*5000\s*\)/);
});

test('routes/payme.js GET 帶 remoteQueryFailed，reconcile 回報 failed', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'payme.js'), 'utf8');
  assert.match(src, /remoteQueryFailed/);
  assert.match(src, /failed:\s*true/);
});
