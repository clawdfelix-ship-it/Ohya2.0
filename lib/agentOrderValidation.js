'use strict';

const { AgentValidationError } = require('./agentProductValidation');

const PAYMENT_METHODS = ['bank_transfer', 'fps', 'payme'];
const ALLOWED_FIELDS = ['customer_email', 'contact_name', 'contact_phone', 'contact_address', 'note', 'payment_method_code', 'items'];

function fail(message, fields) {
  throw new AgentValidationError(422, 'VALIDATION_ERROR', message, fields ? { fields } : {});
}

function textField(name, value, { required, max, plain = false }) {
  if (value === undefined || value === null || value === '') {
    if (required) fail(`${name} is required`, [name]);
    return null;
  }
  if (typeof value !== 'string') fail(`${name} must be text`, [name]);
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > max) fail(`${name} must be 1-${max} characters`, [name]);
  const pattern = plain ? /[\u0000-\u001f\u007f<>]/ : /[\u0000-\u001f\u007f]/;
  if (pattern.test(value)) fail(`${name} has invalid characters`, [name]);
  return trimmed;
}

/**
 * 校驗並正規化 agent 建單 body。成功回
 *   { customer_email, contact_name, contact_phone, contact_address, note, payment_method_code, items }
 * 失敗 throw AgentValidationError(422, ...)。
 */
function validateOrderCreate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('JSON object required');

  const unknown = Object.keys(body).filter((key) => !ALLOWED_FIELDS.includes(key));
  if (unknown.length) throw new AgentValidationError(422, 'UNKNOWN_FIELDS', 'Unknown fields are not allowed', { fields: unknown });

  const contact_name = textField('contact_name', body.contact_name, { required: true, max: 100 });
  const contact_phone = textField('contact_phone', body.contact_phone, { required: true, max: 20 });
  const contact_address = textField('contact_address', body.contact_address, { required: true, max: 500 });
  const note = textField('note', body.note, { required: false, max: 2000, plain: true });

  let customer_email = null;
  if (body.customer_email !== undefined && body.customer_email !== null && body.customer_email !== '') {
    if (typeof body.customer_email !== 'string'
        || body.customer_email.length > 100
        || /[\u0000-\u001f\u007f]/.test(body.customer_email)
        || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.customer_email.trim())) {
      fail('customer_email must be a valid email address', ['customer_email']);
    }
    customer_email = body.customer_email.trim();
  }

  const payment_method_code = body.payment_method_code;
  if (!PAYMENT_METHODS.includes(payment_method_code)) fail('payment_method_code is unsupported', ['payment_method_code']);

  if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 50) {
    fail('items must contain 1-50 entries', ['items']);
  }
  const seen = new Set();
  const items = body.items.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('each item must be an object', [`items[${index}]`]);
    const itemUnknown = Object.keys(raw).filter((key) => !['product_id', 'quantity'].includes(key));
    if (itemUnknown.length) throw new AgentValidationError(422, 'UNKNOWN_FIELDS', 'Unknown item fields are not allowed', { fields: itemUnknown });
    if (!Number.isSafeInteger(raw.product_id) || raw.product_id <= 0) fail('product_id must be a positive integer', [`items[${index}].product_id`]);
    if (!Number.isSafeInteger(raw.quantity) || raw.quantity < 1 || raw.quantity > 999) fail('quantity must be an integer 1-999', [`items[${index}].quantity`]);
    if (seen.has(raw.product_id)) throw new AgentValidationError(422, 'DUPLICATE_ITEM', 'Duplicate product_id in items', { fields: [`items[${index}].product_id`] });
    seen.add(raw.product_id);
    return { product_id: raw.product_id, quantity: raw.quantity };
  });

  return { customer_email, contact_name, contact_phone, contact_address, note, payment_method_code, items };
}

module.exports = { validateOrderCreate, PAYMENT_METHODS };
