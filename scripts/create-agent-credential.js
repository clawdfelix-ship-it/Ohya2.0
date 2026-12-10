#!/usr/bin/env node
// 建立 agent API 憑證（用 script，唔使登入後台）
//
// 用法：
//   DATABASE_URL="postgres://..." node scripts/create-agent-credential.js \
//     --name "Agent 客服" --scopes orders:read,orders:write --expires 2027-12-31
//
// 輸出：一次性明文 token（只顯示一次，請即刻保存）。
// 安全：token 只經 stdout 印出，唔會寫入檔案／log；DB 淨係存 hash。

const { Pool } = require('pg');
const crypto = require('node:crypto');
const { generateCredentialSecret, credentialDigest } = require('../lib/agentCredentials');
const { ALL_AGENT_SCOPES } = require('../lib/agentCredentials');

// 載入 .env（如果有）
try {
  require('dotenv').config();
} catch (_) {}

function getConnectionString() {
  return process.env.DATABASE_URL || process.env.POSTGRES_URL || null;
}

function parseArgs(argv) {
  const out = { name: '', scopes: '', expires: '' };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--name') out.name = argv[++i] || '';
    else if (arg === '--scopes') out.scopes = argv[++i] || '';
    else if (arg === '--expires') out.expires = argv[++i] || '';
    else if (arg === '--help' || arg === '-h') out.help = true;
  }
  return out;
}

const args = parseArgs(process.argv);

if (args.help) {
  console.log('Usage: node scripts/create-agent-credential.js --name "<name>" --scopes "<a,b,c>" --expires YYYY-MM-DD');
  console.log('Valid scopes:', ALL_AGENT_SCOPES.join(', '));
  process.exit(0);
}

const cs = getConnectionString();
if (!cs) {
  console.error('DATABASE_URL not set');
  process.exit(1);
}

const name = args.name.trim();
if (!name) {
  console.error('--name 係必須嘅');
  process.exit(1);
}

const scopes = String(args.scopes || '').split(',').map(s => s.trim()).filter(Boolean);
if (!scopes.length) {
  console.error('--scopes 係必須嘅');
  process.exit(1);
}
const invalid = scopes.filter(s => !ALL_AGENT_SCOPES.includes(s));
if (invalid.length) {
  console.error(`未知 scope：${invalid.join(', ')}`);
  console.error(`可用：${ALL_AGENT_SCOPES.join(', ')}`);
  process.exit(1);
}

let expiresAt;
if (args.expires) {
  expiresAt = new Date(`${args.expires}T23:59:59Z`);
  if (Number.isNaN(expiresAt.getTime())) {
    console.error('--expires 格式唔啱（要 YYYY-MM-DD）');
    process.exit(1);
  }
} else {
  expiresAt = new Date(Date.now() + 365 * 24 * 3600 * 1000);
}

(async () => {
  const pool = new Pool({
    connectionString: cs,
    ssl: /sslmode=require/i.test(cs) ? { rejectUnauthorized: false } : undefined,
  });
  try {
    const { secret, prefix, hash } = generateCredentialSecret();
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO agent_api_credentials
         (id, name, token_prefix, token_hash, scopes, expires_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6)`,
      [id, name, prefix, hash, JSON.stringify(scopes), expiresAt]
    );

    console.log('✓ agent API 憑證已建立');
    console.log('');
    console.log('  名稱：', name);
    console.log('  Scopes：', scopes.join(', '));
    console.log('  到期：', expiresAt.toISOString());
    console.log('  憑證 ID：', id);
    console.log('');
    console.log('  ⚠️ TOKEN 只顯示一次，請即刻保存：');
    console.log('');
    console.log('  ' + secret);
    console.log('');
    console.log('  用法：');
    console.log(`  curl -X POST "https://www.ohyagroups.com/api/agent/orders" \\`);
    console.log(`    -H "Authorization: Bearer ${secret}" \\`);
    console.log('    -H "Content-Type: application/json" \\');
    console.log('    -H "Idempotency-Key: $(uuidgen)" \\');
    console.log("    -d '{\"contact_name\":\"...\",\"contact_phone\":\"...\",\"contact_address\":\"...\",\"payment_method_code\":\"fps\",\"items\":[{\"product_id\":123,\"quantity\":2}]}'");
  } catch (error) {
    console.error('建立憑證失敗：', error.message);
    process.exit(1);
  } finally {
    await pool.end();
  }
})();
