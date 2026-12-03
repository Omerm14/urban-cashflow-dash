import { describe, it, expect } from 'vitest';
import { filterInvoices, hasVisibleDupes } from '../src/utils/invoiceFilters.js';

// Production bug: "Possible duplicates" left on after the cleanup hid the
// copies → the button disappeared and the list showed "0 invoices".
const list = [{ id: 'a', status: 'Unpaid', supplier: 'X' }, { id: 'b', status: 'Paid', supplier: 'Y' }];

describe('filterInvoices', () => {
  it('duplicates-only is ignored once no flagged duplicate is left in the list', () => {
    expect(filterInvoices(list, { onlyDupes: true, dupeIds: new Set() })).toHaveLength(2);
    expect(filterInvoices(list, { onlyDupes: true, dupeIds: new Set(['hidden-copy']) })).toHaveLength(2);
    expect(hasVisibleDupes(list, new Set(['hidden-copy']))).toBe(false);
  });
  it('duplicates-only still narrows the list while duplicates are visible', () => {
    expect(filterInvoices(list, { onlyDupes: true, dupeIds: new Set(['a']) }).map(i => i.id)).toEqual(['a']);
  });
  it('status and supplier filters work as before', () => {
    expect(filterInvoices(list, { statuses: new Set(['Paid']) }).map(i => i.id)).toEqual(['b']);
    expect(filterInvoices(list, { suppliers: new Set(['G']), nameOf: () => 'G' })).toHaveLength(2);
  });
});
