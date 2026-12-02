/**
 * routes/payme.js — PayMe for Business 付款路由
 *
 *   POST /api/orders/:id/payme/request   建立／重新建立付款請求（只准本人）
 *   GET  /api/orders/:id/payme           查付款請求狀態（只准本人；會輪詢 PayMe 對賬）
 *   GET  /api/orders/:id/payme/qr.png    條碼圖（webLink → QR PNG，只准本人）
 *   POST /webhooks/payme                 PayMe 回調（驗簽 → 標記已付款）
 */
'use strict';

const paymeClient = require('../utils/paymeClient');
const paymeService = require('../utils/paymeService');
const { verifyPaymeSignature } = require('../utils/webhookSignatures');

module.exports = function (app, pool) {
  const requireAuth = require('./middleware/auth').requireAuth;

  // 由回應文字判斷係唔係付款成功（避免誤將 PR001 已發起 / PR007 已過期當成功）
  function isPaymeSuccess(obj) {
    if (!obj) return false;
    const candidates = [obj.status, obj.paymentStatus, obj.statusDescription];
    return candidates.some((v) => /success|paid|completed/i.test(String(v || '')));
  }

  async function loadOwnedOrder(userId, id) {
    const r = await pool.query('SELECT * FROM orders WHERE id=$1 AND user_id=$2', [id, userId]);
    return r.rows[0] || null;
  }

  // P3-a 埋點：付款成功事件（fail-open）
  async function recordPaidAnalytics(orderId) {
    try {
      const analytics = app.locals && app.locals.analytics;
      if (!analytics || typeof analytics.recordOrderEvent !== 'function') return;
      const attribution = await analytics.lookupOrderAttribution(orderId);
      analytics.recordOrderEvent({
        orderId,
        event: 'paid',
        step: 'payment_confirmed',
        sessionId: attribution.session_id,
        referrerType: attribution.referrer_type,
      });
    } catch (_) { /* fail-open */ }
  }

  // 建立 / 重新建立付款請求（過期可再出 QR）
  app.post('/api/orders/:id/payme/request', requireAuth, async (req, res) => {
    try {
      if (!paymeClient.isConfigured()) {
        return res.status(503).json({ error: 'PayMe 未設定，請稍後再試或改用其他付款方式' });
      }
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) return res.status(400).json({ error: '訂單編號無效' });
      const order = await loadOwnedOrder(req.session.userId, id);
      if (!order) return res.status(404).json({ error: '訂單不存在' });
      if (order.status === 'cancelled') return res.status(400).json({ error: '訂單已取消' });
      if (order.payment_status === 'paid') return res.status(400).json({ error: '訂單已確認收款' });

      const result = await paymeService.createOrRefreshPaymentRequest(pool, order, {
        baseUrl: paymeService.getBaseUrl(),
      });
      res.json({
        success: true,
        paymentRequestId: result.paymentRequestId,
        webLink: result.webLink || null,
        appLink: result.appLink || null,
        statusCode: result.statusCode || null,
        statusDescription: result.statusDescription || null,
        effectiveDuration: result.effectiveDuration || null,
      });
    } catch (err) {
      console.error('[payme] create request failed:', err.message);
      res.status(502).json({ error: '建立 PayMe 付款請求失敗，請稍後再試' });
    }
  });

  // 查付款請求狀態（輪詢：順便向 PayMe 對賬，成功即標記已付款）
  app.get('/api/orders/:id/payme', requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) return res.status(400).json({ error: '訂單編號無效' });
      let order = await loadOwnedOrder(req.session.userId, id);
      if (!order) return res.status(404).json({ error: '訂單不存在' });

      const prId = order.payme_payment_request_id;
      let remote = null;
      if (paymeClient.isConfigured() && prId && order.payment_status !== 'paid') {
        try {
          remote = await paymeClient.getPaymentRequestStatus(prId);
          if (isPaymeSuccess(remote)) {
            const applied = await paymeService.applyPaid(pool, id, {
              transactionId: remote.transactionId || remote.transaction_id || prId,
              amount: remote.totalAmount || order.total_amount,
              raw: remote,
              note: 'PayMe 對賬確認付款',
            });
            if (applied.applied) await recordPaidAnalytics(id);
            order = await loadOwnedOrder(req.session.userId, id);
          }
        } catch (e) {
          console.error('[payme] status poll failed:', e.message);
        }
      }

      res.json({
        configured: paymeClient.isConfigured(),
        payment_status: order.payment_status,
        payme: {
          paymentRequestId: prId || null,
          webLink: order.payme_web_link || null,
          appLink: order.payme_app_link || null,
          expiresAt: order.payme_request_expires_at || null,
        },
        remote: remote ? {
          statusCode: remote.statusCode || null,
          statusDescription: remote.statusDescription || null,
          transactionId: remote.transactionId || remote.transaction_id || null,
        } : null,
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: '服務器錯誤' });
    }
  });

  // 條碼圖（webLink → QR PNG）
  app.get('/api/orders/:id/payme/qr.png', requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      const order = await loadOwnedOrder(req.session.userId, id);
      if (!order) return res.status(404).end();
      const link = order.payme_web_link;
      if (!link) return res.status(404).end();
      let QRCode;
      try {
        QRCode = require('qrcode');
      } catch (_) {
        return res.status(500).json({ error: '伺服器缺少 qrcode 模組' });
      }
      const buf = await QRCode.toBuffer(link, { type: 'png', margin: 1, width: 320 });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.send(buf);
    } catch (err) {
      console.error('[payme] qr failed:', err.message);
      res.status(500).end();
    }
  });

  // PayMe webhook：驗簽 → 標記已付款
  app.post('/webhooks/payme', async (req, res) => {
    try {
      const cfg = paymeClient.getConfig();
      const body = req.body || {};
      const prId = body.paymentRequestId || body.payment_request_id
        || (body.data && (body.data.paymentRequestId || body.data.payment_request_id));
      const eventType = String(req.headers['x-event-type'] || body.eventType || body.event || '').toLowerCase();

      // 驗簽：已設定憑證時一律要驗；沙盒疑難排解可用 PAYME_WEBHOOK_SKIP_SIGNATURE=1（切勿在正式開啟）。
      const skipVerify = String(process.env.PAYME_WEBHOOK_SKIP_SIGNATURE || '') === '1';
      if (cfg.signingKey && !skipVerify) {
        const ok = verifyPaymeSignature({
          signingKey: cfg.signingKey,
          rawBody: req.rawBody,
          headers: req.headers,
          method: req.method,
          path: req.path,
        });
        if (!ok) {
          console.warn('[payme] webhook 簽名驗證失敗');
          return res.status(401).json({ ok: false, error: 'invalid signature' });
        }
      } else if (!skipVerify) {
        // 未設定 Signing Key：唔可以驗簽，唔會標記已付款（只記錄，等設定好憑證再對賬）。
        console.warn('[payme] webhook 收到但 PayMe 憑證未設定，略過處理');
        return res.json({ ok: true, skipped: true });
      } else {
        console.warn('[payme] webhook 已跳過簽名驗證（PAYME_WEBHOOK_SKIP_SIGNATURE=1）');
      }

      const order = await paymeService.findOrderByPaymentRequestId(pool, prId);
      if (!order) {
        return res.json({ ok: true, ignored: 'order not found' });
      }

      const failed = /fail|error|cancel|reject|expire/.test(eventType);
      const success = !failed && (/success|paid|completed/.test(eventType) || isPaymeSuccess(body));

      if (success) {
        const applied = await paymeService.applyPaid(pool, order.id, {
          transactionId: body.transactionId || body.transaction_id || prId,
          amount: body.totalAmount || order.total_amount,
          raw: body,
          note: 'PayMe 付款成功（webhook）',
        });
        if (applied.applied) await recordPaidAnalytics(order.id);
      }

      res.json({ ok: true, success });
    } catch (err) {
      console.error('[payme] webhook error:', err);
      res.status(500).json({ ok: false });
    }
  });
};
