-- PayMe for Business 整合：orders 加付款請求欄位
-- 目的：落單／重新產生時，將 PayMe 付款請求（QR webLink / deep link appLink）存落訂單，
--       供訂單確認頁顯示同 webhook 回寫付款狀態。
-- 新增欄位全部 nullable，唔影響既有銀行轉帳 / FPS 訂單。

BEGIN;

ALTER TABLE orders ADD COLUMN IF NOT EXISTS payme_payment_request_id VARCHAR(100);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payme_web_link TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payme_app_link TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payme_request_expires_at TIMESTAMP WITH TIME ZONE;

CREATE INDEX IF NOT EXISTS idx_orders_payme_payment_request_id
  ON orders(payme_payment_request_id) WHERE payme_payment_request_id IS NOT NULL;

COMMIT;
