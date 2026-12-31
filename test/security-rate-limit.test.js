const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const { createStorefrontReadLimiter } = require('../utils/security/rateLimiters');

test('rate limiting middleware is wired', () => {
  const s = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  assert.match(s, /loginLimiter\(\)/);
  assert.match(s, /webhookLimiter\(\)/);
  assert.match(s, /createAdminWriteMiddleware\(\)/);
  assert.match(s, /cspReportLimiter\(\)/);
  // Phase 3：前台唯讀濫用防護（per-IP 限速）
  assert.match(s, /createStorefrontReadLimiter\(\)/);
  assert.match(s, /isStorefrontPublicReadPath/);
});

test('storefront read limiter：超過門檻回 429', async () => {
  const app = express();
  const limiter = createStorefrontReadLimiter();
  app.get('/x', limiter, (req, res) => res.json({ ok: true }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  try {
    let last = 0;
    for (let i = 0; i < 151; i += 1) {
      const res = await fetch(`http://127.0.0.1:${port}/x`);
      last = res.status;
    }
    assert.equal(last, 429, '第 151 個請求應該被限速');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('robots.txt：封鎖非必要爬蟲（含新增名單）', () => {
  const txt = fs.readFileSync(path.join(__dirname, '..', 'public', 'robots.txt'), 'utf8');
  for (const bot of [
    'PetalBot', 'SemrushBot', 'AhrefsBot', 'MJ12bot', 'DotBot', 'Bytespider',
    'DataForSeoBot', 'BLEXBot', 'Barkrowler', 'ZoominfoBot',
  ]) {
    assert.match(txt, new RegExp(`User-agent:\\s*${bot}\\s*\\nDisallow: /`), `robots.txt 應封鎖 ${bot}`);
  }
  // 正規搜尋引擎／AI crawler 保留
  assert.match(txt, /User-agent:\s*Bingbot\s*\nAllow: \//);
  assert.match(txt, /User-agent:\s*GPTBot\s*\nAllow: \//);
  assert.match(txt, /Sitemap: https:\/\/www\.ohyagroups\.com\/sitemap\.xml/);
});

test('vercel.json：WAF 邊緣擋爬蟲（deny）唔會誤傷 cron／API／webhook', () => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));
  const rule = config.routes.find((r) => r.mitigate);
  assert.ok(rule, '缺咗 WAF mitigate 規則');
  assert.deepEqual(rule.mitigate, { action: 'deny' }, 'mitigate 只支援 deny/challenge');
  assert.equal(rule.has[0].type, 'header');
  assert.equal(rule.has[0].key, 'user-agent');

  const uaRe = new RegExp(rule.has[0].value, 'i');
  // 非瀏覽器工具／非必要爬蟲 → 應該命中（deny）
  for (const ua of [
    'curl/8.4.0', 'python-requests/2.31', 'Go-http-client/1.1',
    'Mozilla/5.0 (compatible; SemrushBot/7~bl)', 'Mozilla/5.0 (compatible; AhrefsBot/7.0)',
  ]) {
    assert.match(ua, uaRe, `${ua} 應該被 WAF 擋`);
  }
  // 正規搜尋引擎／社交預覽／Vercel cron → 唔可以命中（放行）
  for (const ua of [
    'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    'Mozilla/5.0 (compatible; bingbot/2.0)',
    'facebookexternalhit/1.1',
    'vercel-cron/1.0',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
  ]) {
    assert.doesNotMatch(ua, uaRe, `${ua} 唔應該被 WAF 擋`);
  }

  // cron／內部 job／webhook 路徑必須排除（唔會 challenge／deny）。Vercel 對 src 係整條路徑
  // 全匹配，所以測試要自己加 ^...$ 錨定。
  const srcRe = new RegExp(`^${rule.src}$`);
  for (const p of ['/api/internal/jobs/daily-sync/refresh', '/api/products', '/webhooks/fps-payme']) {
    assert.doesNotMatch(p, srcRe, `${p} 應該排除喺 WAF 之外`);
  }
  for (const p of ['/', '/products', '/product/334153', '/guide', '/contact']) {
    assert.match(p, srcRe, `${p} 應該受 WAF 覆蓋`);
  }
});
