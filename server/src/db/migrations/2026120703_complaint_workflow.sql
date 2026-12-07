ALTER TABLE order_complaint_cases
  ADD COLUMN IF NOT EXISTS approved_at timestamptz,
  ADD COLUMN IF NOT EXISTS approved_by uuid REFERENCES users(id);

ALTER TABLE employee_order_notifications
  DROP CONSTRAINT IF EXISTS employee_order_notifications_source_type_check;
ALTER TABLE employee_order_notifications
  ADD CONSTRAINT employee_order_notifications_source_type_check
  CHECK (source_type IN ('order','website','complaint','complaint_overdue'));
