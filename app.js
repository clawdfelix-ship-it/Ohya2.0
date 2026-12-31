const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const https = require('https');
const crypto = require('crypto');
require('dotenv').config();

// Image utilities
const { findLocalImage, generatePlaceholder, getRemoteUrl, toProxyUrl } = require('./utils/imageUtils');
const { getConnectionString, getPool } = require('./utils/getPool');
const { createTranslator } = require('./utils/i18n');
const { mapDbProductToStorefrontProduct } = require('./utils/storefrontDbMapper');
const { mapRowsToRankingProducts } = require('./utils/homepageQuery');
const { yenToHkdCents } = require('./utils/currency');
const { buildCategoryTree } = require('./utils/storefrontCategories');
const { partitionHomeModules } = require('./utils/storefrontHomeModules');
const { resolveStorefrontCategoryName } = require('./utils/categoryTranslations');
const { getProductsOrderBy, normalizeProductsSort, withStockPriority } = require('./lib/productsSort');
const { registerSitemapRoutes } = require('./routes/sitemap');
const { normalizeMeasurementId } = require('./lib/ga4');
const { buildTimeline, attachTimeline } = require('./lib/orderTimeline');
const { fetchHtml, extractDescriptionFromDetailHtml } = require('./scripts/fetch-mzakka-description');
const { loginLimiter, createAdminWriteMiddleware, webhookLimiter, cspReportLimiter, createStorefrontReadLimiter } = require('./utils/security/rateLimiters');
const { normalizeCspReports } = require('./utils/security/cspReport');
const { storeInfo } = require('./utils/storeInfo');
const { buildProductSearchCondition, productSearchLike } = require('./utils/productSearch');
const { fetchGoogleReviews } = require('./utils/googleReviews');
const {
  isInStockCategory,
  inStockSqlCondition,
  withInStockSpecial,
  sampleInStockProducts,
} = require('./utils/inStock');
const storefrontSnapshot = require('./utils/storefrontSnapshot');

let cachedSharp;
function getSharp() {
  if (cachedSharp !== undefined) return cachedSharp;
  try {
    cachedSharp = require('sharp');
  } catch (error) {
    console.error('sharp unavailable:', error && error.message ? error.message : String(error));
    cachedSharp = null;
  }
  return cachedSharp;
}

const app = express();
const port = process.env.PORT || 3000;

const dictZhHK = JSON.parse(fs.readFileSync(path.join(__dirname, 'locales', 'zh-HK.json'), 'utf8'));

if (process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 1);
}

// Custom-domain SEO migration only: .net + .com apex -> www.com (308; path + query retained).
// Sensitive endpoints, vercel.app/preview deployments, and other hosts remain untouched.
const { createDomainRedirectMiddleware } = require('./utils/domainMigration');
app.use(createDomainRedirectMiddleware());

const cspMode = String(process.env.CSP_MODE || 'report').toLowerCase();
const cspReportOnly = cspMode !== 'enforce';
const cspReportPath = String(process.env.CSP_REPORT_PATH || '/csp-report');

app.use(helmet({
  contentSecurityPolicy: {
    reportOnly: cspReportOnly,
    useDefaults: true,
    directives: {
      defaultSrc: ["'self'"],
      baseUri: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", 'https://cdn.tailwindcss.com', 'https://cdn.lordicon.com'],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://cdn.tailwindcss.com'],
      imgSrc: ["'self'", 'data:', 'https:'],
      fontSrc: ["'self'", 'data:', 'https:'],
      connectSrc: ["'self'", 'https:'],
      reportUri: [cspReportPath],
    },
  },
}));

const csrf = require('csurf');
const cookieParser = require('cookie-parser');

// 共用 secret：session 同 cookie-based CSRF 都用佢。
const appSecret = process.env.SESSION_SECRET || (
  process.env.NODE_ENV === 'production' ? crypto.randomBytes(32).toString('hex') : 'dev-secret-change-me'
);

// CSRF token 改用 cookie-based secret（唔再綁 session）。
// 原因：session-based csurf 會喺每個「匿名」請求寫 csrfSecret 落 session，
// 觸發 connect-pg-simple 一次 DB 寫入 → 爬蟲狂掃（首頁/商品頁）會不斷喚醒 Neon。
// cookie-based 下，匿名訪客嘅 session 維持 uninitialized（saveUninitialized:false），
// 完全零 DB 寫入；已登入用戶身份照樣用 session，CSRF 驗證改用簽名 cookie（double-submit）。
const csrfProtection = csrf({
  cookie: {
    key: '_csrf',
    signed: true,
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
  },
});
// Storefront 瀏覽頁（首頁／列表／產品詳情）= 容許 CDN 邊緣快取嘅「統一匿名 shell」。
// 呢啲 GET 唔經 csurf，所以 response 唔會再 `Set-Cookie: _csrf`，
// 滿足 Vercel CDN 嘅快取條件（有 Set-Cookie 一律唔 cache）。
// 代價：頁內 CSRF token／登入狀態／批發價改由瀏覽器端 hydrate（public/js/session-hydrate.js）。
function isCacheableStorefrontGet(req) {
  if (String(req.method || 'GET').toUpperCase() !== 'GET') return false;
  const p = String(req.path || '');
  if (p === '/' || p === '/products' || p === '/products/') return true;
  if (p.startsWith('/product/')) return true;
  return false;
}

function shouldSkipCsrf(req) {
  const m = String(req.method || 'GET').toUpperCase();
  if (m === 'HEAD' || m === 'OPTIONS') return true;
  if (isCacheableStorefrontGet(req)) return true; // 匿名 shell：唔設 _csrf cookie，先可以 CDN cache
  const p = String(req.path || '');
  if (p === '/api/health') return true; // 監控探測：唔需要 CSRF，避免建立 session／寫 DB
  // 公開唯讀 catalog GET：唔因用戶而異、唔改狀態，唔需要 CSRF token。
  // 跳過 csurf 先唔會 `Set-Cookie: _csrf`，Vercel CDN 先肯邊緣快取
  // （配合 routes/products-full.js 嘅 s-maxage 頭），令爬蟲／匿名訪客唔使次次入 function 查 DB。
  if (p === '/api/products/featured' || p === '/api/categories/tree') return true;
  // 公開商品列表 API：唯讀、唔因用戶而異。跳過 csurf 先唔會 Set-Cookie，
  // 配合 routes/products-full.js 嘅 s-maxage 頭，令 CDN 可以邊緣快取、爬蟲零 DB。
  if (p === '/api/products') return true;
  if (p.startsWith('/webhooks/')) return true;
  if (p.startsWith('/api/internal/')) return true; // 內部 jobs 用 x-sync-secret 認證，唔使 CSRF token
  if (p.startsWith('/api/agent/')) return true; // 獨立 DB-backed Bearer credential，絕不使用 Admin session
  if (p.startsWith('/api/analytics/')) return true; // 前台事件收集：public、fail-open、只寫非識別資料
  if (p === cspReportPath) return true;
  return false;
}

const mzakkaDescriptionCache = new Map();
const mzakkaDescriptionTtlMs = 6 * 60 * 60 * 1000;

async function maybeHydrateMzakkaDescription({ productId, slug, name, description }) {
  const s = String(slug || '');
  if (!s.startsWith('mzakka-')) return null;

  const curDesc = description == null ? '' : String(description).trim();
  const curName = name == null ? '' : String(name).trim();
  if (curDesc && curDesc !== curName) return null;

  const itemId = s.slice('mzakka-'.length).toUpperCase();
  if (!itemId) return null;

  const now = Date.now();
  const cached = mzakkaDescriptionCache.get(itemId);
  if (cached && cached.desc != null && now - cached.at < mzakkaDescriptionTtlMs) {
    return String(cached.desc || '').trim() || null;
  }
  if (cached && cached.promise) {
    const d = await cached.promise;
    return d ? String(d).trim() : null;
  }

  const url = `https://mzakka.com/pc/detail/item.php?item_id=${encodeURIComponent(itemId)}`;
  const promise = (async () => {
    const html = await fetchHtml(url);
    const d = extractDescriptionFromDetailHtml(html);
    const out = d ? String(d).trim() : '';
    mzakkaDescriptionCache.set(itemId, { at: Date.now(), desc: out });
    return out;
  })();

  mzakkaDescriptionCache.set(itemId, { at: now, promise });
  const fetched = await promise;
  const out = fetched ? String(fetched).trim() : '';
  if (!out) return null;

  await pool.query(
    `UPDATE products
     SET description_zh_hk = $2
     WHERE id = $1
       AND (
         description_zh_hk IS NULL
         OR btrim(description_zh_hk) = ''
         OR btrim(description_zh_hk) = btrim(name_zh_hk)
       )`,
    [productId, out]
  );

  return out;
}

// Database connection - Vercel serverless compatible
const connectionString = getConnectionString();

if (!connectionString) {
  console.error('DATABASE_URL is not set');
}

const pool = getPool();

// 由 app_settings 載入已存 JPY→HKD 匯率（失敗退回 env/預設）。
//
// 以前係「開機即查一次」，但 serverless 每次冷啟動都會執行 → 任何請求（包括
// /api/health 監控探測）都會查一次 DB，令 Neon 5 分鐘閒置休眠永遠達唔到。
// 改為「延後載入 + memoize」：第一次非 health 請求先查一次，之後沿用記憶體值；
// health 檢查完全唔會觸發 DB 查詢。
//
// 再進一步（2026-12-30）：若已經用環境變數 JPY_HKD_RATE 注入匯率，就完全唔查 DB。
// serverless 每個 lambda 新實例（冷啟動）原本都會查一次 app_settings 匯率，係一個
// 持續喚醒 Neon 嘅來源；改成 build-time／Vercel env 注入後，冷啟動零 DB。
// ⚠️ 一旦設定 env，就以 env 為準（唔會再讀 DB app_settings），改成 DB 更新匯率後
//    要同步更新 Vercel env 先生效。未設定 env 就完全維持舊行為（DB 為準）。
let runtimeRateLoadPromise = null;
function ensureRuntimeRateLoaded() {
  if (!connectionString) return null;
  const envRate = Number(process.env.JPY_HKD_RATE);
  if (Number.isFinite(envRate) && envRate > 0) return null; // 已由 env 注入：零 DB 查詢
  if (runtimeRateLoadPromise) return runtimeRateLoadPromise;
  runtimeRateLoadPromise = (async () => {
    try {
      const { getSetting } = require('./utils/settings');
      const { setRuntimeRate } = require('./utils/currency');
      const row = await getSetting(pool, 'jpy_hkd_rate');
      const v = row && row.value !== null ? Number(row.value) : NaN;
      if (Number.isFinite(v) && v > 0) {
        setRuntimeRate(v);
        console.log(`💱 JPY→HKD 匯率已由資料庫載入：${v}`);
      }
    } catch (err) {
      console.warn('載入匯率設定失敗（沿用 env/預設）：', err.message);
      runtimeRateLoadPromise = null; // 容許下次再試
    }
  })();
  return runtimeRateLoadPromise;
}

// EJS 模板引擎配置
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Middleware
const { buildCorsOptions } = require('./utils/security/cors');
app.use(cors(buildCorsOptions({
  nodeEnv: process.env.NODE_ENV,
  allowedOriginsEnv: process.env.CORS_ALLOWED_ORIGINS || '',
})));
app.use('/api/auth/login', loginLimiter());
app.use('/webhooks', webhookLimiter());
app.use(cspReportPath, cspReportLimiter());
app.use(cspReportPath, express.json({ type: ['application/csp-report', 'application/reports+json', 'application/json'] }));
app.use('/api/admin', createAdminWriteMiddleware());
app.use(express.json({
  limit: '4mb',
  verify: (req, res, buf) => {
    req.rawBody = buf;
  },
}));
app.use(express.urlencoded({ extended: true }));

// DIAGNOSTIC: log every request to stderr so Vercel build/deploy events
// capture routing details. Helps debug 500-on-prod where runtime logs
// are Pro-plan gated. Remove after root cause is found.
app.use((req, res, next) => {
  // 加埋 UA：而家查出邊個 crawler 喺度枚舉 /product/<id>，靠 UA 先分到係邊隻 bot。
  const p = String(req.path || '');
  if (p === '/' || p === '/products' || p.startsWith('/product/')) {
    // storefront HTML 頁：額外 log headers，用嚟分辨「真瀏覽器／正規 bot」同「匿名爬蟲」
    // （好似 X11; Linux x86_64 + Chrome/143 呢隻每 4 秒掃一個唔同 product id）。臨時診斷。
    const fwd = String(req.get('x-forwarded-for') || '').split(',')[0].trim();
    const ipPrefix = fwd ? fwd.split('.').slice(0, 2).join('.') : '';
    console.error('[nav]', req.method, 'path=', p,
      'ua=', req.get('user-agent') || '',
      '| accept=', req.get('accept') || '',
      '| al=', req.get('accept-language') || '',
      '| sfm=', req.get('sec-fetch-mode') || '',
      '| sfd=', req.get('sec-fetch-dest') || '',
      '| sfs=', req.get('sec-fetch-site') || '',
      '| sfuser=', req.get('sec-fetch-user') || '',
      '| chua=', req.get('sec-ch-ua') || '',
      '| chp=', req.get('sec-ch-ua-platform') || '',
      '| uir=', req.get('upgrade-insecure-requests') || '',
      '| pri=', req.get('priority') || '',
      '| ref=', req.get('referer') || '',
      '| ip=~' + ipPrefix);
  } else {
    console.error('[req]', req.method, 'path=', p, 'url=', req.url, 'ua=', req.get('user-agent') || '', 'baseUrl=', req.baseUrl);
  }
  next();
});

// 擋爬蟲：UA 明顯唔係瀏覽器／搜尋引擎（python-requests、curl、Go-http-client、
// Scrapy、axios…）就直接 410。呢步放喺「查 DB 之前」，所以唔會喚醒 Neon。
// Googlebot／Bingbot／社交預覽 bot 一律唔會用呢啲 UA，唔會被擋。
const SCRAPER_UA_RE = /(python-requests|python-urllib|aiohttp|httpx|scrapy|curl\/|wget\/|go-http-client|java\/|libwww|okhttp|axios\/|node-fetch|guzzle|httpclient)/i;
// 非必要 SEO／購物／反向連結爬蟲：實測佢哋不停枚舉唔同嘅 /product/<id>，每次首見都
// 唔會 cache，令 function 每 1–3 分鐘查一次 DB，keep 住喚醒 Neon。呢啲 UA 唔會為網店
// 帶嚟真實生意，一次過擋。Googlebot／Bingbot／Googlebot-Image／meta／Apple 預覽全部唔喺名單。
const NONESSENTIAL_BOT_UA_RE = /(serankingbacklinksbot|geedoshopproductfinder|semrushbot|petalbot|bytespider|ahrefsbot|dotbot|mj12bot|dataforseobot|blexbot|barkrowler|magpie-crawler|zoominfobot|imagesiftbot)/i;
app.use((req, res, next) => {
  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD') {
    const p = String(req.path || '');
    const ua = req.get('user-agent') || '';
    if (!p.startsWith('/api/') && !p.startsWith('/webhooks/') && (SCRAPER_UA_RE.test(ua) || NONESSENTIAL_BOT_UA_RE.test(ua))) {
      return res.status(410).type('text/plain').send('Gone');
    }
  }
  next();
});

// 舊站圖片路徑（/image/catalog/product/...、/image/<vendor>/...）已經唔存在，但
// Googlebot-Image 仲喺度爬，每次都會跌落下面 storefront DB middleware（積分／分類）→ 無謂
// 喚醒 Neon。圖片 proxy 真正 route 只認 32 位 hex（/image/:hash）；其餘 /image/* 一律 410。
const IMAGE_HASH_RE = /^[a-f0-9]{32}$/i;
app.use((req, res, next) => {
  const p = String(req.path || '');
  if (p.startsWith('/image/') && !IMAGE_HASH_RE.test(p.slice('/image/'.length))) {
    return res.status(410).type('text/plain').send('Gone');
  }
  next();
});

