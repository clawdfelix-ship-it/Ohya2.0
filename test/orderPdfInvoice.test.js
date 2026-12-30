/**
 * 訂單 PDF INVOICE 測試
 * ============================================================
 * 重點：
 *   - PDF 真係生成到（唔係空 buffer）
 *   - 中文可以 embed（Vercel serverless 冇系統字型，一定要 embed CJK 字型）
 *   - 單張 / 批量都 work
 *   - 檔名安全（唔可以有路徑分隔符）
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  buildOrderInvoicePdf,
  safeInvoiceFilename,
  money,
  hongKongTime,
  attributesText,
  FONT_PATH,
} = require('../utils/orderPdfInvoice');
const { storeInfo } = require('../utils/storeInfo');

const sampleOrder = {
  id: 13,
  order_number: 'OHYA-261105-000013',
  contact_name: '測試客戶',
  contact_phone: '62148129',
  contact_email: 'a@b.com',
  contact_address: '九龍某某街 1 號',
  district: '九龍',
  note: '放門口',
  subtotal_amount: 7339.84,
  shipping_fee: 0,
  discount_amount: 0,
  coupon_discount: 0,
  total_amount: 7339.84,
  payment_method_code: 'bank_transfer',
  payment_status: 'pending',
  status: 'pending',
  tracking_number: 'SF123456',
  invoice_title: '香港浩洋商品代理有限公司',
  created_at: '2026-11-05T09:31:21.716Z',
};

const sampleItems = new Map([[13, [
  { product_name: 'ZONE（ゾーン） 10個入', sku_attributes: null, quantity: 10, unit_price: 58.03, subtotal: 580.30 },
  { product_name: 'RELUXE ALPHA 測試', sku_attributes: { colour: 'black' }, quantity: 3, unit_price: 51.22, subtotal: 153.66 },
]]]);

test('CJK 字型檔存在（serverless 一定要 embed，唔可以靠系統字型）', () => {
  assert.ok(fs.existsSync(FONT_PATH), `缺少字型檔 ${FONT_PATH}`);
});

test('單張訂單產生有效 PDF', async () => {
  const buf = await buildOrderInvoicePdf([sampleOrder], sampleItems, storeInfo);
  assert.ok(Buffer.isBuffer(buf));
  assert.ok(buf.length > 1000, `PDF 太小：${buf.length} bytes`);
  // PDF magic header
  assert.equal(buf.slice(0, 4).toString('latin1'), '%PDF');
  // 單張訂單必須只有 1 頁（曾經頁尾 y 超出下邊界，觸發 PDFKit 自動分頁多出空白頁）
  const pageCount = (buf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;
  assert.equal(pageCount, 1, `單張訂單應該只有 1 頁，得 ${pageCount} 頁`);
});

test('批量多張訂單合併成一份 PDF（每張一頁）', async () => {
  const orders = [sampleOrder, { ...sampleOrder, id: 14, order_number: 'OHYA-261106-000014' }];
  const items = new Map([
    [13, sampleItems.get(13)],
    [14, [{ product_name: '電動吸陰器', sku_attributes: null, quantity: 3, unit_price: 858, subtotal: 2574 }]],
  ]);
  const buf = await buildOrderInvoicePdf(orders, items, storeInfo);
  assert.ok(buf.length > 1000);
  // 兩張單 → 至少兩個 page object
  const pageCount = (buf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;
  assert.ok(pageCount >= 2, `預期至少 2 頁，得 ${pageCount}`);
});

test('冇商品明細嘅訂單都出到 PDF（唔會 crash）', async () => {
  const buf = await buildOrderInvoicePdf([sampleOrder], new Map(), storeInfo);
  assert.ok(buf.length > 1000);
});

test('PDF 有 embed 字型（中文字唔可以變豆腐格）', async () => {
  const buf = await buildOrderInvoicePdf([sampleOrder], sampleItems, storeInfo);
  const str = buf.toString('latin1');
  // embedded font 要有 FontFile2 (TrueType) descriptor
  assert.ok(/FontFile2/.test(str), '應該有 embed 嘅 TrueType 字型');
});

test('money 格式：港幣 1 位小數', () => {
  assert.equal(money(100), 'HK$100.0');
  assert.equal(money(58.03), 'HK$58.0');
  assert.equal(money(0), 'HK$0.0');
  assert.equal(money(null), '-');
  assert.equal(money('abc'), '-');
});

test('hongKongTime 轉香港時間', () => {
  assert.equal(hongKongTime('2026-11-05T09:31:21.716Z'), '2026-11-05 17:31');
  assert.equal(hongKongTime(null), '-');
});

test('attributesText 抽規格文字', () => {
  assert.equal(attributesText({ colour: 'black' }), 'colour: black');
  assert.equal(attributesText('{"size":"M"}'), 'size: M');
  assert.equal(attributesText(null), '');
  assert.equal(attributesText({}), '');
  assert.equal(attributesText({ a: null, b: '' }), '');
});

test('檔名安全：冇路徑分隔符、單張 vs 批量', () => {
  const single = safeInvoiceFilename([sampleOrder]);
  assert.ok(single.endsWith('.pdf'));
  assert.ok(!single.includes('/'));
  assert.ok(single.includes('OHYA-261105-000013'));

  const multi = safeInvoiceFilename([sampleOrder, { ...sampleOrder, id: 14 }]);
  assert.ok(multi.endsWith('.pdf'));
  assert.ok(!multi.includes('/'));
  assert.ok(multi.includes('2'));
});

test('檔名對訂單編號做清洗（防 injection）', () => {
  const evil = safeInvoiceFilename([{ ...sampleOrder, order_number: '../../etc/passwd' }]);
  assert.ok(!evil.includes('/'), `檔名唔應該有 / ：${evil}`);
  assert.ok(!evil.includes('..'), `檔名唔應該有 .. ：${evil}`);
});

test('明細有產品圖 URL 時會 embed 產品圖（PDF 有 /Image xobject）', async () => {
  // 1x1 透明 PNG，唔使連網就可以驗證 embed 路徑
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'image/png' : null) },
    arrayBuffer: async () => png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength),
  });
  try {
    const items = new Map([[13, [{
      product_name: 'ZONE（ゾーン） 10個入',
      sku_attributes: null,
      barcode: '4573126275820',
      image_url: 'https://i.mzakka.com/item/F8085/main.png',
      quantity: 2, unit_price: 10, subtotal: 20,
    }]]]);
    const buf = await buildOrderInvoicePdf([sampleOrder], items, storeInfo);
    assert.ok(buf.length > 1000);
    assert.ok(/\/Subtype\s*\/Image/.test(buf.toString('latin1')), '應該 embed 咗產品圖');
  } finally {
    global.fetch = originalFetch;
  }
});

test('明細冇產品圖 / 冇 JAN 都唔會 crash，亦唔會出現 image xobject', async () => {
  const items = new Map([[13, [{
    product_name: '冇圖冇JAN商品',
    sku_attributes: null,
    barcode: null,
    image_url: null,
    quantity: 1, unit_price: 5, subtotal: 5,
  }]]]);
  const buf = await buildOrderInvoicePdf([sampleOrder], items, storeInfo);
  assert.ok(buf.length > 1000);
  assert.ok(!/\/Subtype\s*\/Image/.test(buf.toString('latin1')), '冇圖就唔應該有 image xobject');
});
