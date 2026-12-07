CREATE TABLE IF NOT EXISTS payroll_period_locks (
  period_start date PRIMARY KEY,
  locked boolean NOT NULL DEFAULT true,
  snapshot jsonb NOT NULL,
  locked_by uuid REFERENCES users(id) ON DELETE SET NULL,
  locked_at timestamptz NOT NULL DEFAULT now(),
  unlocked_by uuid REFERENCES users(id) ON DELETE SET NULL,
  unlocked_at timestamptz
);
