// Server-mediated invoice mutations that must also touch object storage.
// Deletes are centralised here (not done client-side) so the original file is
// removed alongside the row — works for both Supabase Storage and R2, where the
// browser has no delete credentials.
const supabase = require('../lib/supabase');
const storage  = require('../lib/storage');
const { assertInvoiceLimit, assertEntitlement } = require('../lib/plans');
const { handlePlanCheckError } = require('../lib/planErrors');

const ALLOWED_BULK_STATUSES = new Set(['Paid', 'Unpaid']);

// Best-effort removal of an invoice's stored original. Never throws — a missing
// or already-deleted object must not block the row delete.
const removeAttachment = async (row) => {
  if (!row?.attachment_path) return;
  try {
    await storage.deleteAttachment(row.attachment_path, row.attachment_backend || 'supabase');
  } catch (err) {
    console.error(`[invoices] failed to delete attachment ${row.attachment_path}:`, err.message);
  }
};

// Multi-page PDFs (and the same file synced twice) store ONE object shared by
// several invoice rows. Deleting one row must not delete the object the other
// rows still preview. Returns the rows whose object is safe to delete: no
// surviving row of this user (outside `deletingIds`) references its path.
// On lookup error it keeps the object (orphan file > broken preview).
const rowsSafeToUnlink = async (userId, rows, deletingIds) => {
  const byPath = new Map();
  for (const r of rows) if (r?.attachment_path && !byPath.has(r.attachment_path)) byPath.set(r.attachment_path, r);
  if (!byPath.size) return [];
  const { data, error } = await supabase
    .from('invoices')
    .select('id, attachment_path')
    .eq('user_id', userId)
    .in('attachment_path', [...byPath.keys()]);
  if (error) {
    console.error('[invoices] shared-attachment lookup error:', error.message);
    return [];
  }
  const deleting = new Set(deletingIds);
  const stillUsed = new Set((data || []).filter(r => !deleting.has(r.id)).map(r => r.attachment_path));
  return [...byPath.values()].filter(r => !stillUsed.has(r.attachment_path));
};

// DELETE /api/invoices/:id
exports.remove = async (req, res) => {
  const { data: row, error } = await supabase
    .from('invoices')
    .select('id, attachment_path, attachment_backend')
    .eq('id', req.params.id)
    .eq('user_id', req.user.id)
    .maybeSingle();
  if (error) { console.error('[invoices] remove lookup error:', error.message); return res.status(500).json({ error: 'Internal server error' }); }
  if (!row)  return res.status(404).json({ error: 'Invoice not found' });

  const unlink = await rowsSafeToUnlink(req.user.id, [row], [row.id]);

  const { error: delErr } = await supabase
    .from('invoices').delete().eq('id', row.id).eq('user_id', req.user.id);
  if (delErr) { console.error('[invoices] remove delete error:', delErr.message); return res.status(500).json({ error: 'Internal server error' }); }
  // Object removed only after the row delete succeeded — a failed delete
  // never leaves a row pointing at a missing file.
  await Promise.allSettled(unlink.map(removeAttachment));
  res.json({ ok: true });
};

// POST /api/invoices/bulk-delete  { ids: [...] }
exports.bulkRemove = async (req, res) => {
  try {
    await assertEntitlement(req.user.id, 'bulkActions');
  } catch (entErr) {
    if (entErr.code === 'ENTITLEMENT_REQUIRED') {
      return res.status(403).json({ error: entErr.code, entitlement: entErr.entitlement, plan: entErr.plan });
    }
    if (handlePlanCheckError(entErr, res, 'invoices:bulkRemove')) return;
    throw entErr;
  }

  const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
  if (!ids.length) return res.status(400).json({ error: 'ids array is required' });
  if (ids.length > 500) return res.status(400).json({ error: 'Cannot delete more than 500 invoices at once' });

  const { data: rows, error } = await supabase
    .from('invoices')
    .select('id, attachment_path, attachment_backend')
    .in('id', ids)
    .eq('user_id', req.user.id);
  if (error) { console.error('[invoices] bulkRemove lookup error:', error.message); return res.status(500).json({ error: 'Internal server error' }); }

  const ownedIds = (rows || []).map(r => r.id);
  const unlink = await rowsSafeToUnlink(req.user.id, rows || [], ownedIds);
  if (ownedIds.length) {
    const { error: delErr } = await supabase
      .from('invoices').delete().in('id', ownedIds).eq('user_id', req.user.id);
    if (delErr) { console.error('[invoices] bulkRemove delete error:', delErr.message); return res.status(500).json({ error: 'Internal server error' }); }
  }
  await Promise.allSettled(unlink.map(removeAttachment));
  res.json({ ok: true, deleted: ownedIds.length });
};

