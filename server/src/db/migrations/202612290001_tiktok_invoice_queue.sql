CREATE TABLE IF NOT EXISTS tiktok_invoice_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  file_name text NOT NULL,
  header_a text NOT NULL DEFAULT 'A',
  header_e text NOT NULL DEFAULT 'E',
  header_f text NOT NULL DEFAULT 'F',
  header_g text NOT NULL DEFAULT 'G',
  uploaded_by uuid NOT NULL REFERENCES users(id),
  uploaded_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tiktok_invoice_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id uuid NOT NULL REFERENCES tiktok_invoice_batches(id) ON DELETE CASCADE,
  row_number integer NOT NULL CHECK (row_number > 0),
  value_a text NOT NULL DEFAULT '',
  value_e text NOT NULL DEFAULT '',
  value_f text NOT NULL DEFAULT '',
  value_g text NOT NULL DEFAULT '',
  exported_by uuid REFERENCES users(id),
  exported_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(batch_id, row_number),
  CHECK ((exported_by IS NULL) = (exported_at IS NULL))
);

CREATE INDEX IF NOT EXISTS tiktok_invoice_items_batch_idx
  ON tiktok_invoice_items(batch_id, row_number);
CREATE INDEX IF NOT EXISTS tiktok_invoice_items_exported_idx
  ON tiktok_invoice_items(exported_at, created_at DESC);
