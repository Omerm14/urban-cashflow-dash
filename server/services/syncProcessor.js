const { google } = require('googleapis');
const crypto     = require('crypto');
const supabase   = require('../lib/supabase');
const storage    = require('../lib/storage');
const extraction = require('../lib/extraction');
const { extractFromBuffer } = extraction;
const { mergeTokenUpdate } = require('../lib/mergeTokenUpdate');
const { isDriveId } = require('../lib/validate');
const { supplierKey, sameInvoiceByNumber } = require('../lib/invoiceKey');
const { insertSyncJob } = require('../lib/syncJobInsert');
const { normalizeCurrency } = require('../lib/currency');
const { advanceBackfill, gmailBeforeTerm, driveBeforeCond, jobMetaFor } = require('../lib/listingBackfill');

// ─── Date / due-date helpers (mirror of src/utils/dates.js) ─────────────────

// Detect the YY/MM/DD mis-parse of Israeli DD/MM/YY invoices and swap year ↔ day
// back: "2014-04-26" (Claude read 14/04/26 as YY/MM/DD) → "2026-04-14".
// Port of src/utils/dates.js correctSwappedDate. The previous server version
// required a 4-digit "day" (>= 2000), which a \d{2} capture can never be, so
// synced invoices kept the wrong year.
const correctSwappedDate = str => {
  if (!str) return null;
  const m = String(str).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y >= 2015) return str;
  if (y >= 2000 && d >= 15 && d <= 31) {
    const correctedYear = 2000 + d;
    const correctedDay  = y - 2000;
    const check = new Date(Date.UTC(correctedYear, mo - 1, correctedDay));
    if (check.getUTCFullYear() === correctedYear && check.getUTCMonth() === mo - 1 && check.getUTCDate() === correctedDay) {
      return `${correctedYear}-${String(mo).padStart(2, '0')}-${String(correctedDay).padStart(2, '0')}`;
    }
  }
  return str;
};
exports.correctSwappedDate = correctSwappedDate;

// All arithmetic in UTC so the result is the same calendar date whatever the
// server's TZ (Vercel is UTC, but `npm run dev` in Israel produced dates one day
// early through local-midnight → toISOString()).
const ymdUTC = d => d.toISOString().split('T')[0];
const calcDueDate = (invoiceDate, terms) => {
  if (!invoiceDate || !terms) return null;
  const m0 = String(invoiceDate).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m0) return null;
  const [y, mo, d] = [Number(m0[1]), Number(m0[2]) - 1, Number(m0[3])];
  if (terms === 'immediate') return invoiceDate;
  if (terms === 'shotef') return ymdUTC(new Date(Date.UTC(y, mo + 1, 0)));
  const m = terms.match(/^shotef_plus\((\d+)\)$/);
  if (m) return ymdUTC(new Date(Date.UTC(y, mo + 1, 0 + parseInt(m[1]))));
  const netM = terms.match(/^net(\d+)$/);
  if (netM) return ymdUTC(new Date(Date.UTC(y, mo, d + parseInt(netM[1]))));
  return null;
};

// Supplier matching lives in server/lib/supplierMatch.js (mirror of src/utils/invoice.js).
const { resolveSupplier } = require('../lib/supplierMatch');

// Supplier lookup for synced documents, with the same English→Hebrew fallback
// manual upload uses. The translation cache is keyed by the run's suppliers
// array (getSuppliers returns a fresh array per run, per user), so each unknown
// English name costs at most one small Claude call per sync run, and nothing
// is shared across users or runs.
const translateCaches = new WeakMap();
const resolveSyncSupplier = (name, suppliers, userId) => {
  let cache = suppliers && translateCaches.get(suppliers);
  if (suppliers && !cache) { cache = new Map(); translateCaches.set(suppliers, cache); }
  const translate = typeof extraction.translate === 'function' ? n => extraction.translate(n, userId) : null;
  return resolveSupplier(name, suppliers, { translate, cache });
};

// strict=true disables fuzzyMatch — used for same-PDF batch dedup so multiple
// invoices with identical supplier/amount/date (e.g. recurring) aren't wrongly skipped
//
// Returns 'exact' (same supplier + invoice_no — unambiguous, always a true
// duplicate), 'fuzzy' (same supplier + amount + date, but no invoice_no to
// confirm — e.g. two legitimate same-day deliveries from one supplier can
// collide here), or null (no match). isDuplicate() below collapses this to a
// boolean for existing callers/tests; processFile uses the distinction so a
// fuzzy-only match is flagged for review instead of silently dropped (CASH-13).
//
// invoice_no is compared by canonInvoiceNo() (server/lib/invoiceKey.js), not raw
// text: RTL OCR returns "266000658SI" for "SI266000658", and the raw compare
// let those through as new invoices.
const classifyDuplicateMatch = (candidate, existing, strict = false) => {
  const candSup = supplierKey(candidate.supplier);
  const sameSupplier = inv => supplierKey(inv.supplier) === candSup;
  // A canonical-key match whose raw numbers differ ("1-2" vs "2-1", "12-345"
  // vs "123-45") is only trusted when the amount matches too; otherwise two
  // different invoices would be silently dropped as one.
  const hasExactMatch = existing.some(inv => sameSupplier(inv) &&
    sameInvoiceByNumber(candidate.invoice_no, inv.invoice_no, candidate.amount, inv.amount));
  if (hasExactMatch) return 'exact';
  if (strict) return null;
  const hasFuzzyMatch = existing.some(inv => sameSupplier(inv) &&
    Number(inv.amount) === Number(candidate.amount) && inv.invoice_date === candidate.invoice_date);
  return hasFuzzyMatch ? 'fuzzy' : null;
};

const isDuplicate = (candidate, existing, strict = false) => classifyDuplicateMatch(candidate, existing, strict) !== null;
exports.isDuplicate = isDuplicate;
exports.classifyDuplicateMatch = classifyDuplicateMatch;
exports.calcDueDate = calcDueDate;

// ─── Audit logging ───────────────────────────────────────────────────────────

const logSyncEvent = (integrationId, userId, eventType, fields = {}) => {
  supabase.from('sync_events').insert({
    integration_id: integrationId,
    user_id:        userId,
    event_type:     eventType,
    ...fields,
  }).then(({ error }) => { if (error) console.error('[sync_events]', error.message); });
};

// ─── Mid-sync cancellation (blocking syncs only — Drive uses sync_jobs.status instead) ──────
// Gmail/Green Invoice run as a single request, so a second, concurrent request (which may
// land on a different server instance) is the only way to signal "stop" — checked via the DB,
// not in-memory state, since nothing else is shared between those two requests.
const isCancelRequested = async (integrationId, userId) => {
  const { data } = await supabase.from('integrations').select('cancel_requested')
    .eq('id', integrationId).eq('user_id', userId).single();
  return !!data?.cancel_requested;
};
exports.isCancelRequested = isCancelRequested;

// ─── Core pipeline: buffer → extract → save ─────────────────────────────────

const md5 = buf => crypto.createHash('md5').update(buf).digest('hex');

// Returns the absolute amount, or null when `raw` (Claude's extracted.amount)
// can't be parsed as a number — e.g. still containing a currency symbol,
// thousands separator, or OCR garbling — so the caller can flag/skip the
// candidate instead of silently coercing NaN into a real ₪0 amount.
const parseAmount = raw => {
  // Number(null) and Number('') are 0 — a missing amount (e.g. a logo image
  // OCR'd by mistake) used to become a ₪0 invoice. Missing ≠ zero.
  if (raw == null || (typeof raw === 'string' && raw.trim() === '')) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? Math.abs(raw) : null;
  // Plain formatting around a number ("₪1,234.50", "1,234", "3500 ש\"ח",
  // "ILS 99.90") used to drop the invoice for good: the file was never marked
  // failed, so the cursor moved past it. Strip only a currency marker,
  // spaces and thousands separators; anything else stays unparseable.
  let s = String(raw).normalize('NFKC').trim()
    .replace(/^(₪|ILS|NIS|ש["״]?ח)\s*/i, '').replace(/\s*(₪|ILS|NIS|ש["״]?ח)$/i, '')
    .replace(/[\s\u00A0\u200E\u200F]/g, '');
  if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, '');
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? Math.abs(n) : null;
};
exports.parseAmount = parseAmount;

