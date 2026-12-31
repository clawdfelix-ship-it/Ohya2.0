'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const Module = require('node:module');
const session = require('express-session');

const CHROME_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';

// v2 JS 握手：cookie 值係 server HMAC 簽名 `v1.<ts36>.<sig>`（見 app.js jshSign）。
// 測試固定 JSH_SECRET，令測試可以自製一個「有效」簽名 cookie 去驗放行路徑。
const TEST_JSH_SECRET = 'test-jsh-secret';

function signedJshCookie() {
  const ts = Date.now().toString(36);
  const sig = crypto.createHmac('sha256', TEST_JSH_SECRET).update('v1.' + ts).digest('hex').slice(0, 32);
  return `__jsh=v1.${ts}.${sig}`;
}

function productRow(id, stock) {
  return {
    id, name: `Product ${id}`, description: '', category_name: 'Test',
    price_cents: 1000, original_price_cents: null, image_url: null, stock,
    storefront_categories: [],
  };
}

// 用 production 模式起 app（JS 握手閘只喺 production 生效），pool 用 stub，
// session store 用 MemoryStore，避免真連 DB。
async function withProdApp(callback) {
  const queries = [];
  const pool = { query: async (sql) => {
    queries.push(String(sql));
    const compact = sql.replace(/\s+/g, ' ').trim();
    if (/FROM mzakka_home_modules/.test(compact)) return { rows: [] };
    if (/FROM app_settings/.test(compact)) return { rows: [] };
    if (/COUNT\(\*\)::int as total/.test(compact)) return { rows: [{ total: 1 }] };
    if (/WITH RECURSIVE direct/.test(compact)) return { rows: [] };
    if (/FROM blog_posts/.test(compact)) return { rows: [] };
    if (/SELECT p\.id,/.test(compact) && /FROM products p/.test(compact)) return { rows: [productRow(201, 5)] };
    if (/FROM new_arrival_rank/.test(compact)) return { rows: [] };
    return { rows: [] };
  } };
  const originalLoad = Module._load;
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const originalNodeEnv = process.env.NODE_ENV;
  const originalJshSecret = process.env.JSH_SECRET;
  const originalSnapshot = process.env.STOREFRONT_SNAPSHOT;
  let app;
  try {
    process.env.DATABASE_URL = 'postgres://jsh-test.invalid/ohya';
    process.env.NODE_ENV = 'production';
    process.env.JSH_SECRET = TEST_JSH_SECRET; // 對齊簽名 cookie 測試
    process.env.STOREFRONT_SNAPSHOT = '0'; // 呢個測試睇握手閘，用 stub DB 而非快照
    Module._load = function (request, parent, isMain) {
      if (request === './utils/getPool') {
        return { getConnectionString: () => process.env.DATABASE_URL, getPool: () => pool };
      }
      if (request === 'connect-pg-simple') return () => session.MemoryStore;
      return originalLoad.call(this, request, parent, isMain);
    };
    delete require.cache[require.resolve('../app')];
    app = require('../app');
  } finally {
    Module._load = originalLoad;
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalJshSecret === undefined) delete process.env.JSH_SECRET;
    else process.env.JSH_SECRET = originalJshSecret;
    if (originalSnapshot === undefined) delete process.env.STOREFRONT_SNAPSHOT;
    else process.env.STOREFRONT_SNAPSHOT = originalSnapshot;
  }
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve) => server.once('listening', resolve));
    await callback(`http://127.0.0.1:${server.address().port}`, queries);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    delete require.cache[require.resolve('../app')];
  }
}

test('JS 握手閘：冇 cookie 嘅 storefront HTML 收到 challenge（唔會渲染真頁面）',
  { concurrency: false, timeout: 15000 }, async () => {
    await withProdApp(async (base) => {
      for (const path of ['/', '/products', '/products/', '/product/123']) {
        const res = await fetch(base + path, { headers: { 'user-agent': CHROME_UA } });
        assert.equal(res.status, 200, `${path} 應該回 200（challenge 頁）`);
        assert.equal(res.headers.get('x-js-handshake'), 'required', `${path} 應該標示需要 JS 握手`);
        assert.match(res.headers.get('cache-control') || '', /no-store/, 'challenge 要 no-store 先唔會污染 edge cache');
        const body = await res.text();
        assert.match(body, /name="jshn"/, 'challenge 要帶 server 簽名 nonce');
        assert.match(body, /__jsh\?n=/, 'challenge 要叫瀏覽器去 /__jsh 換簽名 cookie');
      }
    });
  });

test('複數 /products/<id> 死路徑：爬蟲繞道一律 410（唔會查 DB）',
  { concurrency: false, timeout: 15000 }, async () => {
    await withProdApp(async (base) => {
      for (const path of ['/products/27160388403257', '/products/%E8%97%8D%E8%89%B2']) {
        const res = await fetch(base + path, { headers: { 'user-agent': CHROME_UA } });
        assert.equal(res.status, 410, `${path} 應該回 410`);
        assert.equal(await res.text(), 'Gone');
        assert.equal(res.headers.get('x-js-handshake'), null, '死路徑唔應該再入 JS 握手閘');
      }
    });
  });

test('/api/session 唔應該觸發匯率 DB 查詢（避免有 JS 爬蟲喚醒 Neon）',
  { concurrency: false, timeout: 15000 }, async () => {
    await withProdApp(async (base, queries) => {
      const res = await fetch(base + '/api/session', { headers: { 'user-agent': CHROME_UA } });
      assert.equal(res.status, 200);
      const hitAppSettings = queries.some((sql) => /FROM app_settings/.test(sql.replace(/\s+/g, ' ')));
      assert.equal(hitAppSettings, false, '/api/session 唔應該查 app_settings（匯率應延後到真 storefront 頁面先載入）');
    });
  });

test('JS 握手閘：帶 __jsh cookie 或者正規 bot 就放行真頁面',
  { concurrency: false, timeout: 15000 }, async () => {
    await withProdApp(async (base) => {
      const withCookie = await fetch(base + '/', { headers: { cookie: signedJshCookie(), 'user-agent': CHROME_UA } });
      assert.equal(withCookie.status, 200);
      assert.equal(withCookie.headers.get('x-js-handshake'), null);
      const html = await withCookie.text();
      assert.doesNotMatch(html, /id="jsh-msg"/, '唔應該再見到 challenge');
      assert.match(html, /data-category-tree-json/, '應該係真 storefront 首頁');

      const googlebot = await fetch(base + '/products', {
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' },
      });
      assert.equal(googlebot.status, 200);
      assert.equal(googlebot.headers.get('x-js-handshake'), null, '正規 bot 唔應該被挑戰');
      assert.doesNotMatch(await googlebot.text(), /id="jsh-msg"/);
    });
  });
