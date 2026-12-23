#!/usr/bin/env node
'use strict';
/**
 * scrape-mzakka-reviews.js
 *
 * 由 M-ZAKKA 產品頁（item.php）爬取內嵌顧客評論，輸出 JSON 供翻譯／匯入。
 *  - item_id 取自 products.raw_payload->>'id'（大寫，如 M12727）
 *  - 評論區：<div style="border-bottom: solid 2px #E5E5E5;">…
 *      投稿日：YYYY/MM/DD <b>★…</b> / 作者 / 內文
 *  - 純公開 HTML GET（無 key、無 cookie、零 token 成本）
 *  - HTML 快取到 cacheDir，可續傳（重跑只抓未快取者）
 *
 * Usage:
 *   node scripts/scrape-mzakka-reviews.js [--limit N] [--concurrency N] [--out path] [--refresh]
 */
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

const ROOT = path.join(__dirname, '..');
const CACHE_DIR = '/tmp/ohyadb/reviews-cache';
const DEFAULT_OUT = path.join(ROOT, 'data', 'mzakka-reviews.json');

function argOf(name, def) {
  const i = process.argv.indexOf(name);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const LIMIT = Number(argOf('--limit', 0)) || 0;
const CONCURRENCY = Number(argOf('--concurrency', 10)) || 10;
const OUT = argOf('--out', DEFAULT_OUT);
const REFRESH = process.argv.includes('--refresh');

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const dbUrl = (process.env.DATABASE_URL || '').trim() ||
  fs.readFileSync('/tmp/pgurl.txt', 'utf8').trim();

function decode(s) {
  return String(s)
    .replace(/&#9733;/g, '★')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function parseReviews(html) {
  const blocks = String(html).split(/<div style="border-bottom:\s*solid 2px #E5E5E5;">/i).slice(1);
  const out = [];
  for (const b of blocks) {
    const seg = b.split('</div>')[0];
    const dateM = seg.match(/投稿日：\s*(\d{4}\/\d{2}\/\d{2})/);
    if (!dateM) continue;
    const starsM = seg.match(/<b>((?:&#9733;)+)<\/b>/);
    const rating = starsM ? (starsM[1].match(/&#9733;/g) || []).length : 0;
    const afterStars = seg.slice(seg.indexOf('</b>') + 4);
    const authorM = afterStars.match(/^\s*<br\s*\/?>\s*([^<]*?)\s*<br\s*\/?>/);
    const author = authorM ? authorM[1].trim() : '';
    let body = authorM ? afterStars.slice(authorM[0].length) : afterStars;
    body = decode(body)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]*>/g, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    out.push({ date: dateM[1], rating, author: decode(author).trim(), body });
  }
  return out;
}

async function fetchItem(itemId) {
  const file = path.join(CACHE_DIR, `${itemId}.html`);
  if (!REFRESH && fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
  const url = `https://mzakka.com/pc/detail/item.php?item_id=${encodeURIComponent(itemId)}`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'ja-JP,ja;q=0.9,en;q=0.8',
        },
        redirect: 'follow',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.text();
      fs.writeFileSync(file, body);
      return body;
    } catch (e) {
      if (attempt === 3) throw e;
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
}

(async () => {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const pool = new Pool({
    connectionString: dbUrl,
    ssl: /sslmode=(require|verify-ca|verify-full)/i.test(dbUrl) || /neon\.tech/.test(dbUrl)
      ? { rejectUnauthorized: false } : false,
    max: 3,
  });
  let sql = `
    SELECT slug, COALESCE(raw_payload->>'id', upper(substring(slug from '^mzakka-(.+)$'))) AS item_id
      FROM products
     WHERE slug LIKE 'mzakka-%' AND status = 'active'
     ORDER BY id DESC`;
  if (LIMIT) sql += ` LIMIT ${LIMIT}`;
  const { rows } = await pool.query(sql);
  await pool.end();

  const items = rows
    .map((r) => ({ slug: r.slug, itemId: r.item_id }))
    .filter((r) => r.itemId);
  console.log(`products=${items.length} concurrency=${CONCURRENCY} cache=${CACHE_DIR}`);

  const results = [];
  let done = 0, withReviews = 0, totalReviews = 0, errors = 0;
  const t0 = Date.now();
  const queue = items.slice();

  async function worker() {
    while (queue.length) {
      const it = queue.shift();
      try {
        const html = await fetchItem(it.itemId);
        const reviews = parseReviews(html);
        if (reviews.length) {
          withReviews++;
          totalReviews += reviews.length;
          results.push({ itemId: it.itemId, slug: it.slug, reviews });
        }
      } catch (e) {
        errors++;
        if (errors <= 20) console.error(`  ! ${it.itemId}: ${e.message}`);
      }
      done++;
      if (done % 500 === 0) {
        const rate = done / ((Date.now() - t0) / 1000);
        const eta = (items.length - done) / rate;
        console.log(`  ${done}/${items.length} | 有評論商品=${withReviews} 評論=${totalReviews} 錯=${errors} | ${rate.toFixed(1)}/s ETA ${Math.round(eta)}s`);
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const payload = {
    generatedAt: new Date().toISOString(),
    productsScanned: items.length,
    productsWithReviews: withReviews,
    totalReviews,
    errors,
    items: results.sort((a, b) => b.reviews.length - a.reviews.length),
  };
  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2));
  console.log(`\nDONE in ${Math.round((Date.now() - t0) / 1000)}s`);
  console.log(`商品=${items.length} 有評論商品=${withReviews} 評論總數=${totalReviews} 錯=${errors}`);
  console.log(`已寫 ${OUT}`);
})().catch((e) => { console.error(e); process.exit(1); });