// Media types Claude accepts. Anything else (HEIC from iPhones, TIFF, ...) is
// rejected by the API with a non-retryable 400; skip it up front with a clear
// sync event instead of failing the whole run.
// Bounded retries. A failed file/message (OCR error, page save error, download
// error) counts toward the run's `errors`, which holds last_sync so it is
// retried next run. After MAX_ITEM_ATTEMPTS failures it stops counting, so one
// permanently broken item can't freeze the cursor forever.
const MAX_ITEM_ATTEMPTS = 3;
const countPriorFailures = async (userId, eventType, field, value) => {
  try {
    const { count, error } = await supabase.from('sync_events')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId).eq('event_type', eventType).eq(field, value);
    return error ? 0 : (count || 0);
  } catch { return 0; }
};
// true when this failure should hold the cursor (attempts remain).
const isRetryableFailure = async (userId, eventType, field, value) =>
  (await countPriorFailures(userId, eventType, field, value)) < MAX_ITEM_ATTEMPTS - 1;
exports.MAX_ITEM_ATTEMPTS = MAX_ITEM_ATTEMPTS;

// Postgres unique_violation — raised by invoices_dedup_key (migration 005).
const isUniqueViolation = err => err?.code === '23505';
exports.isUniqueViolation = isUniqueViolation;

const SUPPORTED_MEDIA = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/gif', 'image/webp']);
exports.SUPPORTED_MEDIA = SUPPORTED_MEDIA;

// Inserts an invoice row. If invoices.currency doesn't exist yet (code
// deployed before migration 023), the row is saved without it and the
// currency is kept in notes instead of losing the invoice.
const insertInvoiceRow = async row => {
  const ins = r => supabase.from('invoices').insert(r).select().single();
  let res = await ins(row);
  if (res.error && row.currency && /currency/i.test(res.error.message || '')) {
    const { currency, ...rest } = row;
    res = await ins({ ...rest, notes: [rest.notes, `Currency: ${currency}`].filter(Boolean).join(' ') });
  }
  return res;
};
exports.insertInvoiceRow = insertInvoiceRow;

// Returns { saved, skipped } — ALWAYS this shape, including on failure: every
// caller destructures it, and the old `return []` on OCR failure threw a
// TypeError in syncGoogleDrive that aborted the whole sync, on every run.
const processFile = async (buffer, filename, mediaType, userId, suppliers, integrationId, syncSource, syncMeta = {}) => {
  const fileHash = md5(buffer);
  if (!SUPPORTED_MEDIA.has(String(mediaType || '').toLowerCase())) {
    console.log(`[sync] unsupported file type skipped: ${filename} (${mediaType})`);
    logSyncEvent(integrationId, userId, 'unsupported_type', { source_file: filename, file_hash: fileHash, raw_value: String(mediaType) });
    return { saved: [], skipped: 1 };
  }
  // File-level dedup (documented in CLAUDE.md but never implemented): the exact
  // same bytes already produced an invoice for this user → skip before paying
  // for OCR. Catches re-uploads / re-shares under a different filename.
  // A prior ocr_failed for these bytes means the earlier import may be partial
  // (one page's save failed): don't skip, re-run — saved pages are caught by
  // content dedup, the missing ones get imported.
  const [{ data: sameFile }, priorFailures] = await Promise.all([
    supabase.from('invoices').select('id').eq('user_id', userId).eq('file_hash', fileHash).limit(1),
    countPriorFailures(userId, 'ocr_failed', 'file_hash', fileHash),
  ]);
  const retryable = priorFailures < MAX_ITEM_ATTEMPTS - 1;
  if (sameFile?.length && priorFailures === 0) {
    console.log(`[sync] identical file already imported, skipped: ${filename}`);
    logSyncEvent(integrationId, userId, 'dedup_skipped', { source_file: filename, file_hash: fileHash });
    return { saved: [], skipped: 1 };
  }
  let extractedList;
  try {
    extractedList = await extractFromBuffer(buffer, mediaType, userId);
  } catch (err) {
    console.error(`[sync] extract failed for ${filename}:`, err.message);
    logSyncEvent(integrationId, userId, 'ocr_failed', { source_file: filename, file_hash: fileHash, error_message: err.message });
    return { saved: [], skipped: 0, failed: retryable ? 1 : 0 };
  }
  if (!extractedList?.length) {
    // Nothing that looks like an invoice (no amount / not an invoice). Logged so
    // the user can see the file was read and why nothing was imported.
    logSyncEvent(integrationId, userId, 'no_invoice_found', { source_file: filename, file_hash: fileHash });
    return { saved: [], skipped: 1 };
  }
  let pageFailed = false;

  const results = [];
  let skipped = 0;

  // Upload the source file once, keyed by its content hash — every page of a
  // multi-page PDF shares this same physical object. Previously this ran once
  // PER PAGE inside the loop below (identical bytes re-uploaded N times for an
  // N-page file), which was slow enough on large scanned batches to blow past
  // Vercel's 60s function limit on its own — confirmed via a stuck sync_jobs
  // row retrying the same 17-page PDF from scratch on every timeout.
  const ext = filename.split('.').pop().toLowerCase() || 'bin';
  let attachment = null; // { storedKey, backend } | null on upload failure
  try {
    const { key: storedKey, backend } = await storage.putAttachment({
      key: `${userId}/${fileHash}.${ext}`, body: buffer, contentType: mediaType,
    });
    attachment = { storedKey, backend };
  } catch (storageErr) {
    console.error(`[sync] storage upload failed for ${filename}:`, storageErr.message);
  }

  for (const [i, extracted] of extractedList.entries()) {
    const pageLabel = extractedList.length > 1 ? `${filename} (page ${i + 1})` : filename;

    const invoiceDate = correctSwappedDate(extracted.invoiceDate) || extracted.invoiceDate || '';
    const { sup }     = await resolveSyncSupplier(extracted.supplier, suppliers, userId);
    const dueDate     = sup ? calcDueDate(invoiceDate, sup.terms) : null;

    const isCredit  = extracted.type === 'credit';
    const rawAmount = parseAmount(extracted.amount);
    if (rawAmount === null) {
      console.log(`[sync] unparseable amount skipped: ${pageLabel} (raw: ${extracted.amount})`);
      logSyncEvent(integrationId, userId, 'amount_unparseable', { source_file: pageLabel, file_hash: fileHash, raw_value: String(extracted.amount) });
      skipped++;
      continue;
    }

    const candidate = {
      user_id:          userId,
      supplier:         sup?.name || extracted.supplier || '',
      invoice_no:       (extracted.invoiceNo  || '').trim(),
      invoice_date:     invoiceDate,
      amount:           isCredit ? -rawAmount : rawAmount,
      due_date:         isCredit ? '' : (dueDate || ''),
      status:           isCredit ? 'Credit' : 'Unpaid',
      invoice_type:     isCredit ? 'credit' : (extracted.type === 'transaction' ? 'transaction' : 'invoice'),
      notes:            '',
      source_file:      pageLabel,
      sync_source:      syncSource,
      sync_source_meta: { ...syncMeta, filename: pageLabel },
      sync_timestamp:   new Date().toISOString(),
    };
    // Foreign-currency invoices keep their currency so ₪ totals skip them.
    const currency = normalizeCurrency(extracted.currency);
    if (currency) candidate.currency = currency;

    // Check DB with fuzzy matching; check same-PDF batch strictly (exact invoice_no) when
    // invoice_no is present so recurring invoices with same supplier/amount aren't skipped.
    // When invoice_no is absent, fall back to fuzzy for same-batch to catch duplicate pages.
    const inBatchStrict = Boolean(candidate.invoice_no);
    const dbMatches = await findDuplicateCandidates(userId, candidate);
    const dbMatch    = classifyDuplicateMatch(candidate, dbMatches);
    const batchMatch = classifyDuplicateMatch(candidate, results, inBatchStrict);

    if (dbMatch === 'exact' || batchMatch === 'exact') {
      console.log(`[sync] duplicate skipped: ${pageLabel}`);
      logSyncEvent(integrationId, userId, 'dedup_skipped', { source_file: pageLabel, file_hash: fileHash });
      skipped++;
      continue;
    }

    // Fuzzy-only match (same supplier/amount/date, no invoice_no to confirm) — e.g. two
    // legitimate same-day deliveries from one supplier. Import rather than silently drop
    // it (CASH-13); flag for staff review instead.
    if (dbMatch === 'fuzzy' || batchMatch === 'fuzzy') {
      candidate.notes = 'Possible duplicate — same supplier, amount, and date as an existing invoice, but no invoice number to confirm. Please review.';
      console.log(`[sync] possible duplicate imported (flagged for review): ${pageLabel}`);
      logSyncEvent(integrationId, userId, 'possible_duplicate_imported', { source_file: pageLabel, file_hash: fileHash });
    }

    // Insert the row first (status 'pending' until the file is confirmed stored),
    // so a storage failure leaves a flagged, repairable row rather than an
    // orphaned blob or a silent loss.
    const { data, error } = await insertInvoiceRow({ ...candidate, file_hash: fileHash, attachment_status: 'pending' });
    if (error) {
      // invoices_dedup_key (migration 005) caught a duplicate that slipped past
      // the app-level checks (e.g. a concurrent sync). That is a skip, not a failure.
      if (isUniqueViolation(error)) {
        logSyncEvent(integrationId, userId, 'dedup_skipped', { source_file: pageLabel, file_hash: fileHash });
        skipped++;
        continue;
      }
      console.error(`[sync] save failed for ${pageLabel}:`, error.message);
      logSyncEvent(integrationId, userId, 'ocr_failed', { source_file: pageLabel, file_hash: fileHash, error_message: error.message });
      pageFailed = true;
      continue;
    }

    // Point this row at the file-level upload done once above (verbatim — no
    // compression). Every page of the same source file shares that object.
    if (attachment) {
      await supabase.from('invoices')
        .update({ attachment_path: attachment.storedKey, attachment_backend: attachment.backend, attachment_status: 'present' })
        .eq('id', data.id);
      data.attachment_path    = attachment.storedKey;
      data.attachment_backend = attachment.backend;
      data.attachment_status  = 'present';
    } else {
      // Surface the failure instead of swallowing it — the row is openable-less
      // and flagged 'missing' so it can be retried by the repair tooling.
      await supabase.from('invoices').update({ attachment_status: 'missing' }).eq('id', data.id);
      data.attachment_status = 'missing';
      logSyncEvent(integrationId, userId, 'attachment_failed', { source_file: pageLabel, file_hash: fileHash, invoice_id: data.id, error_message: 'storage upload failed for source file' });
    }

    logSyncEvent(integrationId, userId, 'saved', { source_file: pageLabel, file_hash: fileHash, invoice_id: data.id });
    results.push(data);
  }

  return { saved: results, skipped, failed: pageFailed && retryable ? 1 : 0 };
};
exports.processFile = processFile;

