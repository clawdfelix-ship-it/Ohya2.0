'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateOrderCreate } = require('../lib/agentOrderValidation');

const base = () => ({
  contact_name: '陳大文',
  contact_phone: '91234567',
  contact_address: '香港中環 1 號',
  payment_method_code: 'fps',
  items: [{ product_id: 7, quantity: 2 }],
});

test('正規化有效 input', () => {
  const out = validateOrderCreate(base());
  assert.equal(out.contact_name, '陳大文');
  assert.equal(out.note, null);
  assert.equal(out.customer_email, null);
  assert.deepEqual(out.items, [{ product_id: 7, quantity: 2 }]);
});

test('修剪文字欄位、接受可選 email', () => {
  const out = validateOrderCreate({ ...base(), contact_name: '  阿明  ', customer_email: ' Buyer@Example.com ' });
  assert.equal(out.contact_name, '阿明');
  assert.equal(out.customer_email, 'Buyer@Example.com');
});

test('缺必要欄位回 VALIDATION_ERROR 帶 fields', () => {
  const body = base(); delete body.contact_phone;
  assert.throws(() => validateOrderCreate(body), (e) => e.status === 422 && e.code === 'VALIDATION_ERROR' && e.fields.includes('contact_phone'));
});

test('未知欄位回 UNKNOWN_FIELDS', () => {
  assert.throws(() => validateOrderCreate({ ...base(), total_amount: 1 }), (e) => e.code === 'UNKNOWN_FIELDS');
});

test('重複 product_id 回 DUPLICATE_ITEM', () => {
  assert.throws(() => validateOrderCreate({ ...base(), items: [{ product_id: 7, quantity: 1 }, { product_id: 7, quantity: 1 }] }), (e) => e.code === 'DUPLICATE_ITEM');
});

test('不支援付款方式回 VALIDATION_ERROR', () => {
  assert.throws(() => validateOrderCreate({ ...base(), payment_method_code: 'crypto' }), (e) => e.code === 'VALIDATION_ERROR');
});

test('items 數量越界回 VALIDATION_ERROR', () => {
  assert.throws(() => validateOrderCreate({ ...base(), items: [] }), (e) => e.code === 'VALIDATION_ERROR');
  assert.throws(() => validateOrderCreate({ ...base(), items: [{ product_id: 7, quantity: 0 }] }), (e) => e.code === 'VALIDATION_ERROR');
});

test('note 唔准含尖括號', () => {
  assert.throws(() => validateOrderCreate({ ...base(), note: '<b>x</b>' }), (e) => e.code === 'VALIDATION_ERROR');
});
