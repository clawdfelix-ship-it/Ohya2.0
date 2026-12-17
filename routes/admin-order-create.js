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

// 延遲載入 multer（避免未安裝依賴時 require 即爆）
let _itemsUpload = null;
function getItemsUpload() {
  if (!_itemsUpload) {
    const multer = require('multer');
    _itemsUpload = multer({
      storage: multer.memoryStorage(),
      limits: { fileSize: 5 * 1024 * 1024 },
    }).single('file');
  }
  return _itemsUpload;
}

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

/* ----------------------------------------------------------------------
   Excel / CSV 匯入商品清單
   ---------------------------------------------------------------------- */

/** 讀表格儲存格成純文字（處理 exceljs 嘅 richText / formula / date）。 */
function cellText(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join('');
    if (v.text !== undefined) return String(v.text);
    if (v.result !== undefined) return String(v.result);
    if (v instanceof Date) return v.toISOString();
    return '';
  }
  return String(v).replace(/^\uFEFF/, '').trim();
}

/** 表頭正規化：去 BOM、轉細寫、去空白同底線。 */
function normHeader(h) {
  return String(h == null ? '' : h)
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '');
}

// 表頭別名（正規化後比對）
const HEADER_ALIASES = {
  sku: ['sku', 'skucode', '貨號', '商品編號'],
  barcode: ['barcode', '條碼', '条码', '國際條碼', 'ean', 'upc'],
  quantity: ['quantity', 'qty', '數量', '数量', '件數'],
  price: ['unitprice', 'price', '單價', '单价', '售價', '售价', '價格', '价格'],
};

/**
 * 將表格資料（array of rows）轉成商品清單（純函數，方便測試）。
 * 回傳 { error } 或 { items: [{ line, sku, barcode, quantity, unitPrice, error }] }
 */
function parseItemsTable(rows) {
  if (!Array.isArray(rows) || !rows.length) return { error: '檔案冇內容' };

  const header = (rows[0] || []).map(normHeader);
  const col = {};
  for (const [key, aliases] of Object.entries(HEADER_ALIASES)) {
    const idx = header.findIndex((h) => aliases.includes(h));
    if (idx >= 0) col[key] = idx;
  }
  if (col.sku == null && col.barcode == null) {
    return { error: '搵唔到 SKU 或 barcode 欄（請下載範本跟格式）' };
  }

  const items = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const cell = (idx) => (idx == null ? '' : String(r[idx] == null ? '' : r[idx]).trim());
    const sku = cell(col.sku);
    const barcode = cell(col.barcode);
    const rawQty = cell(col.quantity);
    const rawPrice = cell(col.price);

    const item = { line: i + 1, sku, barcode, quantity: 1, unitPrice: null, error: null };
    if (!sku && !barcode) {
      item.error = '冇 SKU 或 barcode';
    } else {
      if (rawQty) {
        const q = Number(rawQty);
        if (!Number.isInteger(q) || q < 1) item.error = '數量唔正確';
        else item.quantity = q;
      }
      if (rawPrice) {
        const p = Number(rawPrice);
        if (!Number.isFinite(p) || p < 0) item.error = item.error || '單價唔正確';
        else item.unitPrice = p;
      }
    }
    items.push(item);
  }

  if (!items.length) return { error: '檔案冇商品資料' };
  return { items };
}

