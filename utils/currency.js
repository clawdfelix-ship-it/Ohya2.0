/**
 * 貨幣換算（單一真相源）
 * ---------------------------------------------
 * 上游 mzakka 商品價格係日元（JPY）。本店以港幣（HKD）標價：
 *   - DB products.price            單位 = HKD 元（DECIMAL）
 *   - 前台 storefront product.price 單位 = HKD 仙（cents，HKD 元 × 100）
 *
 * 匯率優先序：DB app_settings.jpy_hkd_rate（後台可一鍵更新）
 *          > env JPY_HKD_RATE
 *          > 預設 0.052（100 円 ≈ HK$5.2）
 *
 * ★ 方向約定（2026-12-03 統一，唔好再改）★
 * ---------------------------------------------
 * 本檔案嘅 `jpyToHkdRate()` 一律係 **HKD per 1 JPY**（即 0.052）。
 * 所有由 JPY 換算 HKD 嘅成本／批發價都必須經 `yenToHkd()` / `jpyCostToHkd()`，
 * 唔准再各自手寫 `jpy / 100 * fx` 或 `jpy * 5.3`——兩個寫法混用會令同一件貨
 * 計出差 3.55 倍嘅成本價（2026-12-03 audit 發現 3,152 個 SKU 受影響）。
 *
 *   app_settings.fx.jpy_hkd = 5.3 係「JPY per 100 HKD」，即 1 HKD = 5.3 JPY，
 *   同一個匯率嘅另一種寫法（0.052 HKD/JPY ≈ 5.3 JPY/100HKD）。
 *   `jpyHkdRatePer100()` 負責做呢個換算，唔准手寫 100 / rate。
 */

const DEFAULT_JPY_HKD_RATE = 0.052;

/**
 * 舊式設定值（app_settings.fx.jpy_hkd）嘅單位係 JPY per 100 HKD，
 * 對應本檔案嘅 HKD per 1 JPY 差 100 倍。呢個係 2026-10-01 import script
 * 用嘅寫法，保留呢個 helper 做單位換算，避免再有人手寫 `/ 100`。
 */
const DEFAULT_FX_JPY_PER_100_HKD = 5.3;

// 後台更新後寫入嘅 runtime 值（由 app 啟動 / admin endpoint 同步）
let runtimeRate = null;

function isValidRate(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0;
}

/** 設定由 DB 載入嘅匯率（null = 清除，退回 env/預設） */
function setRuntimeRate(rate) {
  runtimeRate = isValidRate(rate) ? Number(rate) : null;
}

function getRuntimeRate() {
  return runtimeRate;
}

function jpyToHkdRate() {
  if (isValidRate(runtimeRate)) return runtimeRate;
  const raw = process.env.JPY_HKD_RATE;
  const parsed = raw !== undefined && raw !== '' ? parseFloat(raw) : NaN;
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return DEFAULT_JPY_HKD_RATE;
}

/** 匯率來源：db | env | default */
function jpyToHkdRateSource() {
  if (isValidRate(runtimeRate)) return 'db';
  const raw = process.env.JPY_HKD_RATE;
  const parsed = raw !== undefined && raw !== '' ? parseFloat(raw) : NaN;
  if (Number.isFinite(parsed) && parsed > 0) return 'env';
  return 'default';
}

/** 日元（元）→ 港幣（元），四捨五入到 2 位小數 */
function yenToHkd(yen, rate) {
  const y = Number(yen);
  if (!Number.isFinite(y) || y <= 0) return 0;
  const r = isValidRate(rate) ? Number(rate) : jpyToHkdRate();
  return Math.round(y * r * 100) / 100;
}

/** 日元（元）→ 港幣仙（cents），整數 */
function yenToHkdCents(yen, rate) {
  const y = Number(yen);
  if (!Number.isFinite(y) || y <= 0) return 0;
  const r = isValidRate(rate) ? Number(rate) : jpyToHkdRate();
  return Math.round(y * r * 100);
}

/**
 * 舊式設定值 `app_settings.fx.jpy_hkd` 嘅單位換算。
 * fx.jpy_hkd = 5.3 意思係「1 HKD = 5.3 JPY」（JPY per 100 HKD）。
 * 本檔案統一用 HKD per 1 JPY，所以要 ÷100：5.3 / 100 = 0.053。
 * ⚠️ 唔好手寫 `jpy / 100 * fx`——用呢個 function 就啱。
 */
function jpyHkdRatePer100(fxPer100Hkd) {
  const n = Number(fxPer100Hkd);
  if (!Number.isFinite(n) || n <= 0) return jpyToHkdRate();
  return n / 100;
}

/**
 * 進貨成本價：JPY → HKD。
 * 成本同賣價用同一個匯率來源（jpyToHkdRate()），唔准各自手寫公式。
 */
function jpyCostToHkd(costJpy, rate) {
  return yenToHkd(costJpy, rate);
}

/**
 * 批發價加價倍數（按 JPY 成本分層）。
 * tiers: [{ max_jpy, multiplier }, ...]，max_jpy 為 null = 無上限。
 */
function markupMultiplier(costJpy, tiers) {
  const jpy = Number(costJpy);
  if (!Array.isArray(tiers) || tiers.length === 0) return 1;
  for (const t of tiers) {
    const max = t.max_jpy === null || t.max_jpy === undefined ? null : Number(t.max_jpy);
    if (max === null || jpy < max) return Number(t.multiplier);
  }
  return Number(tiers[tiers.length - 1].multiplier);
}

/**
 * 批發價：HKD 成本 × tier 倍數，四捨五入到 2 位小數。
 */
function wholesalePriceFromCost(costHkd, costJpy, tiers) {
  const cost = Number(costHkd);
  if (!Number.isFinite(cost) || cost <= 0) return null;
  const mult = markupMultiplier(costJpy, tiers);
  return Math.round(cost * mult * 100) / 100;
}

module.exports = {
  DEFAULT_JPY_HKD_RATE,
  DEFAULT_FX_JPY_PER_100_HKD,
  setRuntimeRate,
  getRuntimeRate,
  jpyToHkdRate,
  jpyToHkdRateSource,
  yenToHkd,
  yenToHkdCents,
  jpyHkdRatePer100,
  jpyCostToHkd,
  markupMultiplier,
  wholesalePriceFromCost,
};
