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

// ---- 公開 API／頁面（Phase 1：爬蟲可達路徑，零 DB）-----------------------------

function getBrands() {
  const light = loadLight();
  return (light && light.brands) || [];
}

function getProductTags() {
  const light = loadLight();
  return (light && light.productTags) || [];
}

// 鏡像 routes/products-full.js GET /api/categories/tree：原 row + children 樹。
function getCategoriesTree() {
  const light = loadLight();
  const categories = (light && light.categoriesRaw) || [];
  const map = {};
  const roots = [];
  for (const cat of categories) map[cat.id] = { ...cat, children: [] };
  for (const cat of categories) {
    if (cat.parent_id && map[cat.parent_id]) map[cat.parent_id].children.push(map[cat.id]);
    else if (!cat.parent_id) roots.push(map[cat.id]);
  }
  return { tree: roots, all: categories };
}

function getContactWarehouse() {
  const light = loadLight();
  return (light && light.contactWarehouse) || null;
}

function getGuides() {
  const light = loadLight();
  return (light && light.guides) || [];
}

function getGuideBySlug(slug) {
  const light = loadLight();
  if (!light || !light.guideBySlug) return null;
  return light.guideBySlug[String(slug)] || null;
}

function getGuideRelatedProduct(postId) {
  const light = loadLight();
  if (!light || !light.guideRelatedProduct) return null;
  return light.guideRelatedProduct[String(postId)] || null;
}

// Sitemap 產品清單（build 期抽好嘅 {id, updated_at}），runtime 零 DB 出 /sitemap*.xml。
function getSitemapProducts() {
  const light = loadLight();
  return (light && light.sitemapProducts) || [];
}

// 公開商品投影：鏡像 utils/publicProductColumns.js 白名單 + brand_name/category_name/total_stock。
// name_zh_hk / description_zh_hk 複用合併後嘅 name / description（見 builder 註解）。
function publicProductFromRow(row, shard) {
  return {
    id: row.id,
    name: row.name,
    name_zh_hk: row.name,
    slug: row.slug,
    description: row.description,
    description_zh_hk: row.description,
    short_description: row.short_description != null ? row.short_description : null,
    short_description_zh_hk: row.short_description_zh_hk != null ? row.short_description_zh_hk : null,
    price: row.price_raw,
    original_price: row.original_price_raw,
    image_url: row.image_url,
    gallery_images: shard ? (shard.gallery_images || null) : null,
    video_url: row.video_url != null ? row.video_url : null,
    category_id: row.category_id,
    brand_id: row.brand_id != null ? row.brand_id : null,
    product_type: row.product_type != null ? row.product_type : null,
    is_featured: !!row.is_featured,
    is_digital: !!row.is_digital,
    enable_reviews: row.enable_reviews !== false,
    average_rating: row.average_rating,
    review_count: row.review_count,
    status: row.status || 'active',
    source: row.source != null ? row.source : null,
    meta_title: row.meta_title != null ? row.meta_title : null,
    meta_description: row.meta_description != null ? row.meta_description : null,
    publish_at: row.publish_at != null ? row.publish_at : null,
    created_at: row.created_at,
    updated_at: row.updated_at != null ? row.updated_at : null,
    brand_name: row.brand_name != null ? row.brand_name : null,
    category_name: row.category_name != null ? row.category_name : null,
    total_stock: Number(row.stock || 0),
  };
}

// 鏡像 routes/products-full.js GET /api/products（分頁／排序全喺記憶體做，零 DB）。
function listApiProducts({ page = 1, pageSize = 24, categoryId, brandId, search, sort = 'created_at', order = 'desc' }) {
  const light = loadLight();
  const all = (light && light.products) || [];
  const cid = categoryId != null && categoryId !== '' ? String(categoryId) : null;
  const bid = brandId != null && brandId !== '' ? String(brandId) : null;
  const term = search ? String(search).toLowerCase() : '';

  const rows = all.filter((p) => {
    if (cid != null && String(p.category_id) !== cid) return false;
    if (bid != null && String(p.brand_id) !== bid) return false;
    if (term) {
      const name = String(p.name || '').toLowerCase();
      const desc = String(p.description || '').toLowerCase();
      if (!name.includes(term) && !desc.includes(term)) return false;
    }
    return true;
  });

  let sorted;
  if (sort === 'popular') {
    sorted = rows.slice().sort((a, b) => (Number(b.is_featured) - Number(a.is_featured))
      || String(b.created_at || '').localeCompare(String(a.created_at || '')));
  } else {
    const getters = {
      updated_at: (p) => String(p.updated_at || ''),
      price: (p) => Number(p.price_raw || 0),
      name: (p) => String(p.name || ''),
      average_rating: (p) => Number(p.average_rating || 0),
      review_count: (p) => Number(p.review_count || 0),
      created_at: (p) => String(p.created_at || ''),
    };
    const getter = getters[sort] || getters.created_at;
    const dir = String(order).toLowerCase() === 'asc' ? 1 : -1;
    sorted = rows.slice().sort((a, b) => {
      const va = getter(a);
      const vb = getter(b);
      const c = typeof va === 'string' ? va.localeCompare(vb) : va - vb;
      return c * dir;
    });
  }

  const total = sorted.length;
  const totalPages = Math.ceil(total / pageSize);
  const offset = (Math.max(1, page) - 1) * pageSize;
  const pageRows = sorted.slice(offset, offset + pageSize);
  return { products: pageRows.map((r) => publicProductFromRow(r, null)), total, totalPages };
}

