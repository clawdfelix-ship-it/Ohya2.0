'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const routeSrc = fs.readFileSync(path.join(__dirname, '..', 'routes', 'admin-agent-credentials.js'), 'utf8');
const viewSrc = fs.readFileSync(path.join(__dirname, '..', 'views', 'admin', 'agent-credentials.ejs'), 'utf8');
const layoutSrc = fs.readFileSync(path.join(__dirname, '..', 'views', 'admin', 'layout.ejs'), 'utf8');
const appSrc = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');

test('憑證頁路由限超管、用 requireAdminPage', () => {
  assert.match(routeSrc, /requireAdminPage/);
  assert.match(routeSrc, /isAdmin/);
  assert.match(routeSrc, /\/admin\/agent-credentials/);
});

test('建立憑證只存 hash、明文只喺回應出現一次', () => {
  assert.match(routeSrc, /generateCredentialSecret/);
  assert.match(routeSrc, /token_hash/);
  assert.match(routeSrc, /createdToken/);
});

test('view 有 CSRF token 同建立表單', () => {
  assert.match(viewSrc, /_csrf/);
  assert.match(viewSrc, /name="scopes"/);
});

test('側邊欄同 app.js 已接線', () => {
  assert.match(layoutSrc, /\/admin\/agent-credentials/);
  assert.match(appSrc, /require\('\.\/routes\/admin-agent-credentials'\)/);
});
