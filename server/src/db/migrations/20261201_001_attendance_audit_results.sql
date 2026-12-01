CREATE TABLE IF NOT EXISTS attendance_audit_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  work_date date NOT NULL,
  shift text NOT NULL CHECK (shift IN ('morning','afternoon')),
  check_in text NOT NULL DEFAULT '' CHECK (check_in='' OR check_in ~ '^(0[0-9]|1[0-9]|2[0-3]):[0-5][0-9]$'),
  check_out text NOT NULL DEFAULT '' CHECK (check_out='' OR check_out ~ '^(0[0-9]|1[0-9]|2[0-3]):[0-5][0-9]$'),
  status text NOT NULL CHECK (status IN ('ok','late','early','late-early','missing')),
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(user_id,work_date,shift)
);
CREATE INDEX IF NOT EXISTS attendance_audit_results_date_user_idx
  ON attendance_audit_results(work_date,user_id);
CREATE INDEX IF NOT EXISTS attendance_audit_results_user_date_idx
  ON attendance_audit_results(user_id,work_date DESC);
