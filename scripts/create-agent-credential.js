// 一次性：喺 DATABASE_URL 指向嘅庫建立一條 agent API 憑證。
// 明文 token 只會喺今次輸出顯示一次，DB 只存 prefix + hash。
//
// 用法：
//   node scripts/create-agent-credential.js --name "Agent 客服" \
//     --scopes orders:read,orders:write --expires 2027-12-31
//
// 選項：
//   --name     必填，憑證名稱（最多 100 字）
//   --scopes   必填，逗號分隔；例如 orders:read,orders:write
//   --expires  選填，YYYY-MM-DD（當日 23:59:59Z 到期）；預設一年後
'use strict';

const crypto = require('node:crypto');
const { Pool } = require('pg');

// 載入 .env（同其他 script 一致）
try {
  require('dotenv').config();
} catch (_) {}

const { generateCredentialSecret } = require('../lib/agentCredentials');
const { ALL_AGENT_SCOPES } = require('../lib/agentScopes');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : '';
      out[key] = value;
    }
  }
  return out;
}

function defaultExpiry() {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d.toISOString().slice(0, 10);
}

function die(message) {
  console.error('ERROR:', message);
  process.exit(1);
}

const args = parseArgs(process.argv.slice(2));
const name = String(args.name || '').trim();
const scopes = String(args.scopes || '').split(',').map((s) => s.trim()).filter(Boolean);
const expiresAt = String(args.expires || defaultExpiry()).trim();
const cs = process.env.DATABASE_URL || process.env.POSTGRES_URL || null;

if (!cs) die('DATABASE_URL 未設定');
if (!name || name.length > 100) die('--name 必填，最多 100 字');
if (!scopes.length) die('--scopes 必填，逗號分隔，例如 orders:read,orders:write');
const unknown = scopes.filter((s) => !ALL_AGENT_SCOPES.includes(s));
if (unknown.length) die(`未知 scope: ${unknown.join(', ')}；可用：${ALL_AGENT_SCOPES.join(', ')}`);
if (!/^\d{4}-\d{2}-\d{2}$/.test(expiresAt) || Number.isNaN(Date.parse(expiresAt))) die('--expires 格式必須為 YYYY-MM-DD');

(async () => {
  const pool = new Pool({ connectionString: cs, ssl: /sslmode=require/i.test(cs) ? { rejectUnauthorized: false } : undefined });
  try {
    const secret = generateCredentialSecret();
    const { rows } = await pool.query(
      `INSERT INTO agent_api_credentials (id, name, token_prefix, token_hash, scopes, expires_at, created_by_admin_id)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6::timestamptz,NULL)
       RETURNING id, name, token_prefix, scopes, expires_at`,
      [crypto.randomUUID(), name, secret.prefix, secret.hash, JSON.stringify(scopes), `${expiresAt}T23:59:59Z`]
    );
    const row = rows[0];
    console.log('憑證已建立：');
    console.log('  id      :', row.id);
    console.log('  name    :', row.name);
    console.log('  scopes  :', row.scopes);
    console.log('  expires :', row.expires_at.toISOString());
    console.log('  prefix  :', row.token_prefix);
    console.log('');
    console.log('=== 一次性明文 token（只顯示今次，請即刻保存）===');
    console.log(secret.secret);
    console.log('===============================================');
  } catch (e) {
    console.error('建立憑證失敗:', e.message);
    process.exit(1);
  } finally {
    await pool.end();
  }
})();