// ─── Shared DB helpers ───────────────────────────────────────────────────────

const getSuppliers = async userId => {
  const { data } = await supabase.from('suppliers').select('*').eq('user_id', userId);
  return data || [];
};

// Queries Postgres directly for the small set of rows that could match `candidate`
// under isDuplicate()'s rules (exact invoice_no, or fuzzy amount+invoice_date)
// instead of loading a user's entire invoice history into memory — the previous
// getExistingInvoices() approach silently missed rows past PostgREST's 1000-row
// cap and OOM'd at scale. isDuplicate() itself is unchanged; this only narrows
// what it's run against.
//
// Pre-merge review fix: two gaps found in the initial version of this
// function —
//  1. invoice_no was queried untrimmed while classifyDuplicateMatch() (which
//     runs against the result) compares trimmed — OCR whitespace variance on
//     an otherwise-identical invoice_no meant the DB query returned zero
//     candidates, so the trim-tolerant match never got a chance to fire and
//     a real duplicate was silently re-imported. Trimmed here to match.
//  2. the amount+date lookup only ran `if (... && candidate.invoice_date)`,
//     so invoices with a blank invoice_date (extraction.js/syncProcessor
//     both default to '' — see candidate construction above/below — never
//     null) got ZERO cross-run dedup checking at all, unlike the old
//     in-memory approach which still matched on '' === ''. Now always runs
//     when amount is present, comparing invoice_date as-is (including '').
const findDuplicateCandidates = async (userId, candidate) => {
  const invoiceNo = (candidate.invoice_no || '').trim();
  const lookups = [];
  if (invoiceNo) {
    lookups.push(
      supabase.from('invoices').select('supplier,invoice_no,amount,invoice_date,source_file')
        .eq('user_id', userId).eq('invoice_no', invoiceNo)
    );
    // Reordered/reformatted variants ("266000658SI" vs "SI266000658") never
    // equal the raw string, so also pull rows containing the longest digit run;
    // classifyDuplicateMatch() then compares canonical keys. Digits only, so the
    // value is safe to embed in the LIKE pattern.
    const longestDigits = (invoiceNo.match(/[0-9]+/g) || []).sort((a, b) => b.length - a.length)[0];
    if (longestDigits && longestDigits.length >= 4) {
      lookups.push(
        supabase.from('invoices').select('supplier,invoice_no,amount,invoice_date,source_file')
          .eq('user_id', userId).like('invoice_no', `%${longestDigits}%`).limit(50)
      );
    }
  }
  if (candidate.amount != null) {
    lookups.push(
      supabase.from('invoices').select('supplier,invoice_no,amount,invoice_date,source_file')
        .eq('user_id', userId).eq('amount', candidate.amount).eq('invoice_date', candidate.invoice_date ?? '')
    );
  }
  if (!lookups.length) return [];
  const results = await Promise.all(lookups);
  return results.flatMap(r => r.data || []);
};
exports.findDuplicateCandidates = findDuplicateCandidates;

// Fetches every already-imported base filename for a user, paginating past
// PostgREST's 1000-row default cap so large accounts are still fully covered.
// Used only as a cheap pre-filter to skip re-downloading/re-OCRing files that
// were already imported — findDuplicateCandidates() above is the real dedup
// gate and is unaffected by anything this pre-filter misses.
//
// The first page also requests an exact count, so any further pages are
// fetched concurrently instead of one round-trip at a time — this runs on
// every Drive/Gmail sync, so serial pagination was real added latency on a
// hot path for any user with more than 1000 invoices.
const SEEN_FILES_PAGE_SIZE = 1000;
const getSeenFilenames = async userId => {
  const baseFilename = s => s?.replace(/\s*\(page \d+\)$/i, '').trim().toLowerCase() || '';
  const seen = new Set();

  // .order('id') keeps page boundaries stable across separate .range() calls —
  // without it Postgres/PostgREST gives no ordering guarantee, and a
  // concurrent insert for this user (e.g. a WhatsApp webhook landing while
  // this Drive/Gmail sync runs) could shift a row across a page boundary.
  const query = () => supabase
    .from('invoices')
    .select('source_file', { count: 'exact' })
    .eq('user_id', userId)
    .order('id');

  const first = await query().range(0, SEEN_FILES_PAGE_SIZE - 1);
  if (first.error) { console.error('[sync] seen-filenames fetch failed:', first.error.message); return seen; }
  (first.data || []).forEach(row => { const b = baseFilename(row.source_file); if (b) seen.add(b); });

  const total = first.count ?? (first.data || []).length;
  const remainingPages = Math.max(0, Math.ceil(total / SEEN_FILES_PAGE_SIZE) - 1);
  if (remainingPages > 0) {
    const pages = await Promise.all(
      Array.from({ length: remainingPages }, (_, i) => {
        const from = (i + 1) * SEEN_FILES_PAGE_SIZE;
        return query().range(from, from + SEEN_FILES_PAGE_SIZE - 1);
      })
    );
    for (const page of pages) {
      if (page.error) { console.error('[sync] seen-filenames fetch failed:', page.error.message); continue; }
      (page.data || []).forEach(row => { const b = baseFilename(row.source_file); if (b) seen.add(b); });
    }
  }
  return seen;
};
exports.getSeenFilenames = getSeenFilenames;

