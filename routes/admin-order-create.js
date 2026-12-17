/**
 * admin-order-create.js — 後台「新增訂單」（人手入單）
 *
 * 功能：
 *   GET  /api/admin/order-edit/search-members?q=  搜尋會員（客戶資料自動填入）
 *   POST /api/admin/orders                        建立訂單
 *
 * 規則：
 *   - 單一 transaction 建立 orders + order_items，完成後重算金額
 *   - 單價由後台自訂（冇下限）；product_name 一律取自 DB，唔信 client
 *   - 唔扣庫存、唔發 email（避免同前台結帳流程混淆）
 *   - 寫 order_edit_logs（action='create_order'）
 *   - 權限沿用 orders:write / orders:read
 */
const { createOrderService } = require('../utils/orderService');

const MAX_ITEMS = 200;
const MAX_MONEY = 99999999.99;

const round2 = (n) => Math.round(Number(n) * 100) / 100;

/** 表單校驗（純函數，方便測試）。非法會 throw { code:'BAD_REQUEST', message }。 */
function validateManualOrder(body) {
  const b = body || {};
  const fail = (message) => {
    const e = new Error(message);
    e.code = 'BAD_REQUEST';
    throw e;
  };

  const contactName = String(b.contact_name || '').trim();
  const contactPhone = String(b.contact_phone || '').trim();
  const contactAddress = String(b.contact_address || '').trim();
  const contactEmail = String(b.contact_email || '').trim();
  const paymentCode = String(b.payment_method_code || '').trim();
  const rawItems = Array.isArray(b.items) ? b.items : [];

  if (!contactName) fail('請填收貨人姓名');
  if (!contactPhone) fail('請填聯絡電話');
  if (!contactAddress) fail('請填收貨地址');
  if (!paymentCode) fail('請揀付款方式');
  if (!rawItems.length) fail('請最少加一項商品');
  if (rawItems.length > MAX_ITEMS) fail(`最多 ${MAX_ITEMS} 項商品`);

  const shippingFee = round2(b.shipping_fee || 0);
  const discountAmount = round2(b.discount_amount || 0);
  if (!Number.isFinite(shippingFee) || shippingFee < 0) fail('運費唔正確');
  if (!Number.isFinite(discountAmount) || discountAmount < 0) fail('折扣唔正確');

  const items = rawItems.map((it) => {
    const productId = parseInt(it && it.product_id, 10);
    const skuId = it && it.sku_id ? parseInt(it.sku_id, 10) : null;
    const quantity = Number(it && it.quantity);
    const unitPrice = round2(it && it.unit_price);

    if (!Number.isInteger(productId)) fail('商品唔正確');
    if (!Number.isInteger(quantity) || quantity < 1) fail('數量要係正整數');
    if (!Number.isFinite(unitPrice) || unitPrice < 0) fail('單價唔正確');
    if (unitPrice > MAX_MONEY) fail('單價超出上限');

    return { productId, skuId, quantity, unitPrice };
  });

  return {
    contactName,
    contactPhone,
    contactEmail: contactEmail || null,
    contactAddress,
    district: b.district ? String(b.district).trim() : null,
    note: b.note ? String(b.note).trim() : null,
    pickupPointId: b.pickup_point_id ? parseInt(b.pickup_point_id, 10) : null,
    paymentCode,
    markPaid: b.payment_status === 'paid',
    shippingFee,
    discountAmount,
    items,
  };
}

/** 由訂單項目加總商品小計。 */
function sumSubtotal(items) {
  return round2(items.reduce((sum, it) => sum + round2(it.unitPrice * it.quantity), 0));
}

