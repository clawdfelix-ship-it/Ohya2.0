/**
 * paymeService.js — PayMe 付款請求同訂單之間嘅 DB 黏合層
 *
 * 職責：
 *   1. 為一張訂單建立／重新建立 PayMe 付款請求，並將結果寫返 orders
 *   2. 由 paymentRequestId 反查訂單
 *   3. webhook / 對賬確認付款後，標記訂單已付款（走 orderService 狀態機 + 寫流水）
 */
'use strict';

const paymeClient = require('./paymeClient');
const { createOrderService } = require('./orderService');

/** 對外網址（PayMe 需要 call 得返嚟嘅 notificationUri / callback）。 */
function getBaseUrl() {
  const raw = process.env.APP_BASE_URL
    || process.env.PUBLIC_BASE_URL
    || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '');
  return String(raw || '').trim().replace(/\/+$/, '');
}

/**
 * 建立（或重新建立）PayMe 付款請求，寫返 orders.payme_* 欄位。
 * @param {import('pg').Pool} pool
 * @param {object} order  需含 id / order_number / total_amount
 * @param {object} [opts] { baseUrl }
 * @returns {Promise<object>} PayMe 回應（含 paymentRequestId / webLink / appLink）
 */
async function createOrRefreshPaymentRequest(pool, order, opts = {}) {
  const base = String(opts.baseUrl || getBaseUrl()).replace(/\/+$/, '');
  if (!base) throw new Error('未設定 APP_BASE_URL，PayMe 需要一個公開網址收 webhook');

  const items = (await pool.query(
    'SELECT product_name, quantity, unit_price FROM order_items WHERE order_id=$1 ORDER BY id',
    [order.id]
  )).rows;

  const shoppingCart = items.map((it) => ({
    quantity: Number(it.quantity),
    price: Number(it.unit_price),
    name: String(it.product_name || '商品').slice(0, 100),
    currencyCode: 'HKD',
  }));

  const orderNumber = order.order_number || String(order.id);
  const merchantData = {
    orderId: orderNumber,
    orderDescription: `OHYA 訂單 ${orderNumber}`.slice(0, 100),
    additionalData: `order_id=${order.id}`,
  };
  if (shoppingCart.length) merchantData.shoppingCart = shoppingCart;

  const result = await paymeClient.createPaymentRequest({
    totalAmount: Number(order.total_amount),
    currencyCode: 'HKD',
    notificationUri: `${base}/webhooks/payme`,
    appSuccessCallback: `${base}/order/${order.id}?payme=success`,
    appFailCallback: `${base}/order/${order.id}?payme=fail`,
    merchantData,
  });

  const prId = result && (result.paymentRequestId || result.payment_request_id);
  const duration = result && Number(result.effectiveDuration);
  const expiresAt = Number.isFinite(duration) && duration > 0
    ? new Date(Date.now() + duration * 1000)
    : null;

  await pool.query(
    `UPDATE orders
        SET payme_payment_request_id=$1, payme_web_link=$2, payme_app_link=$3,
            payme_request_expires_at=$4, updated_at=NOW()
      WHERE id=$5`,
    [prId || null, result.webLink || null, result.appLink || null, expiresAt, order.id]
  );

  return Object.assign({}, result, { paymentRequestId: prId });
}

async function findOrderByPaymentRequestId(pool, paymentRequestId) {
  if (!paymentRequestId) return null;
  const r = await pool.query(
    'SELECT * FROM orders WHERE payme_payment_request_id=$1 ORDER BY id DESC LIMIT 1',
    [paymentRequestId]
  );
  return r.rows[0] || null;
}

/**
 * 標記訂單已付款（冪等）：狀態機轉 paid + 寫 payment_transactions。
 * @returns {Promise<{applied:boolean, alreadyPaid?:boolean, status?:string}>}
 */
async function applyPaid(pool, orderId, { transactionId, amount, raw, note } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const lockedR = await client.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
    const order = lockedR.rows[0];
    if (!order) {
      await client.query('ROLLBACK');
      return { applied: false, notFound: true };
    }
    if (order.payment_status === 'paid') {
      await client.query('COMMIT');
      return { applied: false, alreadyPaid: true, status: order.status };
    }

    const svc = createOrderService(client);
    const derived = await svc.transitionPayment(orderId, 'paid', {
      note: note || 'PayMe 付款成功',
    });
    await client.query(
      'UPDATE orders SET paid_at=COALESCE(paid_at,NOW()), payment_transaction_id=COALESCE($2, payment_transaction_id), updated_at=NOW() WHERE id=$1',
      [orderId, transactionId || null]
    );
    await client.query(`
      INSERT INTO payment_transactions
        (order_id, payment_method_code, transaction_id, amount, status, gateway_raw_response, created_at, updated_at)
      VALUES ($1, 'payme', $2, $3, 'success', $4, NOW(), NOW())
      ON CONFLICT (payment_method_code, transaction_id)
      DO UPDATE SET
        order_id = EXCLUDED.order_id,
        amount = EXCLUDED.amount,
        status = 'success',
        gateway_raw_response = EXCLUDED.gateway_raw_response,
        updated_at = NOW()
    `, [
      orderId,
      transactionId || order.payme_payment_request_id || String(orderId),
      amount != null ? amount : order.total_amount,
      raw ? JSON.stringify(raw) : null,
    ]);
    await client.query('COMMIT');
    return { applied: true, status: derived };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  getBaseUrl,
  createOrRefreshPaymentRequest,
  findOrderByPaymentRequestId,
  applyPaid,
};
