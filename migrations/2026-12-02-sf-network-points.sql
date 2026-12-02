-- 順豐香港網點同步：加 pickup_points 欄位 + 去重索引
-- 目的：後台可一鍵同步順豐全港網點落 pickup_points，供結帳頁揀自取點。
-- 新增欄位全部 nullable，唔影響既有手動提貨點資料。
--
-- 去重鍵：uniq_pickup_points_provider_code (provider, code) WHERE code IS NOT NULL
--   code = 順豐 serviceCode；手動提貨點 code 留空 → 不受唯一索引限制。

BEGIN;

ALTER TABLE pickup_points ADD COLUMN IF NOT EXISTS code VARCHAR(50);
ALTER TABLE pickup_points ADD COLUMN IF NOT EXISTS service_type VARCHAR(30);
ALTER TABLE pickup_points ADD COLUMN IF NOT EXISTS telephone VARCHAR(50);
ALTER TABLE pickup_points ADD COLUMN IF NOT EXISTS service_time VARCHAR(50);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_pickup_points_provider_code
  ON pickup_points (provider, code) WHERE code IS NOT NULL;

COMMIT;
