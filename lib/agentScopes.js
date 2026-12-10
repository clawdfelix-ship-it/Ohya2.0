'use strict';

// 中央 scope 註冊表：products scope 沿用 agentProductValidation 做單一來源（避免兩份清單走音），
// 另外加入 orders scope。任何 agent 憑證可用嘅 scope 都要喺呢度出現。
const { PRODUCT_SCOPES, ALL_PRODUCT_SCOPES } = require('./agentProductValidation');

const ORDERS_SCOPES = {
  read: 'orders:read',
  write: 'orders:write',
};

const ALL_AGENT_SCOPES = [...ALL_PRODUCT_SCOPES, ...Object.values(ORDERS_SCOPES)];

module.exports = { PRODUCT_SCOPES, ORDERS_SCOPES, ALL_AGENT_SCOPES };