// 爬蟲實測改用「複數」路徑 /products/<id>（例如 /products/27160388403257、
// /products/%E8%97%8D%E8%89%B2）繞過 storefront cache 判定（isCacheableStorefrontGet 只認
// 精確 /products 同單數 /product/），跌落下面 storefront DB middleware → 查 DB → 喚醒 Neon。
// 呢條路徑本身冇 route（只有 app.get('/products') 精確匹配），一律 410。放喺任何查 DB
// middleware 之前，所以完全唔會查 DB。注意用 (.+) 而唔係 (.*)：/products/ 空後綴唔擋，
// 照舊交返 express 精確 route 渲染列表頁。
app.use((req, res, next) => {
  const method = String(req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return next();
  if (/^\/products\/.+/.test(String(req.path || ''))) {
    return res.status(410).type('text/plain').send('Gone');
  }
  next();
});

// ★ JS 握手閘（只喺 production 開）：storefront HTML（首頁／列表／產品詳情）要求一個
// 「由瀏覽器 JS 換返嚟」嘅簽名 cookie。冇有效 cookie → 回一張極輕量 challenge 頁，
// 內聯 JS 先做一個廉價 proof-of-work（SHA-256），再向 /__jsh 換簽名 cookie 之後 reload。
// 呢一步放喺「任何查 DB 嘅 middleware 之前」，所以挑戰請求完全唔會查 DB、唔會喚醒 Neon。
// challenge 用 Cache-Control: no-store，唔會污染 edge cache，所以 edge cache 永遠只會
// 儲存「真頁面」（首頁／詳情頁本身照舊快取）。
//
// 為何要咁做：實測有一批「匿名人肉 Chrome 爬蟲」——每次唔同 IP（AWS 雲端代理輪換），
// UA 同 headers 抄到同真 Chrome byte 一樣（連 sec-ch-ua / sec-fetch-* / upgrade-insecure-
// requests 都齊），UA／headers 完全擋唔到。佢哋不停枚舉唔同 /product/<id>，每頁首見都
// cache MISS → 查 DB → 令 Neon 5 分鐘都閒唔到（永遠去唔到 INACTIVE）。
//
// v1 嘅漏洞：cookie 值係寫死嘅公開固定值 `__jsh=1`，爬蟲淨係睇一次 challenge HTML 就
// 知要點自己 set，根本唔使跑 JS 就繞過。v2 修正：cookie 值改為 **server HMAC 簽名**，
// 而且唔喺 HTML 直接泄露，必須提交一個由 challenge 頁 JS 計出嚟嘅 PoW 解答先換到。
// 純「手動 set cookie」或「照抄 cookie」嘅爬蟲攞唔到有效值 → 永遠卡喺 challenge（唔查 DB）。
// 正規搜尋引擎／社交預覽 bot 唔跑 JS，用 UA 白名單放行（佢哋要 SEO／出預覽卡）。
//
// 只喺 production 開：本地 dev 唔會見到 challenge；HTTP 測試用 NODE_ENV=test 唔受影響。
const JS_HANDSHAKE_COOKIE = '__jsh';
const JSH_SECRET = process.env.JSH_SECRET || process.env.SESSION_SECRET || appSecret;
const JSH_TTL_MS = 30 * 24 * 3600 * 1000; // 簽名 cookie 有效期（30 日）
const JSH_NONCE_TTL_MS = 10 * 60 * 1000; // challenge nonce 有效期（10 分鐘）
const JSH_POW_PREFIX = '0000'; // PoW 難度：SHA-256 hex 頭 4 位為 0（平均 65,536 次）

function jshSign(kind, payload) {
  return crypto.createHmac('sha256', JSH_SECRET).update(kind + '.' + payload).digest('hex').slice(0, 32);
}
// challenge 頁用嘅 nonce：`n1.<ts36>.<rand>.<sig>`（server 簽名，防爬蟲自製）
function jshMakeNonce() {
  const payload = Date.now().toString(36) + '.' + crypto.randomBytes(9).toString('hex');
  return 'n1.' + payload + '.' + jshSign('n1', payload);
}
function jshVerifyNonce(nonce) {
  const parts = String(nonce || '').split('.');
  if (parts.length !== 4 || parts[0] !== 'n1') return false;
  if (jshSign('n1', parts[1] + '.' + parts[2]) !== parts[3]) return false;
  const t = parseInt(parts[1], 36);
  return Number.isFinite(t) && Date.now() - t <= JSH_NONCE_TTL_MS;
}
// 發放嘅簽名 cookie 值：`v1.<ts36>.<sig>`
function jshMakeCookieValue() {
  const ts = Date.now().toString(36);
  return 'v1.' + ts + '.' + jshSign('v1', ts);
}
function jshVerifyCookieValue(value) {
  const parts = String(value || '').split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return false;
  const expect = jshSign('v1', parts[1]);
  if (parts[2].length !== expect.length) return false;
  try {
    if (!crypto.timingSafeEqual(Buffer.from(parts[2]), Buffer.from(expect))) return false;
  } catch (err) {
    return false;
  }
  const t = parseInt(parts[1], 36);
  return Number.isFinite(t) && Date.now() - t <= JSH_TTL_MS;
}
function jshVerifyPow(nonce, solution) {
  const s = String(solution || '');
  if (!/^\d{1,12}$/.test(s)) return false;
  const hex = crypto.createHash('sha256').update(nonce + ':' + s).digest('hex');
  return hex.slice(0, JSH_POW_PREFIX.length) === JSH_POW_PREFIX;
}
function hasValidJshCookie(req) {
  const m = /(?:^|;\s*)__jsh=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return false;
  let v = m[1];
  try {
    v = decodeURIComponent(v);
  } catch (err) {
    /* 用原值 */
  }
  return jshVerifyCookieValue(v);
}
// 正規 bot 白名單：唔跑 JS都要放行（搜尋引擎 SEO／社交平台連結預覽／站長工具）。
const LEGIT_BOT_UA_RE = /(googlebot|google-inspectiontool|googleother|adsbot-google|mediapartners-google|bingbot|msnbot|duckduckbot|baiduspider|yandex|applebot|sogou|exabot|facebookexternalhit|facebot|twitterbot|linkedinbot|pinterest|slackbot|discordbot|telegrambot|whatsapp|skypeuripreview|embedly|quora link preview|vkshare|w3c_validator|chrome-lighthouse|lighthouse|gtmetrix|pingdom|uptimerobot|betteruptime|statuscake)/i;
// challenge 頁：內聯 JS 做 PoW（SHA-256 頭 4 位為 0）→ 向 /__jsh 換簽名 cookie → reload。
// nonce 由 server 簽名（防爬蟲自製），所以爬蟲必須真跑 JS 先換到有效 cookie。
function buildJshChallengeHtml(nonce) {
  return '<!doctype html><html lang="zh-HK"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<meta name="robots" content="noindex,nofollow"><title>載入中…</title>'
    + '<style>body{font-family:system-ui,-apple-system,"Noto Sans TC",sans-serif;background:#111;color:#ddd;'
    + 'display:flex;align-items:center;justify-content:center;height:100vh;margin:0}'
    + '#jsh-msg{display:none;max-width:22rem;text-align:center;line-height:1.6}</style></head><body>'
    + '<div id="jsh-msg">此網站需要 JavaScript 同 Cookie 先可以瀏覽。請開啟後再試。</div>'
    + '<meta name="jshn" content="' + nonce + '">'
    + '<script>(function(){'
    + 'function fail(){document.getElementById("jsh-msg").style.display="block"}'
    + 'function toHex(b){return Array.prototype.map.call(new Uint8Array(b),function(x){return ("0"+x.toString(16)).slice(-2)}).join("")}'
    + 'var m=document.querySelector(\'meta[name="jshn"]\'),n=m?m.getAttribute("content"):"";'
    + 'if(!n||!window.crypto||!crypto.subtle||!window.TextEncoder){fail();return}'
    + 'var enc=new TextEncoder(),CONC=64,cursor=0;'
    + 'function round(){var jobs=[];for(var k=0;k<CONC;k++){(function(x){'
    + 'jobs.push(crypto.subtle.digest("SHA-256",enc.encode(n+":"+x)).then(function(h){return [x,toHex(h)]}))})(cursor++)}'
    + 'return Promise.all(jobs).then(function(res){for(var j=0;j<res.length;j++){if(res[j][1].slice(0,4)==="0000")return res[j][0]}'
    + 'if(cursor>4000000)return -1;return round()})}'
    + 'round().then(function(sol){if(sol<0){fail();return}'
    + 'return fetch("/__jsh?n="+encodeURIComponent(n)+"&s="+sol,{credentials:"same-origin"})})'
    + '.then(function(r){if(r&&r.ok){location.reload()}else{fail()}}).catch(fail)'
    + '})();</script>'
    + '</body></html>';
}

if (process.env.NODE_ENV === 'production') {
  // 換票口：驗證 server 簽名 nonce + PoW 解答，通過先派簽名 cookie。放喺 challenge 之後、
  // 任何查 DB middleware 之前；呢個 route 本身唔查 DB。
  app.get('/__jsh', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const n = String(req.query.n || '');
    const s = String(req.query.s || '');
    if (!jshVerifyNonce(n) || !jshVerifyPow(n, s)) {
      return res.status(400).type('text/plain').send('bad');
    }
    const secure = req.secure ? '; Secure' : '';
    res.set('Set-Cookie', JS_HANDSHAKE_COOKIE + '=' + jshMakeCookieValue()
      + '; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax' + secure);
    res.status(204).end();
  });

  app.use((req, res, next) => {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return next();
    const p = String(req.path || '');
    if (!(p === '/' || p === '/products' || p === '/products/' || p.startsWith('/product/'))) return next();
    const ua = req.get('user-agent') || '';
    if (LEGIT_BOT_UA_RE.test(ua)) return next(); // 正規 bot：照樣放行（SEO／預覽）
    if (hasValidJshCookie(req)) return next(); // 已經過 JS 握手（簽名有效）
    console.error('[jsh] challenge path=', p, 'ip=~'
      + String(req.get('x-forwarded-for') || '').split(',')[0].trim().split('.').slice(0, 2).join('.'));
    res.status(200)
      .set('Cache-Control', 'no-store')
      .set('X-JS-Handshake', 'required')
      .type('html')
      .send(buildJshChallengeHtml(jshMakeNonce()));
  });
}

// ★ 枚舉式 scraper 閘（只喺 production 開）：有啲 scraper 會跑 JS（所以過咗上面 JS 握手閘），
// 用同一個 IP **順序**（product id 每次 ±1）逐頁爬 /product/<id>，實測每 ~28 秒一頁、24 小時不停。
// 每頁都係 cache MISS → 入 origin 查 DB → 每 28 秒喚醒 Neon 一次 → 永遠去唔到 5 分鐘閒置、
// 令 Neon 瞓唔着（呢個就係長開貴嘅主因）。真人唔會連續幾個 product id 都啱啱相差 1，
// 所以用「同一 IP 連續 5 個同方向 ±1 嘅 id」做判準（in-process、best-effort；低流量下同一
// serverless 實例會連續收到呢批請求，足以擋到）。放喺「任何查 DB middleware 之前」，
// 命中即 410，完全唔查 DB、唔喚醒 Neon。正規 bot（Googlebot／Bingbot…）可能按 sitemap
// 順序爬，所以一律放行唔檢。
const ENUM_SEQ_LEN = 5; // 連續 5 個同方向 ±1 就當枚舉
const ENUM_TRACK_MAX = 12; // 每個 IP 只記住最近 N 個 product id
const enumTrack = new Map(); // ip -> number[]
function isSequentialEnumeration(ip, id) {
  if (!ip) return false;
  let arr = enumTrack.get(ip);
  if (!arr) {
    arr = [];
    enumTrack.set(ip, arr);
  }
  arr.push(id);
  if (arr.length > ENUM_TRACK_MAX) arr.splice(0, arr.length - ENUM_TRACK_MAX);
  if (enumTrack.size > 5000) enumTrack.clear(); // 防記憶體無限增長
  if (arr.length < ENUM_SEQ_LEN) return false;
  const run = arr.slice(-ENUM_SEQ_LEN);
  let dir = 0;
  for (let i = 1; i < run.length; i += 1) {
    const d = run[i] - run[i - 1];
    if (d !== 1 && d !== -1) return false; // 唔係 ±1（例如跳 id）→ 當真人
    if (dir === 0) dir = d;
    else if (d !== dir) return false; // 方向唔一致 → 當真人
  }
  return true;
}
if (process.env.NODE_ENV === 'production') {
  app.use((req, res, next) => {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return next();
    const p = String(req.path || '');
    if (!p.startsWith('/product/')) return next();
    const ua = req.get('user-agent') || '';
    if (LEGIT_BOT_UA_RE.test(ua)) return next(); // 正規 bot：放行（SEO／sitemap 可能順序）
    const m = p.slice('/product/'.length).match(/^(\d+)/);
    if (!m) return next();
    const id = Number(m[1]);
    const ip = String(req.get('x-forwarded-for') || '').split(',')[0].trim() || req.ip || '';
    if (isSequentialEnumeration(ip, id)) {
      console.error('[enum] block path=', p, 'ip=~' + ip.split('.').slice(0, 2).join('.'));
      return res.status(410).type('text/plain').send('Gone');
    }
    next();
  });
}

app.use(express.static(path.join(__dirname, 'public')));
// ★ 前台唯讀濫用防護（Phase 3，只喺 production 開）：針對 storefront 唯讀頁／公開 API
// 做 per-IP 限速（每分鐘 150）。放喺所有 410 閘（UA／枚舉／複數路徑…）之後，所以被擋嘅
// 請求唔會消耗額度；同時喺任何查 DB middleware 之前，命中即 429，完全唔查 DB。
// 正規搜尋引擎／社交預覽 bot 用 UA 白名單放行（SEO 唔受影響）。真人瀏覽頻率遠低於門檻。
const isStorefrontPublicReadPath = (p) => (
  p === '/' || p === '/products' || p === '/products/'
  || p.startsWith('/product/')
  || p === '/guide' || p.startsWith('/guide/')
  || p === '/wholesale'
  || p === '/contact'
  || p.startsWith('/api/products')
  || p === '/api/brands'
  || p.startsWith('/api/categories')
  || p === '/api/product-tags'
  || p.startsWith('/api/search-suggestions')
);
if (process.env.NODE_ENV === 'production') {
  const storefrontReadLimiter = createStorefrontReadLimiter();
  app.use((req, res, next) => {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return next();
    if (!isStorefrontPublicReadPath(String(req.path || ''))) return next();
    const ua = req.get('user-agent') || '';
    if (LEGIT_BOT_UA_RE.test(ua)) return next(); // 正規 bot：放行（SEO）
    return storefrontReadLimiter(req, res, next);
  });
}
app.use((req, res, next) => {
  res.locals.t = createTranslator({ locale: 'zh-HK', dict: dictZhHK });
  res.locals.store = storeInfo;
  // SEO canonical base（www 係 canonical host；apex 已 301 過嚟）
  res.locals.seoCanonicalBase = process.env.SEO_CANONICAL_BASE || 'https://www.ohyagroups.com';
  // GA4 Measurement ID（流量層）。未設定／格式唔啱 → 空字串 → 頁面完全唔會出現 GA4 script。
  res.locals.ga4MeasurementId = normalizeMeasurementId(process.env.GA_MEASUREMENT_ID);
  next();
});

// P3-b 動態 sitemap：index + 分片（分批放量，唔會一次過全開 18,000+ URL）
// - /sitemap.xml              -> sitemap index
// - /sitemap-pages.xml        -> 靜態頁 + 已發佈指南
// - /sitemap-products-N.xml   -> 產品分片（每片 <= 5,000）
//
// Route pattern 放喺 routes/sitemap.js，production 同測試用同一份
// （避免出現「測試全綠但 live route 404」嘅 escape bug）。
registerSitemapRoutes(app, { pool, connectionString });

app.get('/@vite/*', (req, res) => {
  res.status(204).end();
});