// Drive pre-filter keyed by Drive file ID, not filename. The filename-only
// filter (across ALL sources) skipped a different invoice that happened to share
// a name with something already imported — e.g. two suppliers' "invoice.pdf",
// or a Gmail attachment and a Drive file. Rows imported before drive_file_id was
// recorded fall back to filename, limited to Drive rows only.
const getSeenDriveSources = async userId => {
  const baseFilename = s => s?.replace(/\s*\(page \d+\)$/i, '').trim().toLowerCase() || '';
  const ids = new Set(), legacyNames = new Set();
  const query = () => supabase.from('invoices')
    .select('source_file,sync_source,sync_source_meta', { count: 'exact' })
    .eq('user_id', userId).eq('sync_source', 'google_drive').order('id');
  const add = rows => (rows || []).forEach(r => {
    const id = r.sync_source_meta?.drive_file_id;
    if (id) ids.add(id);
    else { const b = baseFilename(r.source_file); if (b) legacyNames.add(b); }
  });
  const first = await query().range(0, SEEN_FILES_PAGE_SIZE - 1);
  if (first.error) { console.error('[sync] seen-drive fetch failed:', first.error.message); return { ids, legacyNames, done: new Set() }; }
  add(first.data);
  const total = first.count ?? (first.data || []).length;
  const remainingPages = Math.max(0, Math.ceil(total / SEEN_FILES_PAGE_SIZE) - 1);
  const pages = await Promise.all(Array.from({ length: remainingPages }, (_, i) => {
    const from = (i + 1) * SEEN_FILES_PAGE_SIZE;
    return query().range(from, from + SEEN_FILES_PAGE_SIZE - 1);
  }));
  for (const page of pages) {
    if (page.error) { console.error('[sync] seen-drive fetch failed:', page.error.message); continue; }
    add(page.data);
  }
  return { ids, legacyNames, done: await getDoneDriveFiles(userId) };
};
// Every Gmail-sourced invoice's sync_source_meta, paginated past PostgREST's
// 1000-row cap (rows past it were treated as unseen and re-downloaded).
const getImportedGmailRows = async userId => {
  const rows = [];
  for (let from = 0; ; from += SEEN_FILES_PAGE_SIZE) {
    const { data, error } = await supabase.from('invoices')
      .select('sync_source_meta')
      .eq('user_id', userId).eq('sync_source', 'gmail')
      .order('id')
      .range(from, from + SEEN_FILES_PAGE_SIZE - 1);
    if (error) { console.error('[sync] seen-gmail fetch failed:', error.message); break; }
    rows.push(...(data || []));
    if (!data || data.length < SEEN_FILES_PAGE_SIZE) break;
  }
  return rows;
};
exports.getImportedGmailRows = getImportedGmailRows;
// A Drive file that was read but produced no invoice and has nothing left to
// retry (not an invoice, unsupported type, unreadable amount, failures used
// up). Folder syncs list the whole folder every run, so without this marker
// such files were downloaded and OCR'd again on every sync. Keyed by
// modifiedTime too: an edited file is read again.
const driveDoneKey = file => `drive:${file.id}:${file.modifiedTime || ''}`;
const markDriveFileDone = (integrationId, userId, file) =>
  logSyncEvent(integrationId, userId, 'file_done', { source_file: driveDoneKey(file) });
const getDoneDriveFiles = async userId => {
  const keys = new Set();
  for (let from = 0; ; from += SEEN_FILES_PAGE_SIZE) {
    const { data, error } = await supabase.from('sync_events').select('source_file')
      .eq('user_id', userId).eq('event_type', 'file_done')
      .order('id').range(from, from + SEEN_FILES_PAGE_SIZE - 1);
    if (error) { console.error('[sync] done-drive fetch failed:', error.message); break; }
    for (const e of data || []) if (e.source_file) keys.add(e.source_file);
    if (!data || data.length < SEEN_FILES_PAGE_SIZE) break;
  }
  return keys;
};
const isSeenDriveFile = (seen, file) =>
  seen.ids.has(file.id) || seen.legacyNames.has(String(file.name || '').toLowerCase()) || Boolean(seen.done?.has(driveDoneKey(file)));
exports.markDriveFileDone = markDriveFileDone;
exports.driveDoneKey = driveDoneKey;
exports.getSeenDriveSources = getSeenDriveSources;
exports.isSeenDriveFile = isSeenDriveFile;

// ─── Google OAuth2 client ────────────────────────────────────────────────────

const makeOAuth2 = credentials => {
  const c = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI,
  );
  c.setCredentials(credentials);
  // Persist refreshed tokens back to DB automatically
  c.on('tokens', async tokens => {
    await supabase
      .from('integrations')
      .update({ credentials: mergeTokenUpdate(credentials, tokens) })
      .eq('user_id', credentials._userId)
      .eq('type', credentials._type);
  });
  return c;
};

// ─── Drive recursive folder collection ───────────────────────────────────────

const collectFolderTree = async (drive, rootId) => {
  const ids   = [rootId];
  const queue = [rootId];
  while (queue.length) {
    const parent = queue.shift();
    try {
      const { data: { files: subs = [] } } = await drive.files.list({
        q:        `'${parent}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`,
        fields:   'files(id)',
        pageSize: 100,
      });
      for (const f of subs) {
        if (ids.length >= 50) break;
        ids.push(f.id);
        queue.push(f.id);
      }
    } catch { break; }
  }
  return ids;
};

// ─── Lookback helper ─────────────────────────────────────────────────────────

const computeCutoff = (lastSync, lookbackDays) => {
  if (lookbackDays === -1) return null;                                    // all time
  if (lookbackDays > 0) {
    // Fixed rolling window: always search the last N days, independent of lastSync.
    // This ensures "Last 30 days" always scans 30 days back even if we just synced.
    return new Date(Date.now() - lookbackDays * 86_400_000).toISOString();
  }
  return lastSync ? new Date(lastSync).toISOString() : null;              // since last_sync
};

// ─── Listing pagination ──────────────────────────────────────────────────────
// Safety ceilings so a listing loop can't run away on a pathological account;
// comfortably above realistic folder/inbox sizes while still bounded.

const DRIVE_LIST_PAGE_SIZE  = 200;
const DRIVE_LIST_MAX_PAGES  = 10;   // up to 2000 files listed per run
const DRIVE_PROCESS_PER_RUN = 50;   // matches the previous default cap; overflow hands off to sync_jobs

const GMAIL_LIST_PAGE_SIZE = 200;
const GMAIL_LIST_MAX_PAGES = 25;    // up to 5000 message ids listed per run (ids only — cheap)
const GMAIL_PROCESS_PER_RUN = 50;   // mirrors DRIVE_PROCESS_PER_RUN; overflow hands off to sync_jobs

