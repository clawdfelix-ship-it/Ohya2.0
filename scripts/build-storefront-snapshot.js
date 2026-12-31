#!/usr/bin/env node
'use strict';

/**
 * 產生 storefront build 快照（路線1：build 快照 ＋ 全靜態資料）
 * ----------------------------------------------------------------------------
 * 目的：令 storefront（首頁／商品列表／商品詳情）runtime **完全唔查 Neon**。
 *      爬蟲（包括識跑 JS 嘅 headless 真瀏覽器）點爬都唔會喚醒 Neon，Neon 先瞓得着。
 *
 * 做法：喺 build 期（或本地手動）由 Neon 抽一次資料，寫入：
 *   - data/storefront-snapshot.json          ← 輕量快照（分類／首頁／商品卡／排行…）
 *   - data/storefront-detail/shard-<n>.json  ← 商品詳情重資料（分片，用到先讀）
 * runtime（utils/storefrontSnapshot.js）只讀呢啲 JSON，零 DB。
 *
 * 刷新：Vercel build 會經 installCommand 自動重建快照；夜市 daily-sync 完結後
 *      會 best-effort 觸發一個 Vercel Deploy Hook，令新貨同步後自動 redeploy →
 *      快照重建 → 資料最多滯後一日。
 *
 * 注意：呢個 script 只喺 build／手動執行，唔會喺 runtime 被呼叫。
 *      冇 DATABASE_URL（例如未設定 build env）會直接 exit 0，保留舊快照，令 build 唔會失敗。
 */

const fs = require('fs');
const path = require('path');

// 環境變數：本地讀 .env.local / .env；Vercel build 直接有 process.env。
for (const file of ['.env.local', '.env']) {
  const p = path.join(__dirname, '..', file);
  try {
    if (fs.existsSync(p)) require('dotenv').config({ path: p });
  } catch (_) {}
}
// 本地便利：連線字串慣常放喺 /tmp/pgurl.txt（Vercel 上唔存在，會自然略過）。
if (!process.env.DATABASE_URL && !process.env.POSTGRES_URL) {
  try {
    if (fs.existsSync('/tmp/pgurl.txt')) {
      process.env.DATABASE_URL = fs.readFileSync('/tmp/pgurl.txt', 'utf8').trim();
    }
  } catch (_) {}
}

const { resolveStorefrontCategoryName } = require('../utils/categoryTranslations');
const { buildCategoryTree } = require('../utils/storefrontCategories');
const { withInStockSpecial, inStockSqlCondition } = require('../utils/inStock');
const { partitionHomeModules } = require('../utils/storefrontHomeModules');

const SHARD_COUNT = 8;
const SNAPSHOT_VERSION = 1;

function parseArgs(argv) {
  const args = { outDir: path.join(__dirname, '..', 'data') };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out-dir' && argv[i + 1]) {
      args.outDir = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return args;
}

