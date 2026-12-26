CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username citext NOT NULL UNIQUE,
  display_name text NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin','manager','staff')),
  active boolean NOT NULL DEFAULT true,
  must_change_password boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS recovery_email citext;
ALTER TABLE users ADD COLUMN IF NOT EXISTS employee_grade smallint NOT NULL DEFAULT 2 CHECK (employee_grade BETWEEN 1 AND 3);
ALTER TABLE users ADD COLUMN IF NOT EXISTS hourly_rate_override_vnd integer CHECK (hourly_rate_override_vnd > 0);
ALTER TABLE users ADD COLUMN IF NOT EXISTS resignation_pending boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS resignation_period_start date;
ALTER TABLE users ADD COLUMN IF NOT EXISTS resignation_period_end date;
ALTER TABLE users ADD COLUMN IF NOT EXISTS resignation_final_salary_vnd bigint CHECK (resignation_final_salary_vnd BETWEEN -1000000000 AND 1000000000);
ALTER TABLE users ADD COLUMN IF NOT EXISTS resignation_started_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS resignation_salary_confirmed_at timestamptz;
CREATE TABLE IF NOT EXISTS employee_profiles (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  full_name text NOT NULL,
  birth_date date NOT NULL,
  hometown text NOT NULL,
  national_id_ciphertext bytea NOT NULL,
  position text NOT NULL,
  start_date date NOT NULL,
  phone text NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tracking_code text NOT NULL,
  owner_user_id uuid NOT NULL REFERENCES users(id),
  amount_vnd bigint NOT NULL CHECK (amount_vnd BETWEEN 10000 AND 50000000),
  status text NOT NULL CHECK (status IN ('pending','delivered','returned')) DEFAULT 'pending',
  invoice_status text NOT NULL CHECK (invoice_status IN ('not_issued','issued')) DEFAULT 'not_issued',
  share_group_id uuid,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS orders_owner_tracking_code_idx
  ON orders(owner_user_id, lower(tracking_code));
CREATE INDEX IF NOT EXISTS orders_created_at_idx ON orders(created_at DESC);
CREATE INDEX IF NOT EXISTS orders_owner_idx ON orders(owner_user_id);
CREATE TABLE IF NOT EXISTS camera_web_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_order_id text NOT NULL UNIQUE,
  customer_name text NOT NULL,
  customer_phone text NOT NULL,
  shipping_address text NOT NULL,
  items jsonb NOT NULL,
  total_vnd bigint NOT NULL CHECK (total_vnd >= 0),
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','contacted','confirmed','cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE camera_web_orders ADD COLUMN IF NOT EXISTS payment_method text NOT NULL DEFAULT 'cod' CHECK (payment_method IN ('cod','bank_transfer'));
ALTER TABLE camera_web_orders ADD COLUMN IF NOT EXISTS tracking_code text;
ALTER TABLE camera_web_orders ADD COLUMN IF NOT EXISTS cancellation_reason text;
CREATE UNIQUE INDEX IF NOT EXISTS camera_web_orders_tracking_code_unique ON camera_web_orders(tracking_code) WHERE tracking_code IS NOT NULL;
CREATE INDEX IF NOT EXISTS camera_web_orders_created_idx ON camera_web_orders(created_at DESC);
CREATE TABLE IF NOT EXISTS employee_order_notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_type text NOT NULL CHECK (source_type IN ('order','website')),
  source_id text NOT NULL,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz,
  UNIQUE(user_id,source_type,source_id)
);
DELETE FROM employee_order_notifications WHERE source_type='website';
CREATE INDEX IF NOT EXISTS employee_order_notifications_unread_idx ON employee_order_notifications(user_id,created_at DESC) WHERE read_at IS NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_at timestamptz;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS admin_reconciled boolean NOT NULL DEFAULT false;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS reconciled_by uuid REFERENCES users(id);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS reconciled_at timestamptz;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS admin_status text CHECK (admin_status IN ('pending','delivered','returned'));
ALTER TABLE orders ADD COLUMN IF NOT EXISTS admin_cod_amount_vnd bigint CHECK (admin_cod_amount_vnd >= 0);
UPDATE orders SET admin_status='delivered' WHERE admin_reconciled=true AND admin_status IS NULL;
UPDATE orders SET delivered_at=updated_at WHERE status='delivered' AND delivered_at IS NULL;
CREATE TABLE IF NOT EXISTS assigned_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  assignee_user_id uuid NOT NULL REFERENCES users(id),
  work_type text NOT NULL DEFAULT 'Công việc chung',
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
  description text NOT NULL DEFAULT '',
  deadline date NOT NULL,
  penalty_points integer NOT NULL DEFAULT 1 CHECK (penalty_points BETWEEN 0 AND 100),
  completion_submitted_at timestamptz,
  completed_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE assigned_tasks ADD COLUMN IF NOT EXISTS work_type text NOT NULL DEFAULT 'Công việc chung';
