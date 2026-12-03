// Invoices view filters (status, supplier, "possible duplicates only").
//
// The duplicates-only filter applies only while the list still holds a flagged
// duplicate. Once the cleanup hides the copies, the toggle button disappears
// (nothing to show) — a filter left on would then hide every invoice with no
// way to switch it off ("0 invoices" under a ₪157k month).
export const hasVisibleDupes = (invoices, dupeIds) =>
  Boolean(dupeIds?.size) && (invoices || []).some(i => dupeIds.has(i.id));

export const filterInvoices = (invoices, { onlyDupes = false, dupeIds = null, statuses = new Set(), suppliers = new Set(), nameOf = i => i.supplier } = {}) => {
  const dupesOnly = onlyDupes && hasVisibleDupes(invoices, dupeIds);
  return (invoices || []).filter(inv => {
    if (dupesOnly && !dupeIds.has(inv.id)) return false;
    if (statuses.size > 0 && !statuses.has(inv.status)) return false;
    if (suppliers.size > 0 && !suppliers.has(nameOf(inv))) return false;
    return true;
  });
};