function writeJsonAtomic(file, data) {
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

// ---- 同 app.js 保持一致嘅 SQL（build 期一次性執行）--------------------------------

const PRODUCT_CATALOG_SQL = `
  SELECT p.id,
         p.slug,
         p.created_at,
         p.deleted_at,
         COALESCE(p.is_featured, false) AS is_featured,
         COALESCE(p.review_count, 0)::int AS review_count,
         COALESCE(p.average_rating, 0)::float AS average_rating,
         p.category_id,
         c.slug AS category_slug,
         COALESCE(p.name_zh_hk, p.name) AS name,
         COALESCE(NULLIF(p.description_zh_hk, ''), NULLIF(p.description, '')) AS description,
         COALESCE(pc.name_zh_hk, pc.name, c.name_zh_hk, c.name) AS category_name,
         (p.price * 100)::int AS price_cents,
         CASE WHEN p.original_price IS NULL THEN NULL ELSE (p.original_price * 100)::int END AS original_price_cents,
         p.price AS price_raw,
         p.original_price AS original_price_raw,
         p.image_url,
         p.gallery_images,
         p.brand_id,
         b.name AS brand_name,
         p.product_type,
         COALESCE(p.is_digital, false) AS is_digital,
         COALESCE(p.enable_reviews, true) AS enable_reviews,
         p.status,
         p.source,
         p.short_description,
         p.short_description_zh_hk,
         p.video_url,
         p.meta_title,
         p.meta_description,
         p.publish_at,
         p.updated_at,
         COALESCE(s.total_stock, 0)::int AS stock,
         COALESCE(category_tags.storefront_categories, '[]'::json) AS storefront_categories,
         COALESCE(category_tags.storefront_category_ids, '[]'::json) AS storefront_category_ids
  FROM products p
  LEFT JOIN categories c ON p.category_id = c.id
  LEFT JOIN categories pc ON c.parent_id = pc.id
  LEFT JOIN brands b ON b.id = p.brand_id
  LEFT JOIN (
    SELECT product_id, SUM(stock)::int AS total_stock
    FROM product_skus
    WHERE is_active = true
    GROUP BY product_id
  ) s ON s.product_id = p.id
  LEFT JOIN LATERAL (
    WITH RECURSIVE storefront_ancestry AS (
      SELECT sc.id, sc.parent_id, sc.slug,
             COALESCE(sc.name_zh_hk, sc.name) AS name, 0 AS depth
      FROM product_storefront ps
      JOIN categories sc ON sc.id = ps.storefront_category_id
      WHERE ps.product_id = p.id
        AND sc.status = 'active' AND sc.source = 'storefront'
      UNION ALL
      SELECT parent.id, parent.parent_id, parent.slug,
             COALESCE(parent.name_zh_hk, parent.name), child.depth + 1
      FROM categories parent
      JOIN storefront_ancestry child ON parent.id = child.parent_id
      WHERE parent.status = 'active' AND parent.source = 'storefront'
        AND child.depth < 2
    )
    SELECT
      (SELECT json_agg(
         json_build_object('name', category.name, 'slug', category.slug)
         ORDER BY category.depth
       )
       FROM (
         SELECT DISTINCT ON (slug) slug, name, depth
         FROM storefront_ancestry
         ORDER BY slug, depth DESC
       ) category) AS storefront_categories,
      (SELECT json_agg(DISTINCT id) FROM storefront_ancestry) AS storefront_category_ids
  ) category_tags ON true
  WHERE p.status = 'active'
    AND COALESCE(p.name_zh_hk, p.name) NOT ILIKE '%販売終了%'
  ORDER BY p.id DESC
`;

const CATEGORY_SQL = `
  WITH RECURSIVE direct AS (
    SELECT storefront_category_id AS cid, COUNT(*)::int n
    FROM product_storefront GROUP BY 1
  ),
  descendants AS (
    SELECT c.id AS root_id, c.id AS cid
    FROM categories c WHERE c.status='active' AND c.source='storefront'
    UNION ALL
    SELECT d.root_id, c.id
    FROM descendants d
    JOIN categories c ON c.parent_id = d.cid
    WHERE c.status='active' AND c.source='storefront'
  ),
  subtree AS (
    SELECT d.root_id, SUM(direct.n)::int n
    FROM descendants d LEFT JOIN direct ON direct.cid = d.cid
    GROUP BY d.root_id
  )
  SELECT c.id, c.parent_id, c.slug, c.name, c.name_zh_hk,
    CASE c.slug
      WHEN 'storefront-new' THEN (
        SELECT COUNT(*)::int FROM new_arrival_rank nar
        JOIN products p ON p.id = nar.product_id
        WHERE p.status='active'
          AND COALESCE(p.name_zh_hk, p.name) NOT ILIKE '%販売終了%')
      WHEN 'storefront-latest' THEN (
        SELECT COUNT(*)::int FROM new_arrival_rank nar
        JOIN products p ON p.id = nar.product_id
        WHERE p.status='active'
          AND COALESCE(p.name_zh_hk, p.name) NOT ILIKE '%販売終了%'
          AND nar.rank <= 200)
      WHEN 'storefront-sale' THEN (
        SELECT COUNT(*)::int FROM products p
        WHERE p.status='active'
          AND COALESCE(p.name_zh_hk, p.name) NOT ILIKE '%販売終了%'
          AND p.original_price IS NOT NULL AND p.original_price > p.price
          AND (1 - p.price / NULLIF(p.original_price,0)) >= 0.30)
      ELSE COALESCE(subtree.n, 0)
    END AS count
  FROM categories c
  LEFT JOIN subtree ON subtree.root_id = c.id
  WHERE c.status='active' AND c.source='storefront'
  ORDER BY c.id ASC
  LIMIT 1000
`;

async function build(pool, outDir) {
  const catalogRes = await pool.query(PRODUCT_CATALOG_SQL);
  const galleryById = new Map();
  const products = catalogRes.rows.map((row) => {
    galleryById.set(Number(row.id), row.gallery_images != null ? row.gallery_images : null);
    return {
    id: Number(row.id),
    slug: row.slug != null ? String(row.slug) : null,
    created_at: row.created_at ? new Date(row.created_at).toISOString() : null,
    deleted_at: row.deleted_at ? new Date(row.deleted_at).toISOString() : null,
    is_featured: !!row.is_featured,
    review_count: Number(row.review_count || 0),
    average_rating: Number(row.average_rating || 0),
    category_id: row.category_id != null ? Number(row.category_id) : null,
    category_slug: row.category_slug != null ? String(row.category_slug) : null,
    name: row.name != null ? String(row.name) : '',
    description: row.description != null ? String(row.description) : '',
    category_name: row.category_name != null ? String(row.category_name) : null,
    price_cents: Number(row.price_cents || 0),
    original_price_cents: row.original_price_cents != null ? Number(row.original_price_cents) : null,
    price_raw: Number(row.price_raw || 0),
    original_price_raw: row.original_price_raw != null ? Number(row.original_price_raw) : null,
    image_url: row.image_url != null ? String(row.image_url) : null,
    // 公開 API（/api/products）額外欄位：令快照模式可完全零 DB 服務公開商品 API。
    // 注意：name_zh_hk / description_zh_hk 於公開 API 直接複用合併後嘅 name / description
    //（快照為慳空間唔另存原文），語意上等於顯示用譯名，唔影響 storefront render。
    brand_id: row.brand_id != null ? Number(row.brand_id) : null,
    brand_name: row.brand_name != null ? String(row.brand_name) : null,
    product_type: row.product_type != null ? String(row.product_type) : null,
    is_digital: !!row.is_digital,
    enable_reviews: row.enable_reviews === false ? false : true,
    status: row.status != null ? String(row.status) : 'active',
    source: row.source != null ? String(row.source) : null,
    short_description: row.short_description != null ? String(row.short_description) : null,
    short_description_zh_hk: row.short_description_zh_hk != null ? String(row.short_description_zh_hk) : null,
    video_url: row.video_url != null ? String(row.video_url) : null,
    meta_title: row.meta_title != null ? String(row.meta_title) : null,
    meta_description: row.meta_description != null ? String(row.meta_description) : null,
    publish_at: row.publish_at ? new Date(row.publish_at).toISOString() : null,
    updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    stock: Number(row.stock || 0),
    storefront_categories: normalizeJsonArray(row.storefront_categories),
    storefront_category_ids: normalizeJsonArray(row.storefront_category_ids),
  };
  });

  // 搜尋用 blob（名稱＋描述＋SKU/JAN＋品牌＋品牌別名）：取代 runtime 嘅 SQL ILIKE 搜尋。
  const searchBlob = await buildSearchBlobs(pool);
  for (const p of products) {
    p.search_blob = searchBlob.get(p.id) || '';
  }

  // 分類樹（同 loadStorefrontCategories 一致）
  const categories = await buildCategories(pool);

  // slug → 顯示名（列表頁 selectedCategory 名）
  const categoryNames = {};
  for (const row of categories.allRows) {
    categoryNames[row.slug] = row.name;
  }

  // 首頁模組
  const homeModules = await buildHomeModules(pool);

  // 首頁三組商品卡（raw rows，runtime 用 mapDbProductToStorefrontProduct 轉換）
  const newProducts = rowsToCardRows(await pool.query(`
    SELECT p.id,
           COALESCE(p.name_zh_hk, p.name) as name,
           COALESCE(NULLIF(p.description_zh_hk, ''), NULLIF(p.description, '')) as description,
           COALESCE(pc.name_zh_hk, pc.name, c.name_zh_hk, c.name) as category_name,
           (p.price * 100)::int as price_cents,
           CASE WHEN p.original_price IS NULL THEN NULL ELSE (p.original_price * 100)::int END as original_price_cents,
           p.image_url,
           COALESCE(s.total_stock, 0)::int as stock
    FROM products p
    LEFT JOIN categories c ON p.category_id = c.id
    LEFT JOIN categories pc ON c.parent_id = pc.id
    LEFT JOIN (
      SELECT product_id, SUM(stock)::int as total_stock
      FROM product_skus WHERE is_active = true GROUP BY product_id
    ) s ON s.product_id = p.id
    WHERE p.status = 'active'
      AND COALESCE(p.name_zh_hk, p.name) NOT ILIKE '%販売終了%'
    ORDER BY p.created_at DESC
    LIMIT 20
  `));

  const inStockProducts = rowsToCardRows(await pool.query(`
    SELECT p.id,
           COALESCE(p.name_zh_hk, p.name) as name,
           COALESCE(NULLIF(p.description_zh_hk, ''), NULLIF(p.description, '')) as description,
           COALESCE(pc.name_zh_hk, pc.name, c.name_zh_hk, c.name) as category_name,
           (p.price * 100)::int as price_cents,
           CASE WHEN p.original_price IS NULL THEN NULL ELSE (p.original_price * 100)::int END as original_price_cents,
           p.image_url,
           COALESCE(s.total_stock, 0)::int as stock
    FROM products p
    LEFT JOIN categories c ON p.category_id = c.id
    LEFT JOIN categories pc ON c.parent_id = pc.id
    LEFT JOIN (
      SELECT product_id, SUM(stock)::int as total_stock
      FROM product_skus WHERE is_active = true GROUP BY product_id
    ) s ON s.product_id = p.id
    WHERE p.status = 'active' AND p.deleted_at IS NULL
      AND COALESCE(p.name_zh_hk, p.name) NOT ILIKE '%販売終了%'
      AND ${inStockSqlCondition('p')}
    ORDER BY s.total_stock DESC, p.created_at DESC, p.id DESC
    LIMIT 12
  `));

  const rankingProducts = rowsToCardRows(await pool.query(`
    SELECT p.id,
           COALESCE(p.name_zh_hk, p.name) as name,
           COALESCE(NULLIF(p.description_zh_hk, ''), NULLIF(p.description, '')) as description,
           COALESCE(pc.name_zh_hk, pc.name, c.name_zh_hk, c.name) as category_name,
           (p.price * 100)::int as price_cents,
           CASE WHEN p.original_price IS NULL THEN NULL ELSE (p.original_price * 100)::int END as original_price_cents,
           p.image_url,
           COALESCE(s.total_stock, 0)::int as stock
    FROM new_arrival_rank nar
    JOIN products p ON p.id = nar.product_id
    LEFT JOIN categories c ON p.category_id = c.id
    LEFT JOIN categories pc ON c.parent_id = pc.id
    LEFT JOIN (
      SELECT product_id, SUM(stock)::int as total_stock
      FROM product_skus WHERE is_active = true GROUP BY product_id
    ) s ON s.product_id = p.id
    WHERE p.status = 'active'
      AND COALESCE(p.name_zh_hk, p.name) NOT ILIKE '%販売終了%'
    ORDER BY nar.rank
    LIMIT 6
  `));

  // 選購指南（/guide 列表 + /guide/:slug 文章頁）：build 期抽 50 篇，連內文，
  // 令呢兩條「完全冇 cache」嘅 SSR 頁都可零 DB render。
  const guides = [];
  const guideBySlug = {};
  const guideRelatedProduct = {};
  try {
    const g = await pool.query(`
      SELECT id, title, slug, content, excerpt, featured_image, publish_at,
             meta_title, meta_description, updated_at
        FROM blog_posts
       WHERE status = 'published'
       ORDER BY publish_at DESC NULLS LAST, id DESC
       LIMIT 50
    `);
    for (const row of g.rows) {
      guides.push({
        id: row.id,
        title: row.title,
        slug: row.slug,
        excerpt: row.excerpt,
        featured_image: row.featured_image,
        publish_at: row.publish_at,
      });
      guideBySlug[String(row.slug)] = {
        id: row.id,
        title: row.title,
        slug: row.slug,
        content: row.content,
        excerpt: row.excerpt,
        featured_image: row.featured_image,
        publish_at: row.publish_at,
        meta_title: row.meta_title,
        meta_description: row.meta_description,
        updated_at: row.updated_at,
      };
    }
    if (g.rows.length) {
      const pr = await pool.query(`
        SELECT ap.blog_post_id, p.id,
               COALESCE(p.name_zh_hk, p.name) as name,
               COALESCE(pc.name_zh_hk, pc.name, c.name_zh_hk, c.name) as category_name,
               (p.price * 100)::int as price_cents,
               CASE WHEN p.original_price IS NULL THEN NULL ELSE (p.original_price * 100)::int END as original_price_cents,
               p.image_url
          FROM article_products ap
          JOIN products p ON p.id = ap.product_id
          LEFT JOIN categories c ON p.category_id = c.id
          LEFT JOIN categories pc ON c.parent_id = pc.id
         WHERE ap.blog_post_id = ANY($1)
         ORDER BY ap.blog_post_id, ap.written_at, ap.product_id
      `, [g.rows.map((r) => r.id)]);
      for (const row of pr.rows) {
        const k = String(Number(row.blog_post_id));
        if (guideRelatedProduct[k]) continue;
        guideRelatedProduct[k] = {
          id: row.id,
          name: row.name,
          category: row.category_name || '未分類',
          price: Number(row.price_cents || 0),
          originalPrice: row.original_price_cents != null ? Number(row.original_price_cents) : null,
          image: row.image_url,
        };
      }
    }
  } catch (e) {
    console.warn('[snapshot] guide 快照抽取失敗（guides/guideBySlug/guideRelatedProduct 將為空）:', e && e.message ? e.message : e);
  }
  // 首頁只顯示最新 3 篇（維持現有首頁版位數量）
  const guidePosts = guides.slice(0, 3);

  // 品牌（/api/brands）：細表，全量入快照。
  let brands = [];
  try {
    const r = await pool.query(`SELECT * FROM brands WHERE is_active = true ORDER BY sort_order, name`);
    brands = r.rows;
  } catch (_) { brands = []; }

  // 商品標籤（/api/product-tags）：細表，全量入快照。
  let productTags = [];
  try {
    const r = await pool.query(`SELECT * FROM product_tags ORDER BY name`);
    productTags = r.rows;
  } catch (_) { productTags = []; }

  // 完整分類原表（/api/categories/tree 用；唔用 storefront 投影，保持原 row 形狀）。
  let categoriesRaw = [];
  try {
    const r = await pool.query(`SELECT * FROM categories WHERE status = 'active' ORDER BY parent_id, sort_order`);
    categoriesRaw = r.rows;
  } catch (_) { categoriesRaw = []; }

  // Sitemap（Phase 2）：build 期用 lib/sitemap 同一條 SQL 抽產品 id 清單，
  // 令 runtime /sitemap*.xml 完全零 DB。cap 已由 maxProductUrls() 套用。
  let sitemapProducts = [];
  try {
    const sitemapLib = require('../lib/sitemap');
    const r = await pool.query(sitemapLib.buildSitemapProductsSql(), [sitemapLib.maxProductUrls()]);
    sitemapProducts = (r.rows || [])
      .map((row) => ({
        id: Number(row.id),
        updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null,
      }))
      .filter((x) => Number.isFinite(x.id));
  } catch (e) {
    console.warn('[snapshot] sitemap 產品抽取失敗（sitemapProducts 將為空）:', e && e.message ? e.message : e);
  }

  // 聯絡我們頁嘅預設倉庫（/contact）。
  let contactWarehouse = null;
  try {
    const r = await pool.query(`
      SELECT name, address, contact_name, contact_phone
        FROM inventory_warehouses
       WHERE is_active = true
       ORDER BY is_default DESC, id ASC
       LIMIT 1
    `);
    contactWarehouse = r.rows[0] || null;
  } catch (_) { contactWarehouse = null; }

  // 排行（新到專區排序 + 分類推薦排序用）
  const newArrivalRank = {};
  try {
    const r = await pool.query(`SELECT product_id, rank FROM new_arrival_rank`);
    for (const row of r.rows) newArrivalRank[Number(row.product_id)] = Number(row.rank);
  } catch (_) {}

  const rankByCategoryId = {};
  try {
    const r = await pool.query(`
      SELECT scm.storefront_category_id AS sfc_id, r.product_id, MIN(r.rank) AS mr
        FROM mzakka_category_rank r
        JOIN storefront_category_map scm ON scm.mzakka_category_id = r.category_id
       GROUP BY scm.storefront_category_id, r.product_id
    `);
    for (const row of r.rows) {
      const k = String(Number(row.sfc_id));
      if (!rankByCategoryId[k]) rankByCategoryId[k] = {};
      rankByCategoryId[k][String(Number(row.product_id))] = Number(row.mr);
    }
  } catch (_) {}

  // 價格滑桿上限
  let priceBounds = { min: 0, max: 10000 };
  try {
    const pb = await pool.query(`
      SELECT COALESCE(MIN(price),0)::float AS lo,
             COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY price), MAX(price), 0)::float AS hi
        FROM products WHERE status='active'
    `);
    const hi = Math.ceil((Number(pb.rows[0].hi) || 0) / 500) * 500;
    priceBounds = { min: 0, max: Math.max(500, hi) };
  } catch (_) {}

  // 積分設定（全域注入）
  let pointsCfg = null;
  try {
    const pointsService = require('../lib/pointsService');
    pointsCfg = await pointsService.loadConfig(pool);
  } catch (_) { pointsCfg = null; }

  // Google 商家評價（可選；未設定就 null）
  let googleReviews = null;
  try {
    const { fetchGoogleReviews } = require('../utils/googleReviews');
    googleReviews = await fetchGoogleReviews();
  } catch (_) { googleReviews = null; }

  // ---- 商品詳情重資料（分片）--------------------------------------------------
  const detail = await buildDetailShards(pool, products, galleryById);

  const light = {
    version: SNAPSHOT_VERSION,
    generatedAt: new Date().toISOString(),
    productCount: products.length,
    categories: categories.result,
    categoryNames,
    home: {
      homeModules,
      newProducts,
      inStockProducts,
      rankingProducts,
      hasRanking: rankingProducts.length > 0,
      guidePosts,
    },
    priceBounds,
    newArrivalRank,
    rankByCategoryId,
    products,
    googleReviews,
    // 公開 API／零 DB 頁面所需（Phase 1）
    brands,
    productTags,
    categoriesRaw,
    contactWarehouse,
    guides,
    guideBySlug,
    guideRelatedProduct,
    // Sitemap（Phase 2）：build 期抽好，runtime 零 DB 出 /sitemap*.xml
    sitemapProducts,
  };

  // 寫檔（先寫 temp 再 rename，避免 build 中途壞檔）
  fs.mkdirSync(path.join(outDir, 'storefront-detail'), { recursive: true });
  writeJsonAtomic(path.join(outDir, 'storefront-snapshot.json'), light);
  for (let i = 0; i < SHARD_COUNT; i += 1) {
    writeJsonAtomic(path.join(outDir, 'storefront-detail', `shard-${i}.json`), detail.shards[i] || {});
  }

  return { products: products.length, categories: categories.allRows.length, detail: detail.count, sitemap: sitemapProducts.length };
}

function normalizeJsonArray(value) {
  let v = value;
  if (typeof v === 'string') {
    try { v = JSON.parse(v); } catch (_) { v = []; }
  }
  return Array.isArray(v) ? v : [];
}

function rowsToCardRows(res) {
  return (res.rows || []).map((r) => ({
    id: Number(r.id),
    name: r.name != null ? String(r.name) : '',
    description: r.description != null ? String(r.description) : '',
    category_name: r.category_name != null ? String(r.category_name) : null,
    price_cents: Number(r.price_cents || 0),
    original_price_cents: r.original_price_cents != null ? Number(r.original_price_cents) : null,
    image_url: r.image_url != null ? String(r.image_url) : null,
    stock: Number(r.stock || 0),
    storefront_categories: [],
  }));
}

async function buildCategories(pool) {
  const totalResult = await pool.query(`
    SELECT COUNT(*)::int as total
    FROM products p
    WHERE p.status = 'active'
      AND COALESCE(p.name_zh_hk, p.name) NOT ILIKE '%販売終了%'
  `);
  const totalCount = totalResult.rows[0] ? Number(totalResult.rows[0].total) : 0;

  const result = await pool.query(CATEGORY_SQL);
  const allRows = result.rows.map((row) => ({
    id: Number(row.id),
    parentId: row.parent_id != null ? Number(row.parent_id) : null,
    slug: String(row.slug),
    name: resolveStorefrontCategoryName(row.name, row.name_zh_hk),
    count: Number(row.count || 0),
    sortOrder: Number(row.sort_order || 0),
  }));

  const SPECIAL_SLUGS = new Set(['storefront-new', 'storefront-latest', 'storefront-sale']);
  const mainRows = allRows.filter((r) => !SPECIAL_SLUGS.has(r.slug));
  const specials = allRows
    .filter((r) => SPECIAL_SLUGS.has(r.slug))
    .map((r) => ({ id: r.id, slug: r.slug, name: r.name, count: r.count }))
    .sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0));

  const stockResult = await pool.query(`
    SELECT COUNT(*)::int as total FROM products p
     WHERE p.status = 'active' AND p.deleted_at IS NULL
       AND COALESCE(p.name_zh_hk, p.name) NOT ILIKE '%販売終了%'
       AND ${inStockSqlCondition('p')}
  `);
  const stockCount = stockResult.rows[0] ? Number(stockResult.rows[0].total) : 0;

  return {
    result: withInStockSpecial({ ...buildCategoryTree(mainRows, { totalCount }), specials }, stockCount),
    allRows,
  };
}