/** 由 buffer 讀出表格（支援 .csv / .xlsx）。非支援格式 throw { code:'BAD_FILE' }。 */
async function readSheetRows(buffer, filename) {
  const ExcelJS = require('exceljs');
  const name = String(filename || '').toLowerCase();
  const wb = new ExcelJS.Workbook();
  if (name.endsWith('.csv') || name.endsWith('.txt')) {
    const { Readable } = require('stream');
    await wb.csv.read(Readable.from(buffer.toString('utf8')));
  } else if (name.endsWith('.xlsx') || name.endsWith('.xlsm')) {
    await wb.xlsx.load(buffer);
  } else {
    throw Object.assign(new Error('只支援 .csv 或 .xlsx 檔案'), { code: 'BAD_FILE' });
  }
  const ws = wb.worksheets[0];
  if (!ws) return [];
  const rows = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const arr = [];
    const n = row.cellCount;
    for (let c = 1; c <= n; c += 1) arr.push(cellText(row.getCell(c).value));
    rows.push(arr);
  });
  return rows;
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

  /* ----------------------------------------------------------------------
     下載商品清單範本 CSV
  ---------------------------------------------------------------------- */
  app.get('/api/admin/order-edit/items-template.csv', requirePermission('orders:read'), (req, res) => {
    const lines = [
      'sku,barcode,quantity,unit_price',
      'SKU-001,4900000000000,2,46.5',
      ',4900000000001,1,',
    ];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="order-items-template-${new Date().toISOString().slice(0, 10)}.csv"`
    );
    res.send('\uFEFF' + lines.join('\n') + '\n');
  });

  /* ----------------------------------------------------------------------
     解析 Excel / CSV 商品清單（只回預覽，唔寫入）
     body: multipart file（.csv / .xlsx）
     回 { rows:[...], summary:{total,ok,error} }
  ---------------------------------------------------------------------- */
  app.post(
    '/api/admin/order-edit/parse-items-file',
    requirePermission('orders:read'),
    (req, res) => {
      getItemsUpload()(req, res, async (err) => {
        if (err) return res.status(400).json({ error: '檔案太大（上限 5MB）或上傳失敗' });
        try {
          if (!req.file) return res.status(400).json({ error: '沒有上傳檔案' });

          const rows = await readSheetRows(req.file.buffer, req.file.originalname);
          const parsed = parseItemsTable(rows);
          if (parsed.error) return res.status(400).json({ error: parsed.error });
          if (parsed.items.length > MAX_ITEMS) {
            return res.status(400).json({ error: `最多 ${MAX_ITEMS} 項商品` });
          }

          // 用 SKU / barcode 查商品（大小寫不拘）
          const tokens = [
            ...new Set(
              parsed.items
                .flatMap((it) => [it.sku, it.barcode])
                .filter(Boolean)
                .map((t) => t.toLowerCase())
            ),
          ];
          const bySku = new Map();
          const byBarcode = new Map();
          if (tokens.length) {
            const q = await pool.query(
              `SELECT s.id, s.product_id, s.sku, s.barcode, s.attributes, s.price,
                      p.name AS product_name, p.price AS product_price
                 FROM product_skus s
                 JOIN products p ON p.id = s.product_id
                WHERE lower(s.sku) = ANY($1) OR lower(s.barcode) = ANY($1)`,
              [tokens]
            );
            q.rows.forEach((s) => {
              if (s.sku && !bySku.has(String(s.sku).toLowerCase())) bySku.set(String(s.sku).toLowerCase(), s);
              if (s.barcode && !byBarcode.has(String(s.barcode).toLowerCase())) {
                byBarcode.set(String(s.barcode).toLowerCase(), s);
              }
            });
          }

          const outRows = parsed.items.map((it) => {
            const base = {
              line: it.line,
              sku: it.sku,
              barcode: it.barcode,
              quantity: it.quantity,
              unit_price: it.unitPrice,
            };
            if (it.error) return { ...base, error: it.error };

            const match =
              (it.sku && bySku.get(it.sku.toLowerCase())) ||
              (it.barcode && byBarcode.get(it.barcode.toLowerCase())) ||
              (it.barcode && bySku.get(it.barcode.toLowerCase())) ||
              (it.sku && byBarcode.get(it.sku.toLowerCase()));
            if (!match) return { ...base, error: '搵唔到對應商品' };

            const dbPrice = match.price != null ? Number(match.price) : Number(match.product_price);
            let unitPrice = it.unitPrice;
            let priceSource = 'file';
            if (unitPrice == null) {
              unitPrice = Number.isFinite(dbPrice) ? dbPrice : 0;
              priceSource = 'db';
            }

            let skuLabel = match.sku || 'SKU#' + match.id;
            try {
              const a = match.attributes;
              if (a && typeof a === 'object') skuLabel += ' (' + Object.values(a).join('/') + ')';
            } catch (e) {}

            return {
              line: it.line,
              sku: it.sku,
              barcode: it.barcode,
              quantity: it.quantity,
              unit_price: unitPrice,
              product_id: match.product_id,
              sku_id: match.id,
              name: match.product_name,
              sku_label: skuLabel,
              price_source: priceSource,
              error: null,
            };
          });

          const ok = outRows.filter((r) => !r.error).length;
          res.json({
            rows: outRows,
            summary: { total: outRows.length, ok, error: outRows.length - ok },
          });
        } catch (e) {
          if (e && e.code === 'BAD_FILE') return res.status(400).json({ error: e.message });
          console.error(e);
          res.status(500).json({ error: '解析檔案失敗' });
        }
      });
    }
  );
};

module.exports.validateManualOrder = validateManualOrder;
module.exports.sumSubtotal = sumSubtotal;
module.exports.parseItemsTable = parseItemsTable;
