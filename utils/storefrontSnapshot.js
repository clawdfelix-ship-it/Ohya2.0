'use strict';

/**
 * storefront 快照讀取層（路線1）
 * ----------------------------------------------------------------------------
 * 由 scripts/build-storefront-snapshot.js 產生嘅 JSON 快照讀出資料，
 * 令首頁／商品列表／商品詳情嘅 runtime **完全唔查 DB**（連 pool.query 都唔會呼叫）。
 *
 * - 輕量快照 data/storefront-snapshot.json：分類、首頁模組、商品卡、排行、價格上下限。
 * - 詳情重資料 data/storefront-detail/shard-<n>.json：分片，只有產品詳情頁先讀對應分片。
 *
 * 可用 STOREFRONT_SNAPSHOT=0 關閉（回退即時 DB）；可用 STOREFRONT_SNAPSHOT_DIR 指向其他目錄（測試）。
 */

const fs = require('fs');
const path = require('path');

const SHARD_COUNT = 8;

let lightCache;
let productsById;
const shardCache = new Map();

function snapshotDir() {
  return process.env.STOREFRONT_SNAPSHOT_DIR || path.join(__dirname, '..', 'data');
}

function loadLight() {
  if (lightCache !== undefined) return lightCache;
  const dir = process.env.STOREFRONT_SNAPSHOT_DIR;
  try {
    // 預設路徑用 static require，等 Vercel nft 一定打包落 function bundle。
    lightCache = dir
      ? JSON.parse(fs.readFileSync(path.join(dir, 'storefront-snapshot.json'), 'utf8'))
      : require('../data/storefront-snapshot.json');
  } catch (err) {
    console.warn('[snapshot] 讀唔到 storefront 快照，回退即時 DB：', err && err.message ? err.message : err);
    lightCache = null;
  }
  return lightCache;
}

function isSnapshotMode() {
  // 明確覆寫優先：STOREFRONT_SNAPSHOT=0 強制關、=1 強制開。
  if (process.env.STOREFRONT_SNAPSHOT === '0') return false;
  if (process.env.STOREFRONT_SNAPSHOT === '1') return !!loadLight();
  // 否則快照只喺 production 生效。local dev / 測試（NODE_ENV !== 'production'）一律
  // 走即時 DB，免得 build 出嘅快照檔影響 mock DB 測試。
  if (process.env.NODE_ENV !== 'production') return false;
  return !!loadLight();
}

function getLight() {
  return loadLight();
}

function indexProducts(light) {
  if (productsById) return productsById;
  productsById = new Map();
  for (const p of light.products || []) productsById.set(Number(p.id), p);
  return productsById;
}

function loadShard(id) {
  const idx = Math.abs(Number(id)) % SHARD_COUNT;
  if (shardCache.has(idx)) return shardCache.get(idx);
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(path.join(snapshotDir(), 'storefront-detail', `shard-${idx}.json`), 'utf8'));
  } catch (_) {
    data = {};
  }
  shardCache.set(idx, data);
  return data;
}

function slugToIdMap(light) {
  const map = new Map();
  const push = (arr) => {
    for (const c of arr || []) {
      if (c && c.slug && Number(c.id) > 0) map.set(String(c.slug), Number(c.id));
    }
  };
  push(light.categories && light.categories.flat);
  push(light.categories && light.categories.specials);
  return map;
}

// ---- 排序（鏡像 app.js 內嘅 SQL ORDER BY）-------------------------------------

function compareStockFirst(a, b) {
  return (Number(b.stock) > 0 ? 1 : 0) - (Number(a.stock) > 0 ? 1 : 0);
}
function compareIdDesc(a, b) {
  return Number(b.id) - Number(a.id);
}
function compareCreatedDesc(a, b) {
  return String(b.created_at || '').localeCompare(String(a.created_at || ''));
}

function sortProducts(rows, sort, { categoryId, dynamicSection, newArrivalRank, rankByCategoryId }) {
  const arr = rows.slice();
  const useMzakkaRank = sort === 'recommend' && categoryId != null;
  const useNewRank = (sort === 'recommend' || sort === 'stock_first')
    && (dynamicSection === 'new' || dynamicSection === 'latest');

  if (useMzakkaRank) {
    const rmap = rankByCategoryId[String(categoryId)] || {};
    const rankOf = (p) => {
      const v = rmap[String(p.id)];
      return v == null ? Infinity : Number(v);
    };
    return arr.sort((a, b) => (rankOf(a) - rankOf(b)) || compareIdDesc(a, b));
  }
  if (useNewRank) {
    const rankOf = (p) => {
      const v = newArrivalRank[String(p.id)];
      return v == null ? Infinity : Number(v);
    };
    if (sort === 'stock_first') {
      return arr.sort((a, b) => compareStockFirst(a, b) || (rankOf(a) - rankOf(b)) || compareIdDesc(a, b));
    }
    return arr.sort((a, b) => (rankOf(a) - rankOf(b)) || compareIdDesc(a, b));
  }

  switch (sort) {
    case 'recommend':
      return arr.sort((a, b) => (Number(b.is_featured) - Number(a.is_featured)) || compareCreatedDesc(a, b));
    case 'newest':
      return arr.sort((a, b) => compareCreatedDesc(a, b));
    case 'price_asc':
      return arr.sort((a, b) => (Number(a.price_raw) - Number(b.price_raw)) || compareCreatedDesc(a, b));
    case 'price_desc':
      return arr.sort((a, b) => (Number(b.price_raw) - Number(a.price_raw)) || compareCreatedDesc(a, b));
    case 'popular':
      return arr.sort((a, b) => (Number(b.review_count) - Number(a.review_count))
        || (Number(b.average_rating) - Number(a.average_rating))
        || compareCreatedDesc(a, b));
    case 'stock_first':
    default:
      return arr.sort((a, b) => compareStockFirst(a, b) || compareCreatedDesc(a, b) || compareIdDesc(a, b));
  }
}

