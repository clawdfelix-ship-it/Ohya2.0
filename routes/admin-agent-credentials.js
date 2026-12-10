'use strict';

const crypto = require('node:crypto');
const { generateCredentialSecret } = require('../lib/agentCredentials');
const { ALL_AGENT_SCOPES } = require('../lib/agentScopes');
const { requireAdminPage } = require('./adminPages');

const LIST_SQL = `SELECT id, name, token_prefix, scopes, expires_at, revoked_at, last_used_at, created_at
  FROM agent_api_credentials ORDER BY created_at DESC`;

// 只限超管（isAdmin）先可以管理憑證
function superAdminOnly(req, res, next) {
  if (!req.session || !req.session.isAdmin) return res.status(403).send('沒有權限');
  return next();
}

module.exports = function registerAdminAgentCredentials(app, pool) {
  async function renderList(res, extra = {}) {
    const result = await pool.query(LIST_SQL);
    return res.render('admin/layout', {
      title: 'API 憑證', active: 'agent-credentials', content: 'agent-credentials',
      credentials: result.rows, scopeOptions: ALL_AGENT_SCOPES,
      createdToken: null, error: null, ...extra,
    });
  }

  // Express 4 唔會自動接住 async handler 嘅 rejected promise，所以每條 async route 都要自己 try/catch
  app.get('/admin/agent-credentials', requireAdminPage(), superAdminOnly, async (req, res) => {
    try {
      return await renderList(res);
    } catch (error) {
      console.error('Admin agent credentials list failed:', error && error.message);
      return res.status(500).send('載入憑證失敗');
    }
  });

  app.post('/admin/agent-credentials', requireAdminPage(), superAdminOnly, async (req, res) => {
    try {
      const body = req.body || {};
      const name = String(body.name || '').trim();
      const requested = Array.isArray(body.scopes) ? body.scopes : (body.scopes ? [body.scopes] : []);
      const scopes = ALL_AGENT_SCOPES.filter((scope) => requested.includes(scope));
      const expiresAt = String(body.expires_at || '').trim();

      const errors = [];
      if (!name || name.length > 100) errors.push('名稱必填，最多 100 字');
      if (!scopes.length) errors.push('最少揀一個 scope');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(expiresAt) || Number.isNaN(Date.parse(expiresAt))) errors.push('到期日格式必須為 YYYY-MM-DD');
      if (errors.length) return await renderList(res, { error: errors.join('；') });

      const secret = generateCredentialSecret();
      await pool.query(
        `INSERT INTO agent_api_credentials (id, name, token_prefix, token_hash, scopes, expires_at, created_by_admin_id)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6::timestamptz,$7)`,
        [crypto.randomUUID(), name, secret.prefix, secret.hash, JSON.stringify(scopes), `${expiresAt}T23:59:59Z`, req.session.userId]
      );
      return await renderList(res, { createdToken: secret.secret });
    } catch (error) {
      console.error('Admin agent credentials create failed:', error && error.message);
      return res.status(500).send('建立憑證失敗');
    }
  });

  app.post('/admin/agent-credentials/:id/revoke', requireAdminPage(), superAdminOnly, async (req, res) => {
    try {
      const id = String(req.params.id || '');
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
        return res.status(400).send('無效憑證');
      }
      await pool.query(
        'UPDATE agent_api_credentials SET revoked_at = NOW(), updated_at = NOW() WHERE id = $1 AND revoked_at IS NULL',
        [id]
      );
      return res.redirect('/admin/agent-credentials');
    } catch (error) {
      console.error('Admin agent credentials revoke failed:', error && error.message);
      return res.status(500).send('撤銷憑證失敗');
    }
  });
};
