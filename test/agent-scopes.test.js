'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ALL_AGENT_SCOPES, ORDERS_SCOPES } = require('../lib/agentScopes');
const { ALL_PRODUCT_SCOPES } = require('../lib/agentProductValidation');
const { hasScope } = require('../lib/agentCredentials');

test('註冊表同時暴露 products 同 orders scope', () => {
  assert.deepEqual(ORDERS_SCOPES, { read: 'orders:read', write: 'orders:write' });
  assert.ok(ALL_AGENT_SCOPES.includes('orders:read'));
  assert.ok(ALL_AGENT_SCOPES.includes('orders:write'));
  for (const scope of ALL_PRODUCT_SCOPES) assert.ok(ALL_AGENT_SCOPES.includes(scope));
});

test('hasScope 只接受已註冊 scope', () => {
  assert.equal(hasScope(['orders:read'], 'orders:read'), true);
  assert.equal(hasScope(['orders:write'], 'orders:read'), false);
  assert.equal(hasScope(['products:read'], 'orders:read'), false);
  assert.equal(hasScope(['orders:read'], 'orders:delete'), false);
  assert.equal(hasScope(null, 'orders:read'), false);
  assert.equal(hasScope(['products:read'], 'products:read'), true);
});