// POST /api/invoices/bulk-status  { ids: [...], status: 'Paid' | 'Unpaid' }
// CASH-95: bulkMarkPaid/bulkMarkUnpaid previously wrote straight from the
// frontend to Supabase with the user's own JWT — RLS scopes by user_id but
// not by plan tier, so a Free/Starter user could call it directly and bypass
// the UI-only bulkActions gate. The write now goes through here instead.
exports.bulkUpdateStatus = async (req, res) => {
  try {
    await assertEntitlement(req.user.id, 'bulkActions');
  } catch (entErr) {
    if (entErr.code === 'ENTITLEMENT_REQUIRED') {
      return res.status(403).json({ error: entErr.code, entitlement: entErr.entitlement, plan: entErr.plan });
    }
    if (handlePlanCheckError(entErr, res, 'invoices:bulkUpdateStatus')) return;
    throw entErr;
  }

  const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
  const status = req.body?.status;
  if (!ids.length) return res.status(400).json({ error: 'ids array is required' });
  if (ids.length > 500) return res.status(400).json({ error: 'Cannot update more than 500 invoices at once' });
  if (!ALLOWED_BULK_STATUSES.has(status)) return res.status(400).json({ error: 'Invalid status' });

  // Credit notes are never Paid/Unpaid: excluding them here (by status AND by
  // invoice_type, NULL-safe) means a client that still sends a credit id can't
  // overwrite its Credit status. The response lists the ids actually updated.
  const { data, error } = await supabase
    .from('invoices')
    .update({ status })
    .in('id', ids)
    .eq('user_id', req.user.id)
    .neq('invoice_type', 'credit')            // NOT NULL column (migration 006)
    .or('status.is.null,status.not.ilike.credit')
    .select('id');
  if (error) { console.error('[invoices] bulkUpdateStatus error:', error.message); return res.status(500).json({ error: 'Internal server error' }); }
  const updatedIds = (data || []).map(r => r.id);
  res.json({ ok: true, updated: updatedIds.length, ids: updatedIds });
};

// GET /api/invoices/export-entitlement
// CASH-95: the CSV itself is still built client-side from data already
// fetched under RLS (no new data is exposed here) — this is a thin
// server-side gate so a disallowed-tier user triggering the export action
// via devtools/API directly (bypassing the UI-only canExportCsv gate) is
// rejected the same way a real mutation/read endpoint would reject them.
exports.checkExportEntitlement = async (req, res) => {
  try {
    const { plan } = await assertEntitlement(req.user.id, 'csvExport');
    res.json({ ok: true, plan });
  } catch (entErr) {
    if (entErr.code === 'ENTITLEMENT_REQUIRED') {
      return res.status(403).json({ error: entErr.code, entitlement: entErr.entitlement, plan: entErr.plan });
    }
    if (handlePlanCheckError(entErr, res, 'invoices:checkExportEntitlement')) return;
    throw entErr;
  }
};

// POST /api/attachments/upload  — multipart form, file field name 'file'
// Uploads the original through our own server instead of a presigned direct-
// to-R2 PUT from the browser. The presigned-PUT flow required the R2 bucket's
// CORS policy to explicitly allow PUT from our origin — a config that lives
// entirely outside this repo (Cloudflare dashboard), silently broke uploads
// whenever it drifted or was never set, and was easy to miss because
// presigned GET (attachment preview) kept working the whole time: <img>/
// <iframe> loads aren't CORS-gated the way a JS fetch() PUT is, so a CORS gap
// only ever showed up on the write path. Proxying through the server removes
// that external dependency for the upload path entirely (mirrors
// profile.js's uploadLogo, which already does this for logo uploads).
const ATTACHMENT_ALLOWED_EXTS = new Set(['pdf', 'jpg', 'jpeg', 'png', 'webp', 'heic']);
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024; // matches express.json()'s existing 20mb limit (extract.js's base64 path)

exports._rowsSafeToUnlink = rowsSafeToUnlink;

// ─── Duplicate cleanup ───────────────────────────────────────────────────────
const { planDuplicateCleanup } = require('../lib/dedupePlan');

const DEDUPE_PAGE = 1000;
const DEDUPE_COLS = 'id, supplier, invoice_no, amount, invoice_date, status, invoice_type, attachment_path, created_at, duplicate_of';

const loadUserInvoicesForDedupe = async userId => {
  const rows = [];
  for (let from = 0; ; from += DEDUPE_PAGE) {
    const { data, error } = await supabase.from('invoices').select(DEDUPE_COLS)
      .eq('user_id', userId).order('id').range(from, from + DEDUPE_PAGE - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < DEDUPE_PAGE) return rows;
  }
};

// Marks `hide` ids as copies of `keep`. Only rows of this user that are not
// already marked; the kept row must also be this user's and unmarked (checked
// by the caller's plan, which is built from this user's rows only).
const markGroup = async (userId, group) => {
  const { data, error } = await supabase.from('invoices')
    .update({ duplicate_of: group.keep })
    .in('id', group.hide)
    .eq('user_id', userId)
    .is('duplicate_of', null)
    .select('id');
  if (error) throw error;
  return (data || []).map(r => r.id);
};

