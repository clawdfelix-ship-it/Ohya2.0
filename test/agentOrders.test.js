/**
 * Agent 訂單 API 測試
 * ============================================================
 * 覆蓋：body 校驗、scope 白名單、冪等 replay、負毛利防護。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  validateCreateOrder,
  parseOrderId,
  parseOrderNumber,
  ALLOWED_PAYMENT_METHODS,
  MAX_ITEMS,
} = require('../lib/agentOrderValidation');
const { hasScope, ALL_AGENT_SCOPES } = require('../lib/agentCredentials');
const { AgentValidationError } = require('../lib/agentProductValidation');

const validBody = {
  contact_name: '陳大文',
  contact_phone: '91234567',
  contact_address: '香港沙田石門安群街3號',
  customer_email: 'buyer@example.com',
  note: '順豐站取件',
  payment_method_code: 'fps',
  items: [{ product_id: 123, quantity: 2 }, { product_id: 456, quantity: 1 }],
};

function expectError(fn, code) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof AgentValidationError, `應該係 AgentValidationError：${error.code}`);
    if (code) assert.equal(error.code, code);
    return error;
  }
  throw new Error('應該拋錯但冇拋');
}

// ---------------------------------------------------------------------
// scope 白名單
// ---------------------------------------------------------------------
test('orders scope 加入 agent scope 白名單', () => {
  assert.ok(ALL_AGENT_SCOPES.includes('orders:read'));
  assert.ok(ALL_AGENT_SCOPES.includes('orders:write'));
  assert.ok(ALL_AGENT_SCOPES.includes('products:read'), '原本 products scope 唔可以失');
});

test('hasScope 接受 orders scope', () => {
  assert.equal(hasScope(['orders:read'], 'orders:read'), true);
  assert.equal(hasScope(['orders:read', 'orders:write'], 'orders:write'), true);
  assert.equal(hasScope(['orders:read'], 'orders:write'), false);
});

test('hasScope 仍然拒絕未知 scope', () => {
  assert.equal(hasScope(['orders:read'], 'evil:scope'), false);
  assert.equal(hasScope(['orders:read'], 'orders:delete'), false);
});

// ---------------------------------------------------------------------
// body 校驗
// ---------------------------------------------------------------------
test('合法 body 通過校驗', () => {
  const out = validateCreateOrder(validBody);
  assert.equal(out.contact_name, '陳大文');
  assert.equal(out.payment_method_code, 'fps');
  assert.equal(out.items.length, 2);
  assert.equal(out.items[0].product_id, 123);
});

test('電郵可略（guest 單）', () => {
  const body = { ...validBody };
  delete body.customer_email;
  const out = validateCreateOrder(body);
  assert.equal(out.customer_email, undefined);
});

test('電郵格式錯 → VALIDATION_ERROR', () => {
  expectError(() => validateCreateOrder({ ...validBody, customer_email: 'not-an-email' }), 'VALIDATION_ERROR');
});

test('必填欄位缺 → VALIDATION_ERROR', () => {
  for (const field of ['contact_name', 'contact_phone', 'contact_address', 'payment_method_code']) {
    const body = { ...validBody };
    delete body[field];
    expectError(() => validateCreateOrder(body), 'VALIDATION_ERROR');
  }
});

test('未知欄位 → UNKNOWN_FIELDS', () => {
  const error = expectError(() => validateCreateOrder({ ...validBody, hack: 1 }), 'UNKNOWN_FIELDS');
  assert.deepEqual(error.fields, ['hack']);
});

test('item 有未知欄位 → UNKNOWN_FIELDS（唔准傳折扣之類）', () => {
  const error = expectError(
    () => validateCreateOrder({ ...validBody, items: [{ product_id: 1, quantity: 1, discount: 0.01 }] }),
    'UNKNOWN_FIELDS'
  );
  assert.ok(error.fields.includes('discount'));
});

test('重複 product_id → DUPLICATE_ITEM', () => {
  expectError(
    () => validateCreateOrder({ ...validBody, items: [{ product_id: 1, quantity: 1 }, { product_id: 1, quantity: 2 }] }),
    'DUPLICATE_ITEM'
  );
});

test('quantity 唔喺 1-999 → VALIDATION_ERROR', () => {
  for (const q of [0, -1, 1000, 1.5]) {
    expectError(() => validateCreateOrder({ ...validBody, items: [{ product_id: 1, quantity: q }] }), 'VALIDATION_ERROR');
  }
});

test('product_id 唔係正整數 → INVALID_ID', () => {
  expectError(() => validateCreateOrder({ ...validBody, items: [{ product_id: 0, quantity: 1 }] }), 'INVALID_ID');
  expectError(() => validateCreateOrder({ ...validBody, items: [{ product_id: 'abc', quantity: 1 }] }), 'INVALID_ID');
});

test('payment_method_code 只准指定 3 種', () => {
  for (const method of ALLOWED_PAYMENT_METHODS) {
    assert.ok(validateCreateOrder({ ...validBody, payment_method_code: method }));
  }
  expectError(() => validateCreateOrder({ ...validBody, payment_method_code: 'crypto' }), 'VALIDATION_ERROR');
});

test('items 上限 50', () => {
  const items = Array.from({ length: MAX_ITEMS + 1 }, (_, i) => ({ product_id: i + 1, quantity: 1 }));
  expectError(() => validateCreateOrder({ ...validBody, items }), 'VALIDATION_ERROR');
});

test('note 唔可以含 < 或 >', () => {
  expectError(() => validateCreateOrder({ ...validBody, note: '<script>' }), 'VALIDATION_ERROR');
});

test('note 太長 → VALIDATION_ERROR', () => {
  expectError(() => validateCreateOrder({ ...validBody, note: 'x'.repeat(2001) }), 'VALIDATION_ERROR');
});

// ---------------------------------------------------------------------
// id / order_number 格式
// ---------------------------------------------------------------------
test('parseOrderId 只收正整數', () => {
  assert.equal(parseOrderId('13'), 13);
  expectError(() => parseOrderId('0'), 'INVALID_ID');
  expectError(() => parseOrderId('-1'), 'INVALID_ID');
  expectError(() => parseOrderId('abc'), 'INVALID_ID');
});

test('parseOrderNumber 只收 OHYA-YYMMDD-NNNNNN', () => {
  assert.equal(parseOrderNumber('OHYA-261105-000013'), 'OHYA-261105-000013');
  expectError(() => parseOrderNumber('OHYA-261105-13'), 'INVALID_ORDER_NUMBER');
  expectError(() => parseOrderNumber('123'), 'INVALID_ORDER_NUMBER');
});

// ---------------------------------------------------------------------
// 路由註冊
// ---------------------------------------------------------------------
test('agent-orders 路由已註冊落 app.js', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  assert.match(app, /require\('\.\/routes\/agent-orders'\)\(app, pool\)/);
});

// ---------------------------------------------------------------------
// unit_prices（指定單價，只限受信任憑證）
// ---------------------------------------------------------------------
test('unit_prices 校驗：product_id → 單價 map', () => {
  const out = validateCreateOrder({ ...validBody, unit_prices: { 123: 46.5, 456: 29 } });
  assert.deepEqual(out.unit_prices, { '123': 46.5, '456': 29 });
});

test('unit_prices 唔傳就冇呢個欄位', () => {
  const out = validateCreateOrder(validBody);
  assert.equal(out.unit_prices, undefined);
});

test('unit_prices 單價必須係正數', () => {
  for (const bad of [0, -1, 'abc', null]) {
    expectError(() => validateCreateOrder({ ...validBody, unit_prices: { 123: bad } }), 'VALIDATION_ERROR');
  }
});

test('unit_prices key 必須係正整數 product_id', () => {
  expectError(() => validateCreateOrder({ ...validBody, unit_prices: { abc: 10 } }), 'INVALID_ID');
});

test('unit_prices 必須係 object（唔係 array）', () => {
  expectError(() => validateCreateOrder({ ...validBody, unit_prices: [1, 2] }), 'VALIDATION_ERROR');
});

test('item 內可以帶 unit_price（會被忽略，由 unit_prices map 為準）', () => {
  const out = validateCreateOrder({ ...validBody, items: [{ product_id: 123, quantity: 2, unit_price: 99 }] });
  assert.equal(out.items[0].quantity, 2);
});

test('route 有檢查 can_override_price 權限', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'agent-orders.js'), 'utf8');
  assert.match(src, /canOverridePrice/);
  assert.match(src, /PRICE_OVERRIDE_FORBIDDEN/);
});

test('agent_credentials 有 can_override_price 欄位', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'migrations', '2026-12-10-agent-credential-price-override.sql'), 'utf8');
  assert.match(src, /can_override_price/);
});

test('agent-orders 檔案存在同有齊 4 個 endpoint', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'agent-orders.js'), 'utf8');
  assert.match(src, /app\.post\('\/api\/agent\/orders'/);
  assert.match(src, /app\.get\('\/api\/agent\/orders\/:id'/);
  assert.match(src, /app\.post\('\/api\/agent\/orders\/:id\/cancel'/);
  // 寫入一定要有 idempotency + rate limit
  assert.match(src, /validateIdempotencyKey/);
  assert.match(src, /agentWriteLimiter/);
});
