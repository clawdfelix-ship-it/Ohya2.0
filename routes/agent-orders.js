'use strict';

/**
 * Agent 訂單 API
 * ============================================================
 * 用途：畀自動化 agent（OHYA）代客建立／查詢／取消訂單。
 *
 *   POST /api/agent/orders                    建立訂單   scope: orders:write
 *   GET  /api/agent/orders/:id                查詢訂單   scope: orders:read
 *   GET  /api/agent/orders?order_number=...  查詢訂單   scope: orders:read
 *   POST /api/agent/orders/:id/cancel         取消訂單   scope: orders:write
 *
 * 設計重點：
 *   - 金額一律由伺服器按現價計（products.price），request 唔准傳價
 *   - 冪等：寫請求一定要 Idempotency-Key，同 key + 同 body → 回放原結果
 *   - 寫入限流：每憑證每分鐘 30 次（agentWriteLimiter）
 *   - 負毛利防護：唔會主動建立賣蝕嘅單（可由 options.allowNegativeMargin 放寬）
 */

const { createAgentCredentialAuth } = require('../lib/agentCredentials');
const { agentWriteLimiter } = require('../utils/security/rateLimiters');
const {
  validateIdempotencyKey, requestDigest, AgentValidationError,
} = require('../lib/agentProductValidation');
const {
  validateCreateOrder, parseOrderId, parseOrderNumber,
} = require('../lib/agentOrderValidation');
const { createOrderService } = require('../utils/orderService');

function errorResponse(res, error) {
  if (error instanceof AgentValidationError) {
    const body = { error: error.message, code: error.code };
    for (const key of ['scope', 'fields']) if (error[key]) body[key] = error[key];
    return res.status(error.status).json(body);
  }
  const code = error && error.code;
  if (code === 'ORDER_NOT_FOUND') return res.status(404).json({ error: 'Order not found', code });
  if (code === 'INVALID_ORDER_TRANSITION') {
    return res.status(422).json({ error: error.message || 'Order cannot be cancelled in its current state', code });
  }
  if (code === 'PRODUCT_UNAVAILABLE') {
    return res.status(422).json({ error: error.message || 'Some products are unavailable', code, fields: error.fields || [] });
  }
  console.error('Agent order operation failed:', code || 'unknown', error && error.message);
  return res.status(500).json({ error: 'Agent order operation failed', code: 'AGENT_OPERATION_FAILED' });
}

function orderNumberFor(orderId, date) {
  const now = date || new Date();
  const ym = String(now.getFullYear()).slice(2)
    + String(now.getMonth() + 1).padStart(2, '0')
    + String(now.getDate()).padStart(2, '0');
  return `OHYA-${ym}-${String(orderId).padStart(6, '0')}`;
}