async function buildHomeModules(pool) {
  try {
    const result = await pool.query(`
      SELECT module_key, module_type, title, subtitle, image_url, target_url, payload_json, sort_order
        FROM mzakka_home_modules
       WHERE is_active = true
       ORDER BY sort_order ASC, id ASC
       LIMIT 12
    `);
    return partitionHomeModules(result.rows);
  } catch (_) {
    return partitionHomeModules([]);
  }
}

async function buildSearchBlobs(pool) {
  const map = new Map();
  const ensure = (id) => {
    const k = Number(id);
    if (!map.has(k)) map.set(k, []);
    return map.get(k);
  };
  try {
    const sku = await pool.query(`SELECT product_id, sku, barcode FROM product_skus WHERE is_active = true`);
    for (const row of sku.rows) {
      const arr = ensure(row.product_id);
      if (row.sku) arr.push(String(row.sku));
      if (row.barcode) arr.push(String(row.barcode));
    }
  } catch (_) {}
  try {
    const brands = await pool.query(`
      SELECT p.id AS product_id, b.name AS brand_name, p.raw_payload->>'category' AS raw_category
        FROM products p LEFT JOIN brands b ON b.id = p.brand_id
    `);
    for (const row of brands.rows) {
      const arr = ensure(row.product_id);
      if (row.brand_name) arr.push(String(row.brand_name));
      const raw = row.raw_category ? String(row.raw_category) : '';
      if (raw) {
        const re = /(?:メーカー別|メーカー、ブランド別) > ([^>]+)/g;
        let m;
        while ((m = re.exec(raw)) !== null) {
          const alias = String(m[1] || '')
            .replace(/&#0*39;/gi, "'")
            .replace(/&apos;/gi, "'")
            .replace(/&amp;/gi, '&');
          if (alias) arr.push(alias);
        }
      }
    }
  } catch (_) {}

  const out = new Map();
  for (const [id, arr] of map.entries()) {
    out.set(id, arr.join(' ').toLowerCase());
  }
  return out;
}

async function buildDetailShards(pool, products, galleryById) {
  const shards = Array.from({ length: SHARD_COUNT }, () => ({}));
  let count = 0;

  // 分節
  const sectionsById = new Map();
  try {
    const r = await pool.query(`
      SELECT product_id, section_type, title, sort_order, content_html, content_text, content_json, source_anchor
        FROM mzakka_product_sections
       ORDER BY product_id ASC, sort_order ASC, id ASC
    `);
    for (const row of r.rows) {
      const k = Number(row.product_id);
      if (!sectionsById.has(k)) sectionsById.set(k, []);
      sectionsById.get(k).push({
        sectionType: row.section_type ? String(row.section_type) : 'content',
        title: row.title ? String(row.title) : null,
        sortOrder: Number(row.sort_order || 0),
        contentHtml: row.content_html ? String(row.content_html) : null,
        contentText: row.content_text ? String(row.content_text) : null,
        contentJson: parseJsonObject(row.content_json, null),
        sourceAnchor: row.source_anchor ? String(row.source_anchor) : null,
      });
    }
  } catch (_) {}

  // JAN code
  const janById = new Map();
  try {
    const r = await pool.query(`
      SELECT DISTINCT product_id, barcode
        FROM product_skus
       WHERE is_active = true AND barcode IS NOT NULL AND barcode <> ''
       ORDER BY product_id, barcode
    `);
    for (const row of r.rows) {
      const k = Number(row.product_id);
      if (!janById.has(k)) janById.set(k, []);
      const b = row.barcode != null ? String(row.barcode).trim() : '';
      if (b) janById.get(k).push(b);
    }
  } catch (_) {}

  // 相關指南
  const guidesById = new Map();
  try {
    const r = await pool.query(`
      SELECT ap.product_id, bp.title, bp.slug, bp.excerpt, bp.featured_image, bp.publish_at
        FROM article_products ap
        JOIN blog_posts bp ON bp.id = ap.blog_post_id
       WHERE bp.status = 'published'
       ORDER BY ap.product_id, ap.written_at DESC
    `);
    for (const row of r.rows) {
      const k = Number(row.product_id);
      if (!guidesById.has(k)) guidesById.set(k, []);
      const arr = guidesById.get(k);
      if (arr.length < 4) {
        arr.push({
          title: row.title,
          slug: row.slug,
          excerpt: row.excerpt,
          featured_image: row.featured_image,
          publish_at: row.publish_at,
        });
      }
    }
  } catch (_) {}

  // 已審核評價
  const reviewsById = new Map();
  try {
    const r = await pool.query(`
      SELECT r.product_id, r.id, r.rating, r.title, r.content, r.is_verified, r.created_at,
             COALESCE(NULLIF(u.first_name, ''), u.username, '客戶') AS author
        FROM product_reviews r
        LEFT JOIN users u ON r.user_id = u.id
       WHERE r.status = 'approved'
       ORDER BY r.product_id, r.created_at DESC
    `);
    for (const row of r.rows) {
      const k = Number(row.product_id);
      if (!reviewsById.has(k)) reviewsById.set(k, []);
      const arr = reviewsById.get(k);
      if (arr.length < 50) {
        arr.push({
          id: row.id,
          rating: row.rating,
          title: row.title,
          content: row.content,
          is_verified: row.is_verified,
          created_at: row.created_at,
          author: row.author,
        });
      }
    }
  } catch (_) {}

  // SKU（公開欄位白名單；快照只服務匿名／爬蟲請求。B2B／員工要求批發價時
  // routes 會回落即時 DB，所以成本／批發欄位唔會入快照，避免敏感資料入 bundle）。
  const skusById = new Map();
  try {
    const r = await pool.query(`
      SELECT id, product_id, sku, barcode, attributes, price, original_price,
             stock, weight, weight_unit, is_active, created_at, updated_at
        FROM product_skus
       WHERE is_active = true
       ORDER BY product_id, id
    `);
    for (const row of r.rows) {
      const k = Number(row.product_id);
      if (!skusById.has(k)) skusById.set(k, []);
      skusById.get(k).push({
        id: row.id,
        product_id: row.product_id,
        sku: row.sku,
        barcode: row.barcode,
        attributes: row.attributes,
        price: row.price,
        original_price: row.original_price,
        stock: row.stock,
        weight: row.weight,
        weight_unit: row.weight_unit,
        is_active: row.is_active,
        created_at: row.created_at ? new Date(row.created_at).toISOString() : null,
        updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null,
      });
    }
  } catch (_) {}

  // 相關商品（/api/products/:slug 嘅 related_products，逐件最多 10 個）
  const relatedById = new Map();
  try {
    const r = await pool.query(`
      SELECT rp.product_id, p.id, p.name, p.slug, p.price, p.image_url, p.average_rating
        FROM related_products rp
        JOIN products p ON p.id = rp.related_product_id
       WHERE p.status = 'active'
       ORDER BY rp.product_id, rp.sort_order
    `);
    for (const row of r.rows) {
      const k = Number(row.product_id);
      if (!relatedById.has(k)) relatedById.set(k, []);
      const arr = relatedById.get(k);
      if (arr.length < 10) {
        arr.push({
          id: row.id,
          name: row.name,
          slug: row.slug,
          price: row.price,
          image_url: row.image_url,
          average_rating: row.average_rating,
        });
      }
    }
  } catch (_) {}

  for (const p of products) {
    const shardIdx = Math.abs(p.id) % SHARD_COUNT;
    shards[shardIdx][String(p.id)] = {
      gallery_images: normalizeJsonArray(galleryById.get(p.id)),
      sections: sectionsById.get(p.id) || [],
      janCodes: janById.get(p.id) || [],
      relatedGuides: guidesById.get(p.id) || [],
      reviews: reviewsById.get(p.id) || [],
      skus: skusById.get(p.id) || [],
      relatedProducts: relatedById.get(p.id) || [],
    };
    count += 1;
  }

  return { shards, count };
}

function parseJsonObject(value, fallback) {
  if (value == null) return fallback;
  if (typeof value === 'object') return value;
  if (typeof value === 'string' && value.trim()) {
    try { return JSON.parse(value); } catch { return fallback; }
  }
  return fallback;
}

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!connectionString) {
    console.log('[snapshot] 冇 DATABASE_URL → 略過（保留既有快照），build 繼續。');
    process.exit(0);
  }

  const { getPool } = require('../utils/getPool');
  const pool = getPool();
  if (!pool) {
    console.log('[snapshot] 無法建立 DB pool → 略過（保留既有快照）。');
    process.exit(0);
  }

  try {
    const started = Date.now();
    const stats = await build(pool, args.outDir);
    console.log(`[snapshot] 完成：商品 ${stats.products} 件、分類 ${stats.categories} 個、詳情 ${stats.detail} 件，`
      + `sitemap ${stats.sitemap} 條，耗時 ${Date.now() - started}ms → ${args.outDir}`);
    process.exit(0);
  } catch (err) {
    console.error('[snapshot] 產生失敗（保留既有快照，build 繼續）：', err && err.message ? err.message : err);
    process.exit(0); // 唔好令 build／deploy 失敗
  }
})();
