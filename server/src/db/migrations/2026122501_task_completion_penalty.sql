ALTER TABLE assigned_tasks
  ADD COLUMN IF NOT EXISTS penalty_points integer NOT NULL DEFAULT 1 CHECK (penalty_points BETWEEN 0 AND 100);
