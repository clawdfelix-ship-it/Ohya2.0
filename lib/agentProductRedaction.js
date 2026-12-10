'use strict';

// Agent 對外 API 回應紅action（2026-12-10 Felix 決定 #4：成本價只保留係網站）。
//
// 背景：agent-products 路由用 PRODUCT_COLUMNS / SKU_COLUMNS 原樣輸出，
// 當中帶有成本／批發價。呢啲欄位係內部營運資料，外部 agent（客服憑證）唔可以讀走。
// 公開 storefront API 早已用 utils/publicProductColumns.js 收窄；agent 層而家對齊。
//
// 原則：
//  - DB 欄位照舊 SELECT（內部 PATCH／成本歷史／毛利檢查仍然要用），只係喺「輸出邊界」剝走。
//  - 成本／批發三個欄位永不經 agent API 輸出：cost_price、cost_price_jpy、wholesale_price_hkd。
//  - products 層嘅 cost_price 都剝走。
//  - 唔影響寫入：agent 仍可 PATCH cost（會入 sku_cost_history 內部審計），只係唔會喺回應讀返。
//  - member_price（會員售價）唔係成本，Felix 今次只講成本，故暫時保留，另列決策。

const AGENT_PRODUCT_SENSITIVE_KEYS = Object.freeze([
  'cost_price',
]);

const AGENT_SKU_SENSITIVE_KEYS = Object.freeze([
  'cost_price',
  'cost_price_jpy',
  'wholesale_price_hkd',
]);

function stripKeys(row, keys) {
  if (!row || typeof row !== 'object') return row;
  const out = { ...row };
  for (const key of keys) delete out[key];
  return out;
}

// 剝走單一 products  row 嘅敏感欄位。
function redactAgentProduct(product) {
  return stripKeys(product, AGENT_PRODUCT_SENSITIVE_KEYS);
}

// 剝走單一 product_skus row 嘅敏感欄位。
function redactAgentSku(sku) {
  return stripKeys(sku, AGENT_SKU_SENSITIVE_KEYS);
}

// 喺所有 agent product 回應出口統一套用：
//   { product } / { sku } / { product, skus: [] }
// 冧把處理（idempotency replay 舊 response_body 可能仍帶成本，故出口再剝一次保險）。
function redactAgentProductBody(body) {
  if (!body || typeof body !== 'object') return body;
  const out = { ...body };
  if (out.product) out.product = redactAgentProduct(out.product);
  if (out.sku) out.sku = redactAgentSku(out.sku);
  if (Array.isArray(out.skus)) out.skus = out.skus.map(redactAgentSku);
  return out;
}

module.exports = {
  AGENT_PRODUCT_SENSITIVE_KEYS,
  AGENT_SKU_SENSITIVE_KEYS,
  redactAgentProduct,
  redactAgentSku,
  redactAgentProductBody,
};
