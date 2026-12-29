CREATE TABLE IF NOT EXISTS monthly_exam_questions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  question_text text NOT NULL CHECK (length(trim(question_text)) BETWEEN 1 AND 2000),
  options jsonb NOT NULL CHECK (jsonb_typeof(options)='array' AND jsonb_array_length(options) BETWEEN 2 AND 6),
  correct_index smallint NOT NULL CHECK (correct_index BETWEEN 0 AND 5),
  explanation text NOT NULL DEFAULT '' CHECK (length(explanation) <= 2000),
  active boolean NOT NULL DEFAULT true,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (correct_index < jsonb_array_length(options))
);
CREATE INDEX IF NOT EXISTS monthly_exam_questions_active_idx
  ON monthly_exam_questions (created_at DESC) WHERE active=true;

CREATE TABLE IF NOT EXISTS monthly_exam_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period_year smallint NOT NULL CHECK (period_year BETWEEN 2000 AND 2200),
  period_month smallint NOT NULL CHECK (period_month BETWEEN 1 AND 12),
  started_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  submitted_at timestamptz,
  score smallint CHECK (score BETWEEN 0 AND 30),
  UNIQUE(user_id,period_year,period_month)
);
CREATE INDEX IF NOT EXISTS monthly_exam_attempts_period_idx
  ON monthly_exam_attempts (period_year,period_month,submitted_at DESC);

CREATE TABLE IF NOT EXISTS monthly_exam_attempt_questions (
  attempt_id uuid NOT NULL REFERENCES monthly_exam_attempts(id) ON DELETE CASCADE,
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 30),
  question_id uuid REFERENCES monthly_exam_questions(id) ON DELETE SET NULL,
  question_text text NOT NULL,
  options jsonb NOT NULL CHECK (jsonb_typeof(options)='array' AND jsonb_array_length(options) BETWEEN 2 AND 6),
  correct_index smallint NOT NULL CHECK (correct_index BETWEEN 0 AND 5),
  PRIMARY KEY(attempt_id,position),
  CHECK (correct_index < jsonb_array_length(options))
);

CREATE TABLE IF NOT EXISTS monthly_exam_answers (
  attempt_id uuid NOT NULL,
  position smallint NOT NULL,
  selected_index smallint NOT NULL CHECK (selected_index BETWEEN 0 AND 5),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(attempt_id,position),
  FOREIGN KEY(attempt_id,position) REFERENCES monthly_exam_attempt_questions(attempt_id,position) ON DELETE CASCADE
);
