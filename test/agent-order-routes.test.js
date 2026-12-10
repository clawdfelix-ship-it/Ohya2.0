'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { generateCredentialSecret, credentialDigest } = require('../lib/agentCredentials');
const registerAgentOrders = require('../routes/agent-orders');

const credential = generateCredentialSecret();
const credentialId = '123e4567-e89b-42d3-a456-426614174000';

function createFixture() {
  const state = {
    credential: {
      id: credentialId, name: 'fixture-agent', token_prefix: credential.prefix,
      token_hash: credentialDigest(credential.secret), scopes: ['orders:read', 'orders:write'],
      expires_at: '2099-01-01T00:00:00.000Z', revoked_at: null,
    },
    products: [
      { id: 7, name: 'Original', name_zh_hk: '原本名稱', price: '100.00', status: 'active' },
      { id: 8, name: 'Retired', name_zh_hk: null, price: '25.50', status: 'inactive' },
    ],
    users: [{ id: 45, email: 'buyer@example.com' }],
    orders: [], orderItems: [], history: [], outbox: [], idempotency: [],
    nextOrderId: 101, lastUsed: 0,
  };

  function findReplay(values) {
    const row = state.idempotency.find((i) => i.credential_id === values[0] && i.idempotency_key === values[1]);
    return row ? [{ request_hash: row.request_hash, response_status: row.response_status, response_body: row.response_body }] : [];
  }

  function handle(sql, values = []) {
    const q = sql.replace(/\s+/g, ' ').trim();
    if (/FROM agent_api_credentials/.test(q) && /token_prefix/.test(q)) {
      return { rows: state.credential.token_prefix === values[0] ? [{ ...state.credential }] : [] };
    }
    if (/^UPDATE agent_api_credentials SET last_used_at/.test(q)) { state.lastUsed++; return { rows: [] }; }
    if (/FROM agent_audit_idempotency/.test(q) && /^SELECT/.test(q)) return { rows: findReplay(values) };
    if (/^INSERT INTO agent_audit_idempotency/.test(q)) {
      // 實際 route 用 4 個參數（response_status 直接寫死 201），故此處只解構 4 個 value。
      const [cred, key, requestHash, responseBody] = values;
      if (state.idempotency.some((i) => i.credential_id === cred && i.idempotency_key === key)) {
        throw Object.assign(new Error('duplicate'), { code: '23505', constraint: 'agent_audit_idempotency_pkey' });
      }
      state.idempotency.push({ credential_id: cred, idempotency_key: key, request_hash: requestHash, response_status: 201, response_body: JSON.parse(responseBody) });
      return { rows: [] };
    }
    if (/^SELECT id, name, name_zh_hk, price, status FROM products/.test(q)) {
      return { rows: state.products.filter((p) => values[0].includes(p.id)).map((p) => ({ ...p })) };
    }
    if (/^SELECT id FROM users WHERE LOWER\(email\)/.test(q)) {
      const email = String(values[0]).toLowerCase();
      return { rows: state.users.filter((u) => u.email.toLowerCase() === email).map((u) => ({ id: u.id })) };
    }
    if (/^INSERT INTO orders/.test(q) && /RETURNING id/.test(q)) {
      const id = state.nextOrderId++;
      const [user_id, contact_name, contact_phone, contact_email, contact_address, note, subtotal_amount, total_amount, payment_method_code] = values;
      state.orders.push({ id, order_number: null, user_id, contact_name, contact_phone, contact_email, contact_address, note, subtotal_amount, total_amount, payment_method_code, status: 'pending' });
      return { rows: [{ id }] };
    }
    if (/^UPDATE orders SET order_number/.test(q)) {
      const order = state.orders.find((o) => o.id === values[1]);
      if (order) order.order_number = values[0];
      return { rows: [] };
    }
    if (/^INSERT INTO order_items/.test(q)) {
      const [order_id, product_id, quantity, product_name, unit_price, subtotal] = values;
      state.orderItems.push({ id: state.orderItems.length + 1, order_id, product_id, product_name, quantity, unit_price, subtotal });
      return { rows: [] };
    }
    if (/^INSERT INTO order_status_history/.test(q)) {
      // 實際 route SQL：VALUES ($1, NULL, 'pending', $2, ...)，即 from_status/to_status 已寫死。
      state.history.push({ order_id: values[0], from_status: null, to_status: 'pending', note: values[1] });
      return { rows: [] };
    }
    if (/^INSERT INTO email_outbox/.test(q)) {
      state.outbox.push({ to_address: values[0], subject: values[1], related_id: values[4] });
      return { rows: [] };
    }
    if (/^SELECT id, status, payment_status FROM orders WHERE id=\$1/.test(q)) {
      const order = state.orders.find((o) => o.id === values[0]);
      return { rows: order ? [{ id: order.id, status: order.status, payment_status: 'pending' }] : [] };
    }
    if (/^UPDATE orders SET status=\$1, updated_at=NOW\(\) WHERE id=\$2/.test(q)) {
      const order = state.orders.find((o) => o.id === values[1]);
      if (order) order.status = values[0];
      return { rows: [] };
    }
    if (/^SELECT .* FROM orders WHERE order_number = \$1$/.test(q)) {
      const order = state.orders.find((o) => o.order_number === values[0]);
      return { rows: order ? [{ ...order }] : [] };
    }
    if (/^SELECT .* FROM orders WHERE id = \$1$/.test(q)) {
      const order = state.orders.find((o) => o.id === values[0]);
      return { rows: order ? [{ ...order }] : [] };
    }
    if (/^SELECT .* FROM order_items WHERE order_id = \$1 ORDER BY id/.test(q)) {
      return { rows: state.orderItems.filter((i) => i.order_id === values[0]).map((i) => ({ ...i })) };
    }
    throw new Error('Unexpected fixture SQL: ' + q);
  }

  const pool = {
    query: async (sql, values = []) => handle(sql, values),
    connect: async () => ({
      query: async (sql, values = []) => {
        const q = sql.replace(/\s+/g, ' ').trim();
        if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(q)) return { rows: [] };
        return handle(sql, values);
      },
      release() {},
    }),
  };
  return { state, pool };
}

