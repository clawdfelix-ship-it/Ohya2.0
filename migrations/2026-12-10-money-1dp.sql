-- Migration: 全站金額精度由 DECIMAL(10,2) 改為 DECIMAL(10,1)（1 位小數）
-- Date: 2026-12-10
-- 用途：整個網站（前台商店、後台管理、PDF/Excel/Email 匯出）價格統一顯示同儲存 1 位小數。
-- 規則：所有金額欄位 ALTER 為 DECIMAL(10,1)；Postgres 轉型會自動四捨五入現有值（含歷史交易）。
-- 排除：非金額欄位唔改 —— weight（重量）、percent/rate/commission_rate（DECIMAL(5,2) 百分比）、
--       latitude/longitude（DECIMAL(10,6) 經緯度）、average_rating（DECIMAL(2,1)）、
--       points_multiplier（DECIMAL(3,2)）。
-- 冪等：重複執行安全（已是 DECIMAL(10,1) 時為 no-op）。
BEGIN;

DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND data_type = 'numeric'
      AND numeric_scale = 2
      AND numeric_precision >= 10
      AND column_name <> 'weight'
  LOOP
    EXECUTE format(
      'ALTER TABLE %I ALTER COLUMN %I TYPE DECIMAL(10,1) USING %I::DECIMAL(10,1)',
      r.table_name, r.column_name, r.column_name
    );
  END LOOP;
END $$;

COMMIT;