// Session configuration
if (connectionString) {
  if (process.env.NODE_ENV === 'production' && !process.env.SESSION_SECRET) {
    console.warn('SESSION_SECRET missing in production; using ephemeral secret (sessions will reset on restart)');
  }
  app.use(session({
    store: new pgSession({
      pool: pool,
      tableName: 'session',
      createTableIfMissing: true,
      // 預設每 60 秒 prune 過期 session（會頻繁寫 DB、喚醒 Neon）。改為每 24 小時
      // 一次，過期判斷不受影響（過期 session 本身唔會被讀取，只係延遲清理）。
      // 每次 prune 都係一次 DELETE → 會喚醒 Neon；serverless 實例多，拉長可減少喚醒。
      pruneSessionInterval: 86400,
    }),
    secret: appSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: process.env.NODE_ENV === 'production' ? 'lax' : undefined,
    },
  }));
} else {
  // Fallback for when DB not configured - still boot so we can see error
  console.warn('No DATABASE_URL, session will not work');
}

// 匯率延後載入：喺第一個「非 health」請求時先查一次 app_settings（memoize）。
// 跳過 health 探測（/api/health 同各種別名，避免監控探測喚醒 Neon）同內建 jobs
// （/api/internal/*：用 x-sync-secret 自己認證、自己有 DB 工作，唔使 storefront 匯率）。
// fire-and-forget 唔阻塞請求（同原本開機 IIFE 一樣係 best-effort，稍後生效）。
function shouldSkipRuntimeRate(p) {
  return p === '/api/health'
    || p === '/healthz'
    || p === '/health'
    || p === '/api/health/full'
    || p.startsWith('/api/health/')
    || p.startsWith('/api/internal/')
    // 前台事件收集：fail-open 只寫 analytics，唔需要匯率／積分／分類（避免無謂 DB 查詢）。
    || p.startsWith('/api/analytics/')
    // 舊站殘留路徑（Shopify／EC-CUBE）：一律 404/410，冇 route，唔應該觸發 storefront DB middleware。
    || p.startsWith('/cdn/')
    || p.startsWith('/upload/')
    || p.startsWith('/collections/')
    || p === '/collections'
    // CSP 報告 POST：只 log + 204，唔渲染頁面，唔需要匯率／積分／分類。
    // 唔跳過嘅話，下面 points config + categories middleware 會每小時喚醒 Neon 查 DB。
    || p === cspReportPath
    // 前台 session 探測（GET）：只讀 req.session 回 JSON（匿名零 DB），唔需要匯率／積分／
    // 分類。唔跳過嘅話，有 JS 嘅爬蟲（實測 HeadlessChrome）每次冷啟都會透過呢個 middleware
    // 查一次 app_settings 匯率 → 喚醒 Neon。反而真正 storefront 頁面 GET 已經會載入匯率。
    || p === '/api/session';
}
app.use((req, res, next) => {
  if (!shouldSkipRuntimeRate(req.path)) {
    ensureRuntimeRateLoaded();
  }
  next();
});

// cookie-parser：cookie-based CSRF 需要讀「已簽名」cookie 做 double-submit 驗證。
app.use(cookieParser(appSecret));

app.use((req, res, next) => {
  if (shouldSkipCsrf(req)) return next();
  return csrfProtection(req, res, next);
});

app.use((req, res, next) => {
  try {
    res.locals.csrfToken = req.csrfToken ? req.csrfToken() : '';
  } catch {
    res.locals.csrfToken = '';
  }
  next();
});

app.use((req, res, next) => {
  res.locals.session = req.session || {};
  next();
});

// Multer for file uploads
const storage = multer.memoryStorage();
const upload = multer({ storage, limits: { fileSize: 10 * 1024 * 1024 } }); // 10MB limit

// Auth middleware
function requireAdmin(req, res, next) {
  if (!connectionString) {
    return res.status(500).json({ error: 'Database not configured' });
  }
  if (req.session && req.session.userId && req.session.isAdmin) {
    return next();
  }
  res.status(401).json({ error: '需要管理員權限' });
}

function requireAuth(req, res, next) {
  if (!connectionString) {
    return res.status(500).json({ error: 'Database not configured' });
  }
  if (req.session && req.session.userId) {
    return next();
  }
  res.status(401).json({ error: '需要登入' });
}

// ===== Image Proxy Endpoint =====
// Serves 235k+ M-ZAKKA product images - checks local filesystem first, then remote proxy
app.get('/image/:hash', async (req, res) => {
  const { hash } = req.params;
  const { w, h } = req.query;
  
  // Validate hash format (MD5 is 32 hex chars)
  if (!/^[a-f0-9]{32}$/i.test(hash)) {
    return res.status(400).send('Invalid image hash');
  }
  
  try {
    let imageBuffer;
    let contentType = 'image/jpeg';
    
    // 1. First try local filesystem
    const localPath = findLocalImage(hash);
    if (localPath) {
      imageBuffer = fs.readFileSync(localPath);
      // Detect content type from extension
      if (localPath.endsWith('.png')) contentType = 'image/png';
      else if (localPath.endsWith('.webp')) contentType = 'image/webp';
      else if (localPath.endsWith('.gif')) contentType = 'image/gif';
    }
    
    // 2. Fallback to remote proxy
    if (!imageBuffer) {
      const remoteUrl = getRemoteUrl(hash);
      imageBuffer = await fetchRemoteImage(remoteUrl);
    }
    
    // 3. Resize if requested using sharp
    const sharp = (w || h) && imageBuffer ? getSharp() : null;
    if (sharp) {
      const width = w ? parseInt(w) : undefined;
      const height = h ? parseInt(h) : undefined;
      
      // Validate dimensions
      if ((width && isNaN(width)) || (height && isNaN(height))) {
        return res.status(400).send('Invalid dimensions');
      }
      
      // Limit maximum dimensions to prevent abuse
      const maxDim = 2000;
      const safeWidth = width ? Math.min(width, maxDim) : undefined;
      const safeHeight = height ? Math.min(height, maxDim) : undefined;
      
      imageBuffer = await sharp(imageBuffer)
        .resize(safeWidth, safeHeight, {
          fit: 'cover',
          withoutEnlargement: true
        })
        .jpeg({ quality: 85, progressive: true })
        .toBuffer();
      
      contentType = 'image/jpeg';
    }
    
    // 4. Set caching headers and send response
    if (imageBuffer) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('Content-Type', contentType);
      return res.send(imageBuffer);
    }
    
  } catch (error) {
    console.warn(`Image proxy error for ${hash}:`, error.message);
  }
  
  // 5. Final fallback: SVG placeholder
  const svg = generatePlaceholder('OHYA2.0', w ? parseInt(w) : 400, h ? parseInt(h) : 400);
  res.setHeader('Cache-Control', 'public, max-age=31536000');
  res.setHeader('Content-Type', 'image/svg+xml');
  res.send(svg);
});

/**
 * Fetch image from remote URL
 * @param {string} url - Remote image URL
 * @returns {Promise<Buffer>} Image buffer
 */
function fetchRemoteImage(url) {
  return new Promise((resolve, reject) => {
    https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
        'Referer': 'https://mzakka.com/'
      },
      timeout: 10000
    }, (response) => {
      if (response.statusCode !== 200) {
        reject(new Error(`HTTP ${response.statusCode}`));
        return;
      }
      
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve(Buffer.concat(chunks)));
    }).on('error', reject)
      .setTimeout(10000, function() {
        this.destroy();
        reject(new Error('Timeout'));
      });
  });
}

// Health check
app.get('/api/health', (req, res) => {
  if (!connectionString) {
    return res.status(500).json({ status: 'error', error: 'DATABASE_URL not configured' });
  }
  res.json({ status: 'ok', message: 'Mzakka E-Commerce API is running' });
});

// 非正式 health 別名：直接 404，唔好跌落去頁面 middleware（points config）而查 DB。
// 主要係擋外部 uptime 監控亂掃常見 path，避免白白喚醒 Neon。
for (const healthAlias of ['/healthz', '/health', '/api/health/full']) {
  app.get(healthAlias, (req, res) => res.status(404).json({ status: 'not_found' }));
}

// Test route to confirm routing works
app.get('/test/health', (req, res) => {
  res.json({ status: 'ok', message: 'Test route working!' });
});

// 輕量 session 探測：畀 storefront「匿名 shell」喺瀏覽器端 hydrate 登入狀態同 CSRF token。
// 呢個 GET 會經 csurf（唔喺 skip 名單），所以匿名訪客會喺呢度先攞到 `_csrf` 簽名 cookie
// —— cookie 只落喺呢個 no-store 嘅 API 回應度，唔會污染被 CDN cache 嘅 HTML。
// 匿名請求零 DB（冇 session cookie → 唔讀 DB；saveUninitialized:false → 唔寫 DB）。
app.get('/api/session', (req, res) => {
  const sess = req.session || {};
  res.set('Cache-Control', 'no-store');
  res.json({
    user: sess.userId
      ? { id: sess.userId, isAdmin: !!sess.isAdmin, isB2b: !!sess.isB2b }
      : null,
    csrfToken: res.locals.csrfToken || '',
  });
});

// Import routes - wrap in try/catch to show errors clearly
try {
  require('./routes/adminPages')(app, pool);
  require('./routes/auth')(app, pool, requireAdmin, requireAuth, bcrypt);
  require('./routes/admin')(app, pool, requireAdmin, upload);
  require('./routes/categories')(app, pool, requireAdmin);
  require('./routes/brands')(app, pool, requireAdmin);
  require('./routes/products')(app, pool, requireAdmin);
  require('./routes/products-full')(app, pool);
  require('./routes/agent-products')(app, pool);
  require('./routes/agent-orders')(app, pool);
  require('./routes/cart')(app, pool, requireAuth);
  require('./routes/orders')(app, pool, requireAuth, requireAdmin);
  require('./routes/admin-order-edit')(app, pool);
  require('./routes/admin-order-create')(app, pool);
  require('./routes/members')(app, pool);
  require('./routes/marketing')(app, pool);
  require('./routes/shipping')(app, pool);
  require('./routes/logistics')(app, pool);
  require('./routes/payme')(app, pool);
  require('./routes/refunds')(app, pool);
  require('./routes/reconciliation')(app, pool);
  require('./routes/reports')(app, pool);
  require('./routes/analytics')(app, pool);
  require('./routes/mzakka-sync')(app, pool);
  require('./routes/daily-sync')(app, pool);
  require('./routes/daily-article')(app, pool);
  require('./routes/admin-settings')(app, pool, requireAdmin);
  require('./routes/admin-emails')(app, pool);
  require('./routes/outbox-jobs')(app, pool);
  require('./routes/internal-overview')(app, pool);

  app.post(cspReportPath, (req, res) => {
    const items = normalizeCspReports(req.body);
    if (items.length) console.warn('CSP report', items[0]);
    res.status(204).end();
  });
} catch (error) {
  console.error('Error loading routes:', error);
  app.use('/api/*', (req, res) => {
    res.status(500).json({ error: '路由載入失敗', details: error.message });
  });
}

// ===== E-Commerce EJS 頁面路由 =====
// 永遠優先使用 EJS 模板，確保唔會有空白頁

// Helper function - 獲取示例商品 (DB 唔正常都有野顯示)
function getSampleProducts() {
  // Use actual M-ZAKKA image hashes from our 235k+ image library
  return [
    { id: 1, name: 'PRO-E 經典系列', category: 'PRO-E 系列', categoryTags: [{ name: 'PRO-E 系列', slug: 'PRO-E 系列' }, { name: '新手推薦', slug: '新手推薦' }], price: yenToHkdCents(29900), originalPrice: yenToHkdCents(39900), description: '獨特滑動設計，帶來更細緻的觸感體驗；適合追求層次感的用家。', stock: 50, image: toProxyUrl('https://i.mzakka.com/imgs/00004013e83868c1ba4bf965a46f181f.jpg') },
    { id: 2, name: '狂也 極限刺激系列', category: '男士護理', categoryTags: [{ name: '男士護理', slug: '男士護理' }, { name: '進階系列', slug: '進階系列' }, { name: '人氣排行榜', slug: '人氣排行榜' }], price: yenToHkdCents(39900), originalPrice: yenToHkdCents(49900), description: '狂也系列代表作之一，刺激感更強，適合有經驗的用家。', stock: 30, image: toProxyUrl('https://i.mzakka.com/imgs/0000f651ca7f5f465c73eca0e513e5f0.jpg') },
    { id: 3, name: 'PRO-E 專用潤滑液', category: '護理配件', categoryTags: [{ name: '護理配件', slug: '護理配件' }, { name: '潤滑液', slug: '潤滑液' }], price: yenToHkdCents(15900), originalPrice: yenToHkdCents(19900), description: '清爽易沖，黏膩感較低；日常搭配使用更順暢。', stock: 100, image: toProxyUrl('https://i.mzakka.com/imgs/0001c2100c5594aedb8c69799e0fa98b.jpg') },
    { id: 4, name: 'PRO-E BACK 專用護理霜', category: '男士護理', price: yenToHkdCents(18900), originalPrice: yenToHkdCents(23900), description: '溫和配方，保濕力更持久；適合需要加強護理的用家。', stock: 60, image: toProxyUrl('https://i.mzakka.com/imgs/0001ee8b3058d246cab65138d1cb19a3.jpg') },
    { id: 5, name: 'PRO-E UNO 新手系列', category: '新手推薦', price: yenToHkdCents(34900), originalPrice: yenToHkdCents(44900), description: '入門取向，易上手；性價比高，適合第一次購買的用家。', stock: 45, image: toProxyUrl('https://i.mzakka.com/imgs/000273d1a908c0cd7437e3bb265ad99f.jpg') },
    { id: 6, name: 'PRO-E DUE 雙效系列', category: '進階系列', price: yenToHkdCents(44900), originalPrice: yenToHkdCents(54900), description: '雙重體驗設計，一次滿足兩種需求；適合想升級體驗的用家。', stock: 25, image: toProxyUrl('https://i.mzakka.com/imgs/00027bfc21304a695458d96b403fb7c2.jpg') },
    { id: 7, name: 'PRO-E Maximum 強襲款', category: '頂級系列', price: yenToHkdCents(59900), originalPrice: yenToHkdCents(74900), description: '更強力度與更高配置，為重度用家而設；追求極致體驗之選。', stock: 15, image: toProxyUrl('https://i.mzakka.com/imgs/000303b134f3d2e9c3bf03a66aa6b95f.jpg') },
    { id: 8, name: 'PRO-E Extender 持久系列', category: '男士護理', price: yenToHkdCents(37900), originalPrice: yenToHkdCents(47900), description: '著重持久體驗與穩定表現，適合想提升整體滿意度的用家。', stock: 35, image: toProxyUrl('https://i.mzakka.com/imgs/00031ee8c2766726eb0acbcd3d9fa673.jpg') },
  ];
}

function getSampleCategories() {
  return [
    { id: 0, slug: 'all', name: '全部商品', count: 17 },
    { id: 2, slug: '男士護理', name: '男士護理', count: 8 },
    { id: 3, slug: '護理配件', name: '護理配件', count: 4 },
    { id: 4, slug: '進階系列', name: '進階系列', count: 3 },
    { id: 5, slug: '頂級系列', name: '頂級系列', count: 4 },
    { id: 6, slug: '優惠套裝', name: '優惠套裝', count: 1 },
    { id: 7, slug: '最新上架', name: '最新上架', count: 3 },
    { id: 8, slug: '人氣排行榜', name: '人氣排行榜', count: 5 },
    { id: 9, slug: '限時優惠', name: '限時優惠', count: 4 },
    { id: 10, slug: 'PRO-E 系列', name: 'PRO-E 系列', count: 6 },
    { id: 11, slug: 'MASTER-E 系列', name: 'MASTER-E 系列', count: 2 },
    { id: 12, slug: '狂也 系列', name: '狂也 系列', count: 3 },
    { id: 13, slug: 'MANZOKU 系列', name: 'MANZOKU 系列', count: 1 },
    { id: 14, slug: '潤滑液', name: '潤滑液', count: 4 },
    { id: 15, slug: '護理霜', name: '護理霜', count: 3 },
    { id: 16, slug: '新手推薦', name: '新手推薦', count: 3 },
    { id: 17, slug: '進階推薦', name: '進階推薦', count: 5 },
    { id: 18, slug: '數量限定', name: '數量限定', count: 4 },
    { id: 19, slug: '品牌一覽', name: '品牌一覽', count: 6 },
  ];
}

