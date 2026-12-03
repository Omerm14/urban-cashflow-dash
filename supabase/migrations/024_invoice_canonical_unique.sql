-- 024_invoice_canonical_unique.sql
-- NEEDS REVIEW + staging test before production.
--
-- ORDER: run only AFTER 023 is applied AND every account's existing duplicates
-- are hidden (POST /api/invoices/dedupe {apply:true} per affected user, or the
-- user simply opening the app once). Check first — this must return 0 rows,
-- otherwise CREATE UNIQUE INDEX fails (nothing is changed when it fails):
--
--   SELECT user_id, invoice_type, invoice_supplier_key(supplier) AS sup,
--          canon_invoice_no(invoice_no) AS no, amount, count(*)
--   FROM invoices
--   WHERE duplicate_of IS NULL AND canon_invoice_no(invoice_no) <> ''
--   GROUP BY 1,2,3,4,5 HAVING count(*) > 1;
--
-- What it does: a database-level backstop so two rows for the same invoice
-- can't both be active, whatever path inserts them (sync, manual upload, a
-- race between two sync runs). Same user + type + supplier + amount + invoice
-- number in canonical form ("SI266000658" = "266000658SI" = "SI-266 000658").
-- Inserts that collide fail with 23505, which the sync pipeline already treats
-- as "duplicate skipped". Hidden copies (duplicate_of set) are not counted.
--
-- The two functions mirror server/lib/invoiceKey.js (canonInvoiceNo,
-- supplierKey). Checked against the JS on real Postgres 16 (PGlite) with the
-- invoiceKey test vectors + RTL/fullwidth/ß/NBSP cases;
-- tests/invoiceCanonSql.test.js guards the shape of this file.
-- After this, "Undo" can't make an exact copy active next to its original
-- (the index refuses it): /api/invoices/dedupe/undo restores the rest and
-- returns those ids as `blocked`. Deleting a kept invoice deletes its hidden
-- copies with it (server/routes/invoices.js), so ON DELETE SET NULL never
-- has to un-hide them.
-- No row changes: two functions + one index added, one index replaced.

CREATE OR REPLACE FUNCTION canon_invoice_no(raw text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  WITH s AS (
    -- replace ß: JS toUpperCase() gives "SS", Postgres upper() keeps ß.
    SELECT upper(regexp_replace(replace(normalize(coalesce(raw, ''), NFKC), 'ß', 'SS'),
      '[\u200E\u200F\u202A-\u202E\u2066-\u2069\u061C]', '', 'g')) AS v
  ), p AS (
    SELECT regexp_replace(v, '[^0-9]', '', 'g') AS digits,
           (SELECT coalesce(string_agg(c, '' ORDER BY c COLLATE "C"), '')
              FROM regexp_split_to_table(regexp_replace(v, '[^A-Zא-ת]', '', 'g'), '') AS c
             WHERE c <> '') AS letters
    FROM s
  )
  SELECT CASE WHEN digits = '' AND letters = '' THEN '' ELSE digits || '|' || letters END FROM p
$$;

CREATE OR REPLACE FUNCTION invoice_supplier_key(raw text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN raw IS NULL THEN '' ELSE btrim(
    regexp_replace(
      regexp_replace(
        regexp_replace(lower(normalize(raw, NFC)), '[״"“”]+', '"', 'g'),
      '[\s\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+', ' ', 'g'),     -- JS \s: includes NBSP and other Unicode spaces
    '[.,\s\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+$', ''),
  ' ') END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS invoices_canonical_unique
  ON invoices (user_id, invoice_type, invoice_supplier_key(supplier), canon_invoice_no(invoice_no), amount)
  WHERE duplicate_of IS NULL AND canon_invoice_no(invoice_no) <> '';

-- Replaces invoices_dedup_key (migration 005): it ignored the supplier, so two
-- suppliers' invoices with the same number, date and amount collided and the
-- second was silently skipped as a "duplicate" on every sync — never imported.
-- The index above covers the same duplicates, per supplier.
DROP INDEX IF EXISTS invoices_dedup_key;

-- Reverse:
-- CREATE UNIQUE INDEX IF NOT EXISTS invoices_dedup_key ON invoices (user_id, invoice_no, invoice_date, amount)
--   WHERE invoice_no IS NOT NULL AND invoice_no != '';
-- DROP INDEX IF EXISTS invoices_canonical_unique;
-- DROP FUNCTION IF EXISTS invoice_supplier_key(text);
-- DROP FUNCTION IF EXISTS canon_invoice_no(text);