async function makeApp(fixture) {
  const app = express();
  app.use(express.json({ limit: '256kb' }));
  registerAgentOrders(app, fixture.pool);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

function body(overrides = {}) {
  return {
    contact_name: '陳大文', contact_phone: '91234567', contact_address: '香港中環 1 號',
    payment_method_code: 'fps', items: [{ product_id: 7, quantity: 2 }], ...overrides,
  };
}

test('無憑證回 401', async (t) => {
  const fixture = createFixture();
  const local = await makeApp(fixture); t.after(local.close);
  const res = await fetch(`${local.url}/api/agent/orders`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body()) });
  assert.equal(res.status, 401);
  assert.equal((await res.json()).code, 'AGENT_AUTH_REQUIRED');
});

test('缺 scope 回 403', async (t) => {
  const fixture = createFixture();
  fixture.state.credential.scopes = ['orders:read'];
  const local = await makeApp(fixture); t.after(local.close);
  const res = await fetch(`${local.url}/api/agent/orders`, {
    method: 'POST',
    headers: { authorization: `Bearer ${credential.secret}`, 'content-type': 'application/json', 'idempotency-key': 'key-0001-abcd' },
    body: JSON.stringify(body()),
  });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).code, 'SCOPE_REQUIRED');
});

test('缺 Idempotency-Key 回 400', async (t) => {
  const fixture = createFixture();
  const local = await makeApp(fixture); t.after(local.close);
  const res = await fetch(`${local.url}/api/agent/orders`, {
    method: 'POST',
    headers: { authorization: `Bearer ${credential.secret}`, 'content-type': 'application/json' },
    body: JSON.stringify(body()),
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, 'IDEMPOTENCY_KEY_REQUIRED');
});

test('成功建單：金額用 DB 價、掛帳戶、寫 item/history/outbox', async (t) => {
  const fixture = createFixture();
  const local = await makeApp(fixture); t.after(local.close);
  const res = await fetch(`${local.url}/api/agent/orders`, {
    method: 'POST',
    headers: { authorization: `Bearer ${credential.secret}`, 'content-type': 'application/json', 'idempotency-key': 'key-0002-abcd' },
    body: JSON.stringify(body({ customer_email: 'buyer@example.com' })),
  });
  assert.equal(res.status, 201, await res.clone().text());
  const out = await res.json();
  assert.equal(out.order_id, 101);
  assert.match(out.order_number, /^OHYA-\d{6}-000101$/);
  assert.equal(out.user_id, 45);
  assert.equal(out.total_amount, 200);
  const order = fixture.state.orders[0];
  assert.equal(order.subtotal_amount, 200);
  assert.equal(order.total_amount, 200);
  assert.equal(fixture.state.orderItems[0].unit_price, 100);
  assert.equal(fixture.state.orderItems[0].subtotal, 200);
  assert.equal(fixture.state.orderItems[0].product_name, '原本名稱');
  assert.equal(fixture.state.history[0].to_status, 'pending');
  assert.equal(fixture.state.history[0].note, `agent_credential:${credentialId}`);
  assert.ok(fixture.state.outbox.some((m) => m.to_address === 'buyer@example.com'));
  assert.equal(fixture.state.idempotency.length, 1);
});

test('冇 email 就做 guest 單', async (t) => {
  const fixture = createFixture();
  const local = await makeApp(fixture); t.after(local.close);
  const res = await fetch(`${local.url}/api/agent/orders`, {
    method: 'POST',
    headers: { authorization: `Bearer ${credential.secret}`, 'content-type': 'application/json', 'idempotency-key': 'key-0003-abcd' },
    body: JSON.stringify(body()),
  });
  assert.equal(res.status, 201);
  const out = await res.json();
  assert.equal(out.user_id, null);
  assert.equal(fixture.state.orders[0].user_id, null);
});

test('email 對唔到帳戶亦做 guest 單', async (t) => {
  const fixture = createFixture();
  const local = await makeApp(fixture); t.after(local.close);
  const res = await fetch(`${local.url}/api/agent/orders`, {
    method: 'POST',
    headers: { authorization: `Bearer ${credential.secret}`, 'content-type': 'application/json', 'idempotency-key': 'key-0004-abcd' },
    body: JSON.stringify(body({ customer_email: 'nobody@example.com' })),
  });
  assert.equal(res.status, 201);
  assert.equal((await res.json()).user_id, null);
});

test('商品唔上架回 422 PRODUCT_UNAVAILABLE', async (t) => {
  const fixture = createFixture();
  const local = await makeApp(fixture); t.after(local.close);
  const res = await fetch(`${local.url}/api/agent/orders`, {
    method: 'POST',
    headers: { authorization: `Bearer ${credential.secret}`, 'content-type': 'application/json', 'idempotency-key': 'key-0005-abcd' },
    body: JSON.stringify(body({ items: [{ product_id: 8, quantity: 1 }] })),
  });
  assert.equal(res.status, 422);
  const out = await res.json();
  assert.equal(out.code, 'PRODUCT_UNAVAILABLE');
  assert.deepEqual(out.fields, [8]);
  assert.equal(fixture.state.orders.length, 0);
});

test('相同 Idempotency-Key 重播回原結果、唔重複建單', async (t) => {
  const fixture = createFixture();
  const local = await makeApp(fixture); t.after(local.close);
  const headers = { authorization: `Bearer ${credential.secret}`, 'content-type': 'application/json', 'idempotency-key': 'key-0006-abcd' };
  const first = await fetch(`${local.url}/api/agent/orders`, { method: 'POST', headers, body: JSON.stringify(body()) });
  assert.equal(first.status, 201);
  const firstBody = await first.json();
  const replay = await fetch(`${local.url}/api/agent/orders`, { method: 'POST', headers, body: JSON.stringify(body()) });
  assert.equal(replay.status, 201);
  assert.equal(replay.headers.get('idempotent-replay'), 'true');
  assert.deepEqual(await replay.json(), firstBody);
  assert.equal(fixture.state.orders.length, 1);
});

test('同 Key 但 body 唔同回 409', async (t) => {
  const fixture = createFixture();
  const local = await makeApp(fixture); t.after(local.close);
  const headers = { authorization: `Bearer ${credential.secret}`, 'content-type': 'application/json', 'idempotency-key': 'key-0007-abcd' };
  await fetch(`${local.url}/api/agent/orders`, { method: 'POST', headers, body: JSON.stringify(body()) });
  const conflict = await fetch(`${local.url}/api/agent/orders`, { method: 'POST', headers, body: JSON.stringify(body({ contact_name: '另一個人' })) });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, 'IDEMPOTENCY_CONFLICT');
});

