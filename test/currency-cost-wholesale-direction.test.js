/**
 * 匯率方向 + 成本／批發價換算鎖死測試
 * ============================================================
 * 背景（2026-12-03 audit）：
 *   全站有 3,152 個 SKU 嘅 `product_skus.cost_price`（HKD）同
 *   `cost_price_jpy`（JPY）換算方向唔一致，導致成本價同真實值差最多 3.55 倍。
 *
 *   根因：代碼庫有兩套相反嘅匯率定義並存
 *     A. utils/currency.js            → HKD per 1 JPY  （0.052）
 *     B. scripts/import-japan-wholesale.js → JPY per 100 HKD（5.3）
 *   兩者混用／寫反方向，就會產出错成本價。
 *
 * 本檔案嘅作用：將「方向」鎖死喺測試裡面，任何人再手寫公式都會測試失敗。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

delete process.env.JPY_HKD_RATE;
const {
  DEFAULT_JPY_HKD_RATE,
  DEFAULT_FX_JPY_PER_100_HKD,
  jpyToHkdRate,
  yenToHkd,
  jpyHkdRatePer100,
  jpyCostToHkd,
  markupMultiplier,
  wholesalePriceFromCost,
} = require('../utils/currency');

// app_settings 嘅預設值
const TIERS = [
  { max_jpy: 1000, multiplier: 1.8 },
  { max_jpy: 3000, multiplier: 1.5 },
  { max_jpy: null, multiplier: 1.3 },
];

// ---------------------------------------------------------------------
// 1. 方向：HKD per 1 JPY
// ---------------------------------------------------------------------
test('jpyToHkdRate 一律係 HKD per 1 JPY（唔係 JPY per 100 HKD）', () => {
  assert.equal(jpyToHkdRate(), 0.052);
  assert.ok(jpyToHkdRate() < 1, '匯率必須 < 1（1 JPY 一定細過 1 HKD）');
});

test('方向鎖死：¥431 換算成本唔可以變成 3 倍以上', () => {
  // 正解：431 JPY ≈ HK$22.41（用 0.052）
  assert.equal(yenToHkd(431), 22.41);
  // 錯方向（除反 / ×100 混用）會得出 2285.30 或 81.32 呢類離譜值
  assert.ok(yenToHkd(431) < 30, '¥431 成本應該係 HK$20-25 區間');
});

test('方向鎖死：¥1747 換算成本唔可以變成 HK$300+', () => {
  // 正解：1747 × 0.052 = 90.84
  assert.equal(yenToHkd(1747), 90.84);
  assert.ok(yenToHkd(1747) < 120, '¥1747 成本應該係 HK$90-95 區間');
});

// ---------------------------------------------------------------------
// 2. 舊式 fx.jpy_hkd（JPY per 100 HKD）換算
// ---------------------------------------------------------------------
test('jpyHkdRatePer100 把 5.3 (JPY per 100 HKD) 換算成 0.053 (HKD per JPY)', () => {
  assert.equal(jpyHkdRatePer100(DEFAULT_FX_JPY_PER_100_HKD), 0.053);
});

test('jpyHkdRatePer100 對無效值退回現行匯率', () => {
  for (const bad of [0, -1, null, undefined, 'abc', NaN]) {
    assert.equal(jpyHkdRatePer100(bad), jpyToHkdRate());
  }
});

test('兩個 convention 換算結果一致（0.052 ≈ 5.3/100）', () => {
  const viaOld = jpyCostToHkd(1000, jpyHkdRatePer100(5.3));
  assert.equal(viaOld, 53);
  // 同一件貨用錯方向就會差 100 倍
  assert.ok(Math.abs(viaOld - 1000 * 5.3) > 4000, '必須防止 jpy × 5.3 咁樣寫');
});

// ---------------------------------------------------------------------
// 3. 成本價
// ---------------------------------------------------------------------
test('jpyCostToHkd 同 yenToHkd 一致', () => {
  assert.equal(jpyCostToHkd(1000), 52);
  assert.equal(jpyCostToHkd(1000, 0.053), 53);
  assert.equal(jpyCostToHkd(0), 0);
  assert.equal(jpyCostToHkd(-5), 0);
  assert.equal(jpyCostToHkd(NaN), 0);
});

// ---------------------------------------------------------------------
// 4. 批發價 tier
// ---------------------------------------------------------------------
test('markupMultiplier 按 JPY 成本分層', () => {
  assert.equal(markupMultiplier(999, TIERS), 1.8);
  assert.equal(markupMultiplier(1000, TIERS), 1.5);
  assert.equal(markupMultiplier(2999, TIERS), 1.5);
  assert.equal(markupMultiplier(3000, TIERS), 1.3);
  assert.equal(markupMultiplier(999999, TIERS), 1.3);
});

test('markupMultiplier 對空 tiers 退回 1', () => {
  assert.equal(markupMultiplier(500, []), 1);
  assert.equal(markupMultiplier(500, null), 1);
});

test('wholesalePriceFromCost = 成本 × tier，四捨五入 2 位', () => {
  // ¥431 → 成本 22.84 (0.053) → ×1.8 = 41.112 → 41.11
  assert.equal(wholesalePriceFromCost(22.84, 431, TIERS), 41.11);
  // ¥1747 → 成本 92.59 → ×1.5 = 138.885 → 138.89
  assert.equal(wholesalePriceFromCost(92.59, 1747, TIERS), 138.89);
  // ¥485 → 成本 25.71 → ×1.8 = 46.278 → 46.28
  assert.equal(wholesalePriceFromCost(25.71, 485, TIERS), 46.28);
});

test('wholesalePriceFromCost 對無效成本回 null', () => {
  assert.equal(wholesalePriceFromCost(0, 431, TIERS), null);
  assert.equal(wholesalePriceFromCost(-1, 431, TIERS), null);
  assert.equal(wholesalePriceFromCost(null, 431, TIERS), null);
});

// ---------------------------------------------------------------------
// 5. 端到端方向一致性（最重要嘅防回歸）
// ---------------------------------------------------------------------
test('端到端：成本價同批發價用同一個匯率，唔會出現 100 倍落差', () => {
  const costJpy = 1000;
  const costHkd = jpyCostToHkd(costJpy, jpyHkdRatePer100(5.3));
  const ws = wholesalePriceFromCost(costHkd, costJpy, TIERS);
  assert.equal(costHkd, 53);
  // ¥1000 剛好唔係 <1000，所以落入 ×1.5 層：53 × 1.5 = 79.5
  assert.equal(ws, 79.5);
  // 如果成本同批發各自用唔同 convention，呢個比例會離譜
  assert.ok(ws / costHkd > 1.4 && ws / costHkd < 1.6);
});

test('端到端：成本 < 批發價 < 合理範圍（零售唔應嚴重虧損）', () => {
  for (const jpy of [431, 337, 1747, 485, 448, 346, 1000, 2999, 3000]) {
    const cost = jpyCostToHkd(jpy, jpyHkdRatePer100(5.3));
    const ws = wholesalePriceFromCost(cost, jpy, TIERS);
    assert.ok(cost > 0, `¥${jpy} 成本應該 > 0`);
    assert.ok(ws > cost, `¥${jpy} 批發價應該 > 成本`);
    assert.ok(ws < cost * 2.0, `¥${jpy} 批發價唔應該超過成本 2 倍`);
  }
});