// `truncated: true` means MAX_PAGES was exhausted while the API still had a
// nextPageToken — a genuine ceiling hit (real backlog beyond what one run
// lists), not just "ran out of results". `false` covers both a normal
// early-break and a last page that happens to end exactly at the cap.
const listAllDriveFiles = async (drive, conditions) => {
  const files = [];
  let pageToken;
  for (let page = 0; page < DRIVE_LIST_MAX_PAGES; page++) {
    const { data } = await drive.files.list({
      q:        conditions,
      fields:   'nextPageToken, files(id,name,mimeType,modifiedTime)',
      orderBy:  'modifiedTime desc',   // newest first, so a capped listing can continue older (listingBackfill)
      pageSize: DRIVE_LIST_PAGE_SIZE,
      pageToken,
    });
    files.push(...(data.files || []));
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  const oldestMs = files.length ? Date.parse(files[files.length - 1].modifiedTime) : NaN;
  return { files, truncated: Boolean(pageToken), oldestMs };
};

// internalDate (ms) of the oldest message listed — where the next run of a
// capped listing continues from. NaN when it can't be read.
const gmailOldestMs = async (gmail, messages) => {
  const last = messages[messages.length - 1];
  if (!last) return NaN;
  try {
    const { data } = await gmail.users.messages.get({ userId: 'me', id: last.id, format: 'minimal', fields: 'internalDate' });
    return Number(data?.internalDate);
  } catch (err) {
    console.error('[sync:gmail] oldest message date lookup failed:', err.message);
    return NaN;
  }
};

// Stores the backlog marker (listingBackfill) on the integration's config.
// Re-reads config first so a concurrent settings change isn't overwritten.
const saveListingBackfill = async (integration, userId, next) => {
  if (JSON.stringify(integration.config?.listing_backfill ?? null) === JSON.stringify(next ?? null)) return;
  const { data } = await supabase.from('integrations').select('config')
    .eq('id', integration.id).eq('user_id', userId).maybeSingle();
  const { error } = await supabase.from('integrations')
    .update({ config: { ...(data?.config || integration.config || {}), listing_backfill: next ?? null } })
    .eq('id', integration.id).eq('user_id', userId);
  if (error) console.error('[sync] failed to save listing backfill marker:', error.message);
};

// Drive listing conditions. A folder-scoped integration lists the whole
// folder (not only files modified since last_sync): a file dropped or moved
// into the folder keeps its old modifiedTime — e.g. a scan from last month,
// or files copied in by Drive for desktop — and the modifiedTime cutoff hid it
// forever. Already-imported files are skipped by Drive file id, without
// download. A user-chosen lookback window still applies.
const driveListConditions = async (drive, integration) => {
  const folderId = integration.config?.folder_id;
  if (folderId && !isDriveId(folderId)) throw new Error('Invalid folder_id in integration config');
  const lookback  = integration.config?.lookback_days ?? 0;
  const cutoffISO = folderId && lookback === 0 ? null : computeCutoff(integration.last_sync, lookback);
  let folderCond = null;
  if (folderId) {
    const allFolderIds = await collectFolderTree(drive, folderId);
    console.log(`[sync:drive] searching ${allFolderIds.length} folder(s) recursively`);
    folderCond = `(${allFolderIds.map(id => `'${id}' in parents`).join(' or ')})`;
  }
  const conditions = [
    folderCond,
    "(mimeType='application/pdf' or mimeType='image/jpeg' or mimeType='image/png' or mimeType='image/gif' or mimeType='image/webp')",
    cutoffISO ? `modifiedTime > '${cutoffISO}'` : null,
    driveBeforeCond(integration.config?.listing_backfill),
    'trashed = false',
  ].filter(Boolean).join(' and ');
  return { conditions, folderId, cutoffISO };
};
exports.driveListConditions = driveListConditions;

const listAllGmailMessages = async (gmail, q) => {
  const messages = [];
  let pageToken;
  for (let page = 0; page < GMAIL_LIST_MAX_PAGES; page++) {
    const { data } = await gmail.users.messages.list({
      userId: 'me', q, maxResults: GMAIL_LIST_PAGE_SIZE, pageToken,
    });
    messages.push(...(data.messages || []));
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  return { messages, truncated: Boolean(pageToken) };
};

// Splits Gmail messages into ones still needing download/OCR vs. ones already
// represented by an invoice from a prior sync (matched by Gmail message id,
// stored in invoices.sync_source_meta.message_id — see processFile's syncMeta).
// A message with an invoice already imported used to count as fully seen —
// if a second attachment of that message failed (OCR/save error), it was never
// retried. `incompleteIds` (getIncompleteGmailMessages) are processed again;
// attachments already imported are skipped by file hash, without OCR.
const partitionSeenGmailMessages = (messages, importedRows, incompleteIds = new Set()) => {
  const seenMessageIds = new Set(
    (importedRows || []).map(r => r.sync_source_meta?.message_id).filter(Boolean)
  );
  const toProcess   = [];
  const skippedIds  = [];
  for (const msg of messages) {
    if (seenMessageIds.has(msg.id) && !incompleteIds.has(msg.id)) skippedIds.push(msg.id);
    else toProcess.push(incompleteIds.has(msg.id) ? { ...msg, retry: true } : msg);
  }
  return { toProcess, skippedIds };
};

// Gmail message ids whose last processing left an attachment failed
// (message_incomplete) and that have attempts left. A later clean pass logs
// message_complete, which ends the retry.
const getIncompleteGmailMessages = async userId => {
  const state = new Map(); // id → { failures, last }
  for (let from = 0; ; from += SEEN_FILES_PAGE_SIZE) {
    const { data, error } = await supabase.from('sync_events')
      .select('event_type, source_file')
      .eq('user_id', userId)
      .in('event_type', ['message_incomplete', 'message_complete'])
      .order('created_at').order('id')
      .range(from, from + SEEN_FILES_PAGE_SIZE - 1);
    if (error) { console.error('[sync] incomplete-gmail fetch failed:', error.message); break; }
    for (const e of data || []) {
      const id = String(e.source_file || '').replace(/^msg:/, '');
      if (!id) continue;
      const st = state.get(id) || { failures: 0, last: null };
      if (e.event_type === 'message_incomplete') st.failures++;
      st.last = e.event_type;
      state.set(id, st);
    }
    if (!data || data.length < SEEN_FILES_PAGE_SIZE) break;
  }
  const ids = new Set();
  for (const [id, st] of state) if (st.last === 'message_incomplete' && st.failures < MAX_ITEM_ATTEMPTS) ids.add(id);
  return ids;
};
exports.getIncompleteGmailMessages = getIncompleteGmailMessages;
exports.partitionSeenGmailMessages = partitionSeenGmailMessages;

// ─── Google Drive sync ───────────────────────────────────────────────────────

exports.syncGoogleDrive = async (integration, userId) => {
  // A previous run may have handed off overflow files to sync_jobs (see below);
  // let that finish (picked up by cron's stale-job resume) before starting a new discovery.
  const { data: activeJob } = await supabase
    .from('sync_jobs')
    .select('id')
    .eq('integration_id', integration.id)
    .in('status', ['pending', 'running'])
    .maybeSingle();
  if (activeJob) {
    console.log(`[sync:drive] sync_jobs ${activeJob.id} still in progress for integration ${integration.id}; skipping this run`);
    return { added: 0, skipped: 0, filesFound: 0, errors: 0, blocked: 'active_job', jobId: activeJob.id };
  }

  const auth  = makeOAuth2({ ...integration.credentials, _userId: userId, _type: 'google_drive' });
  const drive = google.drive({ version: 'v3', auth });

  const runStartedAt = new Date();
  const prevBackfill = integration.config?.listing_backfill || null;
  const { conditions, folderId, cutoffISO } = await driveListConditions(drive, integration);
  console.log(`[sync:drive] cutoff=${cutoffISO || 'none'} backfill=${prevBackfill ? 'yes' : 'no'} user=${userId}`);

  const { files, truncated, oldestMs } = await listAllDriveFiles(drive, conditions);
  if (truncated) {
    console.error(`[sync:drive] listing truncated at ${DRIVE_LIST_MAX_PAGES * DRIVE_LIST_PAGE_SIZE} files for user ${userId} — more files remain unlisted this run`);
    logSyncEvent(integration.id, userId, 'listing_truncated', { source_file: `cap:${DRIVE_LIST_MAX_PAGES * DRIVE_LIST_PAGE_SIZE}` });
  }

  console.log(`[sync:drive] ${files.length} file(s) found for user ${userId}`);

  const suppliers = await getSuppliers(userId);
  const seenFiles = await getSeenDriveSources(userId);
  let added = 0, skipped = 0, errors = 0;

  // Process files in parallel batches to avoid sequential Claude API bottleneck
  const CONCURRENCY = 3;
  const filesToProcess = files.filter(file => {
    if (isSeenDriveFile(seenFiles, file)) {
      // Not logged as an event: folder syncs list every file on every run, so
      // this fired once per imported file per sync and buried real failures.
      skipped++;
      return false;
    }
    return true;
  });

  // Bound synchronous downloads+OCR per run to stay well under the 60s function
  // limit; anything beyond that hands off to sync_jobs (same contract the manual
  // Drive-sync job path already uses), resumed by cron's stale-job pickup.
  const toProcessNow = filesToProcess.slice(0, DRIVE_PROCESS_PER_RUN);
  const leftover      = filesToProcess.slice(DRIVE_PROCESS_PER_RUN);

  for (let i = 0; i < toProcessNow.length; i += CONCURRENCY) {
    const batch = toProcessNow.slice(i, i + CONCURRENCY);
    const batchResults = await Promise.all(batch.map(async file => {
      try {
        const resp   = await drive.files.get({ fileId: file.id, alt: 'media' }, { responseType: 'arraybuffer' });
        const buffer = Buffer.from(resp.data);
        const { saved, skipped: contentSkipped, failed = 0 } = await processFile(
          buffer, file.name, file.mimeType, userId, suppliers,
          integration.id, 'google_drive', { folder_id: folderId, drive_file_id: file.id },
        );
        errors += failed;
        if (!saved.length && !failed) markDriveFileDone(integration.id, userId, file);
        return { file, saved, contentSkipped };
      } catch (err) {
        if (await isRetryableFailure(userId, 'download_failed', 'source_file', file.name)) errors++;
        else markDriveFileDone(integration.id, userId, file);
        console.error(`[sync:drive] ${file.name}:`, err.message);
        logSyncEvent(integration.id, userId, 'download_failed', { source_file: file.name, error_message: err.message });
        return { file, saved: [], contentSkipped: 0 };
      }
    }));

    for (const { file, saved, contentSkipped } of batchResults) {
      added += saved.length;
      skipped += contentSkipped;
      if (saved.length) seenFiles.ids.add(file.id);
    }
  }

  const backfill = advanceBackfill({ prev: prevBackfill, truncated, oldestMs, runStartedAt, errors });
  if (backfill.stuck) {
    console.error(`[sync:drive] listing backlog did not advance for user ${userId}; stepping past the tied timestamp`);
    logSyncEvent(integration.id, userId, 'listing_truncated', { source_file: `tied:${oldestMs}` });
  }

  if (leftover.length) {
    const meta = jobMetaFor({ truncated, prev: prevBackfill, cursorAt: backfill.cursorAt });
    const { error: jobErr } = await insertSyncJob({
      integration_id: integration.id,
      user_id:        userId,
      status:         'pending',
      file_list:      leftover,
      total_files:    leftover.length,
      ...(meta ? { meta } : {}),
    });
    if (jobErr) console.error('[sync:drive] failed to hand off leftover files to sync_jobs:', jobErr.message);
    else console.log(`[sync:drive] ${leftover.length} file(s) handed off to sync_jobs for continuation`);
  }
  await saveListingBackfill(integration, userId, backfill.next);

  return { added, skipped, filesFound: files.length, errors, truncated: (truncated || backfill.hold) || undefined, cursorAt: backfill.cursorAt || undefined };
};

// ─── Gmail sync ──────────────────────────────────────────────────────────────


// Effective media type for a Gmail part: many mailers send PDFs as
// application/octet-stream — trust a .pdf extension in that case.
const gmailPartMediaType = p => {
  const mt = String(p.mimeType || '').toLowerCase();
  // Generic types: trust the extension (PDFs, and photos sent as octet-stream).
  if (['application/octet-stream', '', 'application/x-pdf', 'application/acrobat', 'binary/octet-stream'].includes(mt)) {
    const ext = (String(p.filename || '').match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
    const byExt = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic' }[ext];
    if (byExt) return byExt;
  }
  if (mt === 'application/x-pdf') return 'application/pdf';
  return mt === 'image/jpg' || mt === 'image/pjpeg' ? 'image/jpeg' : mt;
};

// Inline images (signature logos, social icons — Content-Disposition: inline
// or a Content-ID) are part of the email body, not invoices. OCR'ing them
// produced ₪0 junk rows that also consumed the plan quota.
const isInlinePart = p => (p.headers || []).some(h => {
  const name = String(h.name || '').toLowerCase();
  return (name === 'content-disposition' && /^\s*inline/i.test(h.value || '')) ||
         (name === 'content-id' && !/\.pdf$/i.test(p.filename || ''));
});

const collectGmailAttachmentParts = payload => {
  const result = [];
  const walk = p => {
    const mt = gmailPartMediaType(p);
    if (p.filename && (mt === 'application/pdf' || mt.startsWith('image/')) && !(mt.startsWith('image/') && isInlinePart(p))) result.push(p);
    (p.parts || []).forEach(walk);
  };
  walk(payload || {});
  return result;
};

// Fetches one Gmail message plus its attachments and runs them through the OCR
// pipeline. Shared by syncGmail (live discovery) and processGmailMessageBatch
// (sync_jobs resume) so both paths handle a message identically.
const processGmailMessage = async (gmail, msg, userId, suppliers, integration) => {
  const { data: message } = await gmail.users.messages.get({ userId: 'me', id: msg.id, format: 'full' });
  const parts = collectGmailAttachmentParts(message.payload);
  const saved = [];
  let skipped = 0, failed = 0;
  for (const part of parts) {
    if (!part.body?.attachmentId) continue;
    const { data: att } = await gmail.users.messages.attachments.get({
      userId: 'me', messageId: msg.id, id: part.body.attachmentId,
    });
    const buffer = Buffer.from(att.data, 'base64url');
    const { saved: partSaved, skipped: contentSkipped, failed: partFailed = 0 } = await processFile(
      buffer, part.filename, gmailPartMediaType(part), userId, suppliers,
      integration.id, 'gmail', { message_id: msg.id, thread_id: message.threadId },
    );
    saved.push(...partSaved);
    skipped += contentSkipped;
    failed += partFailed;
  }
  if (failed > 0) logSyncEvent(integration.id, userId, 'message_incomplete', { source_file: `msg:${msg.id}` });
  else if (msg.retry) logSyncEvent(integration.id, userId, 'message_complete', { source_file: `msg:${msg.id}` });
  return { saved, skipped, failed };
};

exports.syncGmail = async (integration, userId) => {
  // A previous run may have handed off overflow messages to sync_jobs (see below);
  // let that finish (picked up by cron's stale-job resume) before starting a new
  // discovery — mirrors syncGoogleDrive's active-job guard.
  const { data: activeJob } = await supabase
    .from('sync_jobs')
    .select('id')
    .eq('integration_id', integration.id)
    .eq('type', 'gmail')
    .in('status', ['pending', 'running'])
    .maybeSingle();
  if (activeJob) {
    console.log(`[sync:gmail] sync_jobs ${activeJob.id} still in progress for integration ${integration.id}; skipping this run`);
    return { added: 0, skipped: 0, filesFound: 0, errors: 0, blocked: 'active_job', jobId: activeJob.id };
  }

  const auth  = makeOAuth2({ ...integration.credentials, _userId: userId, _type: 'gmail' });
  const gmail = google.gmail({ version: 'v1', auth });

  const lookback   = integration.config?.lookback_days ?? 0;
  const cutoffISO  = computeCutoff(integration.last_sync, lookback);
  const lastSync   = cutoffISO ? Math.floor(new Date(cutoffISO).getTime() / 1000) : null;

  const labelNames = (integration.config?.label_names || [])
    .map(n => n.toLowerCase().replace(/\s+/g, '-'));
  const fromFilter = integration.config?.filters?.from    || '';
  const subjFilter = integration.config?.filters?.subject || '';

  const runStartedAt = new Date();
  const prevBackfill = integration.config?.listing_backfill || null;
  const parts = ['has:attachment'];
  if (lastSync)              parts.push(`after:${lastSync}`);
  if (gmailBeforeTerm(prevBackfill)) parts.push(gmailBeforeTerm(prevBackfill));
  if (fromFilter)            parts.push(`from:${fromFilter}`);
  if (subjFilter)            parts.push(`subject:${subjFilter}`);
  if (labelNames.length === 1) {
    parts.push(`label:${labelNames[0]}`);
  } else if (labelNames.length > 1) {
    parts.push(`{${labelNames.map(n => `label:${n}`).join(' ')}}`);
  }
  const q = parts.join(' ');

  console.log(`[sync:gmail] query: ${q}`);
  const { messages, truncated } = await listAllGmailMessages(gmail, q);
  if (truncated) {
    console.error(`[sync:gmail] listing truncated at ${GMAIL_LIST_MAX_PAGES * GMAIL_LIST_PAGE_SIZE} messages for user ${userId} — more messages remain unlisted this run`);
    logSyncEvent(integration.id, userId, 'listing_truncated', { source_file: `cap:${GMAIL_LIST_MAX_PAGES * GMAIL_LIST_PAGE_SIZE}` });
  }

  console.log(`[sync:gmail] ${messages.length} message(s) for user ${userId}`);

  const suppliers = await getSuppliers(userId);

  // Pre-filter: skip messages already represented by an invoice from a prior sync
  // (e.g. a "resync" that clears last_sync) — mirrors syncGoogleDrive's seenFiles
  // filter so re-running a sync with no new mail doesn't re-pay for OCR.
  const [importedRows, incompleteIds] = await Promise.all([getImportedGmailRows(userId), getIncompleteGmailMessages(userId)]);
  const { toProcess, skippedIds } = partitionSeenGmailMessages(messages, importedRows, incompleteIds);
  skippedIds.forEach(id => {
    console.log(`[sync:gmail] skipping already-imported message: ${id}`);
    logSyncEvent(integration.id, userId, 'dedup_skipped', { source_file: `msg:${id}` });
  });

  let added = 0, skipped = skippedIds.length, errors = 0;

  // Bound synchronous processing per run to stay well under the 60s function
  // limit; anything beyond that hands off to sync_jobs (same contract Drive
  // already uses), resumed by cron's stale-job pickup.
  const toProcessNow = toProcess.slice(0, GMAIL_PROCESS_PER_RUN);
  const leftover      = toProcess.slice(GMAIL_PROCESS_PER_RUN);

  const CONCURRENCY = 3;
  for (let i = 0; i < toProcessNow.length; i += CONCURRENCY) {
    if (await isCancelRequested(integration.id, userId)) {
      return { added, skipped, filesFound: messages.length, errors, cancelled: true };
    }
    const batch = toProcessNow.slice(i, i + CONCURRENCY);
    const batchResults = await Promise.all(batch.map(async msg => {
      try {
        return await processGmailMessage(gmail, msg, userId, suppliers, integration);
      } catch (err) {
        if (await isRetryableFailure(userId, 'download_failed', 'source_file', `msg:${msg.id}`)) errors++;
        console.error(`[sync:gmail] msg ${msg.id}:`, err.message);
        logSyncEvent(integration.id, userId, 'download_failed', { source_file: `msg:${msg.id}`, error_message: err.message });
        return { saved: [], skipped: 0 };
      }
    }));
    for (const { saved, skipped: contentSkipped, failed = 0 } of batchResults) {
      added += saved.length;
      skipped += contentSkipped;
      errors += failed;
    }
  }

  const oldestMs = truncated ? await gmailOldestMs(gmail, messages) : NaN;
  const backfill = advanceBackfill({ prev: prevBackfill, truncated, oldestMs, runStartedAt, errors });
  if (backfill.stuck) {
    console.error(`[sync:gmail] listing backlog did not advance for user ${userId}; stepping past the tied timestamp`);
    logSyncEvent(integration.id, userId, 'listing_truncated', { source_file: `tied:${oldestMs}` });
  }

  if (leftover.length) {
    const meta = jobMetaFor({ truncated, prev: prevBackfill, cursorAt: backfill.cursorAt });
    const { error: jobErr } = await insertSyncJob({
      integration_id: integration.id,
      user_id:        userId,
      type:           'gmail',
      status:         'pending',
      file_list:      leftover.map(m => (m.retry ? { id: m.id, retry: true } : { id: m.id })),
      total_files:    leftover.length,
      ...(meta ? { meta } : {}),
    });
    if (jobErr) console.error('[sync:gmail] failed to hand off leftover messages to sync_jobs:', jobErr.message);
    else console.log(`[sync:gmail] ${leftover.length} message(s) handed off to sync_jobs for continuation`);
  }

  await saveListingBackfill(integration, userId, backfill.next);

  return { added, skipped, filesFound: messages.length, errors, truncated: (truncated || backfill.hold) || undefined, cursorAt: backfill.cursorAt || undefined };
};

// Resumes a chunked Gmail sync_jobs row — mirrors processGoogleDriveFileBatch's
// contract ({results, skipped, errors}) so cron's stale-job resume can treat
// both job types the same way beyond picking which batch fn to call.
exports.processGmailMessageBatch = async (integration, userId, messages) => {
  const auth  = makeOAuth2({ ...integration.credentials, _userId: userId, _type: 'gmail' });
  const gmail = google.gmail({ version: 'v1', auth });
  const suppliers = await getSuppliers(userId);

  const results = [];
  let errors = 0, skipped = 0;

  const CONCURRENCY = 3;
  for (let i = 0; i < messages.length; i += CONCURRENCY) {
    const chunk = messages.slice(i, i + CONCURRENCY);
    await Promise.all(chunk.map(async msg => {
      try {
        const { saved, skipped: contentSkipped, failed = 0 } = await processGmailMessage(gmail, msg, userId, suppliers, integration);
        results.push(...saved);
        skipped += contentSkipped;
        errors += failed;
      } catch (err) {
        if (await isRetryableFailure(userId, 'download_failed', 'source_file', `msg:${msg.id}`)) errors++;
        console.error(`[sync:gmail:batch] msg ${msg.id}:`, err.message);
        logSyncEvent(integration.id, userId, 'download_failed', { source_file: `msg:${msg.id}`, error_message: err.message });
      }
    }));
  }

  return { results, skipped, errors };
};

// ─── Green Invoice (חשבונית ירוקה) sync ─────────────────────────────────────

// Green Invoice returns a JSON error body on 4xx/5xx (e.g. {"errorCode":..., "message":"..."})
// — surface that instead of just the bare status code so a failure is actually diagnosable
// from the error_message the UI shows, not just "failed: 405".
const greenInvoiceErrorDetail = async res => {
  try {
    const body = await res.json();
    return body?.message || body?.errorMessage || JSON.stringify(body);
  } catch { return res.status; }
};

const GI_PAGE_SIZE = 100;
const GI_MAX_PAGES = 50;
const GI_BACKDATE_WINDOW_DAYS = 60;

// Already imported? Each Green Invoice expense has a stable id (stored as
// source_file `green_invoice_<id>`). Without this check, expenses with no
// number were fuzzy-matched and re-imported as "possible duplicate" on every
// sync with a rolling lookback.
// All green_invoice_<id> source_files already imported for this user, in one
// paginated pass — a per-expense lookup made thousands of serial queries per
// run and could exceed the 60s function limit.
const getImportedGreenInvoiceIds = async userId => {
  const ids = new Set();
  for (let from = 0; ; from += SEEN_FILES_PAGE_SIZE) {
    const { data, error } = await supabase.from('invoices').select('source_file')
      .eq('user_id', userId).eq('sync_source', 'green_invoice')
      .order('id').range(from, from + SEEN_FILES_PAGE_SIZE - 1);
    if (error) throw new Error(`Green Invoice imported-id lookup failed: ${error.message}`);
    (data || []).forEach(r => { if (r.source_file) ids.add(r.source_file); });
    if (!data || data.length < SEEN_FILES_PAGE_SIZE) break;
  }
  return ids;
};
exports.getImportedGreenInvoiceIds = getImportedGreenInvoiceIds;

const greenInvoiceAlreadyImported = async (userId, docId) => {
  const { data } = await supabase.from('invoices').select('id')
    .eq('user_id', userId).eq('source_file', `green_invoice_${docId}`).limit(1);
  return Boolean(data?.length);
};
exports.greenInvoiceAlreadyImported = greenInvoiceAlreadyImported;

exports.syncGreenInvoice = async (integration, userId) => {
  const { apiKey, apiSecret } = integration.credentials || {};
  if (!apiKey || !apiSecret) throw new Error('Green Invoice credentials not set');

  const authRes = await fetch('https://api.greeninvoice.co.il/api/v1/account/token', {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ id: apiKey, secret: apiSecret }),
  });
  if (!authRes.ok) throw new Error(`Green Invoice auth failed: ${await greenInvoiceErrorDetail(authRes)}`);
  const { token } = await authRes.json();

  // Green Invoice's Documents API only returns documents this account ISSUES (invoices/receipts
  // sent to ITS OWN clients) — there's no "incoming supplier invoice" document type there.
  // Expenses is the resource for money owed to suppliers, so that's the correct source here.
  // minAmount/maxAmount are marked required by the API despite being a filter range — pass a
  // wide-open range rather than omit them.
  const lookback  = integration.config?.lookback_days ?? 0;
  const cutoffISO = computeCutoff(integration.last_sync, lookback);
  // fromDate filters on the expense's DOCUMENT date, not when it was entered, so
  // an expense a bookkeeper enters today for a 2-week-old document fell before
  // the last_sync cutoff and was never imported. Look back an extra window;
  // already-imported expenses are skipped by green_invoice_id below.
  const fromDate  = cutoffISO
    ? new Date(new Date(cutoffISO).getTime() - GI_BACKDATE_WINDOW_DAYS * 86_400_000).toISOString().split('T')[0]
    : null;

  // Paginated: only page 1 (100 items) was ever fetched — a larger backlog
  // silently lost everything after the first 100.
  const items = [];
  for (let page = 1; page <= GI_MAX_PAGES; page++) {
    const docsRes = await fetch('https://api.greeninvoice.co.il/api/v1/expenses/search', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body:    JSON.stringify({
        ...(fromDate ? { fromDate } : {}),
        minAmount: 0,
        maxAmount: Number.MAX_SAFE_INTEGER,
        page,
        pageSize:  GI_PAGE_SIZE,
      }),
    });
    if (!docsRes.ok) throw new Error(`Green Invoice expenses fetch failed: ${await greenInvoiceErrorDetail(docsRes)}`);
    const body = await docsRes.json();
    const pageItems = body.items || [];
    items.push(...pageItems);
    const totalPages = Number(body.pages) || null;
    if (pageItems.length < GI_PAGE_SIZE || (totalPages && page >= totalPages)) break;
  }

  const suppliers = await getSuppliers(userId);
  let added = 0, skipped = 0, errors = 0;

  const importedIds = await getImportedGreenInvoiceIds(userId);
  for (let idx = 0; idx < items.length; idx++) {
    const doc = items[idx];
    if (doc.id != null && importedIds.has(`green_invoice_${doc.id}`)) {
      skipped++;
      continue;
    }
    // Checked per NEW expense (already-imported ones cost nothing above).
    if (await isCancelRequested(integration.id, userId)) {
      return { added, skipped, filesFound: items.length, errors, cancelled: true };
    }
    const supplierName = doc.supplier?.name || '';
    const { sup }      = await resolveSyncSupplier(supplierName, suppliers, userId);
    const invoiceDate  = doc.date ? doc.date.split('T')[0] : '';
    const dueDate      = doc.dueDate ? doc.dueDate.split('T')[0]
                         : (sup ? calcDueDate(invoiceDate, sup.terms) : null);

    const candidate = {
      user_id:          userId,
      supplier:         sup?.name || supplierName || 'Unknown supplier',
      invoice_no:       (doc.number?.toString() || '').trim(),
      invoice_date:     invoiceDate,
      amount:           doc.amount ?? 0,
      due_date:         dueDate || '',
      status:           'Unpaid',
      notes:            'Imported from Green Invoice',
      source_file:      `green_invoice_${doc.id}`,
      sync_source:      'green_invoice',
      sync_source_meta: { green_invoice_id: doc.id },
      sync_timestamp:   new Date().toISOString(),
      // No file is stored for Green Invoice rows; the column defaults to
      // 'present', which claimed an attachment that doesn't exist.
      attachment_status: 'missing',
    };
    const giCurrency = normalizeCurrency(doc.currency);
    if (giCurrency) candidate.currency = giCurrency;

    const dbMatches = await findDuplicateCandidates(userId, candidate);
    const dbMatch = classifyDuplicateMatch(candidate, dbMatches);
    if (dbMatch === 'exact') {
      logSyncEvent(integration.id, userId, 'dedup_skipped', { source_file: candidate.source_file });
      skipped++;
      continue;
    }
    // Fuzzy-only match — import rather than silently drop it (CASH-13); flag for review.
    if (dbMatch === 'fuzzy') {
      candidate.notes += ' — Possible duplicate: same supplier, amount, and date as an existing invoice, but no invoice number to confirm. Please review.';
      logSyncEvent(integration.id, userId, 'possible_duplicate_imported', { source_file: candidate.source_file });
    }
    const { data, error } = await insertInvoiceRow(candidate);
    if (!error && data) {
      logSyncEvent(integration.id, userId, 'saved', { source_file: candidate.source_file, invoice_id: data.id });
      added++;
    } else if (isUniqueViolation(error)) {
      logSyncEvent(integration.id, userId, 'dedup_skipped', { source_file: candidate.source_file });
      skipped++;
    } else if (error) {
      console.error(`[sync] green_invoice save failed for ${candidate.source_file}:`, error.message);
      logSyncEvent(integration.id, userId, 'ocr_failed', { source_file: candidate.source_file, error_message: error.message });
      errors++;
    }
  }

  return { added, skipped, filesFound: items.length, errors };
};