ALTER TABLE assigned_tasks ADD COLUMN IF NOT EXISTS penalty_points integer NOT NULL DEFAULT 1 CHECK (penalty_points BETWEEN 0 AND 100);
ALTER TABLE assigned_tasks ADD COLUMN IF NOT EXISTS completion_submitted_at timestamptz;
CREATE INDEX IF NOT EXISTS assigned_tasks_assignee_deadline_idx ON assigned_tasks(assignee_user_id, deadline);
CREATE TABLE IF NOT EXISTS task_review_notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_title text NOT NULL,
  decision text NOT NULL CHECK (decision IN ('approved','rejected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz
);
CREATE INDEX IF NOT EXISTS task_review_notifications_unread_idx ON task_review_notifications(user_id, created_at DESC) WHERE read_at IS NULL;
CREATE TABLE IF NOT EXISTS task_assignment_notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id uuid NOT NULL REFERENCES assigned_tasks(id) ON DELETE CASCADE,
  task_title text NOT NULL,
  deadline date NOT NULL,
  event_type text NOT NULL DEFAULT 'assigned',
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz
);
ALTER TABLE task_assignment_notifications ADD COLUMN IF NOT EXISTS event_type text NOT NULL DEFAULT 'assigned';
CREATE INDEX IF NOT EXISTS task_assignment_notifications_unread_idx ON task_assignment_notifications(user_id, created_at DESC) WHERE read_at IS NULL;
CREATE TABLE IF NOT EXISTS work_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  work_date date NOT NULL,
  shift text NOT NULL CHECK (shift IN ('morning','afternoon')),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(user_id,work_date)
);
CREATE INDEX IF NOT EXISTS work_schedules_date_idx ON work_schedules(work_date,shift);
CREATE TABLE IF NOT EXISTS attendance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  work_date date NOT NULL,
  shift text NOT NULL CHECK (shift IN ('morning','afternoon')),
  checked_in_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(user_id,work_date)
);
CREATE TABLE IF NOT EXISTS public_holidays (
  work_date date PRIMARY KEY,
  name text NOT NULL DEFAULT 'Ngày lễ Việt Nam',
  created_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS holiday_pay_settings (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id=1),
  extra_pay_per_shift_vnd bigint NOT NULL DEFAULT 0 CHECK (extra_pay_per_shift_vnd>=0),
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO holiday_pay_settings(id) VALUES(1) ON CONFLICT(id) DO NOTHING;
CREATE TABLE IF NOT EXISTS daily_login_notices (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  login_date date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id,login_date)
);
CREATE TABLE IF NOT EXISTS pet_settings (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  pet_type text NOT NULL DEFAULT 'cat' CHECK (pet_type IN ('cat','dog','rabbit','panda','fox','frog','bear','unicorn')),
  food_count integer NOT NULL DEFAULT 0 CHECK (food_count >= 0),
  fed_date date,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS daily_reminders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
  description text NOT NULL DEFAULT '',
  created_by uuid NOT NULL REFERENCES users(id),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS reminder_prompts (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  prompt_date date NOT NULL,
  slot text NOT NULL CHECK (slot IN ('09','14')),
  shown_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id,prompt_date,slot)
);
CREATE TABLE IF NOT EXISTS password_reset_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  otp_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS password_reset_user_created_idx ON password_reset_codes(user_id,created_at DESC);
CREATE TABLE IF NOT EXISTS payroll_adjustments (
  user_id uuid NOT NULL REFERENCES users(id),
  period_start date NOT NULL,
  work_shifts_override integer CHECK (work_shifts_override >= 0),
  base_override_vnd bigint,
  completion_rate numeric(8,2) NOT NULL DEFAULT 100 CHECK (completion_rate BETWEEN 0 AND 200000),
  other_income_vnd bigint NOT NULL DEFAULT 0,
  late_penalty_vnd bigint NOT NULL DEFAULT 0,
  loss_penalty_vnd bigint NOT NULL DEFAULT 0,
  insurance_vnd bigint NOT NULL DEFAULT 0,
  advance_vnd bigint NOT NULL DEFAULT 0,
  holdback_vnd bigint NOT NULL DEFAULT 0,
  holdback_override boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id,period_start)
);
ALTER TABLE payroll_adjustments ADD COLUMN IF NOT EXISTS work_shifts_override integer CHECK (work_shifts_override >= 0);
ALTER TABLE payroll_adjustments ADD COLUMN IF NOT EXISTS holdback_override boolean NOT NULL DEFAULT false;
UPDATE payroll_adjustments SET holdback_override=true WHERE holdback_vnd<>0 AND holdback_override=false;
ALTER TABLE payroll_adjustments ALTER COLUMN completion_rate TYPE numeric(8,2);
ALTER TABLE payroll_adjustments DROP CONSTRAINT IF EXISTS payroll_adjustments_completion_rate_check;
ALTER TABLE payroll_adjustments ADD CONSTRAINT payroll_adjustments_completion_rate_check CHECK (completion_rate BETWEEN 0 AND 200000);
ALTER TABLE payroll_adjustments ALTER COLUMN insurance_vnd SET DEFAULT 0;
ALTER TABLE payroll_adjustments ADD COLUMN IF NOT EXISTS insurance_default_migrated boolean NOT NULL DEFAULT false;
UPDATE payroll_adjustments SET insurance_vnd=0,insurance_default_migrated=true WHERE insurance_default_migrated=false AND insurance_vnd=500000;
UPDATE payroll_adjustments SET insurance_default_migrated=true WHERE insurance_default_migrated=false;
ALTER TABLE payroll_adjustments ALTER COLUMN insurance_default_migrated SET DEFAULT true;
UPDATE payroll_adjustments SET completion_rate=100 WHERE completion_rate>100;
CREATE TABLE IF NOT EXISTS payroll_penalties (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period_start date NOT NULL,
  violation_date date NOT NULL DEFAULT ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date),
  description text NOT NULL,
  note text NOT NULL DEFAULT '',
  points numeric(8,2) NOT NULL DEFAULT 0 CHECK (points >= 0),
  fine_amount_vnd bigint NOT NULL DEFAULT 0 CHECK (fine_amount_vnd >= 0),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (points > 0 OR fine_amount_vnd > 0)
);
ALTER TABLE payroll_penalties ADD COLUMN IF NOT EXISTS violation_date date;
ALTER TABLE payroll_penalties ADD COLUMN IF NOT EXISTS note text NOT NULL DEFAULT '';
UPDATE payroll_penalties SET violation_date=(created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date WHERE violation_date IS NULL;
ALTER TABLE payroll_penalties ALTER COLUMN violation_date SET DEFAULT ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date);
ALTER TABLE payroll_penalties ALTER COLUMN violation_date SET NOT NULL;
CREATE INDEX IF NOT EXISTS payroll_penalties_period_user_idx ON payroll_penalties(period_start,user_id,created_at DESC);
-- Raise legacy records to the current 20-point rule for unauthorized return confirmation.
UPDATE payroll_penalties SET points=20
WHERE description LIKE 'Tự ý xác nhận đơn hoàn khi chưa có hàng hoàn về%'
  AND points=10;
