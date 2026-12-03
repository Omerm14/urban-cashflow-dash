-- 022_drop_legacy_write_policies.sql
-- NEEDS REVIEW + staging test before production.
--
-- Migration 001 created `"Users manage own integrations" FOR ALL` and 004
-- created `sync_jobs_own` (no FOR clause = ALL). Migration 007 added read-only
-- policies alongside them but never dropped these, so a signed-in user can still
-- INSERT/UPDATE/DELETE these tables directly with the anon key, bypassing the
-- server. That allows: creating integrations past the plan's source limit,
-- enabling auto-sync on plans without it, editing sync_jobs cursors, and adding
-- another person's phone number to config.whitelisted_phones so the WhatsApp
-- webhook routes THEIR invoices into this account (cross-tenant leak).
--
-- The frontend never reads or writes these tables directly (all access goes
-- through /api/integrations with the service role), so dropping the write
-- paths cannot break the app. The SELECT-own policies from 007 stay.
--
-- Additive-safe: DROP POLICY only; no data is touched.

DROP POLICY IF EXISTS "Users manage own integrations" ON integrations;
DROP POLICY IF EXISTS sync_jobs_own ON sync_jobs;

-- Reverse (restores the previous, over-permissive state):
-- CREATE POLICY "Users manage own integrations" ON integrations FOR ALL USING (auth.uid() = user_id);
-- CREATE POLICY sync_jobs_own ON sync_jobs USING (user_id = auth.uid());