async function createOne(local, key = 'key-get-0001') {
  const res = await fetch(`${local.url}/api/agent/orders`, {
    method: 'POST',
    headers: { authorization: `Bearer ${credential.secret}`, 'content-type': 'application/json', 'idempotency-key': key },
    body: JSON.stringify(body({ customer_email: 'buyer@example.com' })),
  });
  return res.json();
}

test('GET 單張訂單回 order + items', async (t) => {
  const fixture = createFixture();
  const local = await makeApp(fixture); t.after(local.close);
  const created = await createOne(local);
  const res = await fetch(`${local.url}/api/agent/orders/${created.order_id}`, { headers: { authorization: `Bearer ${credential.secret}` } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  const out = await res.json();
  assert.equal(out.order.order_number, created.order_number);
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0].unit_price, 100);
});

test('GET 查唔到回 404', async (t) => {
  const fixture = createFixture();
  const local = await makeApp(fixture); t.after(local.close);
  const res = await fetch(`${local.url}/api/agent/orders/999`, { headers: { authorization: `Bearer ${credential.secret}` } });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).code, 'ORDER_NOT_FOUND');
});

test('GET 用 order_number 反查', async (t) => {
  const fixture = createFixture();
  const local = await makeApp(fixture); t.after(local.close);
  const created = await createOne(local, 'key-get-0002');
  const res = await fetch(`${local.url}/api/agent/orders?order_number=${encodeURIComponent(created.order_number)}`, { headers: { authorization: `Bearer ${credential.secret}` } });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).order.id, created.order_id);
});

