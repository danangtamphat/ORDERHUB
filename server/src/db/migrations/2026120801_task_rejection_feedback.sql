ALTER TABLE assigned_tasks
  ADD COLUMN IF NOT EXISTS review_note text,
  ADD COLUMN IF NOT EXISTS review_image bytea,
  ADD COLUMN IF NOT EXISTS review_image_content_type text;
