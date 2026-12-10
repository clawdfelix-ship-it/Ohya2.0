'use strict';

// Agent 訂單 API（Task 3 只做建立訂單端點 POST /api/agent/orders；
// 讀取／取消留待 Task 4/5）。認證沿用 agent 憑證 Bearer token 系統。
const { createAgentCredentialAuth } = require('../lib/agentCredentials');
const { agentWriteLimiter } = require('../utils/security/rateLimiters');
const {
  AgentValidationError, validateIdempotencyKey, requestDigest,
} = require('../lib/agentProductValidation');
const { validateOrderCreate } = require('../lib/agentOrderValidation');

const ORDER_COLUMNS = `id, order_number, user_id, contact_name, contact_phone, contact_email,
  contact_address, note, subtotal_amount, shipping_fee, discount_amount, coupon_discount,
  is_cod, total_amount, payment_method_code, payment_status, status, created_at, updated_at`;
const ORDER_ITEM_COLUMNS = `id, order_id, product_id, product_name, quantity, unit_price, subtotal`;

function positiveOrderId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new AgentValidationError(422, 'INVALID_ID', 'Order ID must be a positive integer');
  }
  return id;
}

function errorResponse(res, error) {
  if (error instanceof AgentValidationError) {
    const body = { error: error.message, code: error.code };
    for (const key of ['scope', 'fields']) if (error[key]) body[key] = error[key];
    return res.status(error.status).json(body);
  }
  console.error('Agent order operation failed:', error && error.code ? error.code : 'unknown');
  return res.status(500).json({ error: 'Agent order operation failed', code: 'AGENT_OPERATION_FAILED' });
}

async function findReplay(db, { credential, key, hash }) {
  const result = await db.query(
    `SELECT request_hash, response_status, response_body
       FROM agent_audit_idempotency WHERE credential_id = $1 AND idempotency_key = $2`,
    [credential.id, key]
  );
  const row = result.rows[0];
  if (!row) return null;
  if (row.request_hash !== hash) {
    return { status: 409, body: { error: 'Idempotency-Key was already used for a different request', code: 'IDEMPOTENCY_CONFLICT' } };
  }
  return { status: row.response_status, body: row.response_body, replay: true };
}

