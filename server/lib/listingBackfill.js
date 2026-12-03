// Walking a source backlog bigger than one run can list (Gmail > 5,000
// messages, Drive > 2,000 files).
//
// Listings are newest first. When a run hits its page cap, everything older
// than the last listed item was never seen; holding last_sync alone just lists
// the same newest page again next run, forever. So the run stores a marker:
//   { before_ms, resume_from, had_errors }
//  - before_ms:   the oldest item listed; the next run lists only older items
//  - resume_from: when the FIRST capped run started — everything newer than
//                 that is left for normal runs after the backlog is done
//  - had_errors:  a run in the walk had retryable failures
// When a run in the walk is no longer capped, the backlog is done: the marker
// is cleared and last_sync moves to resume_from (minus the usual overlap) —
// unless a run had failures, then last_sync is held so they are listed again.
const { LAST_SYNC_OVERLAP_MS } = require('./syncCursor');

// Pure. Returns { next, cursorAt, hold, stuck }:
//  - next:     marker to store (null = clear)
//  - cursorAt: last_sync to set (ISO) when the walk just finished cleanly
//  - hold:     the walk finished but a run in it had failures — last_sync must
//              NOT move (the caller reports it like a truncated listing), so
//              the failed items are listed again by the next run
//  - stuck:    the cap was hit but the oldest item did not move (more items
//              than one listing share one timestamp). The marker steps 1 s
//              (Gmail's before: resolution) past that timestamp so the walk continues instead of
//              restarting from the top forever; the tied items beyond the cap
//              are skipped (logged by the caller).
const advanceBackfill = ({ prev, truncated, oldestMs, runStartedAt, errors = 0 }) => {
  const hadErrors = Boolean(prev?.had_errors) || errors > 0;
  if (truncated) {
    if (!Number.isFinite(oldestMs)) return { next: prev || null, cursorAt: null, hold: false, stuck: false };
    if (prev && oldestMs >= prev.before_ms)
      return { next: { ...prev, before_ms: prev.before_ms - 1000, had_errors: hadErrors }, cursorAt: null, hold: false, stuck: true };
    const startIso = new Date(runStartedAt || Date.now()).toISOString();
    return { next: { before_ms: oldestMs, resume_from: prev?.resume_from || startIso, had_errors: hadErrors }, cursorAt: null, hold: false, stuck: false };
  }
  if (!prev) return { next: null, cursorAt: null, hold: false, stuck: false };
  // This run reached the end of the backlog.
  if (errors > 0) return { next: prev, cursorAt: null, hold: true, stuck: false };   // list this window again
  if (hadErrors) return { next: null, cursorAt: null, hold: true, stuck: false };    // failures get re-listed from the old last_sync
  const resume = new Date(prev.resume_from).getTime();
  const cursorAt = Number.isFinite(resume) ? new Date(resume - LAST_SYNC_OVERLAP_MS).toISOString() : null;
  return { next: null, cursorAt, hold: false, stuck: false };
};

// Query fragments for "older than the marker".
const gmailBeforeTerm = prev => prev?.before_ms ? `before:${Math.floor(prev.before_ms / 1000) + 1}` : null;
const driveBeforeCond = prev => prev?.before_ms ? `modifiedTime < '${new Date(prev.before_ms + 1).toISOString()}'` : null;

// sync_jobs.meta for a job handed off by a run: a job taken from a capped
// listing (or mid-walk) must not advance last_sync when it finishes; a job
// from the run that finished the walk moves it to resume_from.
const jobMetaFor = ({ truncated, prev, cursorAt }) => {
  if (cursorAt) return { cursor_at: cursorAt };
  if (truncated || prev) return { truncated: true };
  return null;
};

module.exports = { advanceBackfill, gmailBeforeTerm, driveBeforeCond, jobMetaFor };
