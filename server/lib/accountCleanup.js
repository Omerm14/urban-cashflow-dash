const supabase = require('./supabase');
const storage  = require('./storage');

// Deletes every storage object backing this user's invoices. Tolerates individual
// failures (log + continue) so one bad key doesn't block the rest of account cleanup —
// once the invoice rows are gone below, nothing else can ever discover and reap these
// files (see CASH-49/CASH-22 GC gaps), so this is the last chance to remove them.
// Collects the storage objects to delete BEFORE the rows go (the rows are the
// only record of the paths); the objects themselves are deleted only after
// every table delete succeeded, so an aborted deletion leaves a working account.
async function collectUserAttachments(userId) {
  // Paginated: a single select stops at PostgREST's 1000-row cap, and rows past
  // it would leave their files behind forever once the rows are deleted.
  const PAGE = 1000;
  const objects = new Map(); // path → backend (multi-page PDFs share one path)
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from('invoices')
      .select('attachment_path, attachment_backend')
      .eq('user_id', userId)
      .not('attachment_path', 'is', null)
      .order('id')
      .range(from, from + PAGE - 1);
    if (error) {
      console.error('[accountCleanup] failed to list attachments for deletion:', error.message);
      break;
    }
    for (const r of data || []) if (!objects.has(r.attachment_path)) objects.set(r.attachment_path, r.attachment_backend);
    if (!data || data.length < PAGE) break;
  }
  return objects;
}

async function deleteUserObjects(userId, objects) {
  for (const [attachment_path, attachment_backend] of objects) {
    try {
      await storage.deleteAttachment(attachment_path, attachment_backend);
    } catch (err) {
      console.error(`[accountCleanup] failed to delete attachment ${attachment_path}:`, err.message);
    }
  }

  // Company logos (logos/<userId>/…) have no invoice row and GC exempts the
  // logos/ prefix, so account deletion is the only place they can be removed.
  // Both backends: a logo uploaded before STORAGE_BACKEND was switched stays
  // on the old one. R2 is skipped quietly when it isn't configured.
  for (const backend of ['supabase', 'r2']) {
    let logoKeys;
    try { logoKeys = await storage.listKeysWithPrefix(`logos/${userId}/`, backend); }
    catch (err) {
      if (backend === 'r2' && /not configured|not set/.test(err.message)) continue;
      console.error(`[accountCleanup] failed to list ${backend} logos for deletion:`, err.message);
      continue;
    }
    for (const key of logoKeys) {
      try { await storage.deleteAttachment(key, backend); }
      catch (err) { console.error(`[accountCleanup] failed to delete logo ${key}:`, err.message); }
    }
  }
}

// FK-safe delete order — do not reorder.
// receivables before customers: receivables → customers FK is ON DELETE RESTRICT (migration 020).
const TABLES_TO_DELETE = ['invoices', 'suppliers', 'receivables', 'customers', 'sync_jobs', 'integrations', 'subscriptions'];

// Deletes all app-table rows for a user (FK-safe order) then removes the Supabase Auth user
// itself. Shared by self-service account deletion and admin-driven user deletion — the only
// difference between those two call sites is which userId gets passed in and who's allowed to.
//
// Unlike deleteUserAttachments()'s best-effort log-and-continue loop above, the table deletes
// here are NOT tolerated: deleting the Auth user is the irreversible step, and if it happens
// while some table delete failed, those rows are orphaned forever (no auth user left to
// own/query them under RLS, no clean way to retry once the login is gone). So every table
// delete's error is checked, and if any failed we throw instead of proceeding to the Auth
// user deletion — the caller (account.js / admin.js) already turns a thrown error into a
// user/admin-facing failure response.
async function deleteUserData(userId) {
  const objects = await collectUserAttachments(userId);

  const failedTables = [];
  for (const table of TABLES_TO_DELETE) {
    const { error } = await supabase.from(table).delete().eq('user_id', userId);
    if (error) {
      console.error(`[accountCleanup] failed to delete ${table} rows for user ${userId}:`, error.message);
      failedTables.push(table);
    }
  }

  if (failedTables.length) {
    throw new Error(
      `[accountCleanup] aborting Auth user deletion for ${userId}: failed to delete rows from: ${failedTables.join(', ')}`
    );
  }

  await deleteUserObjects(userId, objects);

  const { error } = await supabase.auth.admin.deleteUser(userId);
  if (error) throw error;
}

module.exports = { deleteUserData };