// 鏡像 GET /api/products/featured。
function featuredApiProducts(limit = 8) {
  const light = loadLight();
  const rows = ((light && light.products) || [])
    .filter((p) => p.is_featured && (p.status || 'active') === 'active')
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
    .slice(0, limit);
  return rows.map((r) => publicProductFromRow(r, null));
}

// 鏡像 GET /api/products/:slug（product + skus + related_products + reviews，全部由快照砌）。
function getApiProductBySlug(slug) {
  const light = loadLight();
  if (!light) return null;
  const row = (light.products || []).find((p) => String(p.slug) === String(slug) && (p.status || 'active') === 'active');
  if (!row) return null;
  const shard = loadShard(row.id)[String(row.id)] || {};
  const product = publicProductFromRow(row, shard);
  const skus = (shard.skus || []).map((s) => ({
    id: s.id, product_id: s.product_id, sku: s.sku, barcode: s.barcode,
    attributes: s.attributes, price: s.price, original_price: s.original_price,
    stock: s.stock, weight: s.weight, weight_unit: s.weight_unit,
    is_active: s.is_active, created_at: s.created_at, updated_at: s.updated_at,
  }));
  const related_products = (shard.relatedProducts || []).map((r) => ({
    id: r.id, name: r.name, slug: r.slug, price: r.price,
    image_url: r.image_url, average_rating: r.average_rating,
  }));
  const reviews = (shard.reviews || []).map((r) => ({
    id: r.id, product_id: row.id, rating: r.rating, title: r.title,
    content: r.content, is_verified: r.is_verified, created_at: r.created_at,
    username: null, first_name: r.author != null ? r.author : null, last_name: null,
  }));
  return { product, skus, related_products, reviews };
}

// 鏡像 GET /api/products/:id（numeric；實際由 routes/products.js 處理）。
// 只回單件公開投影（DB 版 response 為 { product }）。
function getApiProductById(id) {
  const light = loadLight();
  if (!light) return null;
  const row = (light.products || []).find((p) => String(p.id) === String(id) && (p.status || 'active') === 'active');
  if (!row) return null;
  return publicProductFromRow(row, null);
}

// 鏡像 GET /api/search-suggestions（header autocomplete）。
function searchSuggestions(term) {
  const light = loadLight();
  const t = String(term || '').toLowerCase();
  if (!light || !t) return { products: [], categories: [] };
  const products = (light.products || []).filter((p) => {
    const name = String(p.name || '').toLowerCase();
    const desc = String(p.description || '').toLowerCase();
    const blob = String(p.search_blob || '');
    return name.includes(t) || desc.includes(t) || blob.includes(t);
  }).sort((a, b) => Number(b.id) - Number(a.id)).slice(0, 8)
    .map((p) => ({ id: Number(p.id), name: String(p.name), priceCents: Number(p.price_cents), image: p.image_url }));
  const categories = ((light.categories && light.categories.flat) || [])
    .filter((c) => String(c.name || '').toLowerCase().includes(t))
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')))
    .slice(0, 4)
    .map((c) => ({ slug: c.slug, name: String(c.name) }));
  return { products, categories };
}

module.exports = {
  isSnapshotMode,
  getLight,
  listProducts,
  getProductDetail,
  getBrands,
  getProductTags,
  getCategoriesTree,
  getContactWarehouse,
  getGuides,
  getGuideBySlug,
  getGuideRelatedProduct,
  getSitemapProducts,
  listApiProducts,
  featuredApiProducts,
  getApiProductBySlug,
  getApiProductById,
  searchSuggestions,
  SHARD_COUNT,
};