// ─── Chunked Drive sync helpers (used by job-based background sync) ──────────

// Step 1: discover which files need processing (fast — no downloads, no Claude calls)
exports.discoverGoogleDriveFiles = async (integration, userId) => {
  const auth  = makeOAuth2({ ...integration.credentials, _userId: userId, _type: 'google_drive' });
  const drive = google.drive({ version: 'v3', auth });

  const runStartedAt = new Date();
  const prevBackfill = integration.config?.listing_backfill || null;
  const { conditions } = await driveListConditions(drive, integration);

  // Paginated: the single 50-file list call capped a first sync / resync at 50
  // files, and last_sync then moved past the rest so they were never imported.
  const { files, truncated, oldestMs } = await listAllDriveFiles(drive, conditions);
  if (truncated) logSyncEvent(integration.id, userId, 'listing_truncated', { source_file: `cap:${DRIVE_LIST_MAX_PAGES * DRIVE_LIST_PAGE_SIZE}` });
  // Downloads happen later in the job; its failures hold last_sync there.
  const backfill = advanceBackfill({ prev: prevBackfill, truncated, oldestMs, runStartedAt });
  await saveListingBackfill(integration, userId, backfill.next);

  const seenFiles = await getSeenDriveSources(userId);

  const filesToProcess = files.filter(file => {
    if (isSeenDriveFile(seenFiles, file)) return false;  // no event: see syncGoogleDrive
    return true;
  });

  return { files: filesToProcess, filesFound: files.length, jobMeta: jobMetaFor({ truncated, prev: prevBackfill, cursorAt: backfill.cursorAt }) };
};

