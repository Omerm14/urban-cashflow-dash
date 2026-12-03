import { canonInvoiceNo } from "./invoiceKey.js";

// Rows the duplicate cleanup marked (duplicate_of = kept row id) are copies of
// another invoice: they stay in the DB (undo, sync re-import guard) but are
// left out of every list and total.
export const splitHiddenDuplicates = rows => {
  const visible = [], hidden = [];
  for (const r of rows || []) (r?.duplicate_of ? hidden : visible).push(r);
  return { visible, hidden };
};

// Ask the server to clean up only when a flagged duplicate carries an invoice
// number — the only kind the server hides without asking (no-number matches
// stay for the user to review).
export const shouldAutoDedupe = (invoices, dupeIds) =>
  Boolean(dupeIds?.size) && (invoices || []).some(i => dupeIds.has(i.id) && canonInvoiceNo(i.invoiceNo ?? i.invoice_no));