module.exports = function registerAgentOrders(app, pool, options = {}) {
  const requireScope = createAgentCredentialAuth({ pool });
  const writeGuard = agentWriteLimiter();
  const allowNegativeMargin = options.allowNegativeMargin === true;

  // ---- 建立訂單 ----
  app.post('/api/agent/orders', requireScope('orders:write'), writeGuard, async (req, res) => {
    try {
      const payload = validateCreateOrder(req.body);
      // 指定單價只限受信任白名單憑證（can_override_price）
      if (payload.unit_prices && !req.agentCredential.canOverridePrice) {
        throw new AgentValidationError(403, 'PRICE_OVERRIDE_FORBIDDEN',
          'This credential is not allowed to specify unit prices');
      }
      const key = validateIdempotencyKey(req.get('idempotency-key'));
      const hash = requestDigest(payload);
      const outcome = await createOrder(pool, {
        credential: req.agentCredential, payload, key, hash, allowNegativeMargin,
      });
      if (outcome.replay) res.setHeader('Idempotent-Replay', 'true');
      return res.status(outcome.status).json(outcome.body);
    } catch (error) { return errorResponse(res, error); }
  });

  // ---- 查詢訂單 ----
  app.get('/api/agent/orders', requireScope('orders:read'), async (req, res) => {
    try {
      const orderNumber = req.query.order_number !== undefined
        ? parseOrderNumber(req.query.order_number)
        : null;
      if (!orderNumber && req.query.id !== undefined) {
        const id = parseOrderId(req.query.id);
        const result = await loadOrder(pool, id);
        if (!result) return res.status(404).json({ error: 'Order not found', code: 'ORDER_NOT_FOUND' });
        res.setHeader('Cache-Control', 'private, no-store');
        return res.json(result);
      }
      if (!orderNumber) {
        throw new AgentValidationError(422, 'INVALID_ORDER_NUMBER', 'order_number or id is required', { fields: ['order_number'] });
      }
      const result = await loadOrderByNumber(pool, orderNumber);
      if (!result) return res.status(404).json({ error: 'Order not found', code: 'ORDER_NOT_FOUND' });
      res.setHeader('Cache-Control', 'private, no-store');
      return res.json(result);
    } catch (error) { return errorResponse(res, error); }
  });

  app.get('/api/agent/orders/:id', requireScope('orders:read'), async (req, res) => {
    try {
      const id = parseOrderId(req.params.id);
      const result = await loadOrder(pool, id);
      if (!result) return res.status(404).json({ error: 'Order not found', code: 'ORDER_NOT_FOUND' });
      res.setHeader('Cache-Control', 'private, no-store');
      return res.json(result);
    } catch (error) { return errorResponse(res, error); }
  });

  // ---- 取消訂單 ----
  app.post('/api/agent/orders/:id/cancel', requireScope('orders:write'), writeGuard, async (req, res) => {
    try {
      const id = parseOrderId(req.params.id);
      const key = validateIdempotencyKey(req.get('idempotency-key'));
      const hash = requestDigest({ orderId: id, action: 'cancel' });
      const outcome = await cancelOrder(pool, {
        credential: req.agentCredential, id, key, hash,
      });
      if (outcome.replay) res.setHeader('Idempotent-Replay', 'true');
      return res.status(outcome.status).json(outcome.body);
    } catch (error) { return errorResponse(res, error); }
  });
};

// ---------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------

/**
 * 決定某個 product 實際採用嘅單價：
 *   - 憑證有 can_override_price 權限 + request 有 unit_prices → 用客戶報價
 *   - 否則 → 一律用系統現價 products.price
 */
function priceFor(payload, productId, productRow) {
  const override = payload && payload.unit_prices ? payload.unit_prices[String(productId)] : undefined;
  if (override !== undefined && override !== null) {
    return Number(override);
  }
  return Number(productRow.price);
}

async function loadOrder(db, id) {
  const order = await db.query(
    `SELECT * FROM orders WHERE id = $1`, [id]
  );
  if (!order.rows.length) return null;
  const items = await db.query(
    `SELECT oi.*, p.name, p.slug
       FROM order_items oi
       LEFT JOIN products p ON p.id = oi.product_id
      WHERE oi.order_id = $1
      ORDER BY oi.id`, [id]
  );
  return { order: order.rows[0], items: items.rows };
}

async function loadOrderByNumber(db, orderNumber) {
  const order = await db.query(
    `SELECT * FROM orders WHERE order_number = $1`, [orderNumber]
  );
  if (!order.rows.length) return null;
  return loadOrder(db, order.rows[0].id);
}

async function findReplay(db, { credential, key, hash }) {
  const result = await db.query(
    `SELECT request_hash, response_status, response_body
       FROM agent_audit_idempotency
      WHERE credential_id = $1 AND idempotency_key = $2`,
    [credential.id, key]
  );
  const row = result.rows[0];
  if (!row) return null;
  if (row.request_hash !== hash) {
    return {
      status: 409,
      body: {
        error: 'Idempotency-Key was already used for a different request',
        code: 'IDEMPOTENCY_CONFLICT',
      },
    };
  }
  return { status: row.response_status, body: row.response_body, replay: true };
}

async function saveReplay(db, { credential, key, hash, status, body }) {
  await db.query(
    `INSERT INTO agent_audit_idempotency
       (credential_id, idempotency_key, request_hash, response_status, response_body)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (credential_id, idempotency_key) DO NOTHING`,
    [credential.id, key, hash, status, JSON.stringify(body)]
  );
}

