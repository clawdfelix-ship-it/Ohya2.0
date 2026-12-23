#!/usr/bin/env node
'use strict';
/**
 * mzakka-reviews-daily-load.js
 *
 * 每日流程 第 3 步：把已翻譯嘅評論寫入 products 嘅 product_reviews。
 *  - 用 placeholder 系統用戶（username=mzakka_reviews，author 顯示「顧客評價」）
 *  - status='approved'、is_verified=false、created_at=原文日期（保留時間線）
 *  - 以 mzakka_review_imports.source_key 去重，永不重複匯入
 *  - 匯入後更新 products.average_rating / review_count
 *
 * 輸入：worklist JSON（同 prepare 輸出格式，但每則要有 `zh` 欄）
 * Usage: node scripts/mzakka-reviews-daily-load.js [--in path] [--apply]
 */
const fs = require('node:fs');
const { Pool } = require('pg');

function argOf(n, d) { const i = process.argv.indexOf(n); return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : d; }
const INPUT = argOf('--in', '/tmp/ohyadb/mzakka-reviews-zh.json');
const APPLY = process.argv.includes('--apply');
const PLACEHOLDER_USER = 'mzakka_reviews';

const dbUrl = (process.env.DATABASE_URL || '').trim() || fs.readFileSync('/tmp/pgurl.txt', 'utf8').trim();

const DDL = `
CREATE TABLE IF NOT EXISTS mzakka_review_imports (
  id SERIAL PRIMARY KEY,
  source_key TEXT UNIQUE NOT NULL,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  review_id INTEGER REFERENCES product_reviews(id) ON DELETE SET NULL,
  imported_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_mzakka_review_imports_product ON mzakka_review_imports(product_id);
`;

function toTs(date) {
  const d = String(date).replace(/\//g, '-');
  return `${d}T12:00:00+08:00`;
}

(async () => {
  const data = JSON.parse(fs.readFileSync(INPUT, 'utf8'));
  const items = data.items || [];
  const allReviews = items.flatMap((it) => it.reviews.map((r) => ({ ...r, itemId: it.itemId, productId: it.productId })));
  const withZh = allReviews.filter((r) => r.zh && String(r.zh).trim());
  console.log(`輸入: ${items.length} 件商品, ${allReviews.length} 則, 其中有譯文 ${withZh.length} 則`);
  if (!withZh.length) { console.log('冇任何譯文，結束。'); return; }

  const pool = new Pool({ connectionString: dbUrl, ssl: { rejectUnauthorized: false }, max: 3 });
  const q = (s, p = []) => pool.query(s, p);

  if (!APPLY) {
    const { rows } = await q(`SELECT id FROM users WHERE username=$1`, [PLACEHOLDER_USER]).catch(() => ({ rows: [] }));
    console.log(`DRY RUN — placeholder 用戶${rows.length ? '已存在 id=' + rows[0].id : '未建立（--apply 時建立）'}`);
    items.forEach((it) => console.log(`  ${it.itemId} → product ${it.productId}: ${it.reviews.filter((r) => r.zh).length} 則`));
    console.log('（DRY RUN，未寫入。加 --apply 才真正匯入）');
    await pool.end();
    return;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(DDL);

    // placeholder 用戶
    await client.query(
      `INSERT INTO users (username, first_name, password_hash, is_active, is_verified, is_admin)
       VALUES ($1, '顧客評價', '!locked', false, false, false)
       ON CONFLICT (username) DO NOTHING`, [PLACEHOLDER_USER]);
    const { rows: u } = await client.query(`SELECT id FROM users WHERE username=$1`, [PLACEHOLDER_USER]);
    const userId = u[0].id;
    console.log(`placeholder 用戶 id=${userId}`);

    let inserted = 0, skipped = 0;
    const touchedProducts = new Set();
    for (const it of items) {
      for (const r of it.reviews) {
        if (!r.zh || !String(r.zh).trim()) continue;
        const dup = await client.query(`SELECT 1 FROM mzakka_review_imports WHERE source_key=$1`, [r.key]);
        if (dup.rows.length) { skipped++; continue; }
        const { rows: rv } = await client.query(
          `INSERT INTO product_reviews (product_id, user_id, rating, title, content, images, is_verified, status, created_at)
           VALUES ($1,$2,$3,NULL,$4,NULL,false,'approved',$5) RETURNING id`,
          [it.productId, userId, Math.max(1, Math.min(5, Number(r.rating) || 5)), String(r.zh).trim(), toTs(r.date)]);
        await client.query(
          `INSERT INTO mzakka_review_imports (source_key, product_id, item_id, review_id)
           VALUES ($1,$2,$3,$4) ON CONFLICT (source_key) DO NOTHING`,
          [r.key, it.productId, it.itemId, rv[0].id]);
        inserted++;
        touchedProducts.add(it.productId);
      }
    }

    // 更新 products 統計（approved）
    for (const pid of touchedProducts) {
      const { rows } = await client.query(
        `SELECT COUNT(*)::int c, COALESCE(ROUND(AVG(rating)::numeric,1),0) a
           FROM product_reviews WHERE product_id=$1 AND status='approved'`, [pid]);
      await client.query(`UPDATE products SET average_rating=$1, review_count=$2, updated_at=NOW() WHERE id=$3`,
        [rows[0].a, rows[0].c, pid]);
    }

    await client.query('COMMIT');
    console.log(`COMMITTED ✅ 新增 ${inserted} 則，跳過重複 ${skipped} 則，更新 ${touchedProducts.size} 件商品統計`);
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('ROLLBACK:', e.message);
    throw e;
  } finally {
    client.release();
    await pool.end();
  }
})().catch((e) => { console.error(e); process.exit(1); });
