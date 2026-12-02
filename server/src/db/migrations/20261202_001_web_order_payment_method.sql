ALTER TABLE camera_web_orders
  ADD COLUMN IF NOT EXISTS payment_method text;

UPDATE camera_web_orders
SET payment_method = 'cod'
WHERE payment_method IS NULL;

ALTER TABLE camera_web_orders
  ALTER COLUMN payment_method SET DEFAULT 'cod',
  ALTER COLUMN payment_method SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'camera_web_orders_payment_method_check'
      AND conrelid = 'camera_web_orders'::regclass
  ) THEN
    ALTER TABLE camera_web_orders
      ADD CONSTRAINT camera_web_orders_payment_method_check
      CHECK (payment_method IN ('cod', 'bank_transfer'));
  END IF;
END
$$;
