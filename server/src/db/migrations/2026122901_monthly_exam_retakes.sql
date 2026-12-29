ALTER TABLE monthly_exam_attempts
  DROP CONSTRAINT IF EXISTS monthly_exam_attempts_user_id_period_year_period_month_key;

CREATE UNIQUE INDEX IF NOT EXISTS monthly_exam_attempts_one_open_per_period_idx
  ON monthly_exam_attempts (user_id,period_year,period_month)
  WHERE submitted_at IS NULL;

CREATE TABLE IF NOT EXISTS monthly_exam_retake_permissions (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period_year smallint NOT NULL CHECK (period_year BETWEEN 2000 AND 2200),
  period_month smallint NOT NULL CHECK (period_month BETWEEN 1 AND 12),
  granted_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id,period_year,period_month)
);