test('GET order_number 格式錯回 422', async (t) => {
  const fixture = createFixture();
  const local = await makeApp(fixture); t.after(local.close);
  const res = await fetch(`${local.url}/api/agent/orders?order_number=ABC`, { headers: { authorization: `Bearer ${credential.secret}` } });
  assert.equal(res.status, 422);
  assert.equal((await res.json()).code, 'INVALID_ORDER_NUMBER');
});

test('GET 缺 scope 回 403', async (t) => {
  const fixture = createFixture();
  fixture.state.credential.scopes = ['orders:write'];
  const local = await makeApp(fixture); t.after(local.close);
  const res = await fetch(`${local.url}/api/agent/orders/101`, { headers: { authorization: `Bearer ${credential.secret}` } });
  assert.equal(res.status, 403);
});

test('取消未出貨訂單成功', async (t) => {
  const fixture = createFixture();
  const local = await makeApp(fixture); t.after(local.close);
  const created = await createOne(local, 'key-cancel-01');
  const res = await fetch(`${local.url}/api/agent/orders/${created.order_id}/cancel`, {
    method: 'POST',
    headers: { authorization: `Bearer ${credential.secret}`, 'idempotency-key': 'key-cancel-02' },
  });
  assert.equal(res.status, 200, await res.clone().text());
  const out = await res.json();
  assert.equal(out.success, true);
  assert.equal(out.status, 'cancelled');
  assert.equal(fixture.state.orders[0].status, 'cancelled');
});

test('取消已出貨訂單回 422', async (t) => {
  const fixture = createFixture();
  const local = await makeApp(fixture); t.after(local.close);
  const created = await createOne(local, 'key-cancel-03');
  // 用 'shipping'：orderStateMachine.fromLegacyRow 會映射成已出貨（'shipped' 唔會被識別）。
  fixture.state.orders[0].status = 'shipping';
  const res = await fetch(`${local.url}/api/agent/orders/${created.order_id}/cancel`, {
    method: 'POST',
    headers: { authorization: `Bearer ${credential.secret}`, 'idempotency-key': 'key-cancel-04' },
  });
  assert.equal(res.status, 422);
  assert.equal((await res.json()).code, 'INVALID_ORDER_TRANSITION');
});

test('取消唔存在訂單回 404', async (t) => {
  const fixture = createFixture();
  const local = await makeApp(fixture); t.after(local.close);
  const res = await fetch(`${local.url}/api/agent/orders/999/cancel`, {
    method: 'POST',
    headers: { authorization: `Bearer ${credential.secret}`, 'idempotency-key': 'key-cancel-05' },
  });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).code, 'ORDER_NOT_FOUND');
});

test('取消缺 Idempotency-Key 回 400', async (t) => {
  const fixture = createFixture();
  const local = await makeApp(fixture); t.after(local.close);
  const created = await createOne(local, 'key-cancel-06');
  const res = await fetch(`${local.url}/api/agent/orders/${created.order_id}/cancel`, {
    method: 'POST',
    headers: { authorization: `Bearer ${credential.secret}` },
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, 'IDEMPOTENCY_KEY_REQUIRED');
});
