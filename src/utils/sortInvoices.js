import { sumAmount } from "./invoice.js";
// Client-side sorting for the Invoices view (table + grouped).
// Pure + side-effect free so it can be unit-tested and reused.

export const SORT_KEYS = ["uploaded", "dueDate", "invoiceDate", "amount", "supplier", "status", "invoiceNo", "source"];

// Urgency order: the things a user needs to act on come first when ascending.
const STATUS_RANK = { overdue: 0, unpaid: 1, credit: 2, paid: 3 };

const isBlank = (v) => v === null || v === undefined || v === "" || (typeof v === "number" && Number.isNaN(v));

function valueOf(inv, key) {
  switch (key) {
    case "amount": { const n = Number(inv.amount); return Number.isFinite(n) ? n : null; }
    case "status": { const r = STATUS_RANK[String(inv.status || "").toLowerCase()]; return r ?? null; }
    case "source": return inv.sync_source || "manual";
    case "uploaded": { const ts = Date.parse(inv.created_at ?? inv.createdAt ?? ""); return Number.isFinite(ts) ? ts : null; }
    case "dueDate":
    case "invoiceDate": return inv[key] ? String(inv[key]).slice(0, 10) : null; // ISO dates sort lexically
    default: return isBlank(inv[key]) ? null : String(inv[key]);
  }
}

const collator = new Intl.Collator(["he", "en"], { numeric: true, sensitivity: "base" });

function compareValues(a, b) {
  if (typeof a === "number" && typeof b === "number") return a - b;
  return collator.compare(String(a), String(b));
}

/**
 * Returns a NEW array sorted by `key` / `dir`. Blank values always sink to the
 * bottom regardless of direction. Ties fall back to due date, then supplier,
 * so the order is stable and predictable. Unknown/empty key → original order.
 */
export function sortInvoices(invoices, key, dir = "asc") {
  const list = [...(invoices || [])];
  if (!key || !SORT_KEYS.includes(key)) return list;
  const mul = dir === "desc" ? -1 : 1;
  const tiebreak = ["dueDate", "supplier"].filter((k) => k !== key);
  return list
    .map((inv, idx) => ({ inv, idx }))
    .sort((x, y) => {
      const a = valueOf(x.inv, key), b = valueOf(y.inv, key);
      const aBlank = a === null, bBlank = b === null;
      if (aBlank !== bBlank) return aBlank ? 1 : -1;
      if (!aBlank) { const c = compareValues(a, b); if (c !== 0) return c * mul; }
      for (const k of tiebreak) {
        const ta = valueOf(x.inv, k), tb = valueOf(y.inv, k);
        if (ta === tb) continue;
        if (ta === null) return 1;
        if (tb === null) return -1;
        const c = compareValues(ta, tb); if (c !== 0) return c;
      }
      return x.idx - y.idx;
    })
    .map(({ inv }) => inv);
}

/**
 * Groups already-sorted invoices by supplier, keeping groups in the order
 * their first invoice appears. With no sort key, groups are alphabetical
 * (the original grouped-view behaviour). Sorting by amount orders groups by
 * their total instead, which is what users expect from "biggest first".
 */
export function groupBySupplier(sortedInvoices, key, dir = "asc", nameOf = (inv) => inv.supplier) {
  const map = new Map();
  for (const inv of sortedInvoices) {
    const name = nameOf(inv);
    if (!map.has(name)) map.set(name, []);
    map.get(name).push(inv);
  }
  const groups = [...map.entries()];
  if (!key || !SORT_KEYS.includes(key)) return groups.sort(([a], [b]) => collator.compare(String(a ?? ""), String(b ?? "")));
  if (key === "amount") {
    const mul = dir === "desc" ? -1 : 1;
    // ₪ only: a foreign-currency invoice is not counted as shekels.
    const total = (list) => sumAmount(list);
    return groups.sort(([, a], [, b]) => (total(a) - total(b)) * mul);
  }
  return groups;
}
