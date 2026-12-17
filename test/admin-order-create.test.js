/**
 * 後台「新增訂單」測試
 * ============================================================
 * 覆蓋：表單校驗（validateManualOrder）、小計加總（sumSubtotal）、
 *       路由註冊、自訂單價無下限等規則。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { validateManualOrder, sumSubtotal, parseItemsTable } = require('../routes/admin-order-create');

const validBody = {
  contact_name: '陳大文',
  contact_phone: '91234567',
  contact_address: '香港沙田石門安群街3號',
  payment_method_code: 'fps',
  items: [{ product_id: 123, quantity: 2, unit_price: 46.5 }],
};

function expectFail(fn) {
  try {
    fn();
  } catch (error) {
    assert.equal(error.code, 'BAD_REQUEST');
    return error;
  }
  throw new Error('應該拋錯但冇拋');
}

// ---------------------------------------------------------------------
// 合法輸入
// ---------------------------------------------------------------------
test('合法 body 通過校驗並正規化', () => {
  const out = validateManualOrder(validBody);
  assert.equal(out.contactName, '陳大文');
  assert.equal(out.contactPhone, '91234567');
  assert.equal(out.contactAddress, '香港沙田石門安群街3號');
  assert.equal(out.paymentCode, 'fps');
  assert.equal(out.items.length, 1);
  assert.deepEqual(out.items[0], { productId: 123, skuId: null, quantity: 2, unitPrice: 46.5 });
  assert.equal(out.markPaid, false);
  assert.equal(out.shippingFee, 0);
  assert.equal(out.discountAmount, 0);
  assert.equal(out.contactEmail, null);
});

test('多項商品 + sku + email + 已付款', () => {
  const out = validateManualOrder({
    ...validBody,
    contact_email: 'buyer@example.com',
    payment_status: 'paid',
    shipping_fee: 30,
    discount_amount: 10.5,
    items: [
      { product_id: 1, sku_id: 11, quantity: 3, unit_price: 100 },
      { product_id: 2, quantity: 1, unit_price: 0 },
    ],
  });
  assert.equal(out.contactEmail, 'buyer@example.com');
  assert.equal(out.markPaid, true);
  assert.equal(out.shippingFee, 30);
  assert.equal(out.discountAmount, 10.5);
  assert.equal(out.items[0].skuId, 11);
  assert.equal(out.items[1].unitPrice, 0, '單價 0 都要接受');
});

// ---------------------------------------------------------------------
// 必填欄位
// ---------------------------------------------------------------------
test('必填欄位缺 → BAD_REQUEST', () => {
  for (const field of ['contact_name', 'contact_phone', 'contact_address', 'payment_method_code']) {
    const body = { ...validBody };
    delete body[field];
    expectFail(() => validateManualOrder(body));
  }
});

test('items 空 / 缺 → BAD_REQUEST', () => {
  expectFail(() => validateManualOrder({ ...validBody, items: [] }));
  expectFail(() => validateManualOrder({ ...validBody, items: undefined }));
  const noItems = { ...validBody };
  delete noItems.items;
  expectFail(() => validateManualOrder(noItems));
});

test('items 超過 200 → BAD_REQUEST', () => {
  const items = Array.from({ length: 201 }, (_, i) => ({ product_id: i + 1, quantity: 1, unit_price: 1 }));
  expectFail(() => validateManualOrder({ ...validBody, items }));
});

// ---------------------------------------------------------------------
// 數量 / 單價
// ---------------------------------------------------------------------
test('數量必須係正整數', () => {
  for (const q of [0, -1, 1.5, 'abc', null]) {
    expectFail(() =>
      validateManualOrder({ ...validBody, items: [{ product_id: 1, quantity: q, unit_price: 10 }] })
    );
  }
});

test('product_id 必須係正整數', () => {
  for (const p of ['abc', null, undefined]) {
    expectFail(() =>
      validateManualOrder({ ...validBody, items: [{ product_id: p, quantity: 1, unit_price: 10 }] })
    );
  }
});

test('單價冇下限：0 接受，負數拒絕', () => {
  const ok = validateManualOrder({
    ...validBody,
    items: [{ product_id: 1, quantity: 1, unit_price: 0 }],
  });
  assert.equal(ok.items[0].unitPrice, 0);
  expectFail(() =>
    validateManualOrder({ ...validBody, items: [{ product_id: 1, quantity: 1, unit_price: -1 }] })
  );
  expectFail(() =>
    validateManualOrder({ ...validBody, items: [{ product_id: 1, quantity: 1, unit_price: 'abc' }] })
  );
});

test('單價超出上限 → BAD_REQUEST', () => {
  expectFail(() =>
    validateManualOrder({ ...validBody, items: [{ product_id: 1, quantity: 1, unit_price: 100000000 }] })
  );
});

// ---------------------------------------------------------------------
// 運費 / 折扣
// ---------------------------------------------------------------------
test('運費 / 折扣負數 → BAD_REQUEST', () => {
  expectFail(() => validateManualOrder({ ...validBody, shipping_fee: -1 }));
  expectFail(() => validateManualOrder({ ...validBody, discount_amount: -1 }));
});

// ---------------------------------------------------------------------
// sumSubtotal
// ---------------------------------------------------------------------
test('sumSubtotal 加總並四捨五入到分', () => {
  assert.equal(
    sumSubtotal([
      { unitPrice: 46.5, quantity: 2 },
      { unitPrice: 10.1, quantity: 3 },
    ]),
    123.3
  );
  assert.equal(sumSubtotal([{ unitPrice: 0.1, quantity: 3 }]), 0.3);
  assert.equal(sumSubtotal([]), 0);
});

// ---------------------------------------------------------------------
// 路由註冊 / 端點
// ---------------------------------------------------------------------
test('admin-order-create 已註冊落 app.js', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  assert.match(app, /require\('\.\/routes\/admin-order-create'\)\(app, pool\)/);
});

test('有齊 2 個端點同權限檢查', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'admin-order-create.js'), 'utf8');
  assert.match(src, /app\.get\(\s*'\/api\/admin\/order-edit\/search-members'/);
  assert.match(src, /app\.post\('\/api\/admin\/orders'/);
  assert.match(src, /requirePermission\('orders:write'\)/);
  assert.match(src, /requirePermission\('orders:read'\)/);
});

// ---------------------------------------------------------------------
// parseItemsTable（Excel / CSV 匯入商品清單）
// ---------------------------------------------------------------------
test('解析英文表頭 + 行號（跳過表頭）', () => {
  const out = parseItemsTable([
    ['sku', 'barcode', 'quantity', 'unit_price'],
    ['SKU-1', '', '2', '10.5'],
    ['', '4900000000000', '3', ''],
  ]);
  assert.equal(out.items.length, 2);
  assert.deepEqual(out.items[0], {
    line: 2, sku: 'SKU-1', barcode: '', quantity: 2, unitPrice: 10.5, error: null,
  });
  assert.deepEqual(out.items[1], {
    line: 3, sku: '', barcode: '4900000000000', quantity: 3, unitPrice: null, error: null,
  });
});

test('解析中文表頭別名 + 去 BOM', () => {
  const out = parseItemsTable([
    ['\uFEFFSKU', '條碼', '數量', '單價'],
    ['A1', 'B1', '1', '99'],
  ]);
  assert.equal(out.items[0].sku, 'A1');
  assert.equal(out.items[0].barcode, 'B1');
  assert.equal(out.items[0].quantity, 1);
  assert.equal(out.items[0].unitPrice, 99);
});

test('冇數量欄 / 冇單價欄時用預設值', () => {
  const out = parseItemsTable([
    ['sku'],
    ['SKU-9'],
  ]);
  assert.equal(out.items[0].quantity, 1, '預設數量 1');
  assert.equal(out.items[0].unitPrice, null, '冇單價欄 → null（由後端補 DB 價）');
});

test('數量唔正確 → 行內 error', () => {
  const out = parseItemsTable([
    ['sku', 'quantity'],
    ['SKU-1', '0'],
    ['SKU-2', '1.5'],
  ]);
  assert.equal(out.items[0].error, '數量唔正確');
  assert.equal(out.items[1].error, '數量唔正確');
});

test('單價負數 → 行內 error', () => {
  const out = parseItemsTable([
    ['sku', 'unit_price'],
    ['SKU-1', '-5'],
  ]);
  assert.equal(out.items[0].error, '單價唔正確');
});

test('單價 0 接受', () => {
  const out = parseItemsTable([
    ['sku', 'unit_price'],
    ['SKU-1', '0'],
  ]);
  assert.equal(out.items[0].unitPrice, 0);
  assert.equal(out.items[0].error, null);
});

test('每行冇 SKU 同 barcode → error', () => {
  const out = parseItemsTable([
    ['sku', 'barcode', 'quantity'],
    ['', '', '1'],
  ]);
  assert.equal(out.items[0].error, '冇 SKU 或 barcode');
});

test('冇 SKU / barcode 欄 → 整體 error', () => {
  const out = parseItemsTable([
    ['name', 'qty'],
    ['商品', '1'],
  ]);
  assert.match(out.error, /SKU 或 barcode/);
});

test('空檔案 / 只有表頭 → error', () => {
  assert.ok(parseItemsTable([]).error);
  assert.ok(parseItemsTable([['sku', 'barcode']]).error);
});

test('匯入端點：template + parse-items-file + multer', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'admin-order-create.js'), 'utf8');
  assert.match(src, /app\.get\('\/api\/admin\/order-edit\/items-template\.csv'/);
  assert.match(src, /app\.post\(\s*'\/api\/admin\/order-edit\/parse-items-file'/);
  assert.match(src, /multer/);
  assert.match(src, /exceljs/);
});
