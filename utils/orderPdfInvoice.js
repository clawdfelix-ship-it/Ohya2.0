/**
 * 訂單 PDF Invoice 產生器
 * ============================================================
 * 用途：後台「一鍵輸出 PDF INVOICE」——單張訂單或批量多張合併成一份 PDF。
 *
 * 為咩自己寫而唔用現成模板引擎：
 *   - PDFKit 可以完全 serverless 行（Vercel Node runtime），唔需要 headless browser
 *   - 文字係 vector，檔案細，中文靠 embed 字型解決
 *
 * ★ 中文字型 ★
 *   Vercel serverless 冇系統字型，所以 CJK 字型一定要 embed 入 PDF。
 *   用 assets/fonts/NotoSansTC-Regular.ttf（Noto Sans TC，OFL-1.1 授權，可 embed）。
 *   ⚠️ 唔好改用 /System/Library/Fonts/... 嘅路徑——serverless 冇嗰啲檔案。
 *
 * 金額一律用港幣（HKD），小數 2 位，跟網站其他輸出一致。
 */

const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');

const FONT_PATH = path.join(__dirname, '..', 'assets', 'fonts', 'NotoSansTC-Regular.ttf');

const INK = '#26384A';
const INK_SOFT = '#5A6B7D';
const GOLD = '#B08D57';
const LINE = '#D8DEE5';
const ZEBRA = '#F5F7F9';

const ORDER_STATUS = {
  pending: '待付款', paid: '已付款', shipping: '派送中',
  delivered: '已送達', completed: '已完成', cancelled: '已取消',
};
const PAYMENT_STATUS = {
  pending: '待付款', paid: '已付款', failed: '付款失敗', refunded: '已退款',
};
const PAYMENT_METHOD = {
  bank_transfer: '銀行轉帳', fps: 'FPS 轉數快', payme: 'PayMe',
  alipayhk: 'AlipayHK', wechat: 'WeChat Pay HK', cod: '到付',
};

let fontCache = null;
/** 確保 CJK 字型已註冊（每個 PDFDocument 都要 register 一次） */
function registerCjkFont(doc) {
  if (!fontCache) {
    if (!fs.existsSync(FONT_PATH)) {
      throw new Error(`缺少 CJK 字型檔：${FONT_PATH}`);
    }
    fontCache = FONT_PATH;
  }
  doc.registerFont('cjk', fontCache);
  return 'cjk';
}

function money(value) {
  if (value === null || value === undefined || value === '') return '-';
  const n = Number(value);
  if (!Number.isFinite(n)) return '-';
  return `HK$${n.toFixed(1)}`;
}

function hongKongTime(value) {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Hong_Kong', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const get = type => parts.find(part => part.type === type)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

/** 由 sku_attributes（JSON）抽出可讀規格文字 */
function attributesText(value) {
  if (!value) return '';
  let obj = value;
  if (typeof value === 'string') {
    try { obj = JSON.parse(value); } catch (_) { return String(value); }
  }
  if (!obj || typeof obj !== 'object') return '';
  const parts = [];
  for (const [key, val] of Object.entries(obj)) {
    if (val === null || val === undefined || val === '') continue;
    parts.push(`${key}: ${val}`);
  }
  return parts.join(' / ');
}

// ---- 產品縮圖 ----
// 產品圖係遠端 URL（例：https://i.mzakka.com/item/F8085/main.jpg）。
// PDFKit 只可以 embed JPEG / PNG buffer，唔支援 webp，亦唔會自己抓 URL，
// 所以要先 fetch 成 Buffer。抓唔到就當冇圖（唔阻住出 invoice）。
const IMAGE_TIMEOUT_MS = 4000;
const IMAGE_MAX_BYTES = 3 * 1024 * 1024;
const IMAGE_CONCURRENCY = 6;
const imageCache = new Map(); // url -> Buffer | null

function isSupportedImage(res, url) {
  const type = String(res.headers.get('content-type') || '').toLowerCase();
  if (type.startsWith('image/jpeg') || type.startsWith('image/png')) return true;
  if (type && !type.startsWith('image/')) return false; // 唔係圖
  return /\.(jpe?g|png)(\?|#|$)/i.test(url);
}

async function loadImageBuffer(url) {
  if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) return null;
  if (imageCache.has(url)) return imageCache.get(url);
  let buf = null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), IMAGE_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (res.ok && isSupportedImage(res, url)) {
      const ab = await res.arrayBuffer();
      if (ab.byteLength && ab.byteLength <= IMAGE_MAX_BYTES) buf = Buffer.from(ab);
    }
  } catch (_) {
    buf = null;
  } finally {
    clearTimeout(timer);
  }
  imageCache.set(url, buf);
  return buf;
}

