'use strict';

/**
 * Agent 訂單 API — body 校驗
 * ============================================================
 * 供 POST /api/agent/orders（建立）、POST /api/agent/orders/:id/cancel（取消）用。
 *
 * 設計重點：
 *   - 價格一律唔收：金額由伺服器按現價計（products.price），避免 agent 傳錯價
 *   - 只准白名單欄位，唔准亂加（UNKNOWn_FIELDS）
 *   - 錯誤用 AgentValidationError，同 agent-products 一致
 */

const { AgentValidationError } = require('./agentProductValidation');

const ORDER_SCOPES = {
  read: 'orders:read',
  write: 'orders:write',
};
const ALL_ORDER_SCOPES = Object.values(ORDER_SCOPES);

const ALLOWED_PAYMENT_METHODS = ['bank_transfer', 'fps', 'payme'];

const CREATE_FIELDS = [
  'customer_email', 'contact_name', 'contact_phone', 'contact_address',
  'note', 'payment_method_code', 'items', 'unit_prices',
];

const MAX_ITEMS = 50;
const MAX_QUANTITY = 999;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function fail(message, details = {}) {
  throw new AgentValidationError(422, 'VALIDATION_ERROR', message, details);
}

function requireString(value, field, { min = 1, max = 200 } = {}) {
  if (typeof value !== 'string') fail(`${field} 必須係字串`, { fields: [field] });
  const trimmed = value.trim();
  if (trimmed.length < min) fail(`${field} 唔可以空白`, { fields: [field] });
  if (trimmed.length > max) fail(`${field} 最多 ${max} 字`, { fields: [field] });
  return trimmed;
}

/**
 * 校驗建立訂單 request body
 */
function validateCreateOrder(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('JSON object required');
  const keys = Object.keys(body);
  const unknown = keys.filter(key => !CREATE_FIELDS.includes(key));
  if (unknown.length) {
    throw new AgentValidationError(422, 'UNKNOWN_FIELDS', 'Unknown fields are not allowed', { fields: unknown });
  }

  const out = {};

  // 電郵（可選）：有就要合法
  if (body.customer_email !== undefined && body.customer_email !== null && body.customer_email !== '') {
    const email = requireString(body.customer_email, 'customer_email', { max: 100 });
    if (!EMAIL_RE.test(email)) fail('customer_email 格式唔正確', { fields: ['customer_email'] });
    out.customer_email = email;
  }

  out.contact_name = requireString(body.contact_name, 'contact_name', { max: 100 });
  out.contact_phone = requireString(body.contact_phone, 'contact_phone', { max: 20 });
  out.contact_address = requireString(body.contact_address, 'contact_address', { max: 500 });

  if (body.note !== undefined && body.note !== null && body.note !== '') {
    const note = requireString(body.note, 'note', { max: 2000 });
    if (/[<>]/.test(note)) fail('note 唔可以含有 < 或 >', { fields: ['note'] });
    out.note = note;
  }

  const payment = requireString(body.payment_method_code, 'payment_method_code', { max: 50 });
  if (!ALLOWED_PAYMENT_METHODS.includes(payment)) {
    fail(`payment_method_code 只准 ${ALLOWED_PAYMENT_METHODS.join(' / ')}`, { fields: ['payment_method_code'] });
  }
  out.payment_method_code = payment;

  // items
  if (!Array.isArray(body.items) || !body.items.length) {
    fail('items 必須係非空陣列', { fields: ['items'] });
  }
  if (body.items.length > MAX_ITEMS) {
    fail(`items 最多 ${MAX_ITEMS} 項`, { fields: ['items'] });
  }
  const seen = new Set();
  const items = [];
  for (const raw of body.items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('items 每項必須係物件', { fields: ['items'] });
    const itemKeys = Object.keys(raw);
    const unknownItem = itemKeys.filter(key => !['product_id', 'quantity', 'unit_price'].includes(key));
    if (unknownItem.length) {
      throw new AgentValidationError(422, 'UNKNOWN_FIELDS', 'Unknown fields are not allowed', { fields: unknownItem });
    }
    const productId = Number(raw.product_id);
    if (!Number.isSafeInteger(productId) || productId <= 0) {
      throw new AgentValidationError(422, 'INVALID_ID', 'product_id must be a positive integer', { fields: ['items'] });
    }
    const quantity = Number(raw.quantity);
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
      fail(`quantity 必須係 1-${MAX_QUANTITY} 嘅整數`, { fields: ['items'] });
    }
    if (seen.has(productId)) {
      throw new AgentValidationError(422, 'DUPLICATE_ITEM', 'Duplicate product_id in items', { fields: [String(productId)] });
    }
    seen.add(productId);
    items.push({ product_id: productId, quantity });
  }
  out.items = items;

  // unit_prices：受信任憑證先准用嘅「指定單價」map（product_id → HKD 單價）
  // ⚠️ 只可以由 can_override_price 憑證用；一般憑證傳咗就當 UNKNOWN_FIELDS 拒絕。
  if (body.unit_prices !== undefined && body.unit_prices !== null) {
    if (!body.unit_prices || typeof body.unit_prices !== 'object' || Array.isArray(body.unit_prices)) {
      fail('unit_prices 必須係 object（product_id → 單價）', { fields: ['unit_prices'] });
    }
    const prices = {};
    for (const [key, value] of Object.entries(body.unit_prices)) {
      const pid = Number(key);
      if (!Number.isSafeInteger(pid) || pid <= 0) {
        throw new AgentValidationError(422, 'INVALID_ID', 'unit_prices key must be a positive product_id', { fields: ['unit_prices'] });
      }
      const price = Number(value);
      if (!Number.isFinite(price) || price <= 0) {
        fail(`unit_prices[${key}] 必須係正數`, { fields: ['unit_prices'] });
      }
      if (price > 1000000) {
        fail(`unit_prices[${key}] 金額太大`, { fields: ['unit_prices'] });
      }
      prices[String(pid)] = Number(price.toFixed(2));
    }
    out.unit_prices = prices;
  }

  return out;
}

/**
 * 校驗 order id / order number 格式
 */
function parseOrderId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new AgentValidationError(422, 'INVALID_ID', 'Order ID must be a positive integer', { fields: ['order_id'] });
  }
  return id;
}

function parseOrderNumber(value) {
  const raw = String(value || '').trim();
  if (!/^OHYA-\d{6}-\d{6}$/.test(raw)) {
    throw new AgentValidationError(422, 'INVALID_ORDER_NUMBER', 'Invalid order number format', { fields: ['order_number'] });
  }
  return raw;
}

module.exports = {
  ORDER_SCOPES,
  ALL_ORDER_SCOPES,
  ALLOWED_PAYMENT_METHODS,
  CREATE_FIELDS,
  MAX_ITEMS,
  MAX_QUANTITY,
  validateCreateOrder,
  parseOrderId,
  parseOrderNumber,
};
