#!/usr/bin/env node
'use strict';
/**
 * mzakka-reviews-daily-prepare.js
 *
 * 每日流程 第 1 步：揀出今日要翻譯嘅評論（10 件熱門貨 × 每件最多 5 則）。
 *  - 熱門 = 依 data/mzakka-reviews.json 嘅評論數（由多到少）
 *  - 已匯入嘅評論（mzakka_review_imports.source_key）會跳過，唔會重複
 *  - 輸出 worklist JSON（含日文原文 + 未翻譯狀態），供 AI 會話翻譯
 *
 * Usage: node scripts/mzakka-reviews-daily-prepare.js [--products 10] [--per 5] [--out path]
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Pool } = require('pg');

const ROOT = path.join(__dirname, '..');
const SNAPSHOT = path.join(ROOT, 'data', 'mzakka-reviews.json');
function argOf(n, d) { const i = process.argv.indexOf(n); return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : d; }
const MAX_PRODUCTS = Number(argOf('--products', 10)) || 10;
const PER_PRODUCT = Number(argOf('--per', 5)) || 5;
const OUT = argOf('--out', '/tmp/ohyadb/mzakka-reviews-worklist.json');

const dbUrl = (process.env.DATABASE_URL || '').trim() || fs.readFileSync('/tmp/pgurl.txt', 'utf8').trim();

function sourceKey(itemId, r) {
  return crypto.createHash('sha1').update(`${itemId}|${r.date}|${r.author}|${r.body}`).digest('hex');
}

(async () => {
  const snap = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8'));
  const pool = new Pool({ connectionString: dbUrl, ssl: { rejectUnauthorized: false }, max: 3 });
  const q = (s, p = []) => pool.query(s, p);

  // slug -> product id
  const { rows: prods } = await q(
    `SELECT id, slug FROM products WHERE slug LIKE 'mzakka-%' AND status='active'`);
  const pidBySlug = new Map(prods.map((r) => [r.slug, r.id]));

  // 已匯入嘅 source_key
  let imported = new Set();
  try {
    const { rows } = await q(`SELECT source_key FROM mzakka_review_imports`);
    imported = new Set(rows.map((r) => r.source_key));
  } catch (e) {
    if (e.code !== '42P01') throw e; // 42P01 = undefined_table（首次執行）
    console.error('（提示）mzakka_review_imports 未建立，當作全部未匯入');
  }

  const picked = [];
  let considered = 0;
  for (const it of snap.items) {
    if (picked.length >= MAX_PRODUCTS) break;
    const productId = pidBySlug.get(it.slug);
    if (!productId) continue;
    const pending = it.reviews.filter((r) => !imported.has(sourceKey(it.itemId, r)));
    if (!pending.length) continue;
    considered++;
    picked.push({
      itemId: it.itemId,
      slug: it.slug,
      productId,
      totalReviews: it.reviews.length,
      pendingReviews: pending.length,
      reviews: pending.slice(0, PER_PRODUCT).map((r) => ({
        key: sourceKey(it.itemId, r),
        date: r.date,
        rating: r.rating,
        author: r.author,
        ja: r.body,
      })),
    });
  }

  const list = { generatedAt: new Date().toISOString(), maxProducts: MAX_PRODUCTS, perProduct: PER_PRODUCT, items: picked };
  fs.writeFileSync(OUT, JSON.stringify(list, null, 2));

  const total = picked.reduce((s, p) => s + p.reviews.length, 0);
  console.log(`已揀: ${picked.length} 件商品, ${total} 則評論（已匯入累計 ${imported.size} 則）`);
  picked.forEach((p) => console.log(`  ${p.itemId} (${p.slug}) — 今次 ${p.reviews.length}/${p.pendingReviews}（總 ${p.totalReviews}）`));
  console.log(`\nworklist 已寫: ${OUT}`);
  await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
