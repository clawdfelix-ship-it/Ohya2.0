/**
 * 到岸成本（landed cost）模型測試
 * ============================================================
 * Felix 2026-12-03 訂：日本 → 香港 運費 = 貨品成本 × 10%。
 * 呢個係成本加成，唔係售價加成 —— 一定要鎖死，唔好整錯。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_SHIPPING_COST_RATE_PCT,
  pctToRate,
  shippingCostFromCost,
  lineProfit,
  summarise,
} = require('../utils/landedCost');

test('預設運費率係 10%', () => {
  assert.equal(DEFAULT_SHIPPING_COST_RATE_PCT, 10);
});

test('pctToRate：百分比 → 小數', () => {
  assert.equal(pctToRate(10), 0.1);
  assert.equal(pctToRate(20), 0.2);
  assert.equal(pctToRate(0), 0);
});

test('pctToRate 對無效值退回預設 10%', () => {
  for (const bad of [null, undefined, 'abc', NaN, -1]) {
    assert.equal(pctToRate(bad), 0.1);
  }
});

test('pctToRate(0) 保留 0（免運費係合法設定，唔當無效值）', () => {
  assert.equal(pctToRate(0), 0);
});

test('運費 = 成本 × 10%（成本加成，唔係售價加成）', () => {
  assert.equal(shippingCostFromCost(1000), 100);
  assert.equal(shippingCostFromCost(6810.60), 681.06);
  assert.equal(shippingCostFromCost(5187.57), 518.76); // #13 貨品成本
  assert.equal(shippingCostFromCost(1617.03), 161.70); // #14 貨品成本
});

test('運費對無效成本回 0', () => {
  assert.equal(shippingCostFromCost(0), 0);
  assert.equal(shippingCostFromCost(-5), 0);
  assert.equal(shippingCostFromCost(null), 0);
  assert.equal(shippingCostFromCost(NaN), 0);
});

test('運費率可調', () => {
  assert.equal(shippingCostFromCost(1000, 20), 200);
  assert.equal(shippingCostFromCost(1000, 5), 50);
});

test('lineProfit：收入 − 成本 − 運費 = 淨利', () => {
  const l = lineProfit({ qty: 3, unitPriceHkd: 35.36, unitCostHkd: 40.97 });
  assert.equal(l.revenue, 106.08);
  assert.equal(l.goodsCost, 122.91);
  assert.equal(l.shipping, 12.29);
  assert.equal(l.grossProfit, -16.83);
  assert.equal(l.netProfit, -29.12);
  assert.ok(l.netMarginPct < 0);
});

test('lineProfit：正常毛利行（#14 電動吸淫鳴器）', () => {
  const l = lineProfit({ qty: 3, unitPriceHkd: 858, unitCostHkd: 539.01 });
  assert.equal(l.revenue, 2574);
  assert.equal(l.goodsCost, 1617.03);
  assert.equal(l.shipping, 161.7);
  assert.equal(l.grossProfit, 956.97);
  assert.equal(l.netProfit, 795.27);
  assert.ok(Math.abs(l.netMarginPct - 30.9) < 0.1);
});

test('lineProfit 對零價唔會 NaN', () => {
  const l = lineProfit({ qty: 2, unitPriceHkd: 0, unitCostHkd: 10 });
  assert.equal(l.revenue, 0);
  assert.equal(l.grossMarginPct, null);
  assert.equal(l.netMarginPct, null);
});

test('summarise：多行合計', () => {
  const lines = [
    lineProfit({ qty: 3, unitPriceHkd: 35.36, unitCostHkd: 40.97 }),
    lineProfit({ qty: 2, unitPriceHkd: 100, unitCostHkd: 50 }),
  ];
  const s = summarise(lines);
  assert.equal(s.qty, 5);
  assert.equal(s.revenue, 306.08);
  assert.equal(s.goodsCost, 222.91);
  assert.equal(s.shipping, 22.29);
  assert.equal(s.grossProfit, 83.17);
  assert.equal(s.netProfit, 60.88);
});

test('關鍵方向鎖死：運費係按「成本」計，唔係按「收入」計', () => {
  // 售價遠高過成本時，如果錯用收入 × 10% 會差好多
  const l = lineProfit({ qty: 1, unitPriceHkd: 500, unitCostHkd: 100 });
  assert.equal(l.shipping, 10); // 成本 100 × 10%
  assert.notEqual(l.shipping, 50); // 唔應該係收入 500 × 10%
});

test('毛利一定 >= 淨利（運費只會拉低）', () => {
  for (const c of [10, 100, 1000]) {
    const l = lineProfit({ qty: 1, unitPriceHkd: 500, unitCostHkd: c });
    assert.ok(l.netProfit <= l.grossProfit);
    assert.ok(l.netProfit <= l.revenue);
  }
});
