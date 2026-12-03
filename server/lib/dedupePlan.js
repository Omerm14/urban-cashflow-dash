// Plans the cleanup of invoices that were imported more than once.
//
// Pure: takes the user's invoice rows + saved suppliers, returns groups of
// copies with the row to keep. Nothing is deleted — the route marks the other
// copies with duplicate_of = <kept id>, which hides them and can be undone.
//
// Two tiers:
//  - auto:   same supplier, same invoice number (sameInvoiceByNumber — catches
//            "SI266000658" vs "266000658SI"), same amount, same type. Safe to
//            apply without asking the user.
//  - review: the user confirms first. Same number but a different amount, or no
//            number on one side and the same exact supplier name + amount + date,
//            or a delivery note (SH…) and the invoice for it (deliveryNotePair).
//
// Same supplier = same saved supplier the names match (OCR spells one supplier
// several ways), else the same normalised raw name — mirrors the client's
// supplierGroup. The weak no-number rule uses the raw name only.
const { canonInvoiceNo, supplierKey, sameInvoiceByNumber, isDeliveryNoteNo, deliveryNotePair } = require('./invoiceKey');
const { matchSupplier } = require('./supplierMatch');

const isPaid = r => String(r.status || '').toLowerCase() === 'paid';
const isCredit = r => r.invoice_type === 'credit' || String(r.status || '').toLowerCase() === 'credit';

// Keep-rule: a Paid copy (the user already acted on it) → the tax invoice over
// its delivery note → a copy with the original file → the oldest → lowest id
// (stable).
const isDelivery = r => isDeliveryNoteNo(r.invoice_no);
const keepRank = (a, b) =>
  (isPaid(b) - isPaid(a)) ||
  (isDelivery(a) - isDelivery(b)) ||
  (Boolean(b.attachment_path) - Boolean(a.attachment_path)) ||
  String(a.created_at || '').localeCompare(String(b.created_at || '')) ||
  String(a.id).localeCompare(String(b.id));

const autoPair = (a, b) =>
  isCredit(a) === isCredit(b) &&
  Number(a.amount) === Number(b.amount) &&
  sameInvoiceByNumber(a.invoice_no, b.invoice_no, a.amount, b.amount);

const reviewPair = (a, b) => {
  if (isCredit(a) !== isCredit(b)) return false;
  const aNo = canonInvoiceNo(a.invoice_no), bNo = canonInvoiceNo(b.invoice_no);
  if (aNo && bNo) return sameInvoiceByNumber(a.invoice_no, b.invoice_no, a.amount, b.amount) ||
    deliveryNotePair(a.invoice_no, b.invoice_no, a.amount, b.amount, a.invoice_date, b.invoice_date);
  if (supplierKey(a.supplier) !== supplierKey(b.supplier)) return false;
  return Number(a.amount) === Number(b.amount) && (a.invoice_date || '') === (b.invoice_date || '');
};

// Connected components of `pair` inside each bucket (union-find).
const cluster = (rows, pair) => {
  const parent = new Map(rows.map(r => [r.id, r.id]));
  const find = x => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  for (let i = 0; i < rows.length; i++)
    for (let j = i + 1; j < rows.length; j++)
      if (pair(rows[i], rows[j])) parent.set(find(rows[i].id), find(rows[j].id));
  const groups = new Map();
  for (const r of rows) {
    const root = find(r.id);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(r);
  }
  return [...groups.values()].filter(g => g.length > 1);
};

const toGroup = (tier, rows) => {
  const sorted = rows.slice().sort(keepRank);
  const [keep, ...rest] = sorted;
  return {
    tier,
    // Why the review tier paired them — the modal labels the group with it.
    reason: rows.some(isDelivery) && rows.some(r => !isDelivery(r)) ? 'delivery_note' : undefined,
    keep: keep.id,
    hide: rest.map(r => r.id),
    supplier: keep.supplier,
    invoice_no: keep.invoice_no || '',
    amount: Number(keep.amount),
    invoice_date: keep.invoice_date || '',
    // Amount counted twice today (only copies that are not Paid/credit inflate
    // what is owed; still reported for every copy so the summary is honest).
    extra_amount: rest.reduce((s, r) => s + Number(r.amount || 0), 0),
    copies: sorted.map(r => ({ id: r.id, invoice_no: r.invoice_no || '', amount: Number(r.amount), invoice_date: r.invoice_date || '', status: r.status || '', has_file: Boolean(r.attachment_path) })),
  };
};

const planDuplicateCleanup = (rows, suppliers = []) => {
  const visible = (rows || []).filter(r => r && r.id && !r.duplicate_of);
  const buckets = new Map();
  for (const r of visible) {
    const sup = matchSupplier(r.supplier, suppliers);
    const k = supplierKey(sup?.name || r.supplier);
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(r);
  }
  const auto = [], review = [];
  for (const bucket of buckets.values()) {
    if (bucket.length < 2) continue;
    const autoGroups = cluster(bucket, autoPair);
    auto.push(...autoGroups.map(g => toGroup('auto', g)));
    // Review among what stays visible after the auto tier is applied.
    const hidden = new Set(autoGroups.flatMap(g => g.slice().sort(keepRank).slice(1).map(r => r.id)));
    review.push(...cluster(bucket.filter(r => !hidden.has(r.id)), reviewPair).map(g => toGroup('review', g)));
  }
  return { auto, review };
};

module.exports = { planDuplicateCleanup, keepRank };
