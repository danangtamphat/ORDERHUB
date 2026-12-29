ALTER TABLE tiktok_invoice_items
  ADD COLUMN IF NOT EXISTS matched_time text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS matched_cod text NOT NULL DEFAULT '';