CREATE TABLE IF NOT EXISTS salary_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  period_start date NOT NULL,
  period_end date NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (period_end >= period_start)
);
CREATE TABLE IF NOT EXISTS inventory_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sku citext NOT NULL UNIQUE,
  name text NOT NULL,
  brand text NOT NULL DEFAULT 'OEM',
  unit text NOT NULL DEFAULT 'bộ',
  quantity numeric(14,3) NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  reorder_level numeric(14,3) NOT NULL DEFAULT 0 CHECK (reorder_level >= 0),
  unit_cost_vnd bigint NOT NULL DEFAULT 0 CHECK (unit_cost_vnd >= 0),
  sale_price_vnd bigint NOT NULL DEFAULT 0 CHECK (sale_price_vnd >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE inventory_items ADD COLUMN IF NOT EXISTS unit_cost_vnd bigint NOT NULL DEFAULT 0 CHECK (unit_cost_vnd >= 0);
ALTER TABLE inventory_items ADD COLUMN IF NOT EXISTS sale_price_vnd bigint NOT NULL DEFAULT 0 CHECK (sale_price_vnd >= 0);
ALTER TABLE inventory_items ADD COLUMN IF NOT EXISTS unit text NOT NULL DEFAULT 'bộ';
ALTER TABLE inventory_items ALTER COLUMN unit SET DEFAULT 'bộ';
ALTER TABLE inventory_items ADD COLUMN IF NOT EXISTS brand text NOT NULL DEFAULT 'OEM';
CREATE TABLE IF NOT EXISTS quote_settings (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id=1),
  wholesale_discount_percent numeric(5,2) NOT NULL DEFAULT 0 CHECK (wholesale_discount_percent >= 0 AND wholesale_discount_percent <= 100),
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO quote_settings(id) VALUES(1) ON CONFLICT(id) DO NOTHING;
CREATE TABLE IF NOT EXISTS saved_quotes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  customer_type text NOT NULL CHECK (customer_type IN ('retail','wholesale')),
  customer_name text NOT NULL,
  customer_address text NOT NULL DEFAULT '',
  recipient text NOT NULL DEFAULT '',
  customer_phone text NOT NULL DEFAULT '',
  quote_date date NOT NULL,
  items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) > 0),
  subtotal_vnd bigint NOT NULL CHECK (subtotal_vnd >= 0),
  shipping_vnd bigint NOT NULL DEFAULT 0 CHECK (shipping_vnd >= 0),
  total_vnd bigint NOT NULL CHECK (total_vnd >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS saved_quotes_customer_created_idx
  ON saved_quotes (lower(customer_name), created_at DESC);
CREATE INDEX IF NOT EXISTS saved_quotes_created_by_idx
  ON saved_quotes (created_by, created_at DESC);
CREATE TABLE IF NOT EXISTS warranty_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_by uuid NOT NULL REFERENCES users(id),
  product_code text NOT NULL,
  product_name text NOT NULL,
  issue text NOT NULL,
  customer_phone text NOT NULL,
  sale_date date NOT NULL,
  warranty_valid boolean NOT NULL,
  dealer text NOT NULL CHECK (dealer IN ('ONVIZ','An Camera','GOGA','Thành Nam','Mai Linh','Khác')),
  received_at timestamptz NOT NULL DEFAULT now(),
  customer_return_tracking_code text,
  customer_returned_at date,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((customer_return_tracking_code IS NULL) = (customer_returned_at IS NULL))
);
ALTER TABLE warranty_cases ALTER COLUMN product_name DROP NOT NULL;
CREATE INDEX IF NOT EXISTS warranty_cases_dealer_due_idx ON warranty_cases(dealer,received_at);
CREATE INDEX IF NOT EXISTS warranty_cases_creator_received_idx ON warranty_cases(created_by,received_at DESC);
CREATE TABLE IF NOT EXISTS warranty_dealer_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dealer text NOT NULL CHECK (dealer IN ('ONVIZ','An Camera','GOGA','Thành Nam','Mai Linh','Khác')),
  direction text NOT NULL CHECK (direction IN ('sent','received')),
  movement_date date NOT NULL,
  product_code text NOT NULL,
  product_name text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  note text NOT NULL DEFAULT '',
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS warranty_dealer_movements_lookup_idx ON warranty_dealer_movements(dealer,product_code,movement_date);
CREATE TABLE IF NOT EXISTS sim_cards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  carrier text NOT NULL CHECK (carrier IN ('Viettel','Mobile','Vina')),
  serial text NOT NULL,
  status text NOT NULL DEFAULT 'in_stock' CHECK (status IN ('in_stock','sold','returned')),
  order_code text NOT NULL DEFAULT '',
  note text NOT NULL DEFAULT '',
  sold_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS sim_cards_serial_unique_idx ON sim_cards(lower(btrim(serial)));