async function createOrder(pool, { credential, input, key, hash }) {
  const client = await pool.connect();
  let replayLookup = false;
  try {
    await client.query('BEGIN');
    const previous = await findReplay(client, { credential, key, hash });
    if (previous) { await client.query('COMMIT'); return previous; }

    const productIds = input.items.map((it) => it.product_id);
    const products = await client.query(
      `SELECT id, name, name_zh_hk, price, status FROM products
        WHERE id = ANY($1::int[]) AND deleted_at IS NULL FOR UPDATE`, [productIds]
    );
    const byId = new Map(products.rows.map((row) => [row.id, row]));
    const unavailable = productIds.filter((id) => {
      const row = byId.get(id);
      return !row || row.status !== 'active';
    });
    if (unavailable.length) {
      await client.query('ROLLBACK');
      return { status: 422, body: { error: 'One or more products are unavailable', code: 'PRODUCT_UNAVAILABLE', fields: unavailable } };
    }

    // 有提供 customer_email 就嘗試掛上對應帳戶；對唔到／冇提供就做 guest 單。
    let userId = null;
    if (input.customer_email) {
      const userRow = await client.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1', [input.customer_email]);
      userId = userRow.rows[0] ? userRow.rows[0].id : null;
    }

    // 金額一律以 DB 內嘅商品價計算，唔信 request 帶嘅任何價格。
    const lines = input.items.map((it) => {
      const product = byId.get(it.product_id);
      const unitPrice = Number(product.price);
      const subtotal = Number((unitPrice * it.quantity).toFixed(1));
      return {
        product_id: it.product_id,
        name: product.name_zh_hk || product.name || '',
        quantity: it.quantity,
        unit_price: unitPrice,
        subtotal,
      };
    });
    const subtotalMoney = Number(lines.reduce((sum, line) => sum + line.subtotal, 0).toFixed(1));
    const totalMoney = subtotalMoney;

    const orderResult = await client.query(`
      INSERT INTO orders
        (user_id, contact_name, contact_phone, contact_email, contact_address, note,
         subtotal_amount, shipping_fee, discount_amount, coupon_discount, is_cod, total_amount,
         payment_method_code, payment_status, status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,0,0,0,true,$8,$9,'pending','pending')
      RETURNING id
    `, [userId, input.contact_name, input.contact_phone, input.customer_email || null,
        input.contact_address, input.note || null, subtotalMoney, totalMoney, input.payment_method_code]);
    const orderId = orderResult.rows[0].id;

    const now = new Date();
    const ym = String(now.getFullYear()).slice(2)
      + String(now.getMonth() + 1).padStart(2, '0')
      + String(now.getDate()).padStart(2, '0');
    const orderNumber = `OHYA-${ym}-${String(orderId).padStart(6, '0')}`;
    await client.query('UPDATE orders SET order_number = $1 WHERE id = $2', [orderNumber, orderId]);

    for (const line of lines) {
      await client.query(
        `INSERT INTO order_items (order_id, product_id, quantity, product_name, unit_price, subtotal)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [orderId, line.product_id, line.quantity, line.name, line.unit_price, line.subtotal]
      );
    }

    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, note, processed_by, created_at)
       VALUES ($1, NULL, 'pending', $2, NULL, NOW())`,
      [orderId, `agent_credential:${credential.id}`]
    );

    // 確認信同管理員通知同訂單同一個 transaction 入 email_outbox，交由 worker 派送。
    const { buildOrderConfirmation, buildAdminNewOrder } = require('../utils/orderEmails');
    const emailOrder = {
      order_number: orderNumber,
      contact_name: input.contact_name,
      contact_phone: input.contact_phone,
      contact_address: input.contact_address,
      contact_email: input.customer_email || null,
      note: input.note || null,
      subtotal_amount: subtotalMoney,
      coupon_discount: 0,
      total_amount: totalMoney,
      payment_method_code: input.payment_method_code,
      email: null,
    };
    const emailItems = lines.map((line) => ({ name: line.name, quantity: line.quantity, unit_price: line.unit_price }));
    const messages = [
      buildOrderConfirmation(emailOrder, emailItems),
      buildAdminNewOrder(emailOrder, emailItems),
    ].filter(Boolean);
    for (const msg of messages) {
      await client.query(
        `INSERT INTO email_outbox (to_address, subject, html_body, text_body, related_type, related_id)
         VALUES ($1,$2,$3,$4,'order',$5)`,
        [msg.to, msg.subject, msg.html, msg.text, orderId]
      );
    }

    const body = { order_id: orderId, order_number: orderNumber, user_id: userId, total_amount: totalMoney, status: 'pending' };
    await client.query(
      `INSERT INTO agent_audit_idempotency (credential_id, idempotency_key, request_hash, response_status, response_body)
       VALUES ($1,$2,$3,201,$4::jsonb)`,
      [credential.id, key, hash, JSON.stringify(body)]
    );
    await client.query('COMMIT');
    return { status: 201, body };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    // 併發下另一請求搶先寫入 idempotency key，改為查返已存結果做 replay。
    if (error.code === '23505' && error.constraint === 'agent_audit_idempotency_pkey') replayLookup = true;
    if (replayLookup) return findReplay(pool, { credential, key, hash });
    throw error;
  } finally { client.release(); }
}

async function cancelOrder(pool, { credential, id, key }) {
  const client = await pool.connect();
  const hash = requestDigest({ action: 'cancel', orderId: id });
  let replayLookup = false;
  try {
    await client.query('BEGIN');
    const previous = await findReplay(client, { credential, key, hash });
    if (previous) { await client.query('COMMIT'); return previous; }

    const existing = await client.query('SELECT id FROM orders WHERE id = $1', [id]);
    if (!existing.rows[0]) {
      await client.query('COMMIT');
      return { status: 404, body: { error: 'Order not found', code: 'ORDER_NOT_FOUND' } };
    }

    const { createOrderService } = require('../utils/orderService');
    const service = createOrderService(client);
    let status;
    try {
      status = await service.cancelOrder(id, { processedBy: null, note: `agent_credential:${credential.id}` });
    } catch (error) {
      if (error.code === 'INVALID_ORDER_TRANSITION') {
        await client.query('ROLLBACK');
        return { status: 422, body: { error: 'Order cannot be cancelled', code: 'INVALID_ORDER_TRANSITION' } };
      }
      if (error.code === 'ORDER_NOT_FOUND') {
        await client.query('ROLLBACK');
        return { status: 404, body: { error: 'Order not found', code: 'ORDER_NOT_FOUND' } };
      }
      throw error;
    }

    const body = { success: true, order_id: id, status };
    await client.query(
      `INSERT INTO agent_audit_idempotency (credential_id, idempotency_key, request_hash, response_status, response_body)
       VALUES ($1,$2,$3,200,$4::jsonb)`,
      [credential.id, key, hash, JSON.stringify(body)]
    );
    await client.query('COMMIT');
    return { status: 200, body };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.code === '23505' && error.constraint === 'agent_audit_idempotency_pkey') replayLookup = true;
    if (replayLookup) return findReplay(pool, { credential, key, hash });
    throw error;
  } finally { client.release(); }
}