/** 並行（有上限）預抓所有明細嘅產品圖；之後 drawInvoicePage 就同步讀 cache */
async function prefetchItemImages(items) {
  const urls = [...new Set(
    items
      .map(it => (it && typeof it.image_url === 'string' ? it.image_url : ''))
      .filter(u => /^https?:\/\//i.test(u))
  )];
  if (!urls.length) return;
  let cursor = 0;
  const worker = async () => {
    while (cursor < urls.length) await loadImageBuffer(urls[cursor++]);
  };
  await Promise.all(Array.from({ length: Math.min(IMAGE_CONCURRENCY, urls.length) }, worker));
}

function safeOrderNumber(order, index) {
  const raw = String(order.order_number || '').trim();
  if (raw) return raw.replace(/[^A-Za-z0-9._-]/g, '_');
  return `order-${Number(order.id) || index + 1}`;
}

/**
 * 畫一張訂單發票頁
 */
function drawInvoicePage(doc, order, items, store, pageInfo) {
  const font = registerCjkFont(doc);
  const left = doc.page.margins.left;
  const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const right = left + width;

  // ---- 抬頭 ----
  doc.font(font).fontSize(22).fillColor(INK).text('OHYA2.0', { align: 'left' });
  doc.fontSize(9).fillColor(INK_SOFT).text(
    `${store.company.nameZh}（${store.company.nameEn}）`,
    { align: 'left' }
  );
  doc.fontSize(8).fillColor(INK_SOFT).text(
    `電郵 ${store.contact.email} ｜ WhatsApp ${store.contact.whatsappDisplay}`,
    { align: 'left' }
  );
  doc.moveUp(3);

  doc.font(font).fontSize(20).fillColor(INK).text('INVOICE 發票', { align: 'right' });
  doc.fontSize(9).fillColor(GOLD).text(
    `發票抬頭：${order.invoice_title || store.company.nameZh}`,
    { align: 'right' }
  );
  doc.fontSize(9).fillColor(INK_SOFT).text(
    `訂單編號：${order.order_number || order.id}`,
    { align: 'right' }
  );
  doc.fontSize(9).fillColor(INK_SOFT).text(
    `落單時間：${hongKongTime(order.created_at)}（香港時間）`,
    { align: 'right' }
  );
  doc.fontSize(9).fillColor(INK_SOFT).text(
    `狀態：${ORDER_STATUS[order.status] || order.status || '-'} ｜ 付款：${PAYMENT_STATUS[order.payment_status] || order.payment_status || '-'}`,
    { align: 'right' }
  );

  doc.moveDown(0.8);
  const ruleY = doc.y;
  doc.save().strokeColor(LINE).lineWidth(1)
    .moveTo(left, ruleY).lineTo(right, ruleY).stroke().restore();
  doc.moveDown(0.8);

  // ---- 客戶資料 ----
  const infoTop = doc.y;
  doc.font(font).fontSize(9).fillColor(INK);
  const colW = width / 2;
  const leftCol = left;
  const rightCol = left + colW + 10;

  const colTextW = colW - 10;
  doc.fontSize(8).fillColor(INK_SOFT).text('客戶資料', leftCol, infoTop, infoTop, { width: colTextW });
  doc.fontSize(10).fillColor(INK).text(`姓名：${order.contact_name || '-'}`, leftCol, infoTop + 13, infoTop + 13, { width: colTextW });
  doc.fontSize(9).fillColor(INK).text(`電話：${order.contact_phone || '-'}`, leftCol, infoTop + 28, infoTop + 28, { width: colTextW });
  if (order.contact_email) {
    doc.fontSize(9).fillColor(INK).text(`電郵：${order.contact_email}`, leftCol, infoTop + 43, infoTop + 43, { width: colTextW });
  }

  doc.fontSize(8).fillColor(INK_SOFT).text('送貨資料', rightCol, infoTop, infoTop, { width: colTextW });
  doc.fontSize(9).fillColor(INK).text(`地址：${order.contact_address || '-'}`, rightCol, infoTop + 13, infoTop + 13, {
    width: colTextW,
  });
  if (order.district) {
    doc.fontSize(9).fillColor(INK).text(`地區：${order.district}`, rightCol, infoTop + 32, infoTop + 32, { width: colTextW });
  }
  if (order.tracking_number) {
    doc.fontSize(9).fillColor(INK).text(`物流單號：${order.tracking_number}`, rightCol, infoTop + 46, infoTop + 46, { width: colTextW });
  }
  if (order.note) {
    doc.fontSize(8).fillColor(INK_SOFT).text(`備註：${order.note}`, rightCol, infoTop + 60, infoTop + 60, {
      width: colTextW,
    });
  }

  doc.y = Math.max(doc.y, infoTop + 70);
  doc.moveDown(0.4);

  // ---- 明細表 ----
  const tableTop = doc.y;
  const cols = [
    { key: 'name', label: '商品', width: width * 0.42 },
    { key: 'spec', label: '規格', width: width * 0.14 },
    { key: 'qty', label: '數量', width: width * 0.08, align: 'right' },
    { key: 'price', label: '單價', width: width * 0.18, align: 'right' },
    { key: 'subtotal', label: '小計', width: width * 0.18, align: 'right' },
  ];

  doc.rect(left, tableTop, width, 20).fill(INK);
  let x = left;
  doc.font(font).fontSize(8).fillColor('#FFFFFF');
  for (const col of cols) {
    doc.text(col.label, x + 4, tableTop + 6, doc.page.margins.top, { width: col.width - 8, align: col.align || 'left' });
    x += col.width;
  }
  let y = tableTop + 20;

  const rows = items.length ? items : [{ product_name: '（冇商品明細）', quantity: 0, unit_price: 0, subtotal: 0 }];
  rows.forEach((item, idx) => {
    const name = String(item.product_name || item.name || '').trim() || '（冇名稱）';
    const spec = attributesText(item.sku_attributes);
    const jan = String(item.barcode || '').trim();
    const img = item.image_url ? imageCache.get(item.image_url) : null;
    const qty = Number(item.quantity) || 0;
    const unit = Number(item.unit_price) || 0;
    const subtotal = item.subtotal != null ? Number(item.subtotal) : unit * qty;

    // 商品欄：左邊縮圖（如有），右邊名稱 + JAN；冇圖就用返全闊
    const thumb = img ? 30 : 0;
    const nameX = left + 4 + (thumb ? thumb + 6 : 0);
    const nameW = cols[0].width - 8 - (thumb ? thumb + 6 : 0);

    // 高度：縮圖 / 商品名 + JAN 行數
    doc.font(font).fontSize(9);
    const nameLines = doc.heightOfString(name, { width: nameW });
    const janLines = jan ? doc.fontSize(7).heightOfString(`JAN ${jan}`, { width: nameW }) : 0;
    const nameBlock = nameLines + (jan ? janLines + 3 : 0);
    doc.fontSize(9);
    const specLines = spec ? doc.heightOfString(spec, { width: cols[1].width - 8 }) : 0;
    const rowH = Math.max(18, thumb ? thumb + 6 : 0, nameBlock + 8, specLines + 8);

    if (y + rowH > doc.page.height - doc.page.margins.bottom - 90) {
      doc.addPage();
      y = doc.page.margins.top;
    }
    if (idx % 2 === 1) doc.rect(left, y, width, rowH).fill(ZEBRA);

    // 產品縮圖（頂端對齊；圖唔支援就靜靜略過）
    if (img) {
      try {
        doc.image(img, left + 4, y + 4, { fit: [thumb, thumb] });
      } catch (_) { /* ignore unsupported image */ }
    }

    doc.font(font).fontSize(9).fillColor(INK);
    let cx = left;
    doc.text(name, nameX, y + 4, y + 4, { width: nameW });
    if (jan) {
      doc.fontSize(7).fillColor(INK_SOFT);
      doc.text(`JAN ${jan}`, nameX, y + 4 + nameLines + 2, y + 4 + nameLines + 2, { width: nameW });
    }
    cx += cols[0].width;
    doc.font(font).fontSize(8).fillColor(INK_SOFT);
    doc.text(spec || '-', cx + 4, y + 4, y + 4, { width: cols[1].width - 8 });
    cx += cols[1].width;
    doc.fontSize(9).fillColor(INK);
    doc.text(String(qty), cx + 4, y + 4, y + 4, { width: cols[2].width - 8, align: 'right' });
    cx += cols[2].width;
    doc.text(money(unit), cx + 4, y + 4, y + 4, { width: cols[3].width - 8, align: 'right' });
    cx += cols[3].width;
    doc.font(font).text(money(subtotal), cx + 4, y + 4, y + 4, { width: cols[4].width - 8, align: 'right' });

    doc.save().strokeColor(LINE).lineWidth(0.5)
      .moveTo(left, y + rowH).lineTo(right, y + rowH).stroke().restore();
    y += rowH;
  });

  doc.y = y;
  doc.moveDown(0.6);

  // ---- 金額合計 ----
  const subtotal = Number(order.subtotal_amount) || 0;
  const shipping = Number(order.shipping_fee) || 0;
  const discount = Number(order.discount_amount) || 0;
  const coupon = Number(order.coupon_discount) || 0;
  const total = Number(order.total_amount) || 0;

  const labelW = width * 0.55;
  const valW = width * 0.45;
  const rows2 = [
    ['商品小計', money(subtotal)],
    ['運費', shipping ? money(shipping) : '免運費'],
  ];
  if (discount) rows2.push(['折扣', `-${money(discount)}`]);
  if (coupon) rows2.push(['優惠券折扣', `-${money(coupon)}`]);
  rows2.push(['付款方式', PAYMENT_METHOD[order.payment_method_code] || order.payment_method_code || '-']);

  doc.font(font).fontSize(9);
  let ry = doc.y;
  for (const [label, value] of rows2) {
    doc.fontSize(9).fillColor(INK_SOFT).text(label, left, ry, { width: labelW, align: 'right' });
    doc.fontSize(9).fillColor(INK).text(value, left + labelW, ry, { width: valW - 4, align: 'right' });
    ry += 14;
  }
  // 總額
  doc.save().strokeColor(INK).lineWidth(1)
    .moveTo(left, ry - 2).lineTo(right, ry - 2).stroke().restore();
  ry += 4;
  doc.font(font).fontSize(12).fillColor(INK).text('應付總額', left, ry, { width: labelW, align: 'right' });
  doc.font(font).fontSize(12).fillColor(GOLD)
    .text(money(total), left + labelW, ry, { width: valW - 4, align: 'right' });

  // ---- 頁尾 ----
  // y 一定要預留足以容納一行嘅空間，否則文字高度會超出下邊界（maxY），
  // PDFKit 會自動 continueOnNewPage 憑空多出空白頁。
  doc.font(font).fontSize(8).fillColor(INK_SOFT);
  const footerY = doc.page.height - doc.page.margins.bottom - 18;
  doc.text(
    `${store.shipping.originNote}｜${store.shipping.localCarrier}${store.shipping.freightCollect ? '（運費到付）' : ''}`,
    left, footerY, { width, align: 'left' }
  );
  doc.text(
    `本發票由 OHYA2.0 系統自動產生｜頁 ${pageInfo.page}／共 ${pageInfo.total}`,
    left, footerY, { width, align: 'right' }
  );
}

/**
 * 產生 PDF Buffer
 * @param {Array} orders 訂單陣列
 * @param {Map<number, Array>} itemsByOrder order_id → 明細
 * @param {object} store storeInfo
 * @returns {Promise<Buffer>}
 */
function buildOrderInvoicePdf(orders, itemsByOrder, store) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 42,
      info: {
        Title: 'OHYA2.0 Invoice',
        Author: 'OHYA2.0',
        Subject: 'Order Invoice',
        Creator: 'Ohya2.0',
      },
      autoFirstPage: true,
      bufferPages: true,
    });

    const chunks = [];
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    (async () => {
      try {
        const list = orders;
        const total = list.length;
        // 先抓晒所有明細嘅產品圖（遠端 URL），之後同步繪畫
        const allItems = [];
        for (const order of list) {
          const items = itemsByOrder.get(Number(order.id));
          if (items && items.length) allItems.push(...items);
        }
        await prefetchItemImages(allItems);
        list.forEach((order, index) => {
          if (index > 0) doc.addPage();
          const items = itemsByOrder.get(Number(order.id)) || [];
          drawInvoicePage(doc, order, items, store, { page: index + 1, total });
        });
        doc.end();
      } catch (err) {
        reject(err);
      }
    })();
  });
}

/**
 * 檔名部件清洗：只留安全字元，並 collapse 連續點（防止 '..' 走出路徑）
 */
function sanitiseFilenamePart(value) {
  let out = String(value || '').replace(/[^A-Za-z0-9._-]/g, '_');
  // '..' → '_'；'.' → '_'；避免 '../..' 之類
  out = out.replace(/\.{2,}/g, '_').replace(/^\.+/, '_').replace(/\.+$/, '_');
  return out || 'order';
}

/**
 * 安全檔名（單張 / 批量）
 */
function safeInvoiceFilename(orders) {
  if (!orders.length) return `invoices-${new Date().toISOString().slice(0, 10)}.pdf`;
  if (orders.length === 1) {
    const raw = String(orders[0].order_number || '').trim();
    const name = raw ? sanitiseFilenamePart(raw) : `order-${orders[0].id}`;
    return `invoice-${name}.pdf`;
  }
  return `invoices-${orders.length}-${new Date().toISOString().slice(0, 10)}.pdf`;
}

module.exports = {
  buildOrderInvoicePdf,
  safeInvoiceFilename,
  sanitiseFilenamePart,
  money,
  hongKongTime,
  attributesText,
  safeOrderNumber,
  FONT_PATH,
};
