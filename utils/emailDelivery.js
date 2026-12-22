// 交易電郵「即時直寄」＋寄信記錄。
//
// 歷史：落單／通知電郵以前只寫入 email_outbox 佇列，等 cron worker 每 5 分鐘
// 掃描再寄。但每 5 分鐘一次會令 Neon（5 分鐘閒置休眠）永遠瞓唔到，compute 費高企。
// 2026-12 起改為即時直寄：落單當刻直接經 Zoho SMTP 寄出，結果寫入 email_outbox
// 做記錄（status='sent'/'failed'），失敗可喺後台「寄信記錄」補寄。
'use strict';

const { sendMail, isMailConfigured } = require('./mailer');

// 落單請求等寄信唔可以無限等（serverless 有執行時限）。逾時當失敗入記錄，
// 由後台補寄；SMTP 正常時一般 <2 秒完成。
const DEFAULT_SEND_TIMEOUT_MS = 8000;

/** 寫一筆寄信記錄入 email_outbox（唔會 throw，記錄失敗只 log）。 */
async function recordEmail(db, row) {
  if (!db) return;
  try {
    await db.query(
      `INSERT INTO email_outbox
         (to_address, subject, html_body, text_body, status, attempts, max_attempts,
          last_error, sent_at, related_type, related_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        row.to || '',
        row.subject || '',
        row.html || '',
        row.text || '',
        row.status,
        row.attempts || 1,
        row.maxAttempts || 1,
        row.error || null,
        row.status === 'sent' ? new Date() : null,
        row.relatedType || null,
        row.relatedId != null ? row.relatedId : null,
      ]
    );
  } catch (err) {
    console.error('[emailDelivery] 寫入寄信記錄失敗：', err && err.message ? err.message : err);
  }
}

/**
 * 即時寄一封交易電郵並記錄結果。
 * @param {object} db  pg pool 或已 checkout 嘅 client
 * @param {{to:string,subject:string,html?:string,text?:string,cc?:string,bcc?:string,attachments?:Array}} message
 * @param {{relatedType?:string,relatedId?:number,timeoutMs?:number}} meta
 * @returns {Promise<{ok:boolean,error?:string,info?:object}>}
 */
async function sendAndLog(db, message, meta = {}) {
  if (!message || !String(message.to || '').trim()) {
    return { ok: false, error: 'no recipient' };
  }

  let info = null;
  let error = null;

  if (!isMailConfigured()) {
    error = 'SMTP not configured';
  } else {
    const timeoutMs = meta.timeoutMs || DEFAULT_SEND_TIMEOUT_MS;
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ timeout: true }), timeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
    let outcome;
    try {
      outcome = await Promise.race([
        sendMail(message).then((i) => ({ info: i })).catch((e) => ({ error: (e && e.message) || String(e) })),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (outcome.timeout) error = 'send timeout';
    else { info = outcome.info || null; error = outcome.error || null; }
  }

  const ok = !!(info && info.messageId);
  if (!ok && !error) error = 'send failed';

  await recordEmail(db, {
    to: message.to,
    subject: message.subject,
    html: message.html,
    text: message.text,
    status: ok ? 'sent' : 'failed',
    error,
    relatedType: meta.relatedType,
    relatedId: meta.relatedId,
  });

  return { ok, info, error };
}

module.exports = { sendAndLog, recordEmail };
