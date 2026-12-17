function getFallbackCenterModules() {
  return [
    { title: '新貨入荷：最新上架商品', subtitle: '即刻睇吓新上架有咩值得入手', href: '/products?page=1', image_url: '/assets/mzakka/banners/214x78.jpg' },
    { title: '人氣熱選：精選分類推薦', subtitle: '由【商品分類】開始搵你想要嘅類型', href: '/products?page=1', image_url: '/assets/mzakka/banners/M_zakka_214x78.jpg' },
    { title: '會員服務：快速登入/註冊', subtitle: '建立帳戶後更方便追蹤同管理訂單', href: '/login', image_url: '/assets/mzakka/banners/214_78(1).png' },
  ];
}

// 隨機 MZAKKA 圖用嘅預設標題
const RANDOM_CENTER_META = [
  { title: '精選推薦', subtitle: '即刻睇吓最新人氣商品' },
  { title: '人氣熱選', subtitle: '由【商品分類】開始搵你想要嘅類型' },
  { title: '注目新貨', subtitle: '日本正貨直送入港，現貨即出' },
];

// 由 MZAKKA 圖床（i.mzakka.com）隨機抽 N 張圖做中央 banner；
// 連結一律去返自己嘅商品頁，唔會送客去 mzakka.com。
function buildRandomCenterModules(imageUrls = [], count = 3) {
  const pool = (Array.isArray(imageUrls) ? imageUrls : [])
    .filter((u) => typeof u === 'string' && u.trim());
  if (pool.length === 0) return [];

  // Fisher–Yates 洗牌，每次刷新唔同
  const arr = pool.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }

  return arr.slice(0, count).map((imageUrl, index) => {
    const meta = RANDOM_CENTER_META[index % RANDOM_CENTER_META.length];
    return {
      key: `mzakka-random-${index}`,
      type: 'banner',
      title: meta.title,
      subtitle: meta.subtitle,
      href: '/products?page=1',
      image_url: imageUrl,
      sort_order: index,
      payload: null,
    };
  });
}

function partitionHomeModules(modules = [], options = {}) {
  const clean = (Array.isArray(modules) ? modules : [])
    .filter(Boolean)
    .map((module, index) => ({
      key: module.module_key || module.moduleKey || `module-${index}`,
      type: module.module_type || module.moduleType || 'banner',
      title: module.title || null,
      subtitle: module.subtitle || null,
      href: module.target_url || module.targetUrl || '/products?page=1',
      image_url: module.image_url || module.imageUrl || null,
      sort_order: Number(module.sort_order != null ? module.sort_order : module.sortOrder || index),
      payload: module.payload_json || module.payload || null,
    }))
    .filter((module) => module.image_url);

  // Never send customers off-store: scraped mzakka banners point at
  // mzakka.com (the supplier/competitor). Keep only internal links; fall back
  // to our own promo modules when there aren't enough.
  const isInternal = (href) => {
    try {
      const u = new URL(href, 'http://local');
      return u.host === 'local' && (u.pathname === '/' || u.pathname.startsWith('/'));
    } catch {
      return false;
    }
  };
  const ordered = clean.slice().sort((a, b) => a.sort_order - b.sort_order);
  const internal = ordered.filter((m) => isInternal(m.href || ''));
  // 內部 banner 夠 3 張就用本地；唔夠就隨機由 MZAKKA 圖床抽圖（連結仍去自己商品頁），
  // 都抽唔到先退返本地寫死圖。
  let center;
  if (internal.length >= 3) {
    center = internal.slice(0, 3);
  } else {
    const randomCenter = buildRandomCenterModules(options.centerPool, 3);
    center = (randomCenter.length ? randomCenter : getFallbackCenterModules()).slice(0, 3);
  }
  // left/right side modules: also internal-only
  const sidePool = internal.length >= 3 ? internal.slice(3) : [];
  const left = sidePool.slice(0, 2);
  const right = sidePool.slice(2, 3);

  return {
    all: ordered,
    center: center.length ? center : getFallbackCenterModules(),
    left,
    right,
  };
}

module.exports = {
  getFallbackCenterModules,
  buildRandomCenterModules,
  partitionHomeModules,
};