// Step 2: download + extract a batch of already-discovered files
exports.processGoogleDriveFileBatch = async (integration, userId, files) => {
  const auth  = makeOAuth2({ ...integration.credentials, _userId: userId, _type: 'google_drive' });
  const drive = google.drive({ version: 'v3', auth });
  const suppliers = await getSuppliers(userId);
  const folderId  = integration.config?.folder_id;

  const results = [];
  let errors = 0, skipped = 0;

  // Bounded concurrency — mirrors the CONCURRENCY=3 batcher in syncGoogleDrive,
  // so this job-based path can't fire unbounded simultaneous Claude calls and
  // trigger a 429 cascade on large batches.
  const CONCURRENCY = 3;
  for (let i = 0; i < files.length; i += CONCURRENCY) {
    const chunk = files.slice(i, i + CONCURRENCY);
    await Promise.all(chunk.map(async file => {
      try {
        const resp   = await drive.files.get({ fileId: file.id, alt: 'media' }, { responseType: 'arraybuffer' });
        const buffer = Buffer.from(resp.data);
        const { saved, skipped: contentSkipped, failed = 0 } = await processFile(
          buffer, file.name, file.mimeType, userId, suppliers,
          integration.id, 'google_drive', { folder_id: folderId, drive_file_id: file.id },
        );
        results.push(...saved);
        skipped += contentSkipped;
        errors += failed;
        if (!saved.length && !failed) markDriveFileDone(integration.id, userId, file);
      } catch (err) {
        if (await isRetryableFailure(userId, 'download_failed', 'source_file', file.name)) errors++;
        else markDriveFileDone(integration.id, userId, file);
        console.error(`[sync:drive:batch] ${file.name}:`, err.message);
        logSyncEvent(integration.id, userId, 'download_failed', { source_file: file.name, error_message: err.message });
      }
    }));
  }

  return { results, skipped, errors };
};