CREATE INDEX IF NOT EXISTS sim_cards_status_carrier_idx ON sim_cards(status,carrier);
CREATE TABLE IF NOT EXISTS warranty_case_dispatches (
  case_id uuid PRIMARY KEY REFERENCES warranty_cases(id) ON DELETE CASCADE,
  movement_id uuid NOT NULL REFERENCES warranty_dealer_movements(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
WITH case_units AS (
  SELECT id, dealer, lower(btrim(product_code)) AS product_code,
         row_number() OVER (PARTITION BY dealer, lower(btrim(product_code)) ORDER BY received_at, id) AS unit_no
  FROM warranty_cases
), sent_units AS (
  SELECT m.id AS movement_id, m.dealer, lower(btrim(m.product_code)) AS product_code,
         sum(m.quantity) OVER (PARTITION BY m.dealer, lower(btrim(m.product_code)) ORDER BY m.movement_date, m.created_at, m.id ROWS UNBOUNDED PRECEDING) - m.quantity + g.unit_no AS unit_no
  FROM warranty_dealer_movements m
  CROSS JOIN LATERAL generate_series(1, m.quantity) AS g(unit_no)
  WHERE m.direction = 'sent'
)
INSERT INTO warranty_case_dispatches(case_id, movement_id)
SELECT c.id, s.movement_id
FROM case_units c
JOIN sent_units s USING (dealer, product_code, unit_no)
ON CONFLICT (case_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS inventory_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id uuid NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
  movement_type text NOT NULL CHECK (movement_type IN ('inbound','sold','waste')),
  quantity numeric(14,3) NOT NULL CHECK (quantity > 0),
  unit_cost_vnd bigint,
  note text NOT NULL DEFAULT '',
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS inventory_movements_item_created_idx ON inventory_movements(item_id,created_at DESC);
CREATE TABLE IF NOT EXISTS inventory_weekly_counts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id uuid NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
  week_start date NOT NULL,
  quantity numeric(14,3) NOT NULL CHECK (quantity >= 0),
  entered_by uuid NOT NULL REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(item_id,week_start)
);
ALTER TABLE inventory_weekly_counts ALTER COLUMN quantity TYPE bigint USING round(quantity)::bigint;
CREATE INDEX IF NOT EXISTS inventory_weekly_counts_week_idx ON inventory_weekly_counts(week_start,item_id);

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
CREATE INDEX IF NOT EXISTS attendance_audit_results_period_idx ON attendance_audit_results(work_date,user_id);