function formatPrice(price) {
  // 全站價格以 cents 儲存，前台統一顯示港幣 HK$（P1 修正，唔再用日圓 ¥）
  // 金額統一 1 位小數
  return 'HK$' + (price / 100).toFixed(1);
}

// 銀行轉帳 / FPS 收款資料（預設值喺 utils/storeInfo，可用環境變數覆蓋）
function getPaymentInfo() {
  return {
    bank: {
      bankName: process.env.PAYMENT_BANK_NAME || storeInfo.payment.bankName,
      accountName: process.env.PAYMENT_BANK_ACCOUNT_NAME || storeInfo.payment.accountName,
      accountNumber: process.env.PAYMENT_BANK_ACCOUNT_NUMBER || storeInfo.payment.accountNumber,
    },
    fps: {
      fpsId: process.env.PAYMENT_FPS_ID || storeInfo.payment.fpsId,
      fpsPhone: process.env.PAYMENT_FPS_PHONE || '',
    },
  };
}

// Make image proxy utility available to templates
app.locals.toProxyUrl = toProxyUrl;
app.locals.buildFacetClearUrl = require('./utils/productFilters').buildFacetClearUrl;
app.locals.renderGuideContent = require('./utils/guideContent').renderGuideContent;

const categoriesCache = { at: 0, value: null };
// 分類變化好慢，TTL 由 30 秒 → 5 分鐘 → 30 分鐘 → 24 小時：令爬蟲／cache-miss 重複
// 掃描時同一 warm 實例內幾乎完全零 DB。分類每日最多改幾次，24 小時足以配合夜市同步。
const categoriesCacheTtlMs = 24 * 60 * 60 * 1000;

// 輕量 in-process 查詢快取：同一個 serverless 實例喺 TTL 內重用查詢結果。
// 爬蟲凌晨大量掃首頁／商品列表／產品頁時，同一實例喺 TTL 內只需查一次 DB，
// 之後完全零 DB。key 已包含 SQL 文字 + 參數，所以唔同查詢／篩選唔會互撞。
// 註：只可 cache「與登入身份無關」嘅唯讀查詢（例如產品列表、排行榜）；
// 同 session／用戶有關嘅查詢（如批發價）一律唔可以入 cache。
const dbQueryCache = new Map();
const DB_QUERY_CACHE_MAX = 600;
// 統一最低 TTL：實測爬蟲／edge cache-miss 令同一 serverless 實例每 60 秒就重查一次 DB，
// Neon 見唔到連續 5 分鐘閒置，所以瞌唔到。全部 cachedQuery 最少 cache 24 小時——同一
// warm 實例喺 24 小時內點被重複請求都完全零 DB，令 Neon 有機會連續閒置而進入 INACTIVE。
// 商品只讀資料嘅新鮮度本身已由 edge cache（24 小時）承擔，24 小時唔會比現狀差。
const DB_QUERY_CACHE_MIN_TTL_MS = 24 * 60 * 60 * 1000;
function cachedQuery(text, params, ttlMs) {
  const p = Array.isArray(params) ? params.slice() : (params || []);
  const effectiveTtlMs = Math.max(Number(ttlMs) || 0, DB_QUERY_CACHE_MIN_TTL_MS);
  const key = String(effectiveTtlMs) + '|' + text + '|' + JSON.stringify(p);
  const now = Date.now();
  const hit = dbQueryCache.get(key);
  if (hit && now - hit.at < effectiveTtlMs) return hit.promise;
  const promise = pool.query(text, p).catch((err) => {
    dbQueryCache.delete(key);
    throw err;
  });
  dbQueryCache.set(key, { at: now, promise });
  if (dbQueryCache.size > DB_QUERY_CACHE_MAX) {
    const oldest = dbQueryCache.keys().next().value;
    dbQueryCache.delete(oldest);
  }
  return promise;
}

// 積分設定全局注入用嘅快取（好少改，TTL 由 5 分鐘 → 30 分鐘 → 24 小時），避免每個請求都查一次 DB。
const pointsCfgCache = { at: 0, value: null };
const pointsCfgCacheTtlMs = 24 * 60 * 60 * 1000;

function getSampleCategoryData() {
  const sampleCategories = getSampleCategories();
  return withInStockSpecial({
    flat: sampleCategories,
    tree: sampleCategories
      .filter((category) => Number(category.id) !== 0)
      .map((category) => ({
        id: Number(category.id),
        slug: String(category.slug),
        name: String(category.name),
        count: Number(category.count || 0),
        parentId: null,
        children: [],
      })),
  }, sampleInStockProducts().length);
}

function parseJsonObject(value, fallback) {
  if (value == null) return fallback;
  if (typeof value === 'object') return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      return JSON.parse(value);
    } catch {
      return fallback;
    }
  }
  return fallback;
}

async function loadStorefrontCategories() {
  if (!connectionString) {
    return getSampleCategoryData();
  }

  const totalResult = await pool.query(
    `SELECT COUNT(*)::int as total
     FROM products p
     WHERE p.status = 'active'
       AND COALESCE(p.name_zh_hk, p.name) NOT ILIKE '%販売終了%'`
  );
  const totalCount = totalResult.rows[0] ? Number(totalResult.rows[0].total) : 0;

  // 門市分類為三層樹（source='storefront'）。product_storefront 對應
  // 商品實際所屬（最深層）分類；每個分類數量＝自己子樹的彙總。
  // new/sale 為動態區塊，分別用最新匯入與折讓計算。
  const result = await pool.query(
    `WITH RECURSIVE direct AS (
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
           -- 成員＝新商品排行榜全部（mzakka 1789 完整次序）
           SELECT COUNT(*)::int FROM new_arrival_rank nar
           JOIN products p ON p.id = nar.product_id
           WHERE p.status='active'
             AND COALESCE(p.name_zh_hk, p.name) NOT ILIKE '%販売終了%')
         WHEN 'storefront-latest' THEN (
           -- 真正最近上架：排行榜頭 200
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
     LIMIT 1000`
  );

  const allRows = result.rows.map((row) => ({
    id: Number(row.id),
    parentId: row.parent_id != null ? Number(row.parent_id) : null,
    slug: String(row.slug),
    name: resolveStorefrontCategoryName(row.name, row.name_zh_hk),
    count: Number(row.count || 0),
    sortOrder: Number(row.sort_order || 0),
  }));

  // 新到推介 / 特價區屬橫切標籤（會同其他分類重叠），唔計入互斥分類樹，
  // 獨立做「特別專區」，避免頂層數字加總多過全店總數。
  const SPECIAL_SLUGS = new Set(['storefront-new', 'storefront-latest', 'storefront-sale']);
  const mainRows = allRows.filter((r) => !SPECIAL_SLUGS.has(r.slug));
  const specials = allRows
    .filter((r) => SPECIAL_SLUGS.has(r.slug))
    .map((r) => ({ id: r.id, slug: r.slug, name: r.name, count: r.count }))
    // 按專區自身 sort_order 排（最新上架→新到推介→特價區），唔跟 category id
    .sort((a, b) => Number(a.sortOrder || 0) - Number(b.sortOrder || 0));

  const stockResult = await pool.query(
    `SELECT COUNT(*)::int as total FROM products p
      WHERE p.status = 'active' AND p.deleted_at IS NULL
        AND COALESCE(p.name_zh_hk, p.name) NOT ILIKE '%販売終了%'
        AND ${inStockSqlCondition('p')}`
  );
  const stockCount = stockResult.rows[0] ? Number(stockResult.rows[0].total) : 0;
  return withInStockSpecial({ ...buildCategoryTree(mainRows, { totalCount }), specials }, stockCount);
}

function getFallbackHomeModules() {
  return partitionHomeModules([]);
}

async function loadStorefrontHomeModules() {
  if (!connectionString) {
    return getFallbackHomeModules();
  }

  const result = await pool.query(
    `SELECT module_key,
            module_type,
            title,
            subtitle,
            image_url,
            target_url,
            payload_json,
            sort_order
     FROM mzakka_home_modules
     WHERE is_active = true
     ORDER BY sort_order ASC, id ASC
     LIMIT 12`
  );

  return partitionHomeModules(result.rows);
}

// 商品列表頁 render：即時 DB 路徑同路線1 快照路徑共用，確保 SEO 判斷完全一致。
function renderStorefrontProducts(res, {
  products,
  selectedCategory,
  selectedCategorySlug,
  dynamicSection,
  page,
  totalPages,
  total,
  perPage,
  q,
  sort,
  minPrice,
  maxPrice,
  inStockOnly,
  explicitSort,
  priceBounds,
}) {
  // 品類頁 SEO 策略：
  // - 頂層 storefront 分類 = SEO 資產 → index,follow（係「飛機杯/潤滑液」呢類搜尋字嘅 landing page）
  // - 搜尋字、分頁、價錢篩選、排序、子分類 → noindex,follow（避免 duplicate / thin content）
  const { getCategoryContent, getCategoryGuideUrl } = require('./utils/categoryContent');
  const catContent = getCategoryContent(selectedCategorySlug);
  const hasNarrowFilters = !!(q || page > 1 || minPrice > 0 || maxPrice != null || inStockOnly || explicitSort);
  const isSubCategory = selectedCategorySlug && selectedCategorySlug !== 'all'
    && !catContent; // 子分類（sf-xxx-NNNNN）冇自訂內容 → 視作 thin content
  const shouldIndex = !hasNarrowFilters && !isSubCategory;

  let productsSeo;
  if (q) {
    productsSeo = {
      description: `搜尋「${q}」- 香港成人用品、情趣用品 | OHYA2.0`,
      canonical: '/products',
      robots: 'noindex,follow',
    };
  } else if (catContent && selectedCategorySlug !== 'all') {
    // 頂層品類：關鍵字-rich title + description（同時 override <title>）
    productsSeo = {
      title: `${catContent.titleSuffix} · 香港成人用品 | OHYA2.0`,
      description: catContent.description,
      canonical: `/products?category=${selectedCategorySlug}`,
      robots: shouldIndex ? 'index,follow' : 'noindex,follow',
    };
  } else {
    productsSeo = {
      description: '香港成人用品、情趣用品網店：日本正貨飛機杯、潤滑液、震動棒、避孕套、情趣內衣、SM用品、後庭用品齊全。香港倉庫現貨，順豐保密包裝到付。',
      canonical: '/products',
      robots: shouldIndex ? 'index,follow' : 'noindex,follow',
    };
  }
  // 品類介紹文（E-E-A-T 內容）傳入 template
  const categoryIntro = catContent && catContent.intro ? catContent.intro : null;
  // 對應選購指南 URL（例如 /products?category=storefront-onahole → /guide/how-to-choose-onahole-2026）
  const categoryGuideUrl = getCategoryGuideUrl(selectedCategorySlug);

  res.render('products', {
    title: catContent ? catContent.titleSuffix : (selectedCategory === '全部商品' ? '全部商品' : selectedCategory),
    products,
    categories: res.locals.categories,
    user: res.locals.user,
    formatPrice,
    selectedCategory,
    selectedCategorySlug,
    page,
    totalPages,
    total,
    perPage,
    q,
    sort,
    minPrice: minPrice > 0 ? minPrice : null,
    maxPrice,
    inStockOnly,
    priceBounds,
    seo: productsSeo,
    categoryIntro,
    categoryGuideUrl,
  });
}

