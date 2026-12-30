module.exports = function(app, pool, requireAuth, requireAdmin) {
  const path = require('path');
  const multer = require('multer');
  const { requirePermission } = require('./middleware/auth');
  const { createOrderService } = require('../utils/orderService');
  const { buildOrderWorkbook, safeOrderFilename } = require('../utils/orderExcelExport');
  const { buildOrderExportQuery } = require('../lib/orderExportQuery');
  const { buildOrderInvoicePdf, safeInvoiceFilename } = require('../utils/orderPdfInvoice');
  const { storeInfo } = require('../utils/storeInfo');

  // 入數證明：memory storage，只收圖片，上限 8MB
  const proofUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 8 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
      const ok = /^image\/(jpeg|png|gif|webp|heic|heif)$/.test(file.mimetype);
      cb(ok ? null : new Error('只接受圖片檔（JPG/PNG/GIF/WEBP）'), ok);
    },
  });

  // 只准本人操作自己張訂單
  async function loadOwnedOrder(userId, id) {
    const r = await pool.query('SELECT * FROM orders WHERE id=$1 AND user_id=$2', [id, userId]);
    return r.rows[0] || null;
  }

  // Get my orders (current user)
  app.get('/api/orders', requireAuth, async (req, res) => {
    try {
      const userId = req.session.userId;
      const page = parseInt(req.query.page) || 1;
      const perPage = parseInt(req.query.per_page) || 10;
      const offset = (page - 1) * perPage;

      const countResult = await pool.query('SELECT COUNT(*) as total FROM orders WHERE user_id = $1', [userId]);
      const total = parseInt(countResult.rows[0].total);

      const result = await pool.query(`
        SELECT o.*, COUNT(oi.id) as item_count
        FROM orders o
        LEFT JOIN order_items oi ON o.id = oi.order_id
        WHERE o.user_id = $1
        GROUP BY o.id
        ORDER BY o.created_at DESC
        LIMIT $2 OFFSET $3
      `, [userId, perPage, offset]);

      res.json({
        orders: result.rows,
        pagination: {
          page,
          perPage,
          total,
          totalPages: Math.ceil(total / perPage)
        }
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: '服務器錯誤' });
    }
  });

  // Get single order detail
  app.get('/api/orders/:id', requireAuth, async (req, res) => {
    try {
      const userId = req.session.userId;
      const { id } = req.params;

      const orderResult = await pool.query(`
        SELECT o.*
        FROM orders o
        WHERE o.id = $1 AND o.user_id = $2
      `, [id, userId]);

      if (orderResult.rows.length === 0) {
        return res.status(404).json({ error: '訂單不存在' });
      }

      const itemsResult = await pool.query(`
        SELECT oi.*, p.name, p.image_url
        FROM order_items oi
        JOIN products p ON oi.product_id = p.id
        WHERE oi.order_id = $1
      `, [id]);

      res.json({
        order: orderResult.rows[0],
        items: itemsResult.rows
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: '服務器錯誤' });
    }
  });

  // Create new order from cart
  // 付款：銀行轉帳 / FPS（人工核實，payment_status 起步 pending）；運費：到付（shipping_fee=0）
  app.post('/api/orders', requireAuth, async (req, res) => {
    const client = await pool.connect();
    try {
      const userId = req.session.userId;
      const { contact_name, contact_phone, contact_address, note, payment_method } = req.body;
      const redeemPointsReq = parseInt(req.body.points_redeem, 10);
      const usePoints = Number.isInteger(redeemPointsReq) && redeemPointsReq > 0;

      if (!contact_name || !contact_phone || !contact_address) {
        return res.status(400).json({ error: '聯絡資訊不全' });
      }

      // 開放銀行轉帳 / FPS / PayMe
      const ALLOWED_PAYMENT = { bank_transfer: '銀行轉帳', fps: 'FPS 轉數快', payme: 'PayMe' };
      const paymentCode = ALLOWED_PAYMENT[payment_method] ? payment_method : null;
      if (!paymentCode) {
        return res.status(400).json({ error: '請選擇付款方式（銀行轉帳 / FPS 轉數快 / PayMe）' });
      }

      await client.query('BEGIN');

      // Get cart items（預購模式：不追蹤庫存，只驗商品仍上架）
      // B2B 客戶以批發價落單（無批發價則回退零售價），與購物車顯示一致。
      const isB2b = !!(req.session && req.session.isB2b);
      const priceCol = isB2b
        ? `COALESCE((SELECT MIN(ps.wholesale_price_hkd) FROM product_skus ps WHERE ps.product_id = p.id AND ps.is_active = true AND ps.wholesale_price_hkd IS NOT NULL), p.price) AS price`
        : `p.price`;

      const cartResult = await client.query(`
        SELECT ci.id AS cart_item_id, ci.product_id, ci.quantity,
               ${priceCol}, p.name, p.status
        FROM cart_items ci
        JOIN products p ON ci.product_id = p.id
        WHERE ci.user_id = $1
        FOR UPDATE OF p
      `, [userId]);

      if (cartResult.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: '購物車是空的' });
      }

      // 預購模式：商品仍有效即可，數量不受庫存限制
      for (const item of cartResult.rows) {
        if (item.status !== 'active') {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: `商品「${item.name}」已落架` });
        }
      }

      // 小計（DB products.price 單位為 HKD；運費到付，落單唔收運費）
      let subtotal = 0;
      cartResult.rows.forEach(item => {
        subtotal += Number(item.price) * Number(item.quantity);
      });
      const subtotalMoney = Number(subtotal.toFixed(1));

      // 指定客戶優惠：寫死電郵 cs@18funstore.com，享商品小計 5% 折扣。
      // 設計：按商品小計計、與積分兌換互斥（優惠優先：有優惠就無得用積分）、記入 coupon_discount 獨立欄位。
      const COUPON_EMAIL = 'cs@18funstore.com';
      const COUPON_PCT = 5;
      const userRow = await client.query('SELECT email FROM users WHERE id = $1', [userId]);
      const userEmail = (userRow.rows[0] && userRow.rows[0].email) || null;
      const isCouponUser = !!userEmail && userEmail.trim().toLowerCase() === COUPON_EMAIL;

      // ---- 優惠券（coupons 表）：客人輸入優惠碼，伺服器權威驗證（唔信前台） ----
      let appliedCoupon = null; // { id, code }
      let couponDiscountFromCode = 0;
      const rawCouponCode = String(req.body.coupon_code || '').trim().toUpperCase();
      if (rawCouponCode) {
        const cr = await client.query('SELECT * FROM coupons WHERE code = $1 AND is_active = true', [rawCouponCode]);
        const coupon = cr.rows[0];
        if (!coupon) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: '優惠碼不存在' });
        }
        if (coupon.usage_limit && Number(coupon.used_count) >= Number(coupon.usage_limit)) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: '優惠碼已用完' });
        }
        const couponNow = new Date();
        if (coupon.starts_at && new Date(coupon.starts_at) > couponNow) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: '優惠碼未生效' });
        }
        if (coupon.expires_at && new Date(coupon.expires_at) < couponNow) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: '優惠碼已過期' });
        }
        if (coupon.min_order_amount && subtotalMoney < Number(coupon.min_order_amount)) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: `訂單金額需滿 HK$${Number(coupon.min_order_amount).toFixed(1)} 先可以使用` });
        }
        if (coupon.usage_limit_per_user) {
          const ur = await client.query(
            'SELECT COUNT(*) FROM coupon_usages WHERE coupon_id = $1 AND user_id = $2',
            [coupon.id, userId]
          );
          if (parseInt(ur.rows[0].count, 10) >= Number(coupon.usage_limit_per_user)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: '你已用過呢個優惠碼' });
          }
        }
        const ctype = String(coupon.type);
        const cvalue = Number(coupon.value) || 0;
        if (ctype === 'percentage') {
          couponDiscountFromCode = subtotalMoney * (cvalue / 100);
          if (coupon.max_discount_amount && couponDiscountFromCode > Number(coupon.max_discount_amount)) {
            couponDiscountFromCode = Number(coupon.max_discount_amount);
          }
        } else if (ctype === 'fixed') {
          couponDiscountFromCode = cvalue;
        }
        couponDiscountFromCode = Number(Math.min(Math.max(couponDiscountFromCode, 0), subtotalMoney).toFixed(1));
        appliedCoupon = { id: coupon.id, code: coupon.code };
      }

      // ---- 積分兌換：伺服器權威驗證（唔信前台） ----
      // 優惠優先：有優惠券或優惠客戶唔准用積分（前台已隱藏積分選項，呢度再擋一次）
      let pointsDiscount = 0;
      let appliedRedeem = 0;
      let pointsCfg = null;
      if (usePoints && !appliedCoupon && !isCouponUser) {
        const pointsService = require('../lib/pointsService');
        // 重用已 checkout 嘅 client，唔好喺 transaction 內再向 pool 借連線
        // （getPool max=1，會耗盡連線池直至 timeout → HTTP 500）
        pointsCfg = await pointsService.loadConfig(client);
        if (!pointsCfg.enabled) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: '積分系統已關閉' });
        }
        if (redeemPointsReq < pointsCfg.minRedeem) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: '最低兌換 ' + pointsCfg.minRedeem + ' 分' });
        }

        // 鎖用戶行，查真實結餘
        const u = await client.query('SELECT points FROM users WHERE id=$1 FOR UPDATE', [userId]);
        const balance = parseInt(u.rows[0] && u.rows[0].points || 0, 10);
        if (redeemPointsReq > balance) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: '積分結餘不足' });
        }

        pointsDiscount = pointsService.pointsToHkd(redeemPointsReq, pointsCfg);
        // 折扣唔可以超過商品小計（運費到付，唔包運費）；貼近可扣上限時向下取整到 redeemHkd 整數倍
        if (pointsDiscount > subtotalMoney) {
          pointsDiscount = subtotalMoney;
        }
        // 保證折扣對應嘅分數係 redeemHkd 整數倍（向下取整，唔會多扣）
        const redeemHkd = pointsCfg.redeemHkd;
        appliedRedeem = Math.floor(pointsDiscount * redeemHkd);
        if (appliedRedeem > balance) appliedRedeem = balance;
        pointsDiscount = Number((appliedRedeem / redeemHkd).toFixed(1));

        if (appliedRedeem <= 0 || pointsDiscount <= 0) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: '積分兌換金額有誤' });
        }
      }

      // 優惠券/會員優惠（互斥，優惠碼優先）：按商品小計計，記入 coupon_discount 獨立欄位。
      let couponDiscount = 0;
      if (appliedCoupon) {
        couponDiscount = couponDiscountFromCode;
      } else if (isCouponUser) {
        couponDiscount = Number((subtotalMoney * COUPON_PCT / 100).toFixed(1));
      }

      const totalMoney = Number((subtotalMoney - pointsDiscount - couponDiscount).toFixed(1));

      const orderResult = await client.query(`
        INSERT INTO orders
          (user_id, contact_name, contact_phone, contact_address, note,
           subtotal_amount, shipping_fee, discount_amount, coupon_discount, is_cod, total_amount,
           payment_method_code, payment_status, status)
        VALUES ($1, $2, $3, $4, $5, $6, 0, $7, $8, true, $9, $10, 'pending', 'pending')
        RETURNING id
      `, [userId, contact_name, contact_phone, contact_address, note || null,
           subtotalMoney, pointsDiscount, couponDiscount, totalMoney, paymentCode]);

      const orderId = orderResult.rows[0].id;

      // 積分兌換落帳：同一交易內扣 users.points + 寫流水（冪等 type='redeem'）
      if (usePoints && appliedRedeem > 0) {
        const pointsService = require('../lib/pointsService');
        await pointsService.postEntry(client, {
          userId,
          points: -appliedRedeem,
          type: 'redeem',
          description: '結帳兌換即減 HK$' + pointsDiscount.toFixed(1),
          orderId,
        });
      }

      // 人睇嘅訂單編號 OHYA-YYMMDD-000123
      const now = new Date();
      const ym = String(now.getFullYear()).slice(2) +
        String(now.getMonth() + 1).padStart(2, '0') +
        String(now.getDate()).padStart(2, '0');
      const orderNumber = `OHYA-${ym}-${String(orderId).padStart(6, '0')}`;
      await client.query('UPDATE orders SET order_number = $1 WHERE id = $2', [orderNumber, orderId]);

      // 優惠券使用落帳（同一交易內）：寫 coupon_usages + 累加 used_count
      if (appliedCoupon) {
        await client.query(
          'INSERT INTO coupon_usages (coupon_id, user_id, order_id, discount_amount) VALUES ($1, $2, $3, $4)',
          [appliedCoupon.id, userId, orderId, couponDiscount]
        );
        await client.query(
          'UPDATE coupons SET used_count = COALESCE(used_count, 0) + 1, updated_at = NOW() WHERE id = $1',
          [appliedCoupon.id]
        );
      }

      // Create order items（預購模式不扣庫存）
      for (const item of cartResult.rows) {
        await client.query(`
          INSERT INTO order_items (order_id, product_id, quantity, unit_price)
          VALUES ($1, $2, $3, $4)
        `, [orderId, item.product_id, item.quantity, item.price]);
      }

      // Clear cart
      await client.query('DELETE FROM cart_items WHERE user_id = $1', [userId]);

      await client.query('COMMIT');

      // P3-a 埋點：checkout 開始（server-side，order_ref = HMAC(order_id)）。
      // 完全 fail-open，唔影響落單流程。只記非識別 metadata（session_id / referrer_type）。
      try {
        const analytics = app.locals && app.locals.analytics;
        const meta = (req.body && req.body.analytics) || {};
        if (analytics && typeof analytics.recordOrderEvent === 'function') {
          analytics.recordOrderEvent({
            orderId,
            event: 'checkout_start',
            step: 'order_created',
            sessionId: meta.session_id,
            referrerType: meta.referrer_type,
            context: { item_count: cartResult.rows.length },
          });
        }
      } catch (_) { /* fail-open */ }

      // 即時直寄：落單當刻直接經 SMTP 寄確認電郵（客人）＋通知店主。
      // 唔再入 outbox 等 cron 掃；寄信結果寫入 email_outbox 作記錄（sent/failed），
      // 失敗可喺後台「寄信記錄」補寄。用返揸住嘅 client（pool max=1，唔可再借連線）。
      try {
        const { buildOrderConfirmation, buildAdminNewOrder } = require('../utils/orderEmails');
        const { sendAndLog } = require('../utils/emailDelivery');
        const emailOrder = {
          order_number: orderNumber,
          contact_name: contact_name,
          contact_phone: contact_phone,
          contact_address: contact_address,
          note: note || null,
          subtotal_amount: subtotalMoney,
          points_discount: pointsDiscount,
          coupon_discount: couponDiscount,
          total_amount: totalMoney,
          payment_method_code: paymentCode,
          email: userEmail,
        };
        const emailItems = cartResult.rows.map((r) => ({
          name: r.name, quantity: r.quantity, unit_price: r.price,
        }));
        const messages = [
          buildOrderConfirmation(emailOrder, emailItems),
          buildAdminNewOrder(emailOrder, emailItems),
        ].filter(Boolean);
        await Promise.all(messages.map((msg) =>
          sendAndLog(client, msg, { relatedType: 'order', relatedId: orderId })
        ));
      } catch (mailErr) {
        // 直寄失敗唔影響落單（訂單已 commit）；失敗已記錄，可由後台補寄。
        console.error('[orders] direct order email failed:', mailErr && mailErr.message ? mailErr.message : mailErr);
      }

      // 落單即為 PayMe 單建立付款請求（best-effort；失敗可喺訂單頁重新產生）。
      if (paymentCode === 'payme') {
        try {
          const paymeClient = require('../utils/paymeClient');
          const paymeService = require('../utils/paymeService');
          if (paymeClient.isConfigured()) {
            // 用返已經揸住嘅 client（pool max=1，唔可以再向 pool 借連線）。
            await paymeService.createOrRefreshPaymentRequest(client, {
              id: orderId, order_number: orderNumber, total_amount: totalMoney,
            }, { baseUrl: paymeService.getBaseUrl() });
          }
        } catch (paymeErr) {
          console.error('[orders] PayMe create payment request failed:', paymeErr.message);
        }
      }

      res.json({ success: true, orderId, orderNumber, paymentMethod: paymentCode });
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error(err);
      res.status(500).json({ error: '服務器錯誤' });
    } finally {
      client.release();
    }
  });

  // Cancel order (user)
  app.post('/api/orders/:id/cancel', requireAuth, async (req, res) => {
    try {
      const userId = req.session.userId;
      const { id } = req.params;

      // Check order exists and belongs to user
      const orderCheck = await pool.query('SELECT * FROM orders WHERE id = $1 AND user_id = $2', [id, userId]);
      if (orderCheck.rows.length === 0) {
        return res.status(404).json({ error: '訂單不存在' });
      }

      const order = orderCheck.rows[0];
      if (!['pending', 'paid'].includes(order.status)) {
        return res.status(400).json({ error: '此訂單無法取消' });
      }

      // Start transaction to restore stock
      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        // 預購模式：取消訂單不退還庫存
        // Update order status
        await client.query('UPDATE orders SET status = $1, updated_at = NOW() WHERE id = $2', ['cancelled', id]);

        await client.query('COMMIT');
        res.json({ success: true });
      } catch (txErr) {
        await client.query('ROLLBACK');
        throw txErr;
      } finally {
        client.release();
      }
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: '服務器錯誤' });
    }
  });

  // Admin: bulk export is restricted to explicitly selected order IDs.
  // Keep these static routes before /:id so Express does not read "export.xlsx" as an ID.
  async function exportOrders(req, res, singleOrderId) {
    try {
      const params = [];
      let where;
      let selectedIds = null;
      if (singleOrderId !== undefined) {
        const id = Number(singleOrderId);
        if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: '訂單 ID 唔正確' });
        params.push(id);
        where = 'o.id = $1';
      } else {
        try {
          selectedIds = buildOrderExportQuery(req.query.ids).ids;
        } catch (error) {
          return res.status(error.status || 400).json({ error: error.message });
        }
        params.push(selectedIds);
        where = 'o.id = ANY($1::int[])';
      }
      // Fetch selected orders before setting download headers. This keeps a
      // missing order a real 404 and avoids sending a truncated XLSX on DB errors.
      const orders = [];
      const items = [];
      let cursor = null;
      do {
        const pageParams = [...params];
        let cursorSql = '';
        if (cursor) {
          pageParams.push(cursor.createdAt, cursor.id);
          cursorSql = ` AND (o.created_at, o.id) < ($${pageParams.length - 1}, $${pageParams.length})`;
        }
        const page = (await pool.query(`
          SELECT o.*, u.username
          FROM orders o
          LEFT JOIN users u ON o.user_id = u.id
          WHERE ${where}${cursorSql}
          ORDER BY o.created_at DESC, o.id DESC
          ${selectedIds ? '' : 'LIMIT 500'}
        `, pageParams)).rows;
        if (!page.length) break;
        orders.push(...page);
        const ids = page.map(order => order.id);
        // Match the purchased variant first. Legacy rows without sku_id fall
        // back to their saved attributes; a single-SKU product is unambiguous.
        const pageItems = (await pool.query(`
          SELECT oi.*,
                 COALESCE(exact_sku.sku, fallback_sku.sku) AS sku,
                 COALESCE(exact_sku.barcode, fallback_sku.barcode) AS barcode,
                 COALESCE(NULLIF(oi.product_name, ''), p.name) AS product_name,
                 COALESCE(oi.subtotal, oi.quantity * oi.unit_price) AS subtotal
          FROM order_items oi
          LEFT JOIN products p ON p.id = oi.product_id
          LEFT JOIN LATERAL (
            SELECT ps.sku, ps.barcode
            FROM product_skus ps
            WHERE ps.id = oi.sku_id
              AND ps.product_id = oi.product_id
            LIMIT 1
          ) exact_sku ON true
          LEFT JOIN LATERAL (
            WITH attribute_matches AS (
              SELECT ps.sku, ps.barcode
              FROM product_skus ps
              WHERE ps.product_id = oi.product_id
                AND (
                  oi.sku_attributes IS NULL
                  OR ps.attributes::jsonb = oi.sku_attributes::jsonb
                )
            )
            SELECT MIN(sku) AS sku, MIN(barcode) AS barcode
            FROM attribute_matches
            HAVING COUNT(*) = 1
          ) fallback_sku ON oi.sku_id IS NULL
          WHERE oi.order_id = ANY($1::int[])
          ORDER BY array_position($1::int[], oi.order_id), oi.id
        `, [ids])).rows;
        items.push(...pageItems);
        const last = page[page.length - 1];
        cursor = { createdAt: last.created_at, id: last.id };
        if (selectedIds || page.length < 500) break;
      } while (true);
      if (singleOrderId !== undefined && !orders.length) return res.status(404).json({ error: '訂單不存在' });
      if (selectedIds && !orders.length) return res.status(404).json({ error: '搵唔到所選訂單，請刷新後再試' });
      const workbook = await buildOrderWorkbook(orders, items);
      const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
      const filename = singleOrderId !== undefined
        ? safeOrderFilename(singleOrderId)
        : `selected-orders-${selectedIds.length}-${new Date().toISOString().slice(0, 10)}.xlsx`;
      res.status(200);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(buffer);
    } catch (err) {
      console.error('Admin order Excel export error:', err);
      if (!res.headersSent) res.status(500).json({ error: '匯出 Excel 失敗，請稍後再試' });
    }
  }

  app.get('/api/admin/orders/export.xlsx', requirePermission('orders:read'), (req, res) => exportOrders(req, res));
  app.get('/api/admin/orders/:id/export.xlsx', requirePermission('orders:read'), (req, res) => exportOrders(req, res, req.params.id));

  // Admin: PDF INVOICE（單張 / 已選多張合併成一份 PDF）
  async function exportOrderInvoices(req, res, singleOrderId) {
    try {
      let orderIds;
      if (singleOrderId !== undefined) {
        const id = Number(singleOrderId);
        if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: '訂單 ID 唔正確' });
        orderIds = [id];
      } else {
        try {
          orderIds = buildOrderExportQuery(req.query.ids).ids;
        } catch (error) {
          return res.status(error.status || 400).json({ error: error.message });
        }
      }

      const orders = (await pool.query(`
        SELECT o.*, u.username
        FROM orders o
        LEFT JOIN users u ON o.user_id = u.id
        WHERE o.id = ANY($1::int[])
        ORDER BY o.created_at DESC, o.id DESC
      `, [orderIds])).rows;
      if (singleOrderId !== undefined && !orders.length) return res.status(404).json({ error: '訂單不存在' });
      if (!orders.length) return res.status(404).json({ error: '搵唔到所選訂單，請刷新後再試' });

      const items = (await pool.query(`
        SELECT oi.*,
               COALESCE(exact_sku.barcode, fallback_sku.barcode) AS barcode,
               COALESCE(NULLIF(oi.product_name, ''), p.name) AS product_name,
               p.image_url AS image_url,
               COALESCE(oi.subtotal, oi.quantity * oi.unit_price) AS subtotal
        FROM order_items oi
        LEFT JOIN products p ON p.id = oi.product_id
        LEFT JOIN LATERAL (
          SELECT ps.barcode
          FROM product_skus ps
          WHERE ps.id = oi.sku_id AND ps.product_id = oi.product_id
          LIMIT 1
        ) exact_sku ON true
        LEFT JOIN LATERAL (
          WITH attribute_matches AS (
            SELECT ps.barcode
            FROM product_skus ps
            WHERE ps.product_id = oi.product_id
              AND (oi.sku_attributes IS NULL OR ps.attributes::jsonb = oi.sku_attributes::jsonb)
          )
          SELECT MIN(barcode) AS barcode
          FROM attribute_matches
          HAVING COUNT(*) = 1
        ) fallback_sku ON oi.sku_id IS NULL
        WHERE oi.order_id = ANY($1::int[])
        ORDER BY oi.order_id, oi.id
      `, [orderIds])).rows;

      const itemsByOrder = new Map();
      for (const item of items) {
        const id = Number(item.order_id);
        if (!itemsByOrder.has(id)) itemsByOrder.set(id, []);
        itemsByOrder.get(id).push(item);
      }

      const buffer = await buildOrderInvoicePdf(orders, itemsByOrder, storeInfo);
      const filename = safeInvoiceFilename(orders);
      res.status(200);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(buffer);
    } catch (err) {
      console.error('Admin order PDF invoice error:', err);
      if (!res.headersSent) res.status(500).json({ error: '輸出 PDF INVOICE 失敗，請稍後再試' });
    }
  }

  app.get('/api/admin/orders/export.pdf', requirePermission('orders:read'), (req, res) => exportOrderInvoices(req, res));
  app.get('/api/admin/orders/:id/export.pdf', requirePermission('orders:read'), (req, res) => exportOrderInvoices(req, res, req.params.id));

  // Admin: 一鍵將 PDF INVOICE 電郵畀客戶（聯絡電郵優先，否則用帳戶電郵）
  app.post('/api/admin/orders/:id/send-invoice', requirePermission('orders:write'), async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: '訂單 ID 唔正確' });

      const { isMailConfigured, sendMail } = require('../utils/mailer');
      if (!isMailConfigured()) {
        return res.status(503).json({ error: '系統未設定電郵（ZOHO SMTP），暫時無法寄出' });
      }

      const orders = (await pool.query(`
        SELECT o.*, u.username, u.email AS account_email
        FROM orders o
        LEFT JOIN users u ON o.user_id = u.id
        WHERE o.id = $1
      `, [id])).rows;
      if (!orders.length) return res.status(404).json({ error: '訂單不存在' });

      const items = (await pool.query(`
        SELECT oi.*,
               COALESCE(exact_sku.barcode, fallback_sku.barcode) AS barcode,
               COALESCE(NULLIF(oi.product_name, ''), p.name) AS product_name,
               p.image_url AS image_url,
               COALESCE(oi.subtotal, oi.quantity * oi.unit_price) AS subtotal
        FROM order_items oi
        LEFT JOIN products p ON p.id = oi.product_id
        LEFT JOIN LATERAL (
          SELECT ps.barcode
          FROM product_skus ps
          WHERE ps.id = oi.sku_id AND ps.product_id = oi.product_id
          LIMIT 1
        ) exact_sku ON true
        LEFT JOIN LATERAL (
          WITH attribute_matches AS (
            SELECT ps.barcode
            FROM product_skus ps
            WHERE ps.product_id = oi.product_id
              AND (oi.sku_attributes IS NULL OR ps.attributes::jsonb = oi.sku_attributes::jsonb)
          )
          SELECT MIN(barcode) AS barcode
          FROM attribute_matches
          HAVING COUNT(*) = 1
        ) fallback_sku ON oi.sku_id IS NULL
        WHERE oi.order_id = $1
        ORDER BY oi.id
      `, [id])).rows;

      const { buildOrderInvoiceEmail } = require('../utils/orderEmails');
      const order = orders[0];
      const pdf = await buildOrderInvoicePdf(orders, new Map([[id, items]]), storeInfo);
      const msg = buildOrderInvoiceEmail(
        { ...order, email: order.account_email },
        { filename: safeInvoiceFilename(orders), pdfBuffer: pdf }
      );
      if (!msg) return res.status(400).json({ error: '客戶未提供電郵地址，無法寄出' });

      const info = await sendMail(msg);
      if (!info || !info.messageId) return res.status(502).json({ error: '電郵寄出失敗，請稍後再試' });

      res.json({ ok: true, to: msg.to });
    } catch (err) {
      console.error('Admin send invoice email error:', err);
      if (!res.headersSent) res.status(500).json({ error: '寄出發票電郵失敗，請稍後再試' });
    }
  });

  // Admin: Get all orders
  app.get('/api/admin/orders', requirePermission('orders:read'), async (req, res) => {
    try {
      const page = parseInt(req.query.page) || 1;
      const perPage = parseInt(req.query.per_page) || 30;
      const status = req.query.status;
      const search = req.query.search || '';
      const offset = (page - 1) * perPage;

      let where = '1=1';
      let params = [];
      let paramIndex = 1;

      if (status) {
        where += ` AND o.status = $${paramIndex}`;
        params.push(status);
        paramIndex++;
      }

      if (search) {
        where += ` AND (o.contact_name ILIKE $${paramIndex} OR o.contact_phone ILIKE $${paramIndex} OR o.id::text ILIKE $${paramIndex})`;
        params.push(`%${search}%`);
        paramIndex++;
      }

      const countResult = await pool.query(`SELECT COUNT(*) as total FROM orders o WHERE ${where}`, params);
      const total = parseInt(countResult.rows[0].total);

      const result = await pool.query(`
        SELECT o.*, u.username,
               (SELECT p.image_url FROM order_items oi
                  JOIN products p ON p.id = oi.product_id
                 WHERE oi.order_id = o.id AND p.image_url IS NOT NULL AND p.image_url <> ''
                 ORDER BY oi.id LIMIT 1) AS first_image_url
        FROM orders o
        LEFT JOIN users u ON o.user_id = u.id
        WHERE ${where}
        ORDER BY o.created_at DESC
        LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
      `, [...params, perPage, offset]);

      res.json({
        orders: result.rows,
        pagination: { page, perPage, total, totalPages: Math.ceil(total / perPage) }
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: '服務器錯誤' });
    }
  });

  // Admin: Update order status
  app.put('/api/admin/orders/:id/status', requirePermission('orders:write'), async (req, res) => {
    const client = await pool.connect();
    try {
      const orderId = parseInt(req.params.id, 10);
      const { status, tracking_number } = req.body;

      const allowedStatuses = ['pending', 'paid', 'shipping', 'completed', 'cancelled'];
      if (!allowedStatuses.includes(status)) {
        return res.status(400).json({ error: '無效狀態' });
      }
      const adminId = req.session.userId;
      const base = '後台手動更新狀態';
      const pointsService = require('../lib/pointsService');
      // 重用下面 BEGIN 用嘅 client：getPool 係 max=1，若此處再向 pool 借連線會
      // 耗盡連線池直至 connectionTimeoutMillis → 更新狀態／物流單號一律 HTTP 500。
      const pointsCfg = await pointsService.loadConfig(client);
      const svc = createOrderService(client);
      let derived;
      let pointsResult = null;

      await client.query('BEGIN');
      const orderRowR = await client.query(
        'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
        [orderId]
      );
      if (!orderRowR.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: '訂單不存在' });
      }
      const orderRow = orderRowR.rows[0];
      if (status === 'paid') {
        derived = await svc.transitionPayment(orderId, 'paid', { note: base + '→已付款', processedBy: adminId });
        await client.query('UPDATE orders SET paid_at=COALESCE(paid_at,NOW()) WHERE id=$1', [orderId]);
      } else if (status === 'shipping') {
        const itemsR = await client.query(`
          SELECT oi.id, oi.quantity
            - COALESCE((
                SELECT SUM(offi.quantity) FROM order_fulfillment_items offi
                JOIN order_fulfillments f ON f.id=offi.fulfillment_id
                WHERE offi.order_item_id=oi.id AND f.state<>'cancelled'), 0) AS remaining
          FROM order_items oi WHERE oi.order_id=$1`, [orderId]);
        const remaining = itemsR.rows
          .map(r => ({ order_item_id: r.id, quantity: Number(r.remaining) }))
          .filter(x => x.quantity > 0);
        if (!remaining.length) {
          throw Object.assign(new Error('所有商品已出貨，無需再建出貨單'), { code: 'NOTHING_TO_SHIP' });
        }
        if (tracking_number) {
          await client.query('UPDATE orders SET tracking_number=$1 WHERE id=$2', [tracking_number, orderId]);
        }
        derived = await svc.createFulfillment(orderId, remaining,
          { tracking_number: tracking_number || null },
          { note: base + '→派送中', processedBy: adminId });
      } else if (status === 'completed') {
        derived = await svc.completeOrder(orderId, { note: base + '→已完成', processedBy: adminId });
        // 完成即發分（冪等）
        pointsResult = await pointsService.awardOrderPoints(client, orderRow, pointsCfg);
      } else if (status === 'cancelled') {
        derived = await svc.cancelOrder(orderId, { note: base + '→已取消', processedBy: adminId });
        // 取消即追回之前嘅發分（若有）
        pointsResult = await pointsService.revokeOrderPoints(client, orderRow, pointsCfg);
      } else {
        throw Object.assign(new Error('唔可以手動設為待付款；如需重置請用駁回憑證'), { code: 'INVALID_ORDER_TRANSITION' });
      }
      await client.query('COMMIT');

      // client 仍被佔用中，用同一條連線讀返最新訂單；pool max=1，改用 pool.query 會吊死。
      const result = await client.query('SELECT * FROM orders WHERE id=$1', [orderId]);
      res.json({ success: true, status: derived, order: result.rows[0], points: pointsResult });
    } catch (err) {
      await client.query('ROLLBACK').catch(()=>{});
      if (err && (err.code === 'INVALID_ORDER_TRANSITION' || err.code === 'NOTHING_TO_SHIP')) {
        return res.status(400).json({ error: err.message });
      }
      console.error(err);
      res.status(500).json({ error: '服務器錯誤' });
    } finally {
      client.release();
    }
  });

  // Admin: Get order details (full info with items)
  app.get('/api/admin/orders/:id', requirePermission('orders:read'), async (req, res) => {
    try {
      const { id } = req.params;

      const orderResult = await pool.query(`
        SELECT o.*, u.username, u.contact, u.whatsapp, u.marketing_consent
        FROM orders o
        LEFT JOIN users u ON o.user_id = u.id
        WHERE o.id = $1
      `, [id]);

      if (orderResult.rows.length === 0) {
        return res.status(404).json({ error: '訂單不存在' });
      }

      const itemsResult = await pool.query(`
        SELECT oi.*, p.name, p.image_url
        FROM order_items oi
        JOIN products p ON oi.product_id = p.id
        WHERE oi.order_id = $1
      `, [id]);

      res.json({
        order: orderResult.rows[0],
        items: itemsResult.rows
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: '服務器錯誤' });
    }
  });

  // ---- 入數證明（後台審批）----

  // 後台列出待審憑證
  app.get('/api/admin/payment-proofs/pending', requirePermission('orders:read'), async (req, res) => {
    try {
      const r = await pool.query(`
        SELECT pp.id, pp.order_id, pp.file_name, pp.mime_type, pp.file_size, pp.created_at,
               o.order_number, o.total_amount, o.payment_method_code, o.contact_name
        FROM payment_proofs pp JOIN orders o ON o.id = pp.order_id
        WHERE pp.status='pending' ORDER BY pp.created_at ASC
      `);
      res.json({ proofs: r.rows });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: '服務器錯誤' });
    }
  });

  // 後台取憑證圖
  app.get('/api/admin/orders/:id/proof/image', requirePermission('orders:read'), async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      const r = await pool.query('SELECT mime_type, file_data FROM payment_proofs WHERE order_id=$1 ORDER BY created_at DESC LIMIT 1', [id]);
      if (!r.rows[0]) return res.status(404).end();
      res.setHeader('Content-Type', r.rows[0].mime_type || 'image/jpeg');
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.send(r.rows[0].file_data);
    } catch (err) {
      console.error(err);
      res.status(500).end();
    }
  });

  // 確認收款：憑證 approved、訂單 payment_status=paid
  app.post('/api/admin/orders/:id/proof/approve', requirePermission('orders:write'), async (req, res) => {
    const client = await pool.connect();
    try {
      const reviewerId = req.session.userId;
      const id = parseInt(req.params.id, 10);
      await client.query('BEGIN');
      const pu = await client.query(`
        UPDATE payment_proofs SET status='approved', reviewed_by=$1, reviewed_at=NOW()
        WHERE order_id=$2 AND status='pending' RETURNING id
      `, [reviewerId, id]);
      if (pu.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: '冇待審嘅憑證' });
      }
      await client.query(`
        UPDATE orders SET paid_at=NOW() WHERE id=$1
      `, [id]);
      const orderSvc = createOrderService(client);
      const derived = await orderSvc.transitionPayment(id, 'paid', {
        note: '入數證明已審批確認收款', processedBy: reviewerId,
      });
      await client.query('COMMIT');

      // P3-a 埋點：付款完成（order_ref join checkout_start）。fail-open，唔影響收款流程。
      try {
        const analytics = app.locals && app.locals.analytics;
        if (analytics && typeof analytics.recordOrderEvent === 'function') {
          const attribution = await analytics.lookupOrderAttribution(id);
          analytics.recordOrderEvent({
            orderId: id,
            event: 'paid',
            step: 'payment_confirmed',
            sessionId: attribution.session_id,
            referrerType: attribution.referrer_type,
          });
        }
      } catch (_) { /* fail-open */ }

      res.json({ ok: true, payment_status: 'paid', status: derived });
    } catch (err) {
      await client.query('ROLLBACK').catch(()=>{});
      console.error(err);
      res.status(500).json({ error: '服務器錯誤' });
    } finally {
      client.release();
    }
  });

  // 駁回：憑證 rejected、訂單 payment_status 返 pending，等買家重傳
  app.post('/api/admin/orders/:id/proof/reject', requirePermission('orders:write'), async (req, res) => {
    const client = await pool.connect();
    try {
      const reviewerId = req.session.userId;
      const id = parseInt(req.params.id, 10);
      const reason = (req.body && req.body.reason ? String(req.body.reason) : '').slice(0, 300);
      await client.query('BEGIN');
      const pu = await client.query(`
        UPDATE payment_proofs SET status='rejected', reviewed_by=$1, reviewed_at=NOW(), reject_reason=$3
        WHERE order_id=$2 AND status='pending' RETURNING id
      `, [reviewerId, id, reason]);
      if (pu.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: '冇待審嘅憑證' });
      }
      await client.query("UPDATE orders SET updated_at=NOW() WHERE id=$1", [id]);
      const orderSvc = createOrderService(client);
      const derived = await orderSvc.transitionPayment(id, 'unpaid', {
        note: '入數證明被駁回：' + (reason || '冇註明原因'), processedBy: reviewerId,
      });
      await client.query('COMMIT');
      res.json({ ok: true, payment_status: 'pending', status: derived });
    } catch (err) {
      await client.query('ROLLBACK').catch(()=>{});
      console.error(err);
      res.status(500).json({ error: '服務器錯誤' });
    } finally {
      client.release();
    }
  });

  // ---- 入數證明（會員）----

  // 上傳入數證明：待付款或被駁回先准上傳
  app.post('/api/orders/:id/proof', requireAuth, proofUpload.single('proof'), async (req, res) => {
    try {
      const userId = req.session.userId;
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) return res.status(400).json({ error: '訂單編號無效' });

      const order = await loadOwnedOrder(userId, id);
      if (!order) return res.status(404).json({ error: '訂單不存在' });
      if (order.status === 'cancelled') return res.status(400).json({ error: '訂單已取消，唔可以上傳' });
      if (order.payment_status === 'paid') return res.status(400).json({ error: '訂單已確認收款' });
      if (!req.file) return res.status(400).json({ error: '請揀一張入數相' });

      // 舊 pending/rejected 憑證作廢（重傳場景），再插新一張
      await pool.query("UPDATE payment_proofs SET status='superseded', reviewed_at=NOW() WHERE order_id=$1 AND status IN ('pending','rejected')", [id]);
      const ins = await pool.query(`
        INSERT INTO payment_proofs (order_id, uploaded_by, file_name, mime_type, file_size, file_data, status)
        VALUES ($1,$2,$3,$4,$5,$6,'pending') RETURNING id
      `, [id, userId, req.file.originalname, req.file.mimetype, req.file.size, req.file.buffer]);

      await pool.query("UPDATE orders SET payment_status='proof_pending', updated_at=NOW() WHERE id=$1", [id]);

      // P3-a 埋點：上傳入數證明（order_ref join）。fail-open，唔影響上傳流程。
      try {
        const analytics = app.locals && app.locals.analytics;
        if (analytics && typeof analytics.recordOrderEvent === 'function') {
          const attribution = await analytics.lookupOrderAttribution(id);
          analytics.recordOrderEvent({
            orderId: id,
            event: 'payment_proof',
            step: 'proof_uploaded',
            sessionId: attribution.session_id,
            referrerType: attribution.referrer_type,
          });
        }
      } catch (_) { /* fail-open */ }

      res.json({ ok: true, proof_id: ins.rows[0].id, payment_status: 'proof_pending' });
    } catch (err) {
      console.error('proof upload error:', err);
      res.status(500).json({ error: err.message || '上傳失敗' });
    }
  });

  // 查詢我嘅最新憑證狀態（供頁面顯示）
  app.get('/api/orders/:id/proof', requireAuth, async (req, res) => {
    try {
      const userId = req.session.userId;
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) return res.status(400).json({ error: '訂單編號無效' });
      const order = await loadOwnedOrder(userId, id);
      if (!order) return res.status(404).json({ error: '訂單不存在' });

      const r = await pool.query(`
        SELECT id, file_name, mime_type, file_size, status, reject_reason, created_at, reviewed_at
        FROM payment_proofs WHERE order_id=$1 ORDER BY created_at DESC LIMIT 1
      `, [id]);
      res.json({ payment_status: order.payment_status, proof: r.rows[0] || null });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: '服務器錯誤' });
    }
  });

  // 取回我嘅憑證圖（只准本人）
  app.get('/api/orders/:id/proof/image', requireAuth, async (req, res) => {
    try {
      const userId = req.session.userId;
      const id = parseInt(req.params.id, 10);
      const order = await loadOwnedOrder(userId, id);
      if (!order) return res.status(404).end();
      const r = await pool.query('SELECT mime_type, file_data FROM payment_proofs WHERE order_id=$1 ORDER BY created_at DESC LIMIT 1', [id]);
      if (!r.rows[0]) return res.status(404).end();
      res.setHeader('Content-Type', r.rows[0].mime_type || 'image/jpeg');
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.send(r.rows[0].file_data);
    } catch (err) {
      console.error(err);
      res.status(500).end();
    }
  });

};
