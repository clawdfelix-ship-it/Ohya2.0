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
