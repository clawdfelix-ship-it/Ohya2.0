#!/usr/bin/env node
/**
 * Neon 用量檢查（慳錢觀察用）
 * ---------------------------------------------
 * 讀 .env.local 嘅 NEON_API_KEY，查：
 *   1. endpoint 目前狀態（active / idle、last_active、max_cu、suspend_timeout）
 *   2. 最近每日 compute 用量（CU-hour），換算成「若 0.25 CU 可清醒幾小時」
 * 用法： node scripts/neon-usage.js
 * 註：呢啲都係 Neon Console API，唔會查 DB、唔會喚醒 Neon，可安全執行。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');

const PROJECT_ID = process.env.NEON_PROJECT_ID || 'quiet-snow-89084633';
const CU_PER_HOUR = 0.25; // endpoint min CU（換算「清醒時數」用）

function readKey() {
  if (process.env.NEON_API_KEY) return process.env.NEON_API_KEY;
  const p = path.join(__dirname, '..', '.env.local');
  const txt = fs.readFileSync(p, 'utf8');
  const m = txt.match(/^\s*NEON_API_KEY\s*=\s*(.+?)\s*$/m);
  if (!m) throw new Error('搵唔到 NEON_API_KEY（.env.local）');
  return m[1].replace(/^["']|["']$/g, '');
}

const KEY = readKey();

function api(p) {
  return new Promise((resolve, reject) => {
    https
      .get(
        { hostname: 'console.neon.tech', path: '/api/v2' + p, headers: { Authorization: 'Bearer ' + KEY, Accept: 'application/json' } },
        (res) => {
          let b = '';
          res.on('data', (c) => (b += c));
          res.on('end', () => {
            try {
              resolve(JSON.parse(b));
            } catch (e) {
              reject(new Error('HTTP ' + res.statusCode + ': ' + b.slice(0, 300)));
            }
          });
        }
      )
      .on('error', reject);
  });
}

(async () => {
  const ep = await api(`/projects/${PROJECT_ID}/endpoints`);
  const e = (ep.endpoints || [])[0] || {};
  console.log('=== Endpoint 狀態 ===');
  console.log('state                  :', e.current_state);
  console.log('started_at             :', e.started_at);
  console.log('last_active            :', e.last_active);
  console.log('max_cu / min_cu        :', e.autoscaling_limit_max_cu, '/', e.autoscaling_limit_min_cu);
  console.log('suspend_timeout_seconds:', e.suspend_timeout_seconds, '(0 = 用方案預設 300 秒)');

  const orgs = await api('/users/me/organizations');
  const orgId = orgs.organizations && orgs.organizations[0] && orgs.organizations[0].id;
  if (!orgId) {
    console.log('\n（搵唔到 org_id，略過用量部分）');
    return;
  }

  const to = new Date();
  const from = new Date(to.getTime() - 8 * 24 * 3600 * 1000);
  const qs =
    `org_id=${orgId}&project_ids=${PROJECT_ID}` +
    `&from=${from.toISOString()}&to=${to.toISOString()}` +
    `&granularity=daily&metrics=compute_unit_seconds`;
  const cons = await api('/consumption_history/v2/projects?' + qs);

  const rows = [];
  for (const pr of cons.projects || []) {
    for (const per of pr.periods || []) {
      for (const c of per.consumption || []) {
        for (const m of c.metrics || []) {
          rows.push([c.timeframe_start, m.value / 3600]);
        }
      }
    }
  }
  rows.sort((a, b) => (a[0] < b[0] ? -1 : 1));

  console.log('\n=== 每日 compute 用量（UTC 日）===');
  for (const [day, cuH] of rows) {
    const awakeH = cuH / CU_PER_HOUR;
    console.log(`${day.slice(0, 10)}   ${cuH.toFixed(2)} CU-h   (≈ 0.25CU 下清醒 ${awakeH.toFixed(1)} 小時)`);
  }

  const last = rows[rows.length - 1];
  if (last) {
    const v = last[1];
    console.log(`\n最新一日： ${last[0].slice(0, 10)}  ${v.toFixed(2)} CU-h`);
    console.log(
      v < 3
        ? '→ 明顯瞓得多咗 ✅'
        : v < 5.5
        ? '→ 有改善，但未夠 ✋'
        : '→ 仍然接近 24 小時清醒 ❌（可考慮路線 1：build 快照）'
    );
  }
})().catch((err) => {
  console.error('檢查失敗：', err.message);
  process.exit(1);
});
