// ===========================================
// Sitemap routes（P3-b）
// ===========================================
//
// 抽出成獨立模組嘅原因：
//  2026-11-15 曾经喺 app.js 直接寫
//    '/sitemap-products-:shard(\d+).xml'
//  JS 單引號字串入面 `\d` 係未定義 escape → 塌成字面 `d`
//  → Express 編譯成 /^\/sitemap-products-(?:(d+))\.xml\/?$/ → live route 永遠 404
//  → product URL 喺 sitemap 內由 5,000 條跌到 0 條（live SEO regression）
//
// 而家 route pattern 只有一份（呢個檔案），測試直接 mount 同一個 module，
// 所以同類 escape 錯誤唔會再「測試全綠但 live 404」。
//
// Routes：
//   GET /sitemap.xml                -> sitemap index（sitemapindex root）
//   GET /sitemap-pages.xml          -> 靜態頁 + 已發佈指南
//   GET /sitemap-products-:shard(\\d+).xml -> 產品分片（每片 <= 5,000）

const sitemapLib = require('../lib/sitemap');
const storefrontSnapshot = require('../utils/storefrontSnapshot');

// ⚠️ 單引號字串要寫兩個反斜線，先會傳出真正嘅 regex `\d`
const PRODUCT_SHARD_ROUTE = '/sitemap-products-:shard(\\d+).xml';

// CDN／瀏覽器快取：sitemap 一晚更新一次（快照），可以放心長 cache。
const SITEMAP_CACHE_CONTROL = 'public, max-age=3600, s-maxage=21600, stale-while-revalidate=86400';

function canonicalBase(res) {
  return res.locals.seoCanonicalBase || process.env.SEO_CANONICAL_BASE || 'https://www.ohyagroups.com';
}

/**
 * @param {import('express').Express} app
 * @param {{pool?: {query: Function}, connectionString?: string|null}} deps
 */
function registerSitemapRoutes(app, deps = {}) {
  const pool = deps.pool || null;
  const connectionString = deps.connectionString || null;

  // sitemap index
  app.get('/sitemap.xml', async (req, res) => {
    const base = canonicalBase(res);
    const lastmod = new Date().toISOString().slice(0, 10);
    const sitemaps = [{ loc: base + '/sitemap-pages.xml', lastmod }];
    let productShards = 0;

    if (storefrontSnapshot.isSnapshotMode()) {
      // 快照模式：產品 id 清單 build 期已抽好，零 DB。
      const ids = storefrontSnapshot.getSitemapProducts().map((r) => Number(r.id)).filter((n) => Number.isFinite(n));
      productShards = sitemapLib.shardProductIds(ids).length;
    } else if (connectionString && pool) {
      try {
        const idsRes = await pool.query(sitemapLib.buildSitemapProductsSql(), [sitemapLib.maxProductUrls()]);
        const ids = (idsRes.rows || []).map((r) => Number(r.id)).filter((n) => Number.isFinite(n));
        productShards = sitemapLib.shardProductIds(ids).length;
      } catch (e) {
        console.error('sitemap products query failed:', e.message);
      }
    }
    for (let i = 1; i <= productShards; i += 1) {
      sitemaps.push({ loc: base + '/sitemap-products-' + i + '.xml', lastmod });
    }
    res.set('Content-Type', 'application/xml; charset=utf-8');
    res.set('Cache-Control', SITEMAP_CACHE_CONTROL);
    res.send(sitemapLib.buildSitemapIndexXml(sitemaps));
  });

  // sitemap 分頁：靜態頁 + 指南
  app.get('/sitemap-pages.xml', async (req, res) => {
    const base = canonicalBase(res);
    const guides = [];
    if (storefrontSnapshot.isSnapshotMode()) {
      // 快照模式：指南清單 build 期已抽好（guides 已含 slug / publish_at），零 DB。
      guides.push(...storefrontSnapshot.getGuides());
    } else if (connectionString && pool) {
      try {
        const r = await pool.query(
          `SELECT slug, updated_at, publish_at FROM blog_posts WHERE status = 'published' ORDER BY publish_at DESC NULLS LAST LIMIT 500`
        );
        guides.push(...(r.rows || []));
      } catch (e) {
        console.error('sitemap blog query failed:', e.message);
      }
    }
    const entries = sitemapLib.buildPagesEntries(guides, base);
    res.set('Content-Type', 'application/xml; charset=utf-8');
    res.set('Cache-Control', SITEMAP_CACHE_CONTROL);
    res.send(sitemapLib.buildUrlSetXml(entries));
  });

  // sitemap 分頁：產品分片
  app.get(PRODUCT_SHARD_ROUTE, async (req, res) => {
    const base = canonicalBase(res);
    const shardNo = parseInt(req.params.shard, 10);
    let entries = [];
    if (storefrontSnapshot.isSnapshotMode() && shardNo >= 1) {
      // 快照模式：直接由 build 期抽好嘅 row 切分片，零 DB。
      const shards = sitemapLib.shardProductIds(storefrontSnapshot.getSitemapProducts());
      const shard = shards.find((s) => s.index === shardNo);
      if (shard) entries = sitemapLib.buildProductEntries(shard.ids, base);
    } else if (connectionString && pool && shardNo >= 1) {
      try {
        const idsRes = await pool.query(sitemapLib.buildSitemapProductsSql(), [sitemapLib.maxProductUrls()]);
        const ids = (idsRes.rows || []).map((r) => Number(r.id)).filter((n) => Number.isFinite(n));
        const shards = sitemapLib.shardProductIds(ids);
        const shard = shards.find((s) => s.index === shardNo);
        if (shard) {
          const rowsRes = await pool.query(
            `SELECT id, updated_at FROM products WHERE id = ANY($1::int[])`,
            [shard.ids]
          );
          // ANY() 唔保證次序，按 shard.ids 排返，行為同改動前一模一樣。
          const byId = new Map((rowsRes.rows || []).map((r) => [Number(r.id), r]));
          const ordered = shard.ids.map((id) => byId.get(Number(id)) || { id, updated_at: null });
          entries = sitemapLib.buildProductEntries(ordered, base);
        }
      } catch (e) {
        console.error('sitemap product shard query failed:', e.message);
      }
    }
    if (!entries.length) {
      return res.status(404).type('application/xml; charset=utf-8').send(sitemapLib.buildUrlSetXml([]));
    }
    res.set('Content-Type', 'application/xml; charset=utf-8');
    res.set('Cache-Control', SITEMAP_CACHE_CONTROL);
    res.send(sitemapLib.buildUrlSetXml(entries));
  });
}

module.exports = {
  registerSitemapRoutes,
  PRODUCT_SHARD_ROUTE,
};
