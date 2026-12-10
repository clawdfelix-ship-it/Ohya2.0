/**
 * 訂單發票電郵（附 PDF）建構測試
 * ============================================================
 * 重點：
 *   - 收件人：contact_email（後台聯絡電郵）優先，否則帳戶電郵
 *   - 兩者皆無 → null（呼叫方回 400）
 *   - 有 PDF buffer 時帶上 application/pdf 附件
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildOrderInvoiceEmail } = require('../utils/orderEmails');

const baseOrder = {
  order_number: 'OHYA-261210-000042',
  contact_name: '測試客戶',
  total_amount: 950,
  note: '放門口',
};

test('收件人優先次序：contact_email > 帳戶 email', () => {
  const withContact = buildOrderInvoiceEmail({ ...baseOrder, contact_email: 'cs@example.com', email: 'account@example.com' });
  assert.equal(withContact.to, 'cs@example.com');

  const accountOnly = buildOrderInvoiceEmail({ ...baseOrder, contact_email: null, email: 'account@example.com' });
  assert.equal(accountOnly.to, 'account@example.com');
});

test('冇任何電郵 → 回 null', () => {
  assert.equal(buildOrderInvoiceEmail({ ...baseOrder }), null);
  assert.equal(buildOrderInvoiceEmail({ ...baseOrder, contact_email: '   ', email: '' }), null);
});

test('PDF buffer 帶入附件；冇 buffer 就唔帶', () => {
  const pdf = Buffer.from('%PDF-1.7 test');
  const msg = buildOrderInvoiceEmail({ ...baseOrder, email: 'a@b.com' }, { filename: 'invoice-OH-42.pdf', pdfBuffer: pdf });
  assert.equal(msg.attachments.length, 1);
  assert.equal(msg.attachments[0].filename, 'invoice-OH-42.pdf');
  assert.equal(msg.attachments[0].contentType, 'application/pdf');
  assert.equal(msg.attachments[0].content, pdf);

  const noPdf = buildOrderInvoiceEmail({ ...baseOrder, email: 'a@b.com' });
  assert.deepEqual(noPdf.attachments, []);
});

test('主旨同內文帶訂單編號同金額', () => {
  const msg = buildOrderInvoiceEmail({ ...baseOrder, email: 'a@b.com' });
  assert.ok(msg.subject.includes(baseOrder.order_number));
  assert.ok(msg.text.includes(baseOrder.order_number));
  assert.ok(msg.text.includes('HK$950.0'));
  assert.ok(msg.html.includes(baseOrder.order_number));
});