const SPECIAL_SLUGS = new Set(['storefront-new', 'storefront-latest', 'storefront-sale']);

/**
 * 商品列表（鏡像 app.js GET /products 嘅過濾／排序／分頁，全部喺記憶體做，零 DB）。
 */
function listProducts({ category, q, sort, page = 1, perPage = 24, minPrice = 0, maxPrice = null, inStockOnly = false }) {
  const light = loadLight();
  const products = light.products || [];
  const slugToId = slugToIdMap(light);

  let dynamicSection = null;
  let categoryId = null;
  let selectedCategory = '全部商品';
  let selectedCategorySlug = 'all';

  if (String(category) === 'storefront-stock') {
    dynamicSection = 'stock';
    selectedCategory = '現貨';
    selectedCategorySlug = 'storefront-stock';
  } else if (category === 'storefront-new') {
    dynamicSection = 'new';
    selectedCategory = '新到推介';
    selectedCategorySlug = 'storefront-new';
  } else if (category === 'storefront-latest') {
    dynamicSection = 'latest';
    selectedCategory = '最新上架';
    selectedCategorySlug = 'storefront-latest';
  } else if (category === 'storefront-sale') {
    dynamicSection = 'sale';
    selectedCategory = '特價區';
    selectedCategorySlug = 'storefront-sale';
  } else if (category && category !== 'all' && slugToId.has(String(category))) {
    categoryId = slugToId.get(String(category));
    selectedCategory = (light.categoryNames && light.categoryNames[String(category)]) || String(category);
    selectedCategorySlug = String(category);
  }

  const needInStock = inStockOnly || dynamicSection === 'stock';
  const qLower = q ? String(q).toLowerCase() : '';
  const minPriceNum = Number(minPrice) > 0 ? Number(minPrice) : 0;
  const maxPriceNum = Number.isFinite(Number(maxPrice)) && Number(maxPrice) > 0 ? Number(maxPrice) : null;
  const newArrivalRank = light.newArrivalRank || {};

  const rows = products.filter((p) => {
    if (categoryId != null && !(p.storefront_category_ids || []).map(Number).includes(categoryId)) return false;
    if (dynamicSection === 'new' && newArrivalRank[String(p.id)] == null) return false;
    if (dynamicSection === 'latest') {
      const r = newArrivalRank[String(p.id)];
      if (r == null || Number(r) > 200) return false;
    }
    if (dynamicSection === 'sale') {
      const op = Number(p.original_price_raw);
      const pr = Number(p.price_raw);
      if (!(op > 0 && op > pr && (1 - pr / op) >= 0.30)) return false;
    }
    if (dynamicSection === 'stock' && p.deleted_at) return false;
    if (needInStock && !(Number(p.stock) > 0)) return false;
    if (minPriceNum > 0 && Number(p.price_raw) < minPriceNum) return false;
    if (maxPriceNum != null && Number(p.price_raw) > maxPriceNum) return false;
    if (qLower) {
      const name = String(p.name || '').toLowerCase();
      const desc = String(p.description || '').toLowerCase();
      const blob = String(p.search_blob || '');
      if (!name.includes(qLower) && !desc.includes(qLower) && !blob.includes(qLower)) return false;
    }
    return true;
  });

  const sorted = sortProducts(rows, sort, {
    categoryId,
    dynamicSection,
    newArrivalRank,
    rankByCategoryId: light.rankByCategoryId || {},
  });

  const total = sorted.length;
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const offset = (safePage - 1) * perPage;
  const pageRows = sorted.slice(offset, offset + perPage);

  return {
    rows: pageRows,
    total,
    totalPages,
    selectedCategory,
    selectedCategorySlug,
    dynamicSection,
    categoryId,
    priceBounds: light.priceBounds || { min: 0, max: 10000 },
  };
}

/**
 * 商品詳情（鏡像 app.js GET /product/:id）。
 * 回傳 { row, shard, relatedRows } 或 null（搵唔到 / 唔存在）。
 */
function getProductDetail(id) {
  const light = loadLight();
  const pid = Number(id);
  if (!Number.isFinite(pid)) return null;
  const byId = indexProducts(light);
  const row = byId.get(pid);
  if (!row) return null;

  const shard = loadShard(pid)[String(pid)] || {
    gallery_images: [],
    sections: [],
    janCodes: [],
    relatedGuides: [],
    reviews: [],
  };

  const relatedRows = (light.products || [])
    .filter((p) => p.id !== pid && p.category_id != null && p.category_id === row.category_id)
    .sort(compareCreatedDesc)
    .slice(0, 4);

  return { row, shard, relatedRows };
}

module.exports = {
  isSnapshotMode,
  getLight,
  listProducts,
  getProductDetail,
  SHARD_COUNT,
};
