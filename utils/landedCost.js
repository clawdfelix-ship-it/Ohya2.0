/**
 * 到岸成本模型（landed cost）— 單一真相源
 * ---------------------------------------------
 * Felix 2026-12-03 訂：毛利計算要扣埋「日本 → 香港」運費，
 * 運費 = **貨品成本的 10%**（成本加成，唔係售價加成）。
 *
 * 為咩獨立一個檔案：
 *   - 成本同匯率之前已經有兩個相反 convention 鬧過（見 utils/currency.js 註釋），
 *     呢度再唔統一就會第三次出事。
 *   - 運費率要可調（app_settings），唔可以 hardcode 喺各個查詢入面。
 *
 * 計算鏈（全部經呢個 module，唔准各處手寫）：
 *   貨品成本 (HKD)  →  × shipping.cost_rate_pct  →  運費 (HKD)
 *   收入 (HKD) − 貨品成本 − 運費 = 淨利
 *
 * 注意：售價本身已經係港幣，唔經匯率換算。
 */

const DEFAULT_SHIPPING_COST_RATE_PCT = 10;

/** 運費率（百分比）→ 小數。10 → 0.1 */
function pctToRate(pct) {
  // ⚠️ null/undefined/'' 唔可以當 0（Number(null) === 0 會漏過），
  //    0 本身係合法值（免運費），所以要分開處理。
  if (pct === null || pct === undefined || pct === '') {
    return DEFAULT_SHIPPING_COST_RATE_PCT / 100;
  }
  const n = Number(pct);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_SHIPPING_COST_RATE_PCT / 100;
  return n / 100;
}

/**
 * 日本 → 香港 運費 = 貨品成本 × 運費率
 * @param {number} costHkd 貨品成本（港幣）
 * @param {number} ratePct 運費率（百分比，預設 10）
 */
function shippingCostFromCost(costHkd, ratePct = DEFAULT_SHIPPING_COST_RATE_PCT) {
  const c = Number(costHkd);
  if (!Number.isFinite(c) || c <= 0) return 0;
  return Math.round(c * pctToRate(ratePct) * 100) / 100;
}

/**
 * 一行商品嘅完整損益
 * @param {object} o
 * @param {number} o.qty 件數
 * @param {number} o.unitPriceHkd 售價（每件，港幣）
 * @param {number} o.unitCostHkd 貨品成本（每件，港幣）
 * @param {number} o.ratePct 運費率（百分比）
 */
function lineProfit({ qty, unitPriceHkd, unitCostHkd, ratePct = DEFAULT_SHIPPING_COST_RATE_PCT }) {
  const q = Number(qty) || 0;
  const price = Number(unitPriceHkd) || 0;
  const cost = Number(unitCostHkd) || 0;
  const revenue = price * q;
  const goodsCost = cost * q;
  const shipping = shippingCostFromCost(goodsCost, ratePct);
  const grossProfit = revenue - goodsCost;
  const netProfit = grossProfit - shipping;
  return {
    qty: q,
    unitPriceHkd: price,
    unitCostHkd: cost,
    revenue: Math.round(revenue * 100) / 100,
    goodsCost: Math.round(goodsCost * 100) / 100,
    shipping: shipping,
    grossProfit: Math.round(grossProfit * 100) / 100,
    netProfit: Math.round(netProfit * 100) / 100,
    grossMarginPct: revenue > 0 ? (grossProfit / revenue) * 100 : null,
    netMarginPct: revenue > 0 ? (netProfit / revenue) * 100 : null,
  };
}

/**
 * 多行合計
 * @param {Array} lines lineProfit() 嘅結果陣列
 */
function summarise(lines) {
  const acc = { revenue: 0, goodsCost: 0, shipping: 0, grossProfit: 0, netProfit: 0, qty: 0 };
  for (const l of lines) {
    acc.revenue += l.revenue;
    acc.goodsCost += l.goodsCost;
    acc.shipping += l.shipping;
    acc.grossProfit += l.grossProfit;
    acc.netProfit += l.netProfit;
    acc.qty += l.qty;
  }
  const r2 = (n) => Math.round(n * 100) / 100;
  return {
    qty: acc.qty,
    revenue: r2(acc.revenue),
    goodsCost: r2(acc.goodsCost),
    shipping: r2(acc.shipping),
    grossProfit: r2(acc.grossProfit),
    netProfit: r2(acc.netProfit),
    grossMarginPct: acc.revenue > 0 ? (acc.grossProfit / acc.revenue) * 100 : null,
    netMarginPct: acc.revenue > 0 ? (acc.netProfit / acc.revenue) * 100 : null,
  };
}

/**
 * 從 app_settings 讀運費率（DB > 預設）
 * key: shipping.cost_rate_pct（百分比數字，例如 10）
 */
async function getShippingRatePct(pool, { key = 'shipping.cost_rate_pct', fallback = DEFAULT_SHIPPING_COST_RATE_PCT } = {}) {
  try {
    const { getSetting } = require('./settings');
    const row = await getSetting(pool, key);
    const n = Number(row && row.value);
    if (Number.isFinite(n) && n >= 0) return n;
    return fallback;
  } catch (_) {
    return fallback;
  }
}

module.exports = {
  DEFAULT_SHIPPING_COST_RATE_PCT,
  pctToRate,
  shippingCostFromCost,
  lineProfit,
  summarise,
  getShippingRatePct,
};
