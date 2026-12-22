// 後台「寄信記錄」：睇交易電郵（落單確認、通知店主等）即時寄送結果，
// 並可手動補寄失敗件。
//
// 背景：交易電郵已由 outbox 佇列改為落單當刻即時直寄（見 utils/emailDelivery.js），
// 每封寄信結果都會寫入 email_outbox 做記錄（status='sent'/'failed'）。本檔只讀／補寄，
// 唔會再定時掃描，故唔會喚醒 Neon。
'use strict';

module.exports = function registerAdminEmailRoutes(app, pool) {
  const { sendMail, isMailConfigured } = require('../utils/mailer');

  const requireSuperAdmin = (req, res, next) => {
    if (req.session && req.session.userId && req.session.isAdmin) {
      req.user = { id: req.session.userId, isAdmin: true, permissions: req.session.adminPermissions || ['*'] };
      return next();
    }
    res.status(403).json({ error: '需要管理員權限' });
  };

  // 寄信記錄列表（分頁、可按狀態過濾）
  app.get('/api/admin/emails', requireSuperAdmin, async (req, res) => {
    try {
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const pageSize = Math.min(100, Math.max(1, parseInt(req.query.page_size, 10) || 50));
      const offset = (page - 1) * pageSize;
      const status = String(req.query.status || '').trim();

      let where = '1=1';
      const params = [];
      if (status === 'sent' || status === 'failed') {
        where += ` AND status = $${params.length + 1}`;
        params.push(status);
      }

      const countResult = await pool.query(
        `SELECT COUNT(*)::int AS n FROM email_outbox WHERE ${where}`,
        params
      );
      const total = countResult.rows[0].n;

      const result = await pool.query(`
        SELECT id, to_address, subject, status, attempts, last_error,
               sent_at, created_at, related_type, related_id
        FROM email_outbox
        WHERE ${where}
        ORDER BY created_at DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}
      `, [...params, pageSize, offset]);

      res.json({
        emails: result.rows,
        pagination: { page, page_size: pageSize, total },
      });
    } catch (err) {
      console.error('GET /api/admin/emails failed:', err);
      res.status(500).json({ error: '服務器錯誤' });
    }
  });

  // 手動補寄一封（用返記錄入面嘅內容原文重寄，更新記錄狀態）
  app.post('/api/admin/emails/:id/resend', requireSuperAdmin, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: 'ID 無效' });
      }
      if (!isMailConfigured()) {
        return res.status(503).json({ error: 'SMTP 未設定，暫時無法寄信' });
      }

      const r = await pool.query('SELECT * FROM email_outbox WHERE id = $1', [id]);
      if (r.rows.length === 0) {
        return res.status(404).json({ error: '郵件記錄不存在' });
      }
      const row = r.rows[0];
      if (!String(row.to_address || '').trim()) {
        return res.status(400).json({ error: '此記錄冇收件人，無法補寄' });
      }

      const info = await sendMail({
        to: row.to_address,
        subject: row.subject || '',
        html: row.html_body || '',
        text: row.text_body || '',
      });
      const ok = !!(info && info.messageId);

      await pool.query(
        `UPDATE email_outbox
           SET status = $1, attempts = COALESCE(attempts, 0) + 1, last_error = $2, sent_at = $3
         WHERE id = $4`,
        [ok ? 'sent' : 'failed', ok ? null : 'manual resend failed', ok ? new Date() : null, id]
      );

      if (!ok) {
        return res.status(502).json({ success: false, error: '補寄失敗，請檢查 SMTP 設定或收件地址' });
      }
      res.json({ success: true, messageId: info.messageId });
    } catch (err) {
      console.error('POST /api/admin/emails/:id/resend failed:', err);
      res.status(500).json({ error: '服務器錯誤' });
    }
  });
};