module.exports = function registerAdminOrderCreate(app, pool) {
  const { requirePermission } = require('./middleware/auth');

  /* ----------------------------------------------------------------------
     搜尋會員（客戶資料自動填入用）
     ?q=關鍵字（名/email/電話）
  ---------------------------------------------------------------------- */
  app.get(
    '/api/admin/order-edit/search-members',
    requirePermission('orders:read'),
    async (req, res) => {
      try {
        const q = String(req.query.q || '').trim();
        if (q.length < 2) return res.json({ members: [] });
        const like = '%' + q + '%';

        const r = await pool.query(
          `SELECT u.id, u.username, u.email, u.phone, u.first_name, u.last_name,
                  a.name AS addr_name, a.address_line1 AS addr_line1, a.district AS addr_district
             FROM users u
             LEFT JOIN user_addresses a
               ON a.user_id = u.id
              AND a.id = (SELECT id FROM user_addresses
                           WHERE user_id = u.id
                           ORDER BY is_default DESC, id ASC LIMIT 1)
            WHERE u.email ILIKE $1 OR u.phone ILIKE $1 OR u.username ILIKE $1
               OR u.first_name ILIKE $1 OR u.last_name ILIKE $1
            ORDER BY u.id DESC
            LIMIT 10`,
          [like]
        );

        const members = r.rows.map((m) => ({
          id: m.id,
          name: [m.last_name, m.first_name].filter(Boolean).join('') || m.addr_name || m.username,
          email: m.email || '',
          phone: m.phone || '',
          address: m.addr_line1 || '',
          district: m.addr_district || '',
        }));
        res.json({ members });
      } catch (err) {
        console.error(err);
        res.status(500).json({ error: '搜尋會員失敗' });
      }
    }
  );

  /* ----------------------------------------------------------------------
     建立訂單
     body: { contact_*, district, note, pickup_point_id, payment_method_code,
             payment_status, shipping_fee, discount_amount,
             items: [{ product_id, sku_id, quantity, unit_price }] }
  ---------------------------------------------------------------------- */
  app.post('/api/admin/orders', requirePermission('orders:write'), async (req, res) => {
    let input;
    try {
      input = validateManualOrder(req.body);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // 付款方式一定要存在（payment_method_code 係 NOT NULL）
      const pm = await client.query('SELECT code FROM payment_methods WHERE code=$1', [input.paymentCode]);
      if (!pm.rows.length) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: '付款方式唔存在' });
      }

      // 商品一律以 DB 為準（名同存在性）
      const productIds = [...new Set(input.items.map((it) => it.productId))];
      const pr = await client.query('SELECT id, name FROM products WHERE id = ANY($1)', [productIds]);
      const productById = new Map(pr.rows.map((p) => [Number(p.id), p]));
      for (const it of input.items) {
        if (!productById.has(it.productId)) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: `商品 #${it.productId} 唔存在` });
        }
      }

      // SKU 要對應得返商品
      const skuIds = [...new Set(input.items.filter((it) => it.skuId).map((it) => it.skuId))];
      const skuById = new Map();
      if (skuIds.length) {
        const sr = await client.query(
          'SELECT id, product_id, attributes FROM product_skus WHERE id = ANY($1)',
          [skuIds]
        );
        sr.rows.forEach((s) => skuById.set(Number(s.id), s));
      }
      for (const it of input.items) {
        if (it.skuId) {
          const s = skuById.get(it.skuId);
          if (!s || Number(s.product_id) !== it.productId) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'SKU 唔對應商品' });
          }
          it.skuAttributes = s.attributes;
        } else {
          it.skuAttributes = null;
        }
        it.productName = productById.get(it.productId).name;
        it.lineSubtotal = round2(it.unitPrice * it.quantity);
      }

      const subtotal = sumSubtotal(input.items);
      const total = Math.max(0, round2(subtotal - input.discountAmount + input.shippingFee));

      // 有 email 就嘗試連結現有會員（搵唔到 = guest 單）
      let userId = null;
      if (input.contactEmail) {
        const u = await client.query(
          'SELECT id FROM users WHERE lower(email) = lower($1) LIMIT 1',
          [input.contactEmail]
        );
        if (u.rows.length) userId = u.rows[0].id;
      }

      const or = await client.query(
        `INSERT INTO orders
           (user_id, contact_name, contact_phone, contact_email, contact_address,
            pickup_point_id, district, note,
            subtotal_amount, shipping_fee, discount_amount, coupon_discount, total_amount,
            payment_method_code, payment_status, status, is_cod)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,0,$12,$13,'pending','pending',false)
         RETURNING id`,
        [
          userId, input.contactName, input.contactPhone, input.contactEmail, input.contactAddress,
          input.pickupPointId, input.district, input.note,
          subtotal, input.shippingFee, input.discountAmount, total, input.paymentCode,
        ]
      );
      const orderId = or.rows[0].id;

      const now = new Date();
      const ym = String(now.getFullYear()).slice(2)
        + String(now.getMonth() + 1).padStart(2, '0')
        + String(now.getDate()).padStart(2, '0');
      const orderNumber = `OHYA-${ym}-${String(orderId).padStart(6, '0')}`;
      await client.query('UPDATE orders SET order_number=$1 WHERE id=$2', [orderNumber, orderId]);

      for (const it of input.items) {
        await client.query(
          `INSERT INTO order_items
             (order_id, product_id, sku_id, product_name, sku_attributes, quantity, unit_price, subtotal)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [orderId, it.productId, it.skuId, it.productName, it.skuAttributes,
           it.quantity, it.unitPrice, it.lineSubtotal]
        );
      }

      // 直接記為已付款：行狀態機（同一 transaction），保持 status/payment_status 一致
      if (input.markPaid) {
        const svc = createOrderService(client);
        await svc.transitionPayment(orderId, 'paid', {
          note: '後台新增訂單（已付款）',
          processedBy: req.session.userId,
        });
        await client.query('UPDATE orders SET paid_at=COALESCE(paid_at,NOW()) WHERE id=$1', [orderId]);
      }

      await client.query(
        `INSERT INTO order_edit_logs (order_id, action, detail, admin_id)
         VALUES ($1,'create_order',$2,$3)`,
        [
          orderId,
          JSON.stringify({
            source: 'admin_manual',
            items: input.items.map((it) => ({
              product_id: it.productId,
              sku_id: it.skuId,
              quantity: it.quantity,
              unit_price: it.unitPrice,
            })),
            shipping_fee: input.shippingFee,
            discount_amount: input.discountAmount,
            subtotal,
            total,
          }),
          req.session.userId || null,
        ]
      );

      await client.query('COMMIT');
      res.status(201).json({
        success: true,
        order_id: orderId,
        order_number: orderNumber,
        subtotal_amount: subtotal,
        total_amount: total,
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error(err);
      res.status(500).json({ error: '建立訂單失敗' });
    } finally {
      client.release();
    }
  });
};

module.exports.validateManualOrder = validateManualOrder;
module.exports.sumSubtotal = sumSubtotal;