async function createOrder(pool, input) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const replay = await findReplay(client, input);
    if (replay) { await client.query('COMMIT'); return replay; }

    const { payload } = input;
    const ids = payload.items.map(item => item.product_id);

    // 讀商品 + 鎖行：售價以 DB 為準，除非憑證有 can_override_price 權限
    const products = await client.query(
      `SELECT id, name, price, status, cost_price
         FROM products
        WHERE id = ANY($1::int[])
        ORDER BY id`,
      [ids]
    );
    const byId = new Map(products.rows.map(p => [Number(p.id), p]));

    const missing = ids.filter(id => !byId.get(id));
    const unavailable = ids.filter(id => {
      const p = byId.get(id);
      return p && p.status !== 'active';
    });
    if (missing.length || unavailable.length) {
      const fields = [...missing, ...unavailable].map(String);
      const err = new Error('One or more products are unavailable');
      err.code = 'PRODUCT_UNAVAILABLE';
      err.fields = fields;
      throw err;
    }

    // 負毛利防護：唔會主動建立賣蝕嘅單（cost 有值先檢查）
    if (!input.allowNegativeMargin) {
      const negative = [];
      for (const item of payload.items) {
        const p = byId.get(item.product_id);
        const price = priceFor(payload, item.product_id, p);
        const cost = Number(p.cost_price);
        if (Number.isFinite(cost) && cost > 0 && Number.isFinite(price) && price < cost) {
          negative.push({ product_id: item.product_id, name: p.name, price, cost });
        }
      }
      if (negative.length) {
        const err = new Error('One or more products would be sold below cost');
        err.code = 'NEGATIVE_MARGIN';
        err.fields = negative.map(n => String(n.product_id));
        err.negative = negative;
        throw err;
      }
    }

    // 小計（產品小計 = 現價 × 數量；運費到付所以 shipping_fee = 0）
    let subtotal = 0;
    for (const item of payload.items) {
      subtotal += priceFor(payload, item.product_id, byId.get(item.product_id)) * item.quantity;
    }
    const subtotalMoney = Number(subtotal.toFixed(2));
    const totalMoney = subtotalMoney;

    // guest / 已知客戶
    let userId = null;
    if (payload.customer_email) {
      const user = await client.query(
        `SELECT id FROM users WHERE lower(email) = lower($1) LIMIT 1`,
        [payload.customer_email]
      );
      if (user.rows.length) userId = user.rows[0].id;
    }

    const orderResult = await client.query(
      `INSERT INTO orders
         (user_id, contact_name, contact_phone, contact_email, contact_address, note,
          subtotal_amount, shipping_fee, discount_amount, coupon_discount, is_cod, total_amount,
          payment_method_code, payment_status, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,0,0,0,true,$8,$9,'pending','pending')
       RETURNING id`,
      [userId, payload.contact_name, payload.contact_phone, payload.customer_email || null,
       payload.contact_address, payload.note || null, subtotalMoney, totalMoney,
       payload.payment_method_code]
    );
    const orderId = orderResult.rows[0].id;
    const orderNumber = orderNumberFor(orderId);
    await client.query('UPDATE orders SET order_number = $1 WHERE id = $2', [orderNumber, orderId]);

    for (const item of payload.items) {
      const price = priceFor(payload, item.product_id, byId.get(item.product_id));
      await client.query(
        `INSERT INTO order_items (order_id, product_id, quantity, unit_price, subtotal)
         VALUES ($1,$2,$3,$4,$5)`,
        [orderId, item.product_id, item.quantity, price, Number((price * item.quantity).toFixed(2))]
      );
    }

    const body = {
      order_id: orderId,
      order_number: orderNumber,
      user_id: userId,
      total_amount: totalMoney,
      status: 'pending',
    };

    await saveReplay(client, { ...input, status: 201, body });
    await client.query('COMMIT');
    return { status: 201, body };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function cancelOrder(pool, input) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const replay = await findReplay(client, input);
    if (replay) { await client.query('COMMIT'); return replay; }

    const orderService = createOrderService(client);
    const snapshot = await client.query(
      `SELECT id, status, payment_status FROM orders WHERE id = $1 FOR UPDATE`,
      [input.id]
    );
    if (!snapshot.rows.length) {
      const err = new Error('Order not found');
      err.code = 'ORDER_NOT_FOUND';
      throw err;
    }

    await orderService.cancelOrder(input.id, {
      note: 'Cancelled via agent API',
      processedBy: null,
    });

    const body = { success: true, order_id: Number(input.id), status: 'cancelled' };
    await saveReplay(client, { ...input, status: 200, body });
    await client.query('COMMIT');
    return { status: 200, body };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports.errorResponse = errorResponse;