// POST /api/invoices/dedupe  { apply?: boolean, include_review?: boolean, keep_ids?: string[] }
// Without apply: returns the plan only. With apply: hides the auto tier (and
// the review tier when include_review — limited to groups whose kept row is in
// keep_ids when given, i.e. the groups the user saw in the preview).
// Never deletes a row.
exports.dedupe = async (req, res) => {
  const userId = req.user.id;
  try {
    const [rows, sups] = await Promise.all([
      loadUserInvoicesForDedupe(userId),
      supabase.from('suppliers').select('id, name').eq('user_id', userId),
    ]);
    if (sups.error) throw sups.error;
    const plan = planDuplicateCleanup(rows, sups.data || []);
    const hiddenTotal = rows.filter(r => r.duplicate_of).length;
    if (!req.body?.apply) return res.json({ ...plan, applied: [], hidden_total: hiddenTotal });

    const keepIds = Array.isArray(req.body.keep_ids) ? new Set(req.body.keep_ids) : null;
    const groups = [...plan.auto];
    if (req.body.include_review) groups.push(...plan.review.filter(g => !keepIds || keepIds.has(g.keep)));
    const applied = [];
    for (const g of groups) applied.push(...await markGroup(userId, g));
    res.json({ ...plan, applied, hidden_total: hiddenTotal + applied.length });
  } catch (err) {
    console.error('[invoices] dedupe error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// POST /api/invoices/dedupe/undo  { ids?: string[] }
// Restores hidden copies (all of this user's, or just `ids`).
exports.undoDedupe = async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids : null;
  if (ids && !ids.length) return res.json({ ok: true, restored: [] });
  if (ids && ids.length > 1000) return res.status(400).json({ error: 'Cannot restore more than 1000 invoices at once' });
  let q = supabase.from('invoices').update({ duplicate_of: null })
    .eq('user_id', req.user.id).not('duplicate_of', 'is', null);
  if (ids) q = q.in('id', ids);
  const { data, error } = await q.select('id');
  if (error) { console.error('[invoices] undoDedupe error:', error.message); return res.status(500).json({ error: 'Internal server error' }); }
  res.json({ ok: true, restored: (data || []).map(r => r.id) });
};

exports.uploadAttachment = async (req, res) => {
  try {
    await assertInvoiceLimit(req.user.id);
  } catch (limitErr) {
    if (limitErr.code === 'PLAN_LIMIT_REACHED') {
      return res.status(402).json({ error: limitErr.code, used: limitErr.used, limit: limitErr.limit, plan: limitErr.plan });
    }
    if (handlePlanCheckError(limitErr, res, 'invoices:uploadAttachment')) return;
    throw limitErr;
  }

  try {
    const busboy = require('busboy');
    const bb = busboy({ headers: req.headers, limits: { fileSize: MAX_ATTACHMENT_BYTES + 1 } });

    let fileBuffer = null, contentType = null, filename = null, sizeExceeded = false;

    bb.on('file', (fieldname, file, info) => {
      if (fieldname !== 'file') { file.resume(); return; }
      filename = info.filename;
      contentType = info.mimeType;
      const chunks = [];
      file.on('data', chunk => {
        chunks.push(chunk);
        if (Buffer.concat(chunks).length > MAX_ATTACHMENT_BYTES) { sizeExceeded = true; file.resume(); }
      });
      file.on('end', () => { if (!sizeExceeded) fileBuffer = Buffer.concat(chunks); });
    });

    bb.on('finish', async () => {
      try {
        if (sizeExceeded) return res.status(413).json({ error: 'File must be under 20MB' });
        if (!fileBuffer || !filename) return res.status(400).json({ error: 'No valid file provided' });

        const ext = (filename.split('.').pop() || 'bin').toLowerCase();
        if (!ATTACHMENT_ALLOWED_EXTS.has(ext)) return res.status(400).json({ error: `File type .${ext} is not supported` });

        const key = `${req.user.id}/${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`;
        const { backend } = await storage.putAttachment({ key, body: fileBuffer, contentType: contentType || 'application/octet-stream' });

        res.json({ attachment_path: key, attachment_backend: backend, attachment_status: 'present' });
      } catch (err) {
        // A `throw` inside an async busboy event-listener callback isn't caught by
        // the outer try/catch below (control already returned to the event loop by
        // the time 'finish' fires) — without this, it becomes an unhandled promise
        // rejection and the client hangs until timeout instead of getting an error.
        console.error('[invoices] uploadAttachment error:', err.message);
        return res.status(500).json({ error: 'Internal server error' });
      }
    });

    req.pipe(bb);
  } catch (err) {
    console.error('[invoices] uploadAttachment error:', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
};
