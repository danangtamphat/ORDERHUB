ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS commission_excluded boolean NOT NULL DEFAULT false;
