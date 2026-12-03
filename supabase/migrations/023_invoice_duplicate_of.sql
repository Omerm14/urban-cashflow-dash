-- 023_invoice_duplicate_of.sql
-- NEEDS REVIEW + staging test before production.
--
-- Additive only: three nullable columns + one index. No existing row changes.
--
-- 1. invoices.duplicate_of — the duplicate cleanup (POST /api/invoices/dedupe)
--    marks extra copies of one invoice as duplicates of the kept row instead of
--    deleting them. Marked rows are hidden from lists and totals, still block
--    re-import during sync, and can be restored (undo = set back to NULL).
--    ON DELETE SET NULL: deleting the kept row brings its copy back rather than
--    leaving it pointing at nothing.
-- 2. sync_jobs.meta — job-level flags (e.g. {"truncated": true} when the source
--    listing was cut short) so finishing the job does not advance last_sync
--    past invoices that were never listed.
-- 3. invoices.currency — ISO code from extraction (ILS when absent). Non-ILS
--    invoices are kept out of ₪ totals instead of being summed as shekels.

ALTER TABLE invoices
  ADD COLUMN IF NOT EXISTS duplicate_of uuid REFERENCES invoices(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'invoices_duplicate_of_not_self') THEN
    ALTER TABLE invoices ADD CONSTRAINT invoices_duplicate_of_not_self CHECK (duplicate_of IS NULL OR duplicate_of <> id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_invoices_user_duplicate_of
  ON invoices (user_id, duplicate_of) WHERE duplicate_of IS NOT NULL;

ALTER TABLE sync_jobs ADD COLUMN IF NOT EXISTS meta jsonb;

ALTER TABLE invoices ADD COLUMN IF NOT EXISTS currency text;

-- Reverse (run in this order; drops only what this migration added — the
-- duplicate marks and extracted currency codes are lost, invoices are not):
-- DROP INDEX IF EXISTS idx_invoices_user_duplicate_of;
-- ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_duplicate_of_not_self;
-- ALTER TABLE invoices DROP COLUMN IF EXISTS duplicate_of;
-- ALTER TABLE sync_jobs DROP COLUMN IF EXISTS meta;
-- ALTER TABLE invoices DROP COLUMN IF EXISTS currency;
