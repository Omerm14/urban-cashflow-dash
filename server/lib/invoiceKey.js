// Canonical keys for invoice dedup. Mirrors src/utils/invoiceKey.js —
// tests/invoiceKey.test.js cross-checks the two so they can't drift.
//
// Why: Hebrew invoices are laid out right-to-left, and a mixed Latin/digit
// invoice number such as "SI266000658" is often stored or OCR'd in visual
// order ("266000658SI"). Separate digit groups can also swap ("2026/0012" vs
// "0012/2026"). Comparing raw strings let the same invoice be imported twice.
//
// Two keys per number, both letters-sorted and punctuation/whitespace/bidi-free:
//  - canonInvoiceNo(): digits concatenated in order ("SI-266 000658" →
//    "266000658|IS"). Primary key — survives inserted spaces/dashes.
//  - runsKey(): digit runs sorted ("2026/0012" and "0012/2026" →
//    "0012.2026|"). Survives RTL swapping of separate digit groups.
// sameInvoiceNo() treats two numbers as equal when either key matches.
// Tradeoff: "AB-12"/"BA-12" or "12-345"/"123-45" from the SAME supplier are
// treated as one invoice — acceptable, dedup also requires the same supplier.

const BIDI_MARKS = /[\u200E\u200F\u202A-\u202E\u2066-\u2069\u061C]/g;

const parts = raw => {
  if (raw == null) return null;
  const s = String(raw).normalize('NFKC').replace(BIDI_MARKS, '').toUpperCase();
  const digitRuns = s.match(/[0-9]+/g) || [];
  const letters   = (s.match(/[A-Z\u05D0-\u05EA]/g) || []).sort().join('');
  if (!digitRuns.length && !letters) return null;
  return { digitRuns, letters };
};

const canonInvoiceNo = raw => {
  const p = parts(raw);
  return p ? `${p.digitRuns.join('')}|${p.letters}` : '';
};

const runsKey = raw => {
  const p = parts(raw);
  return p ? `${p.digitRuns.slice().sort().join('.')}|${p.letters}` : '';
};

const sameInvoiceNo = (a, b) => {
  const ca = canonInvoiceNo(a);
  if (!ca) return false;
  return ca === canonInvoiceNo(b) || runsKey(a) === runsKey(b);
};

// Supplier key: NFC, lowercase, quote variants (״ ” “) folded to ", collapsed
// whitespace, trailing punctuation dropped.
const supplierKey = raw => {
  if (raw == null) return '';
  return String(raw).normalize('NFC').toLowerCase()
    .replace(/[״"“”]+/g, '"')
    .replace(/\s+/g, ' ')
    .replace(/[.,\s]+$/, '')
    .trim();
};

// Raw comparable form (alnum only, order kept). Differs from canonInvoiceNo
// when only the order of digit groups/letters differs.
const rawInvoiceNo = s => String(s ?? '').normalize('NFKC').toUpperCase().replace(/[^0-9A-Z\u05D0-\u05EA]/g, '');

// Same invoice by number: canonical match, and when the raw numbers differ
// ("1-2" vs "2-1", "12-345" vs "123-45") the amounts must match too.
const sameInvoiceByNumber = (aNo, bNo, aAmount, bAmount) =>
  Boolean(canonInvoiceNo(aNo)) && sameInvoiceNo(aNo, bNo) &&
  (rawInvoiceNo(aNo) === rawInvoiceNo(bNo) || Number(aAmount) === Number(bAmount));

// Delivery note (תעודת משלוח) + the tax invoice for the same goods: suppliers
// send both, often scanned together, and each has its own number (SH26008764
// vs SI266004016), so number matching never pairs them and the amount is
// counted twice. A delivery-note number is one whose only letters are SH, DN
// or תמ (any order — RTL may reverse them).
const DELIVERY_LETTERS = new Set(['HS', 'DN', '\u05DE\u05EA']);
const isDeliveryNoteNo = raw => {
  const p = parts(raw);
  return Boolean(p && p.digitRuns.length && DELIVERY_LETTERS.has(p.letters));
};

// A delivery note and an invoice of the same supplier with the same amount,
// dated within DELIVERY_WINDOW_DAYS of each other (or either date missing).
const DELIVERY_WINDOW_DAYS = 31;
const dayMs = d => { const t = Date.parse(d); return Number.isNaN(t) ? null : t; };
const deliveryNotePair = (aNo, bNo, aAmount, bAmount, aDate, bDate) => {
  if (!canonInvoiceNo(aNo) || !canonInvoiceNo(bNo)) return false;
  if (isDeliveryNoteNo(aNo) === isDeliveryNoteNo(bNo)) return false;
  if (Number(aAmount) !== Number(bAmount)) return false;
  const a = dayMs(aDate), b = dayMs(bDate);
  return a == null || b == null || Math.abs(a - b) <= DELIVERY_WINDOW_DAYS * 86400000;
};

module.exports = { canonInvoiceNo, runsKey, sameInvoiceNo, supplierKey, rawInvoiceNo, sameInvoiceByNumber, isDeliveryNoteNo, deliveryNotePair };