app.use(async (req, res, next) => {
  // storefront 瀏覽頁（首頁／列表／產品詳情）＝統一匿名 shell：容許 Vercel edge cache 6 小時。
  // 因為 csurf 已對呢啲 GET 跳過（見 isCacheableStorefrontGet），response 唔會有 Set-Cookie，
  // 先符合 Vercel CDN 快取條件。登入狀態／CSRF token／批發價由 session-hydrate.js 事後補。
  // max-age=0：瀏覽器每次向 edge 拎最新；s-maxage=21600：edge cache 6 小時；
  // stale-while-revalidate：TTL 過後背景 revalidate，唔阻塞請求。
  // 由 1 小時拉長到 6 小時：首頁／列表／產品詳情每個 URL 每日最多 revalidate 4 次
  // （原本 24 次）→ 跌 6 倍，減少邊緣過期後返 origin 查 DB 嘅次數（Neon 5 分鐘窗
  // 內嘅 DB 觸碰少咗，先瞓得着）。shell 係匿名版，個人化（登入態／批發價／CSRF）
  // 一律由 session-hydrate.js 喺瀏覽器端補，所以拉長 TTL 唔會影響用戶個人資料。
  // 未快取（新產品／首次爬）嗰次仍然照樣查 DB，屬預期。
  if (isCacheableStorefrontGet(req)) {
    // 由 6 小時再拉長到 24 小時：每個 URL 每日最多 revalidate 1 次（原本 4 次）→
    // 邊緣過期返 origin 查 DB 嘅次數再跌 4 倍，Neon 5 分鐘窗內嘅 DB 觸碰更少。
    res.set('Cache-Control', 'public, max-age=0, s-maxage=86400, stale-while-revalidate=604800');
  }
  res.locals.user = req.session && req.session.userId ? { id: req.session.userId, isAdmin: !!req.session.isAdmin, isB2b: !!req.session.isB2b } : null;
  res.locals.formatPrice = formatPrice;
  res.locals.homeModules = getFallbackHomeModules();
  // 手機 tabbar active 判斷
  res.locals.currentPath = req.path || '';

  // 積分 config 全域注入（產品卡/詳情/會員/結帳都要用；失敗用預設唔好阻塞頁面）
  // health 探測（/api/health 同別名）同內建 jobs（/api/internal/*）唔使 storefront
  // 嘅積分 config，直接跳過 DB 以免白白喚醒 Neon。
  const skipStorefrontDb = shouldSkipRuntimeRate(req.path);
  // 路線1：有 bundled JSON 快照就入快照模式，storefront 全段零 DB。
  const snapshotLight = storefrontSnapshot.isSnapshotMode() ? storefrontSnapshot.getLight() : null;
  try {
    if (snapshotLight) {
      // 積分設定由 build 期寫入快照，直接用，唔查 DB。
      res.locals.pointsCfg = snapshotLight.pointsCfg || null;
    } else if (connectionString && !skipStorefrontDb) {
      const nowCfg = Date.now();
      if (!pointsCfgCache.value || nowCfg - pointsCfgCache.at > pointsCfgCacheTtlMs) {
        const pointsService = require('./lib/pointsService');
        pointsCfgCache.value = await pointsService.loadConfig(pool);
        pointsCfgCache.at = nowCfg;
      }
      res.locals.pointsCfg = pointsCfgCache.value;
    } else {
      res.locals.pointsCfg = null;
    }
  } catch (_) {
    res.locals.pointsCfg = null;
  }
  // 傳入嘅 product.price 係 storefront 港幣「仙 cents」（DB HKD 元 × 100）；
  // 賺分要以 HKD 元計，先 /100 先除以賺分率。
  res.locals.pointsForDisplay = (priceCents) => {
    const cfg = res.locals.pointsCfg;
    if (!cfg || !cfg.enabled) return 0;
    const denom = Number(cfg.earnHkd) || 1;
    const hkd = (Number(priceCents) || 0) / 100;
    return Math.floor(hkd / denom);
  };
  // Header 分組下拉/autocomplete 嘅安全預設，避免其他頁面冇傳變數時 render 爆
  res.locals.selectedCategorySlug = 'all';
  res.locals.q = '';

  // 路線1：快照模式直接用 build 期嘅分類樹，零 DB。
  if (snapshotLight) {
    res.locals.categories = snapshotLight.categories.flat;
    res.locals.categoriesTree = snapshotLight.categories.tree;
    res.locals.categorySpecials = snapshotLight.categories.specials || [];
    return next();
  }

  if (!connectionString || skipStorefrontDb) {
    const sampleCategoryData = getSampleCategoryData();
    res.locals.categories = sampleCategoryData.flat;
    res.locals.categoriesTree = sampleCategoryData.tree;
    res.locals.categorySpecials = [];
    return next();
  }

  try {
    const now = Date.now();
    if (!categoriesCache.value || now - categoriesCache.at > categoriesCacheTtlMs) {
      categoriesCache.value = await loadStorefrontCategories();
      categoriesCache.at = now;
    }

    res.locals.categories = categoriesCache.value.flat;
    res.locals.categoriesTree = categoriesCache.value.tree;
    res.locals.categorySpecials = categoriesCache.value.specials || [];
  } catch (err) {
    const sampleCategoryData = getSampleCategoryData();
    res.locals.categories = sampleCategoryData.flat;
    res.locals.categoriesTree = sampleCategoryData.tree;
    res.locals.categorySpecials = sampleCategoryData.specials;
  }

  next();
});


  // 日本の祝日/休業日マップ（出荷カレンダー用）。1回だけ読み込む。
  let holidaysMap = {};
  try {
    holidaysMap = require('./data/japan-holidays.json').holidays || {};
  } catch (e) { holidaysMap = {}; }

  // 首頁 - 電商首頁
  app.get('/', async (req, res) => {
    try {
      let homeModules = getFallbackHomeModules();
      // Organization + WebSite schema：畀 Google/AI search 認住品牌
      const orgSchema = {
        '@context': 'https://schema.org',
        '@type': 'Organization',
        name: 'OHYA2.0',
        url: 'https://www.ohyagroups.com',
        logo: 'https://www.ohyagroups.com/img/logo.png',
        description: '日本正貨成人用品入口・批發分銷，香港倉庫現貨，順豐保密包裝到付。東京池袋設有實體店「トゥインクル池袋」。',
        contactPoint: [{
          '@type': 'ContactPoint',
          telephone: '+852-9551-4133',
          contactType: 'customer service',
          availableLanguage: ['zh-HK', 'zh-Hant', 'en', 'ja'],
        }],
        sameAs: [],
      };
      const websiteSchema = {
        '@context': 'https://schema.org',
        '@type': 'WebSite',
        name: 'OHYA2.0',
        url: 'https://www.ohyagroups.com',
        potentialAction: {
          '@type': 'SearchAction',
          target: { '@type': 'EntryPoint', urlTemplate: 'https://www.ohyagroups.com/products?q={search_term_string}' },
          'query-input': 'required name=search_term_string',
        },
      };
      const homeSeo = {
        description: '香港成人用品、情趣用品網店。日本正貨飛機杯、潤滑液、震動棒、避孕套、情趣內衣、SM用品直送入港，香港倉庫現貨，順豐保密包裝到付，7–10 個工作天到貨。14 年日本入口經驗，池袋實店每週直飛。',
        jsonLd: [orgSchema, websiteSchema],
      };

      // 路線1：快照模式 → 用 build 期備好嘅首頁資料 render，零 DB。
      if (storefrontSnapshot.isSnapshotMode()) {
        const home = storefrontSnapshot.getLight().home || {};
        const snapHomeModules = home.homeModules || getFallbackHomeModules();
        res.locals.homeModules = snapHomeModules;
        return res.render('index', {
          title: '香港成人用品・情趣用品丨日本正貨入口丨OHYA2.0',
          user: req.session && req.session.userId ? { id: req.session.userId, isAdmin: req.session.isAdmin } : null,
          formatPrice,
          homeModules: snapHomeModules,
          rankingProducts: mapRowsToRankingProducts(home.rankingProducts || [], { toProxyUrl: app.locals.toProxyUrl }),
          newProducts: mapRowsToRankingProducts(home.newProducts || [], { toProxyUrl: app.locals.toProxyUrl }),
          inStockProducts: mapRowsToRankingProducts(home.inStockProducts || [], { toProxyUrl: app.locals.toProxyUrl }),
          hasRanking: !!home.hasRanking,
          holidaysMap,
          seo: homeSeo,
          guidePosts: home.guidePosts || [],
        });
      }

      if (!connectionString) {
        const featuredProducts = getSampleProducts();
        res.locals.homeModules = homeModules;
        return res.render('index', {
          title: '香港成人用品・情趣用品丨日本正貨入口丨OHYA2.0',
          user: req.session && req.session.userId ? { id: req.session.userId, isAdmin: req.session.isAdmin } : null,
          formatPrice,
          homeModules,
          rankingProducts: [],
          newProducts: featuredProducts.slice(0, 20),
          inStockProducts: sampleInStockProducts().slice(0, 12),
          hasRanking: false,
          holidaysMap,
          seo: homeSeo,
        });
      }

      try {
        homeModules = await loadStorefrontHomeModules();
      } catch (moduleError) {
        console.warn('Homepage modules unavailable:', moduleError && moduleError.message ? moduleError.message : String(moduleError));
      }
      res.locals.homeModules = homeModules;

      // 首頁查詢結果 cache 120 秒：爬蟲同一實例內重掃唔會再打 DB。
      const listResult = await cachedQuery(
        `SELECT p.id,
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
           FROM product_skus
           WHERE is_active = true
           GROUP BY product_id
         ) s ON s.product_id = p.id
         WHERE p.status = 'active'
           AND COALESCE(p.name_zh_hk, p.name) NOT ILIKE '%販売終了%'
         ORDER BY p.created_at DESC
         LIMIT 20`,
        [],
        120 * 1000
      );

      const newProducts = mapRowsToRankingProducts(listResult.rows, { toProxyUrl: app.locals.toProxyUrl });

      // 現貨區由即時 SKU 庫存組成，唔需要另建或人手維護分類。
      const stockResult = await cachedQuery(
        `SELECT p.id,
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
           FROM product_skus
           WHERE is_active = true
           GROUP BY product_id
         ) s ON s.product_id = p.id
         WHERE p.status = 'active' AND p.deleted_at IS NULL
           AND COALESCE(p.name_zh_hk, p.name) NOT ILIKE '%販売終了%'
           AND ${inStockSqlCondition('p')}
         ORDER BY s.total_stock DESC, p.created_at DESC, p.id DESC
         LIMIT 12`,
        [],
        120 * 1000
      );
      const inStockProducts = mapRowsToRankingProducts(stockResult.rows, { toProxyUrl: app.locals.toProxyUrl });

      // 首頁「新到推介」：跟 mzakka 1789 排行榜頭 6 名（文檔次序）
      const rankingResult = await cachedQuery(
        `SELECT p.id,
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
           FROM product_skus
           WHERE is_active = true
           GROUP BY product_id
         ) s ON s.product_id = p.id
         WHERE p.status = 'active'
           AND COALESCE(p.name_zh_hk, p.name) NOT ILIKE '%販売終了%'
         ORDER BY nar.rank
         LIMIT 6`,
        [],
        120 * 1000
      );

      const rankingProducts = mapRowsToRankingProducts(rankingResult.rows, { toProxyUrl: app.locals.toProxyUrl });
      // 排行榜有貨就顯示（唔再靠銷量；新店都有新到推介）
      const hasRanking = rankingProducts.length > 0;

      // 最新 3 篇選購指南（首頁 section + 內部連結 SEO）
      let guidePosts = [];
      try {
        const g = await cachedQuery(
          `SELECT title, slug, excerpt, featured_image, publish_at
             FROM blog_posts
            WHERE status = 'published'
            ORDER BY publish_at DESC NULLS LAST, id DESC
            LIMIT 3`,
          [],
          300 * 1000
        );
        guidePosts = g.rows;
      } catch (_) { guidePosts = []; }

      res.render('index', {
        title: '香港成人用品・情趣用品丨日本正貨入口丨OHYA2.0',
        user: req.session && req.session.userId ? { id: req.session.userId, isAdmin: req.session.isAdmin } : null,
        formatPrice,
        homeModules,
        rankingProducts,
        newProducts,
        inStockProducts,
        hasRanking,
        holidaysMap,
        seo: homeSeo,
        guidePosts,
      });
    } catch (err) {
      console.error('Homepage error:', err);
      res.render('index', {
        title: '香港成人用品・情趣用品丨日本正貨入口丨OHYA2.0',
        user: null,
        formatPrice,
        homeModules: getFallbackHomeModules(),
        rankingProducts: [],
        newProducts: getSampleProducts().slice(0, 20),
        inStockProducts: sampleInStockProducts().slice(0, 12),
        hasRanking: false,
        holidaysMap,
        seo: homeSeo,
      });
    }
  });
  
  // 商品列表頁
  app.get('/products', async (req, res) => {
    try {
      const explicitSort = typeof req.query.sort === 'string' && req.query.sort.trim() !== '';
      const sort = normalizeProductsSort(req.query.sort);

      // 路線1：快照模式 → 全部喺記憶體過濾／排序／分頁，零 DB。
      if (storefrontSnapshot.isSnapshotMode()) {
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const perPage = 24;
        const categoryFilter = typeof req.query.category === 'string' ? req.query.category : null;
        const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
        const minPrice = Math.max(0, parseFloat(req.query.min_price) || 0);
        const maxPriceParsed = parseFloat(req.query.max_price);
        const maxPrice = Number.isFinite(maxPriceParsed) && maxPriceParsed > 0 ? maxPriceParsed : null;
        const inStockOnly = req.query.in_stock === '1' || isInStockCategory(req.query.category);
        const snap = storefrontSnapshot.listProducts({
          category: categoryFilter, q, sort, page, perPage, minPrice, maxPrice, inStockOnly,
        });
        return renderStorefrontProducts(res, {
          products: snap.rows.map(r => mapDbProductToStorefrontProduct(r, { toProxyUrl: app.locals.toProxyUrl })),
          selectedCategory: snap.selectedCategory,
          selectedCategorySlug: snap.selectedCategorySlug,
          dynamicSection: snap.dynamicSection,
          page,
          totalPages: snap.totalPages,
          total: snap.total,
          perPage,
          q,
          sort,
          minPrice,
          maxPrice,
          inStockOnly,
          explicitSort,
          priceBounds: snap.priceBounds,
        });
      }

      if (!connectionString) {
        const categoryFilter = typeof req.query.category === 'string' ? req.query.category : null;
        const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
        const minPrice = Math.max(0, parseFloat(req.query.min_price) || 0);
        const maxPriceParsed = parseFloat(req.query.max_price);
        const maxPrice = Number.isFinite(maxPriceParsed) && maxPriceParsed > 0 ? maxPriceParsed : null;
        const inStockOnly = req.query.in_stock === '1';
        let products = getSampleProducts();
        const categories = getSampleCategories();
        const selectedCategorySlug = (categoryFilter && categoryFilter !== 'all') ? categoryFilter : 'all';
        const selectedCategory = isInStockCategory(selectedCategorySlug) ? '現貨'
          : selectedCategorySlug !== 'all'
          ? (categories.find(c => c.slug === selectedCategorySlug)?.name
            || products.flatMap(p => Array.isArray(p.categoryTags) ? p.categoryTags : [])
              .find(tag => tag.slug === selectedCategorySlug)?.name
            || '全部商品')
          : '全部商品';

        if (isInStockCategory(selectedCategorySlug)) {
          products = products.filter((product) => Number(product.stock) > 0);
        } else if (selectedCategorySlug !== 'all') {
          products = products.filter(p => p.category === selectedCategory
            || (Array.isArray(p.categoryTags) && p.categoryTags.some((tag) => tag.slug === selectedCategorySlug)));
        }
        if (q) {
          const qLower = q.toLowerCase();
          products = products.filter(p => (p.name || '').toLowerCase().includes(qLower) || (p.description || '').toLowerCase().includes(qLower));
        }

        products = products.filter(p => !String(p.name || '').includes('販売終了'));

        if (minPrice > 0) {
          products = products.filter(p => (p.price || 0) >= minPrice * 100);
        }
        if (maxPrice != null) {
          products = products.filter(p => (p.price || 0) <= maxPrice * 100);
        }

        if (sort === 'price_asc') {
          products = products.slice().sort((a, b) => (a.price || 0) - (b.price || 0));
        } else if (sort === 'price_desc') {
          products = products.slice().sort((a, b) => (b.price || 0) - (a.price || 0));
        } else if (sort === 'stock_first') {
          products = products.slice().sort((a, b) => Number(Number(b.stock) > 0) - Number(Number(a.stock) > 0)
            || (b.id || 0) - (a.id || 0));
        } else {
          products = products.slice().sort((a, b) => (b.id || 0) - (a.id || 0));
        }

        return res.render('products', {
          title: '全部商品',
          products,
          categories,
          user: res.locals.user,
          formatPrice,
          selectedCategory,
          selectedCategorySlug,
          page: 1,
          totalPages: 1,
          total: products.length,
          perPage: products.length,
          q,
          sort,
          minPrice: minPrice > 0 ? minPrice : null,
          maxPrice,
          inStockOnly,
          priceBounds: { min: 0, max: 10000 },
        });
      }

      const page = Math.max(1, parseInt(req.query.page) || 1);
      const perPage = 24;
      const offset = (page - 1) * perPage;
      const categoryFilter = typeof req.query.category === 'string' ? req.query.category : null;
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      // 價格區間（港幣，整數/一位小數）+ 現貨 facet
      const minPrice = Math.max(0, parseFloat(req.query.min_price) || 0);
      const maxPriceParsed = parseFloat(req.query.max_price);
      const maxPrice = Number.isFinite(maxPriceParsed) && maxPriceParsed > 0 ? maxPriceParsed : null;
      const inStockOnly = req.query.in_stock === '1' || isInStockCategory(req.query.category);

      let categoryId = null;
      let dynamicSection = null;           // 'new' | 'latest' | 'sale' | 'stock' | null（動態專區）
      let selectedCategory = '全部商品';
      let selectedCategorySlug = 'all';

      if (isInStockCategory(categoryFilter)) {
        dynamicSection = 'stock';
        selectedCategory = '現貨';
        selectedCategorySlug = 'storefront-stock';
      } else if (categoryFilter === 'storefront-new') {
        dynamicSection = 'new';
        selectedCategory = '新到推介';
        selectedCategorySlug = 'storefront-new';
      } else if (categoryFilter === 'storefront-latest') {
        dynamicSection = 'latest';
        selectedCategory = '最新上架';
        selectedCategorySlug = 'storefront-latest';
      } else if (categoryFilter === 'storefront-sale') {
        dynamicSection = 'sale';
        selectedCategory = '特價區';
        selectedCategorySlug = 'storefront-sale';
      } else if (categoryFilter && categoryFilter !== 'all') {
        const c = await cachedQuery(
          `SELECT id, name, name_zh_hk
           FROM categories
           WHERE slug = $1 AND source = 'storefront'
           LIMIT 1`,
          [categoryFilter],
          300 * 1000
        );
        if (c.rows[0]) {
          categoryId = Number(c.rows[0].id);
          selectedCategory = resolveStorefrontCategoryName(c.rows[0].name, c.rows[0].name_zh_hk);
          selectedCategorySlug = String(categoryFilter);
        }
      }

      let where = `p.status = 'active' AND COALESCE(p.name_zh_hk, p.name) NOT ILIKE '%販売終了%'`;
      const params = [];
      let paramIndex = 1;
      if (categoryId) {
        // 門市三層：商品所屬門市分類落在選取分類的子樹內（含自身）
        where += ` AND EXISTS (
                     SELECT 1 FROM product_storefront ps
                     WHERE ps.product_id = p.id AND ps.storefront_category_id IN (
                       WITH RECURSIVE sub AS (
                         SELECT id FROM categories WHERE id = $${paramIndex}
                         UNION ALL
                         SELECT c.id FROM sub JOIN categories c ON c.parent_id = sub.id
                       )
                       SELECT id FROM sub
                     ))`;
        params.push(categoryId);
        paramIndex++;
      }
      if (dynamicSection === 'new' || dynamicSection === 'latest') {
        // 成員以 mzakka 新商品 rank 表為準；
        // 新到推介＝全榜，最新上架＝頭 200（排序下面 join new_arrival_rank）。
        where += ` AND EXISTS (SELECT 1 FROM new_arrival_rank narw WHERE narw.product_id = p.id${dynamicSection === 'latest' ? ' AND narw.rank <= 200' : ''})`;
      } else if (dynamicSection === 'sale') {
        // 真正抵買：相對建議零售價折讓 ≥30%
        where += ` AND p.original_price IS NOT NULL AND p.original_price > p.price
                   AND (1 - p.price / NULLIF(p.original_price,0)) >= 0.30`;
      } else if (dynamicSection === 'stock') {
        where += ' AND p.deleted_at IS NULL';
      }
      if (q) {
        where += ` AND (COALESCE(p.name_zh_hk, p.name) ILIKE $${paramIndex} OR COALESCE(NULLIF(p.description_zh_hk, ''), NULLIF(p.description, '')) ILIKE $${paramIndex} OR ${buildProductSearchCondition(paramIndex)})`;
        params.push(productSearchLike(q));
        paramIndex++;
      }
      if (minPrice > 0) {
        where += ` AND p.price >= $${paramIndex}`;
        params.push(minPrice);
        paramIndex++;
      }
      if (maxPrice != null) {
        where += ` AND p.price <= $${paramIndex}`;
        params.push(maxPrice);
        paramIndex++;
      }
      // 現貨：任一 active SKU 庫存 > 0。用 EXISTS 令 count SQL 同 list SQL 可以共用 where
      if (inStockOnly) {
        where += ` AND ${inStockSqlCondition('p')}`;
      }

      const countResult = await cachedQuery(`SELECT COUNT(*)::int as total FROM products p WHERE ${where}`, params, 60 * 1000);
      const total = countResult.rows[0] ? Number(countResult.rows[0].total) : 0;
      const totalPages = Math.max(1, Math.ceil(total / perPage));

      // 默認「推薦/標準」排序：跟返 mzakka 線上「當前分類」內排名。
      // 一個 storefront 分類可對多個 mzakka 分類（如配件雜貨對 3 個），
      // 用聚合子查詢取商品喺任一對應分類嘅最佳（最細）rank。
      const useMzakkaRank = sort === 'recommend' && categoryId;
      // 新到專區：推介保留原榜；現貨優先將有貨排前，同組仍跟原榜。
      const useNewRank = (sort === 'recommend' || sort === 'stock_first') &&
        (dynamicSection === 'new' || dynamicSection === 'latest');
      const rankJoin = useMzakkaRank
        ? `LEFT JOIN (
             SELECT r.product_id, MIN(r.rank) AS mr
             FROM mzakka_category_rank r
             WHERE r.category_id IN (
               SELECT mzakka_category_id FROM storefront_category_map
               WHERE storefront_category_id = $${paramIndex}
             )
             GROUP BY r.product_id
           ) mzrank ON mzrank.product_id = p.id`
        : (useNewRank
          ? `LEFT JOIN new_arrival_rank nar ON nar.product_id = p.id`
          : '');
      if (useMzakkaRank) { params.push(categoryId); paramIndex++; }
      let orderBy;
      if (useMzakkaRank) {
        orderBy = 'mzrank.mr NULLS LAST, p.id DESC';
      } else if (useNewRank) {
        // 跟 mzakka 新商品節點 1789 嘅真實次序；未有 rank 嘅墊底
        orderBy = sort === 'stock_first'
          ? withStockPriority('nar.rank NULLS LAST, p.id DESC')
          : 'nar.rank NULLS LAST, p.id DESC';
      } else {
        orderBy = getProductsOrderBy(sort);
      }

      const listResult = await cachedQuery(
        `SELECT p.id,
                COALESCE(p.name_zh_hk, p.name) as name,
                COALESCE(NULLIF(p.description_zh_hk, ''), NULLIF(p.description, '')) as description,
                COALESCE(pc.name_zh_hk, pc.name, c.name_zh_hk, c.name) as category_name,
                (p.price * 100)::int as price_cents,
                CASE WHEN p.original_price IS NULL THEN NULL ELSE (p.original_price * 100)::int END as original_price_cents,
                p.image_url,
                COALESCE(s.total_stock, 0)::int as stock,
                COALESCE(category_tags.storefront_categories, '[]'::json) as storefront_categories
         FROM products p
         LEFT JOIN categories c ON p.category_id = c.id
         LEFT JOIN categories pc ON c.parent_id = pc.id
         ${rankJoin}
         LEFT JOIN (
           SELECT product_id, SUM(stock)::int as total_stock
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
           SELECT json_agg(
             json_build_object('name', category.name, 'slug', category.slug)
             ORDER BY category.depth
           ) AS storefront_categories
           FROM (
             SELECT DISTINCT ON (slug) slug, name, depth
             FROM storefront_ancestry
             ORDER BY slug, depth DESC
           ) category
         ) category_tags ON true
         WHERE ${where}
         ORDER BY ${orderBy}
         LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
        [...params, perPage, offset],
        60 * 1000
      );

      const products = listResult.rows.map(r =>
        mapDbProductToStorefrontProduct(r, { toProxyUrl: app.locals.toProxyUrl })
      );

      // 價格滑桿上下限：用 active 商品 p95（去掉幾十萬離群值），取齊頭 500
      let priceBounds = { min: 0, max: 10000 };
      try {
        const pb = await cachedQuery(
          `SELECT COALESCE(MIN(price),0)::float AS lo,
                  COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY price),
                           MAX(price), 0)::float AS hi
             FROM products WHERE status='active'`,
          [],
          300 * 1000
        );
        const hi = Math.ceil((Number(pb.rows[0].hi) || 0) / 500) * 500;
        priceBounds = { min: 0, max: Math.max(500, hi) };
      } catch (_) {}

      // 品類頁 SEO 策略：
      // - 頂層 storefront 分類 = SEO 資產 → index,follow（係「飛機杯/潤滑液」呢類搜尋字嘅 landing page）
      // - 搜尋字、分頁、價錢篩選、排序、子分類 → noindex,follow（避免 duplicate / thin content）
      return renderStorefrontProducts(res, {
        products,
        selectedCategory,
        selectedCategorySlug,
        dynamicSection,
        page,
        totalPages,
        total,
        perPage,
        q,
        sort,
        minPrice,
        maxPrice,
        inStockOnly,
        explicitSort,
        priceBounds,
      });
    } catch (err) {
      console.error('Products page error:', err);
      res.render('products', {
        title: '全部商品',
        products: getSampleProducts(),
        categories: getSampleCategories(),
        user: null,
        formatPrice: formatPrice,
        selectedCategory: '全部商品',
        selectedCategorySlug: 'all',
        page: 1,
        totalPages: 1,
        total: getSampleProducts().length,
        perPage: getSampleProducts().length,
        q: '',
        sort: 'stock_first',
        minPrice: null,
        maxPrice: null,
        inStockOnly: false,
        priceBounds: { min: 0, max: 10000 },
        seo: { description: '全部商品 - 日本正貨成人用品入口，香港倉庫現貨，順豐保密包裝到付 | OHYA2.0', canonical: '/products' },
      });
    }
  });

  // 搜尋建議（header autocomplete 用）：商品 + 分類
  // 競態由前端 AbortController/request id 處理；呢度只管快速返回
  app.get('/api/search-suggestions', async (req, res) => {
    try {
      const term = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      // 路線1 Phase 1：快照模式 → 由快照記憶體搜尋，零 DB（呢條原本完全冇 cache）。
      if (storefrontSnapshot.isSnapshotMode()) {
        if (term.length < 1 || term.length > 64) return res.json({ products: [], categories: [] });
        const s = storefrontSnapshot.searchSuggestions(term);
        return res.json({
          products: s.products.map((p) => ({
            id: p.id,
            name: p.name,
            priceCents: p.priceCents,
            image: app.locals.toProxyUrl ? app.locals.toProxyUrl(p.image) : p.image,
          })),
          categories: s.categories,
        });
      }
      if (!connectionString || term.length < 1 || term.length > 64) {
        return res.json({ products: [], categories: [] });
      }
      const like = productSearchLike(term);

      const [prodRes, catRes] = await Promise.all([
        pool.query(
          `SELECT p.id,
                  COALESCE(p.name_zh_hk, p.name) as name,
                  (p.price * 100)::int as price_cents,
                  p.image_url
           FROM products p
           WHERE p.status = 'active'
             AND COALESCE(p.name_zh_hk, p.name) NOT ILIKE '%販売終了%'
             AND (COALESCE(p.name_zh_hk, p.name) ILIKE $1 ESCAPE '\\' OR ${buildProductSearchCondition(1)})
           ORDER BY p.id DESC
           LIMIT 8`,
          [like]
        ),
        pool.query(
          `SELECT slug, COALESCE(name_zh_hk, name) as name
           FROM categories
           WHERE source = 'storefront'
             AND COALESCE(name_zh_hk, name) ILIKE $1
           ORDER BY COALESCE(name_zh_hk, name)
           LIMIT 4`,
          [like]
        ),
      ]);

      res.json({
        products: prodRes.rows.map(r => ({
          id: Number(r.id),
          name: String(r.name),
          priceCents: Number(r.price_cents),
          image: app.locals.toProxyUrl ? app.locals.toProxyUrl(r.image_url) : r.image_url,
        })),
        categories: catRes.rows.map(r => ({ slug: r.slug, name: String(r.name) })),
      });
    } catch (err) {
      console.error('search suggestions error:', err);
      res.status(500).json({ products: [], categories: [] });
    }
  });
  
  // 商品詳情頁
  // Product 頁 SEO helper：Product schema + BreadcrumbList + canonical
  function buildProductSeo(product) {
    const base = process.env.SEO_CANONICAL_BASE || 'https://www.ohyagroups.com';
    const { getCategoryContent } = require('./utils/categoryContent');
    // product.categorySlug 可能係子分類（sf-onahole-69905）→ 由前綴推導頂層 storefront 類
    let topSlug = null;
    if (product.categorySlug) {
      const m = String(product.categorySlug).match(/^sf-([a-z]+)-/);
      topSlug = m ? ('storefront-' + m[1]) : product.categorySlug;
    }
    const catContent = topSlug ? getCategoryContent(topSlug) : null;
    const normDesc = (s) => String(s || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    let desc = normDesc(product.description);
    if (!desc || desc === normDesc(product.name)) {
      // 冇真 description → 用品類關鍵字砌
      const catKw = catContent ? catContent.name : '成人用品';
      desc = `${product.name} - 日本正貨${catKw}，香港倉庫現貨，順豐保密包裝到付 | OHYA2.0`;
    } else if (catContent && !desc.includes(catContent.name)) {
      // 有 description 但冇品類字 → 補品類關鍵字落尾
      desc = desc + ` | ${catContent.name} | OHYA2.0`;
    }
    const shortDesc = desc.length > 155 ? desc.slice(0, 154).trim() + '…' : desc;
    const productUrl = `${base}/product/${product.id}`;
    const priceHkd = (Number(product.price) || 0) / 100; // cents -> HKD
    const inStock = (Number(product.stock) || 0) > 0;

    const productSchema = {
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: product.name,
      description: shortDesc,
      url: productUrl,
      brand: { '@type': 'Brand', name: product.brand || 'OHYA2.0' },
      offers: {
        '@type': 'Offer',
        url: productUrl,
        priceCurrency: 'HKD',
        price: priceHkd.toFixed(1),
        availability: inStock ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
        itemCondition: 'https://schema.org/NewCondition',
        seller: { '@type': 'Organization', name: 'OHYA2.0' },
      },
    };
    if (product.image) {
      productSchema.image = /^https?:\/\//.test(product.image) ? product.image : base + product.image;
    }
    if (product.category) {
      productSchema.category = product.category;
    }

    const breadcrumbSchema = {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: '首頁', item: base + '/' },
        { '@type': 'ListItem', position: 2, name: '全部商品', item: base + '/products' },
        ...(product.category
          ? [{ '@type': 'ListItem', position: 3, name: product.category, item: `${base}/products?category=${encodeURIComponent(product.categorySlug || '')}` },
             { '@type': 'ListItem', position: 4, name: product.name, item: productUrl }]
          : [{ '@type': 'ListItem', position: 3, name: product.name, item: productUrl }]),
      ],
    };

    return {
      description: shortDesc,
      canonical: `/product/${product.id}`,
      ogType: 'product',
      ogImage: product.image && /^https?:\/\//.test(product.image) ? product.image : (product.image || undefined),
      jsonLd: [productSchema, breadcrumbSchema],
    };
  }

  app.get('/product/:id', async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      if (!Number.isFinite(id)) return res.redirect('/products');

      // 路線1：快照模式 → 由 bundled 快照砌詳情（畫廊／分節／JAN／相關指南／評價），零 DB。
      if (storefrontSnapshot.isSnapshotMode()) {
        const detail = storefrontSnapshot.getProductDetail(id);
        if (!detail) return res.redirect('/products');
        const { row, shard, relatedRows } = detail;
        const product = mapDbProductToStorefrontProduct(
          { ...row, gallery_images: shard.gallery_images || [] },
          { toProxyUrl: app.locals.toProxyUrl }
        );
        product.sections = shard.sections || [];
        product.janCodes = shard.janCodes || [];
        const relatedProducts = relatedRows.map(r =>
          mapDbProductToStorefrontProduct(r, { toProxyUrl: app.locals.toProxyUrl })
        );
        const reviews = shard.reviews || [];
        const reviewCount = reviews.length;
        const reviewAvg = reviewCount
          ? Math.round((reviews.reduce((sum, r) => sum + (Number(r.rating) || 0), 0) / reviewCount) * 10) / 10
          : 0;
        return res.render('product', {
          title: product.name,
          product,
          relatedProducts,
          relatedGuides: shard.relatedGuides || [],
          reviews,
          reviewCount,
          reviewAvg,
          googleReviews: storefrontSnapshot.getLight().googleReviews || null,
          user: res.locals.user,
          formatPrice,
          selectedCategorySlug: product.categorySlug || null,
          seo: buildProductSeo(product),
        });
      }

      if (!connectionString) {
        const allProducts = getSampleProducts();
        const product = allProducts.find(p => p.id === id);
        if (!product) return res.redirect('/products');

        const relatedProducts = allProducts
          .filter(p => p.category === product.category && p.id !== product.id)
          .slice(0, 4);

        return res.render('product', {
          title: product.name,
          product,
          relatedProducts,
          relatedGuides: [],
          reviews: [],
          reviewCount: 0,
          reviewAvg: 0,
          googleReviews: null,
          user: res.locals.user,
          formatPrice,
          selectedCategorySlug: null,
          seo: buildProductSeo(product),
        });
      }

      const result = await cachedQuery(
        `SELECT p.id,
                p.slug,
                COALESCE(p.name_zh_hk, p.name) as name,
                COALESCE(NULLIF(p.description_zh_hk, ''), NULLIF(p.description, '')) as description,
                COALESCE(pc.name_zh_hk, pc.name, c.name_zh_hk, c.name) as category_name,
                c.slug as category_slug,
                p.category_id,
                (p.price * 100)::int as price_cents,
                CASE WHEN p.original_price IS NULL THEN NULL ELSE (p.original_price * 100)::int END as original_price_cents,
                p.image_url,
                p.gallery_images,
                COALESCE(s.total_stock, 0)::int as stock
         FROM products p
         LEFT JOIN categories c ON p.category_id = c.id
         LEFT JOIN categories pc ON c.parent_id = pc.id
         LEFT JOIN (
           SELECT product_id, SUM(stock)::int as total_stock
           FROM product_skus
           WHERE is_active = true
           GROUP BY product_id
         ) s ON s.product_id = p.id
         WHERE p.id = $1 AND p.status = 'active'
           AND COALESCE(p.name_zh_hk, p.name) NOT ILIKE '%販売終了%'
         LIMIT 1`,
        [id],
        60 * 1000
      );

      if (!result.rows[0]) return res.redirect('/products');

      const productRow = result.rows[0];
      const product = mapDbProductToStorefrontProduct(productRow, { toProxyUrl: app.locals.toProxyUrl });
      const sectionsResult = await cachedQuery(
        `SELECT section_type,
                title,
                sort_order,
                content_html,
                content_text,
                content_json,
                source_anchor
         FROM mzakka_product_sections
         WHERE product_id = $1
         ORDER BY sort_order ASC, id ASC`,
        [id],
        300 * 1000
      );
      product.sections = (sectionsResult.rows || []).map((row) => ({
        sectionType: row.section_type ? String(row.section_type) : 'content',
        title: row.title ? String(row.title) : null,
        sortOrder: Number(row.sort_order || 0),
        contentHtml: row.content_html ? String(row.content_html) : null,
        contentText: row.content_text ? String(row.content_text) : null,
        contentJson: parseJsonObject(row.content_json, null),
        sourceAnchor: row.source_anchor ? String(row.source_anchor) : null,
      }));
      try {
        const hydrated = await maybeHydrateMzakkaDescription({
          productId: productRow.id,
          slug: productRow.slug,
          name: product.name,
          description: product.description,
        });
        if (hydrated) product.description = hydrated;
      } catch (_) {}

      const relatedResult = await cachedQuery(
        `SELECT p.id,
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
           FROM product_skus
           WHERE is_active = true
           GROUP BY product_id
         ) s ON s.product_id = p.id
         WHERE p.status = 'active'
           AND COALESCE(p.name_zh_hk, p.name) NOT ILIKE '%販売終了%'
           AND p.category_id = $1
           AND p.id <> $2
         ORDER BY p.created_at DESC
         LIMIT 4`,
        [result.rows[0].category_id, id],
        60 * 1000
      );

      const relatedProducts = relatedResult.rows.map(r =>
        mapDbProductToStorefrontProduct(r, { toProxyUrl: app.locals.toProxyUrl })
      );

      // JAN code（等同 product_skus.barcode）：前台產品頁顯示，方便客人掃碼對貨。
      const janResult = await cachedQuery(
        `SELECT DISTINCT barcode
           FROM product_skus
          WHERE product_id = $1 AND is_active = true
            AND barcode IS NOT NULL AND barcode <> ''
          ORDER BY barcode`,
        [id],
        60 * 1000
      );
      product.janCodes = janResult.rows
        .map((row) => (row && row.barcode != null ? String(row.barcode).trim() : ''))
        .filter(Boolean);

      // 相關指南：article_products 表搵呢個產品寫過嘅文章
      let relatedGuides = [];
      try {
        const gr = await cachedQuery(
          `SELECT bp.title, bp.slug, bp.excerpt, bp.featured_image, bp.publish_at
             FROM article_products ap
             JOIN blog_posts bp ON bp.id = ap.blog_post_id
            WHERE ap.product_id = $1 AND bp.status = 'published'
            ORDER BY ap.written_at DESC
            LIMIT 4`,
          [id],
          300 * 1000
        );
        relatedGuides = gr.rows;
      } catch (e) {
        console.warn('relatedGuides query failed:', e.message);
        relatedGuides = [];
      }

      // 產品評價（只顯示已審核）+ 統計
      let reviews = [];
      try {
        // 評價係公開資料（已審核），行 cachedQuery：同一實例 TTL 內零 DB。
        const reviewsResult = await cachedQuery(
          `SELECT r.id, r.rating, r.title, r.content, r.is_verified, r.created_at,
                  COALESCE(NULLIF(u.first_name, ''), u.username, '客戶') AS author
             FROM product_reviews r
             LEFT JOIN users u ON r.user_id = u.id
            WHERE r.product_id = $1 AND r.status = 'approved'
            ORDER BY r.created_at DESC
            LIMIT 50`,
          [id],
          300 * 1000
        );
        reviews = reviewsResult.rows;
      } catch (e) {
        console.warn('product reviews query failed:', e.message);
        reviews = [];
      }
      const reviewCount = reviews.length;
      const reviewAvg = reviewCount
        ? Math.round((reviews.reduce((sum, r) => sum + (Number(r.rating) || 0), 0) / reviewCount) * 10) / 10
        : 0;

      // Google 商家評價（選用；未設定 GOOGLE_PLACES_API_KEY / GOOGLE_PLACE_ID 就係 null）
      let googleReviews = null;
      try {
        googleReviews = await fetchGoogleReviews();
      } catch (e) {
        googleReviews = null;
      }

      res.render('product', {
        title: product.name,
        product,
        relatedProducts,
        relatedGuides,
        reviews,
        reviewCount,
        reviewAvg,
        googleReviews,
        user: res.locals.user,
        formatPrice,
        selectedCategorySlug: product.categorySlug || null,
        seo: buildProductSeo(product),
      });
    } catch (err) {
      console.error('Product page error:', err);
      res.redirect('/products');
    }
  });

  // 登入頁
  app.get('/login', (req, res) => {
    res.render('login', {
      title: '登入',
      error: null,
      redirect: typeof req.query.redirect === 'string' ? req.query.redirect : '',
    });
  });
  
  // 註冊頁
  app.get('/register', (req, res) => {
    res.render('register', {
      title: '新會員註冊',
      error: null
    });
  });

  // 顧客服務 / 資訊頁（送貨、付款、退換、FAQ、批發、聯絡、條款、私隱等）
  const infoPages = [
    { route: '/about', view: 'info/about', title: '關於 OHYA2.0', key: '/about', description: 'OHYA2.0 由浩洋國際商品代理有限公司創立，14 年日本成人用品入口經驗。香港倉庫 + 東京池袋實店「トゥインクル池袋」，每週直飛 7–10 個工作天到港。' },
    { route: '/help', view: 'info/help', title: '顧客須知', key: '/help', description: 'OHYA2.0 購物流程、落單步驟、付款核實、送貨須知完整指引。' },
    { route: '/shipping', view: 'info/shipping', title: '送貨安排', key: '/shipping', description: 'OHYA2.0 送貨安排：日本入口貨到香港倉庫後，以順豐速運本地派送（運費到付），預計 10–14 個工作天。可選順豐站/智能櫃自取。' },
    { route: '/payment', view: 'info/payment', title: '付款方式', key: '/payment', description: 'OHYA2.0 接受 FPS 轉數快及 HSBC 銀行轉帳。落單後 48 小時內提交付款截圖核實。' },
    { route: '/returns', view: 'info/returns', title: '退換須知', key: '/returns', description: 'OHYA2.0 退換貨政策：成人用品衛生性質已拆封不設退換；新品瑕疵、損毀或缺件可於收貨 7 天內聯絡跟進。' },
    { route: '/faq', view: 'info/faq', title: '常見問題', key: '/faq', description: 'OHYA2.0 常見問題：付款方式、送貨時間、運費、保密包裝、退換政策、正貨保證、批發合作。' },
    { route: '/wholesale', view: 'info/wholesale', title: '批發分銷', key: '/wholesale', description: 'OHYA2.0 批發分銷：日本正貨成人用品 B2B 合作，一站式訂貨、唔使分開多間供應商、配合唔同 MOQ，香港/澳門零售店及網店歡迎查詢。首次合作 50% 訂金，貨到香港收餘額。' },
    { route: '/contact', view: 'info/contact', title: '聯絡我們', key: '/contact', description: '聯絡 OHYA2.0：WhatsApp +852 9551 4133 或電郵 f.chan@hy-toy.com。香港倉庫 + 東京池袋實店。' },
    { route: '/terms', view: 'info/terms', title: '服務條款', key: '/terms', description: 'OHYA2.0 服務條款：使用本網站購物之條款及細則。' },
    { route: '/privacy', view: 'info/privacy', title: '私隱政策', key: '/privacy', description: 'OHYA2.0 私隱政策：個人資料收集、使用及保障聲明。' },
  ];
  // 聯絡我們：專屬路由，額外帶預設倉庫地址（通用 infoPages render 帶唔到）
  app.get('/contact', async (req, res, next) => {
    try {
      // 路線1 Phase 1：快照模式 → 由快照攞預設倉庫，零 DB（原本完全冇 cache）。
      if (storefrontSnapshot.isSnapshotMode()) {
        return res.render('info/contact', {
          title: '聯絡我們',
          activeInfoKey: 'contact',
          warehouse: storefrontSnapshot.getContactWarehouse(),
          seo: {
            description: '聯絡 OHYA2.0：WhatsApp +852 9551 4133 或電郵 f.chan@hy-toy.com。香港倉庫 + 東京池袋實店。',
            canonical: '/contact',
            jsonLd: contactSchema,
          },
        });
      }
      let warehouse = null;
      try {
        const wr = await pool.query(
          `SELECT name, address, contact_name, contact_phone
             FROM inventory_warehouses
            WHERE is_active = true
            ORDER BY is_default DESC, id ASC
            LIMIT 1`
        );
        warehouse = wr.rows[0] || null;
      } catch (e) { warehouse = null; }
      res.render('info/contact', {
        title: '聯絡我們',
        activeInfoKey: 'contact',
        warehouse,
        seo: {
          description: '聯絡 OHYA2.0：WhatsApp +852 9551 4133 或電郵 f.chan@hy-toy.com。香港倉庫 + 東京池袋實店。',
          canonical: '/contact',
          jsonLd: contactSchema,
        },
      });
    } catch (err) { next(err); }
  });

  // FAQ 頁 FAQPage schema（最容易攞 rich result，畀 AI search 引用）
  const faqSchema = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: [
      { '@type': 'Question', name: '你哋接受邊啲付款方式？', acceptedAnswer: { '@type': 'Answer', text: '目前接受轉數快 FPS 同銀行轉帳（HSBC 滙豐）。落單後請於 48 小時內把付款截圖連訂單號碼發送給我們核實。' } },
      { '@type': 'Question', name: '一定要開會員帳號先可以落單嗎？', acceptedAnswer: { '@type': 'Answer', text: '你可以註冊帳號以查閱訂單記錄；即使未登入，亦可使用購物車落單，並透過訂單號碼向我們查詢狀態。' } },
      { '@type': 'Question', name: '送貨要幾耐？', acceptedAnswer: { '@type': 'Answer', text: '商品由日本入口，先到香港倉庫再以順豐速運本地派送，由落單計整體預計約 10–14 個工作天。實際需視乎日本貨況、清關及本地派送。' } },
      { '@type': 'Question', name: '運費點計？', acceptedAnswer: { '@type': 'Answer', text: '本地派送採用順豐到付，運費由收件人收貨時直接向順豐支付。選擇順豐站／智能櫃／便利店自取，收費一般較上門派送低。' } },
      { '@type': 'Question', name: '包裝會唔會寫明係成人用品？', acceptedAnswer: { '@type': 'Answer', text: '唔會。所有貨品均以不透明、無敏感標示嘅方式保密包裝，包裹外不會顯示商品內容，充分保障私隱。' } },
      { '@type': 'Question', name: '收到貨唔啱用可以退嗎？', acceptedAnswer: { '@type': 'Answer', text: '基於成人用品嘅衛生性質，沒有瑕疵、已拆封或已使用嘅商品不設退貨或退款。如屬新品瑕疵、損毀或缺件，可於收貨 7 天內聯絡我們跟進。' } },
      { '@type': 'Question', name: '你哋嘅貨係咪正貨？', acceptedAnswer: { '@type': 'Answer', text: '本店由日本入口正貨，由香港浩洋商品代理有限公司（Hao Yang HK Intl Co Ltd）營運。我們重視正貨保證，如有疑問歡迎聯絡查證。' } },
      { '@type': 'Question', name: '你哋有冇做批發／分銷？', acceptedAnswer: { '@type': 'Answer', text: '有。我們以批發分銷為主要業務，歡迎香港、澳門等地嘅零售店舖、網店及合資格商戶查詢批發安排。首次合作採用 50% 訂金、貨到香港收餘額後再寄出。' } },
      { '@type': 'Question', name: '批發落單要唔要分開幾間供應商？有冇最低訂購量（MOQ）？', acceptedAnswer: { '@type': 'Answer', text: '唔使。我們提供一站式訂貨，全線日本正貨可以一次過落單，唔使分開同多間供應商處理，落單、補貨一次搞掂；並可配合唔同 MOQ（最低訂購量），具體要求按貨品而定。' } },
      { '@type': 'Question', name: '飛機杯點揀？', acceptedAnswer: { '@type': 'Answer', text: '揀飛機杯主要考慮三樣：尺寸（細杯、中杯、大杯）、內部結構（直線紋、螺旋紋、仿真黏膜）、軟硬度。另外仲要分清一次性同可重用兩類。新手建議由軟身中尺寸入手，例如 TENGA 或者 Magic Eyes 嘅入門款，配合水性潤滑液使用。' } },
      { '@type': 'Question', name: '潤滑液點揀？水性定矽性好？', acceptedAnswer: { '@type': 'Answer', text: '水性潤滑液最通用：易清洗、唔傷玩具、可配安全套。矽性潤滑液較持久順滑，但一般唔建議配矽膠玩具（長時間接觸可能影響矽膠表面），配矽膠玩具建議用水性。油性潤滑液唔可以配乳膠安全套（油分會令乳膠老化、變脆易穿），亦較難清洗。日本仲有溫熱型、免洗型、高黏度等功能款。' } },
      { '@type': 'Question', name: '日本安全套邊款好？0.01 係咩意思？', acceptedAnswer: { '@type': 'Answer', text: '0.01 指厚度 0.01mm，係現時最薄嘅安全套（Sagami 相模原創）。Okamoto 岡本就有 0.02/0.03。越薄體感越好但價錢越貴。日本尺碼比歐美款細少少，更貼合亞洲人。' } },
      { '@type': 'Question', name: '震動棒點揀？新手買邊款好？', acceptedAnswer: { '@type': 'Answer', text: '新手建議由細件震蛋開始，習慣後先考慮按摩棒。留意：震動模式（多段變頻好過單頻）、音量（日本品牌普遍靜音）、防水（可水洗清潔方便）、充電方式（USB 最方便）。' } },
      { '@type': 'Question', name: 'SM 用品新手點入手？', acceptedAnswer: { '@type': 'Answer', text: 'SM 新手由輕量道具開始：眼罩、軟手銬（魔術貼款可快速解開最安全）、羽毛棒。玩之前雙方要溝通底線同安全詞。日本 SM 用品以安全設計聞名，建議由新手套裝開始。' } },
    ],
  };

  // About 頁 AboutPage schema（E-E-A-T：公司實體資料）
  const base = process.env.SEO_CANONICAL_BASE || 'https://www.ohyagroups.com';
  const aboutSchema = {
    '@context': 'https://schema.org',
    '@type': 'AboutPage',
    name: '關於 OHYA2.0',
    url: base + '/about',
    description: 'OHYA2.0 由浩洋國際商品代理有限公司創立，14 年日本成人用品入口經驗。香港倉庫 + 東京池袋實店「トゥインクル池袋」。',
    mainEntity: {
      '@type': 'Organization',
      name: 'OHYA2.0',
      legalName: 'Hao Yang HK Intl Co Ltd',
      alternateName: '香港浩洋商品代理有限公司',
      url: base,
      logo: base + '/img/logo.png',
      foundingDate: '2012',
      contactPoint: [{
        '@type': 'ContactPoint',
        telephone: '+852-9551-4133',
        email: 'f.chan@hy-toy.com',
        contactType: 'customer service',
        availableLanguage: ['zh-HK', 'zh-Hant', 'en', 'ja'],
      }],
      location: [{
        '@type': 'Place',
        name: 'トゥインクル池袋 (Twinkle Ikebukuro)',
        address: {
          '@type': 'PostalAddress',
          addressCountry: 'JP',
          addressRegion: '東京都',
          addressLocality: '豊島区',
          streetAddress: '西池袋 3-29-4 ジェスト 7 ビル B1F',
          postalCode: '〒171-0021',
        },
        telephone: '+81-3-3983-5778',
      }],
    },
  };

  // Contact 頁 ContactPage schema
  const contactSchema = {
    '@context': 'https://schema.org',
    '@type': 'ContactPage',
    name: '聯絡我們',
    url: base + '/contact',
    mainEntity: {
      '@type': 'Organization',
      name: 'OHYA2.0',
      contactPoint: [{
        '@type': 'ContactPoint',
        telephone: '+852-9551-4133',
        email: 'f.chan@hy-toy.com',
        contactType: 'customer service',
        availableLanguage: ['zh-HK', 'zh-Hant'],
      }, {
        '@type': 'ContactPoint',
        telephone: '+852-9551-4133',
        contactType: 'sales',
        description: '批發分銷查詢',
        availableLanguage: ['zh-HK', 'zh-Hant'],
      }],
    },
  };

  infoPages.forEach((page) => {
    app.get(page.route, (req, res) => {
      const seo = {
        description: page.description,
        canonical: page.route,
      };
      if (page.route === '/faq') {
        seo.jsonLd = faqSchema;
      } else if (page.route === '/about') {
        seo.jsonLd = aboutSchema;
      } else if (page.route === '/contact') {
        seo.jsonLd = contactSchema;
      }
      res.render(page.view, {
        title: page.title,
        activeInfoKey: page.key,
        seo,
      });
    });
  });

  // 選購指南（blog）公開頁：/guide 列表 + /guide/:slug 文章頁
  // 用現有 blog_posts 表（admin 後台已有）；加 Article schema 畀 AI search 引用
  app.get('/guide', async (req, res) => {
    const guideSeo = {
      description: '日本成人用品選購指南：飛機杯點揀、潤滑液比較、震動棒推薦、安全套尺碼、SM 入門。14 年日本入口經驗分享。',
      canonical: '/guide',
    };
    // 快照模式：零 DB render（guides 由 build 期抽出）
    if (storefrontSnapshot.isSnapshotMode()) {
      return res.render('guide', {
        title: '選購指南',
        posts: storefrontSnapshot.getGuides(),
        seo: guideSeo,
      });
    }
    if (!connectionString) {
      return res.render('guide', {
        title: '選購指南',
        posts: [],
        seo: guideSeo,
      });
    }
    try {
      const r = await pool.query(
        `SELECT id, title, slug, excerpt, featured_image, publish_at
           FROM blog_posts
          WHERE status = 'published'
          ORDER BY publish_at DESC NULLS LAST, id DESC
          LIMIT 50`
      );
      res.render('guide', {
        title: '選購指南',
        posts: r.rows,
        seo: guideSeo,
      });
    } catch (e) {
      console.error('Guide list error:', e.message);
      res.render('guide', { title: '選購指南', posts: [], seo: guideSeo });
    }
  });

  app.get('/guide/:slug', async (req, res) => {
    const slug = String(req.params.slug || '').slice(0, 200);
    let post = null;
    let relatedProduct = null;
    try {
      if (storefrontSnapshot.isSnapshotMode()) {
        // 快照模式：零 DB render（post + relatedProduct 由 build 期抽出）
        post = storefrontSnapshot.getGuideBySlug(slug);
        if (!post) return res.redirect('/guide');
        relatedProduct = storefrontSnapshot.getGuideRelatedProduct(post.id);
      } else {
        if (!connectionString) return res.redirect('/guide');
        const r = await pool.query(
          `SELECT id, title, slug, content, excerpt, featured_image, publish_at, meta_title, meta_description, updated_at
             FROM blog_posts
            WHERE slug = $1 AND status = 'published'
            LIMIT 1`,
          [slug]
        );
        if (!r.rows[0]) return res.redirect('/guide');
        post = r.rows[0];
        // 文章頁：搵返對應產品（article_products 表）
        try {
          const pr = await pool.query(
            `SELECT p.id,
                    COALESCE(p.name_zh_hk, p.name) as name,
                    COALESCE(pc.name_zh_hk, pc.name, c.name_zh_hk, c.name) as category_name,
                    (p.price * 100)::int as price_cents,
                    CASE WHEN p.original_price IS NULL THEN NULL ELSE (p.original_price * 100)::int END as original_price_cents,
                    p.image_url
               FROM article_products ap
               JOIN products p ON p.id = ap.product_id
               LEFT JOIN categories c ON p.category_id = c.id
               LEFT JOIN categories pc ON c.parent_id = pc.id
              WHERE ap.blog_post_id = $1
              LIMIT 1`,
            [post.id]
          );
          if (pr.rows[0]) {
            relatedProduct = {
              id: pr.rows[0].id,
              name: pr.rows[0].name,
              category: pr.rows[0].category_name || '未分類',
              price: pr.rows[0].price_cents,
              originalPrice: pr.rows[0].original_price_cents,
              image: pr.rows[0].image_url,
            };
          }
        } catch (e) {
          console.warn('guide-post relatedProduct query failed:', e.message);
          relatedProduct = null;
        }
      }

      const base = process.env.SEO_CANONICAL_BASE || 'https://www.ohyagroups.com';
      const postUrl = base + '/guide/' + post.slug;
      const desc = post.meta_description || post.excerpt || String(post.content || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 155);
      const articleSchema = {
        '@context': 'https://schema.org',
        '@type': 'Article',
        headline: post.title,
        description: desc,
        url: postUrl,
        inLanguage: 'zh-HK',
        author: { '@type': 'Organization', name: 'OHYA2.0', url: base },
        publisher: {
          '@type': 'Organization',
          name: 'OHYA2.0',
          logo: { '@type': 'ImageObject', url: base + '/img/logo.png' },
        },
        ...(post.publish_at ? { datePublished: new Date(post.publish_at).toISOString() } : {}),
        ...(post.updated_at ? { dateModified: new Date(post.updated_at).toISOString() } : {}),
        ...(post.featured_image ? { image: post.featured_image } : {}),
      };
      const breadcrumbSchema = {
        '@context': 'https://schema.org',
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: '首頁', item: base + '/' },
          { '@type': 'ListItem', position: 2, name: '選購指南', item: base + '/guide' },
          { '@type': 'ListItem', position: 3, name: post.title, item: postUrl },
        ],
      };

      res.render('guide-post', {
        title: post.meta_title || post.title,
        post,
        relatedProduct,
        seo: {
          title: post.meta_title || post.title,
          description: desc,
          canonical: '/guide/' + post.slug,
          ogType: 'article',
          ogImage: post.featured_image || undefined,
          jsonLd: [articleSchema, breadcrumbSchema],
        },
      });
    } catch (e) {
      console.error('Guide post error:', e.message);
      res.redirect('/guide');
    }
  });
  
  // 購物車頁
  app.get('/cart', async (req, res) => {
    const sessUser = req.session && req.session.userId;
    const isB2b = !!(req.session && req.session.isB2b);
    const renderOpts = {
      title: '購物車',
      user: sessUser ? { id: sessUser, isAdmin: req.session.isAdmin, isB2b } : null,
      b2bDepositPct: 50,
      formatPrice: formatPrice,
      paymentInfo: getPaymentInfo(),
      pointsCfg: { enabled: false },
      pointsBalance: 0,
      couponPct: 0,
    };
    try {
      if (sessUser && connectionString) {
        const pointsService = require('./lib/pointsService');
        const [cfg, u] = await Promise.all([
          pointsService.loadConfig(pool),
          pool.query('SELECT points, email FROM users WHERE id=$1', [sessUser]),
        ]);
        renderOpts.pointsCfg = cfg;
        const row = u.rows[0] || {};
        renderOpts.pointsBalance = parseInt(row.points || 0, 10);
        // 指定客戶 5% 優惠（寫死電郵），前台預覽同後端結帳一致
        renderOpts.couponPct = String(row.email || '').trim().toLowerCase() === 'cs@18funstore.com' ? 5 : 0;
      }
    } catch (e) {
      console.error('Cart points load failed:', e.message);
    }
    res.render('cart', renderOpts);
  });

  // 訂單確認頁（落單成功後跳轉；只准本人睇）
  app.get('/order/:id', async (req, res) => {
    const sessUser = req.session && req.session.userId;
    if (!sessUser) {
      return res.redirect('/login');
    }
    if (!connectionString) {
      return res.status(500).render('order-confirm', {
        title: '訂單確認', user: null, order: null, items: [],
        formatPrice, paymentInfo: getPaymentInfo(), error: '數據庫未配置',
      });
    }
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) return res.status(404).render('order-confirm', {
        title: '訂單確認', user: null, order: null, items: [],
        formatPrice, paymentInfo: getPaymentInfo(), error: '訂單不存在',
      });
      const orderResult = await pool.query(
        'SELECT * FROM orders WHERE id = $1 AND user_id = $2',
        [id, sessUser]
      );
      if (orderResult.rows.length === 0) {
        return res.status(404).render('order-confirm', {
          title: '訂單確認',
          user: { id: sessUser, isAdmin: req.session.isAdmin },
          order: null, items: [], formatPrice,
          paymentInfo: getPaymentInfo(), error: '訂單不存在',
        });
      }
      const itemsResult = await pool.query(`
        SELECT oi.*,
               COALESCE(p.name_zh_hk, p.name) AS product_name,
               p.image_url, p.slug
        FROM order_items oi
        LEFT JOIN products p ON p.id = oi.product_id
        WHERE oi.order_id = $1
        ORDER BY oi.id
      `, [id]);
      attachTimeline(orderResult.rows);
      res.render('order-confirm', {
        title: '訂單確認',
        user: { id: sessUser, isAdmin: req.session.isAdmin },
        order: orderResult.rows[0],
        items: itemsResult.rows,
        formatPrice,
        paymentInfo: getPaymentInfo(),
        error: null,
      });
    } catch (err) {
      console.error('Order confirm page error:', err);
      res.status(500).render('order-confirm', {
        title: '訂單確認', user: null, order: null, items: [],
        formatPrice, paymentInfo: getPaymentInfo(), error: '服務器錯誤',
      });
    }
  });

  // 會員中心總覽（會員專屬，伺服器渲染）
  app.get('/account', requireAuth, async (req, res) => {
    try {
      const userId = req.session.userId;
      const pointsService = require('./lib/pointsService');
      const [userResult, pointsCfg] = await Promise.all([
        pool.query('SELECT id, username, email, created_at, points FROM users WHERE id=$1', [userId]),
        pointsService.loadConfig(pool),
      ]);
      const accountUser = userResult.rows[0];
      if (!accountUser) {
        req.session.destroy();
        return res.redirect('/login');
      }

      // 各狀態訂單數量
      const statsResult = await pool.query(`
        SELECT status, payment_status, COUNT(*)::int AS c
        FROM orders WHERE user_id=$1
        GROUP BY status, payment_status
      `, [userId]);
      // 真實狀態：fulfillment status = pending/paid/shipping/completed/cancelled
      // （routes/logistics.js 出貨時寫 'shipping'）；payment_status = pending/proof_pending/paid
      const stats = { pending_pay: 0, pending_ship: 0, shipped: 0, completed: 0, cancelled: 0 };
      for (const row of statsResult.rows) {
        if (row.status === 'cancelled') { stats.cancelled += row.c; continue; }
        if (row.payment_status !== 'paid') stats.pending_pay += row.c;
        else if (row.status === 'shipping') stats.shipped += row.c;
        else if (row.status === 'completed') stats.completed += row.c;
        else stats.pending_ship += row.c;
      }

      // 最近 5 張訂單
      const recentResult = await pool.query(`
        SELECT id, order_number, created_at, total_amount, status, payment_status
        FROM orders WHERE user_id=$1 ORDER BY created_at DESC LIMIT 5
      `, [userId]);

      // 積分流水（最近 10 筆）
      const pointsHistory = pointsCfg.enabled
        ? await pointsService.getHistory(pool, userId, { page: 1, pageSize: 10 })
        : { rows: [], total: 0 };

      res.render('account', {
        user: accountUser,
        accountUser,
        stats,
        recentOrders: recentResult.rows,
        pointsBalance: parseInt(accountUser.points || 0, 10),
        pointsHistory: pointsHistory.rows,
        pointsCfg,
        title: '會員中心',
        categories: res.locals.categories,
        categoryOptions: res.locals.categories,
        t: res.locals.t,
        selectedCategorySlug: null,
        q: '',
      });
    } catch (err) {
      console.error('Account page error:', err);
      res.status(500).render('error', {
        title: '伺服器錯誤', message: '頁面載入失敗',
        categories: res.locals.categories, categoryOptions: res.locals.categories,
        t: res.locals.t, user: null, error: err,
      });
    }
  });

  // 更新會員基本資料（稱謂）
  app.post('/api/account/profile', requireAuth, async (req, res) => {
    try {
      const userId = req.session.userId;
      const username = (req.body && req.body.username ? String(req.body.username) : '').trim().slice(0, 50);
      if (!username) return res.status(400).json({ error: '請填寫稱謂' });
      await pool.query('UPDATE users SET username=$1, updated_at=NOW() WHERE id=$2', [username, userId]);
      res.json({ ok: true, username });
    } catch (err) {
      console.error('profile update error:', err);
      res.status(500).json({ error: '更新失敗' });
    }
  });

  // 我的訂單列表（會員專屬，伺服器渲染）
  app.get('/account/orders', async (req, res) => {
    const sessUser = req.session && req.session.userId;
    const renderUser = sessUser ? { id: sessUser, isAdmin: req.session.isAdmin } : null;
    if (!sessUser) {
      return res.redirect('/login?redirect=' + encodeURIComponent('/account/orders'));
    }
    if (!connectionString) {
      return res.status(500).render('account-orders', {
        title: '我的訂單', user: renderUser, formatPrice,
        orders: [], page: 1, totalPages: 1, total: 0, error: '數據庫未配置',
      });
    }
    try {
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const perPage = 10;
      const offset = (page - 1) * perPage;

      // 狀態篩選：pending=待付款 unshipped=待出貨 shipping=待收貨 completed/cancelled
      const filter = String(req.query.status || '');
      const where = ['o.user_id = $1'];
      const params = [sessUser];
      if (filter === 'pending') {
        where.push("COALESCE(o.payment_status,'pending') <> 'paid'");
        where.push("o.status <> 'cancelled'");
      } else if (filter === 'unshipped') {
        where.push("COALESCE(o.payment_status,'pending') = 'paid'");
        where.push("o.status IN ('pending','paid')");
      } else if (['shipping','completed','cancelled'].includes(filter)) {
        where.push('o.status = $' + (params.length + 1));
        params.push(filter);
      } else if (filter === 'active') {
        // 進行中：未完成、未取消
        where.push("o.status NOT IN ('completed','cancelled')");
      }
      const whereSql = 'WHERE ' + where.join(' AND ');

      const countResult = await pool.query(
        'SELECT COUNT(*)::int AS total FROM orders o ' + whereSql,
        params
      );
      const total = countResult.rows[0].total;
      params.push(perPage, offset);
      const result = await pool.query(`
        SELECT o.*, COUNT(oi.id)::int AS item_count,
               COALESCE(SUM(oi.quantity), 0)::int AS item_qty,
               (SELECT p.image_url FROM order_items oi2
                  JOIN products p ON p.id = oi2.product_id
                 WHERE oi2.order_id = o.id AND p.image_url IS NOT NULL AND p.image_url <> ''
                 ORDER BY oi2.id LIMIT 1) AS first_image_url
        FROM orders o
        LEFT JOIN order_items oi ON oi.order_id = o.id
        ${whereSql.replace('o.user_id', 'o.user_id')}
        GROUP BY o.id
        ORDER BY o.created_at DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}
      `, params);
      attachTimeline(result.rows);
      res.render('account-orders', {
        title: '我的訂單',
        user: renderUser,
        formatPrice,
        orders: result.rows,
        page,
        statusFilter: filter,
        totalPages: Math.max(1, Math.ceil(total / perPage)),
        total,
        error: null,
      });
    } catch (err) {
      console.error('Account orders page error:', err);
      res.status(500).render('account-orders', {
        title: '我的訂單', user: renderUser, formatPrice,
        orders: [], page: 1, totalPages: 1, total: 0, error: '服務器錯誤',
      });
    }
  });

// Start server for local development
if (require.main === module) {
  app.listen(port, () => {
    console.log(`🚀 Mzakka E-Commerce API running on port ${port}`);
    console.log(`📊 Environment: ${process.env.NODE_ENV || 'development'}`);

    // 每月 1 號自動更新 JPY→HKD 匯率並重算價格（有 DB 先啟動）
    if (connectionString) {
      try {
        const { startExchangeRateScheduler } = require('./utils/exchangeRateScheduler');
        const ctl = startExchangeRateScheduler(pool);
        const nr = ctl.nextRun ? ctl.nextRun() : null;
        if (nr) console.log(`💱 匯率自動更新已排程，下次：${nr.toISOString()}`);
      } catch (err) {
        console.warn('💱 匯率排程啟動失敗：', err.message);
      }
    }
  });
}

// Export for Vercel serverless
module.exports = app;
