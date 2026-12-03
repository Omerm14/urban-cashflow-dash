// Sync scheduling helpers shared by cron.js and routes/integrations.js.

// last_sync is the cutoff for the NEXT run ("modified after" / Gmail "after:").
// Setting it to the time the run ENDED skipped anything that arrived while the
// run was in progress (newer than the listing, older than the new cutoff), and
// any item whose download failed. Use the run's START minus a small overlap;
// already-imported items in the overlap are skipped by the seen-file / seen-
// message / source-id dedup.
const LAST_SYNC_OVERLAP_MS = 5 * 60 * 1000;

// Returns the ISO string to store, or null when last_sync must NOT advance
// (cancelled, blocked, listing truncated, or some items failed to download —
// retry them next run).
const nextLastSync = (runStartedAt, result = {}) => {
  if (result.cancelled || result.blocked) return null;
  if ((result.errors || 0) > 0) return null;
  // A capped listing's backlog walk just finished (listingBackfill): the
  // cursor goes to where the walk began, not to this run's start.
  if (result.cursorAt) return new Date(result.cursorAt).toISOString();
  // Listing hit its page cap: items older than what was listed were never seen.
  // Advancing the cursor would skip them forever, so keep it.
  if (result.truncated) return null;
  const start = runStartedAt instanceof Date ? runStartedAt.getTime() : new Date(runStartedAt).getTime();
  if (!Number.isFinite(start)) return new Date().toISOString();
  return new Date(start - LAST_SYNC_OVERLAP_MS).toISOString();
};

// Revoked/expired OAuth — retrying can't fix it; the user must reconnect.
const isAuthError = msg => /invalid_grant|unauthorized_client|invalid_token|\b401\b/i.test(String(msg || ''));

// An integration in status 'error' used to be excluded from cron forever after
// one transient failure. Retry it with exponential backoff: 15m, 30m, 1h, … 24h.
const ERROR_BACKOFF_BASE_MS = 15 * 60 * 1000;
const ERROR_BACKOFF_MAX_MS  = 24 * 60 * 60 * 1000;
const errorRetryDue = (integration, now = Date.now()) => {
  if (integration.status !== 'error') return true;
  if (isAuthError(integration.error_message)) return false;
  const n = Math.max(1, integration.error_count || 1);
  const backoff = Math.min(ERROR_BACKOFF_BASE_MS * 2 ** (n - 1), ERROR_BACKOFF_MAX_MS);
  const last = integration.last_error_at ? new Date(integration.last_error_at).getTime() : 0;
  return now - last >= backoff;
};

// Cursor inputs for a finished sync_jobs row: its failures, plus the flags the
// run that created it stored in sync_jobs.meta (migration 023).
const jobCursorResult = (job, errors) => ({
  errors,
  truncated: Boolean(job?.meta?.truncated),
  cursorAt: job?.meta?.cursor_at || undefined,
});

module.exports = { nextLastSync, jobCursorResult, isAuthError, errorRetryDue, LAST_SYNC_OVERLAP_MS };