module.exports = function registerAgentOrders(app, pool) {
  const requireScope = createAgentCredentialAuth({ pool });
  const writeGuard = agentWriteLimiter();

  app.post('/api/agent/orders', requireScope('orders:write'), writeGuard, async (req, res) => {
    try {
      const input = validateOrderCreate(req.body || {});
      const key = validateIdempotencyKey(req.get('idempotency-key'));
      const hash = requestDigest(input);
      const outcome = await createOrder(pool, { credential: req.agentCredential, input, key, hash });
      if (outcome.replay) res.setHeader('Idempotent-Replay', 'true');
      return res.status(outcome.status).json(outcome.body);
    } catch (error) { return errorResponse(res, error); }
  });

  app.get('/api/agent/orders', requireScope('orders:read'), async (req, res) => {
    try {
      const orderNumber = typeof req.query.order_number === 'string' ? req.query.order_number.trim() : '';
      if (!/^OHYA-\d{6}-\d{6}$/.test(orderNumber)) {
        throw new AgentValidationError(422, 'INVALID_ORDER_NUMBER', 'order_number is required and must match OHYA-YYMMDD-000000');
      }
      const order = await pool.query(`SELECT ${ORDER_COLUMNS} FROM orders WHERE order_number = $1`, [orderNumber]);
      if (!order.rows[0]) return res.status(404).json({ error: 'Order not found', code: 'ORDER_NOT_FOUND' });
      const items = await pool.query(`SELECT ${ORDER_ITEM_COLUMNS} FROM order_items WHERE order_id = $1 ORDER BY id`, [order.rows[0].id]);
      res.setHeader('Cache-Control', 'private, no-store');
      return res.json({ order: order.rows[0], items: items.rows });
    } catch (error) { return errorResponse(res, error); }
  });

  app.get('/api/agent/orders/:id', requireScope('orders:read'), async (req, res) => {
    try {
      const id = positiveOrderId(req.params.id);
      const order = await pool.query(`SELECT ${ORDER_COLUMNS} FROM orders WHERE id = $1`, [id]);
      if (!order.rows[0]) return res.status(404).json({ error: 'Order not found', code: 'ORDER_NOT_FOUND' });
      const items = await pool.query(`SELECT ${ORDER_ITEM_COLUMNS} FROM order_items WHERE order_id = $1 ORDER BY id`, [id]);
      res.setHeader('Cache-Control', 'private, no-store');
      return res.json({ order: order.rows[0], items: items.rows });
    } catch (error) { return errorResponse(res, error); }
  });

  app.post('/api/agent/orders/:id/cancel', requireScope('orders:write'), writeGuard, async (req, res) => {
    try {
      const id = positiveOrderId(req.params.id);
      const key = validateIdempotencyKey(req.get('idempotency-key'));
      const outcome = await cancelOrder(pool, { credential: req.agentCredential, id, key });
      if (outcome.replay) res.setHeader('Idempotent-Replay', 'true');
      return res.status(outcome.status).json(outcome.body);
    } catch (error) { return errorResponse(res, error); }
  });
};

module.exports._private = { createOrder, cancelOrder, positiveOrderId };
