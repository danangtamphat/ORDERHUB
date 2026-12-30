DELETE FROM tiktok_invoice_batches AS batch
USING users AS uploader
WHERE uploader.id = batch.uploaded_by
  AND uploader.role IN ('staff', 'manager')
  AND lower(btrim(batch.file_name)) = '123tik.xlsx';