// ─── WhatsApp Business sync ──────────────────────────────────────────────────

exports.processWhatsAppMedia = async (integration, userId, mediaId, filename, mimeType, waMessageId) => {
  const api_token = process.env.WHATSAPP_API_TOKEN;
  if (!api_token) throw new Error('WHATSAPP_API_TOKEN not configured on server');

  // Check idempotency — skip if already processed (sync_source_meta lives on invoices, not sync_events)
  // .limit(1), not .maybeSingle(): a multi-page PDF saves several rows with the
  // same wa_message_id, and maybeSingle() errors on >1 row (data null), which
  // made a Meta webhook retry re-import every page.
  const { data: existingRows, error: idemErr } = await supabase
    .from('invoices')
    .select('id')
    .eq('user_id', userId)
    .contains('sync_source_meta', { wa_message_id: waMessageId })
    .limit(1);
  if (idemErr) throw new Error(`WhatsApp idempotency check failed: ${idemErr.message}`);
  if (existingRows?.length) {
    console.log(`[sync:whatsapp] already processed message ${waMessageId}`);
    return null;
  }

  // Retrieve media URL from WhatsApp Cloud API
  const metaRes = await fetch(`https://graph.facebook.com/v19.0/${mediaId}`, {
    headers: { Authorization: `Bearer ${api_token}` },
  });
  if (!metaRes.ok) throw new Error(`WhatsApp media metadata failed: ${metaRes.status}`);
  const { url: mediaUrl } = await metaRes.json();

  // Download media content
  const mediaRes = await fetch(mediaUrl, {
    headers: { Authorization: `Bearer ${api_token}` },
  });
  if (!mediaRes.ok) throw new Error(`WhatsApp media download failed: ${mediaRes.status}`);
  const buffer = Buffer.from(await mediaRes.arrayBuffer());

  const suppliers = await getSuppliers(userId);

  const { saved: results } = await processFile(
    buffer, filename || `whatsapp_${mediaId}`, mimeType, userId, suppliers,
    integration.id, 'whatsapp', { wa_message_id: waMessageId, media_id: mediaId },
  );

  if (results.length > 0) {
    await supabase.from('integrations').update({
      last_sync:  new Date().toISOString(),
      sync_count: (integration.sync_count || 0) + results.length,
    }).eq('id', integration.id);
  }

  return results;
};

exports.collectGmailAttachmentParts = collectGmailAttachmentParts;
