CREATE TABLE IF NOT EXISTS order_complaint_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_code text NOT NULL DEFAULT '',
  tracking_code text NOT NULL,
  source text NOT NULL DEFAULT '',
  products jsonb NOT NULL DEFAULT '[]'::jsonb,
  complaint_date date NOT NULL DEFAULT CURRENT_DATE,
  complaint_type text NOT NULL CHECK (complaint_type IN ('Tráo hàng','Hoàn thiếu hàng','Thất lạc hàng')),
  warehouse text NOT NULL DEFAULT '',
  complained boolean NOT NULL DEFAULT false,
  compensated boolean NOT NULL DEFAULT false,
  responsible_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_complaint_cases_date_idx ON order_complaint_cases(complaint_date DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS order_complaint_cases_tracking_idx ON order_complaint_cases(lower(tracking_code));
