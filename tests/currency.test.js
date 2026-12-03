import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { normalizeCurrency, isForeign, fmtAmount } from '../src/utils/currency.js';
import { sumAmount, invoiceTotals } from '../src/utils/invoice.js';

// Foreign-currency invoices were summed as shekels ($1,000 counted as ₪1,000).
const require = createRequire(import.meta.url);
const server = require('../server/lib/currency.js');

describe('currency', () => {
  const vectors = ['₪', 'ILS', 'nis', 'ש"ח', 'ש״ח', '', null, undefined, 'usd', '$', 'US$', '€', 'EUR', '£', 'dollars', 'XX'];
  it('client and server agree', () => {
    for (const v of vectors) expect(normalizeCurrency(v)).toBe(server.normalizeCurrency(v));
  });
  it('stores only non-shekel codes', () => {
    expect(['₪', 'ILS', 'ש"ח', null, ''].map(normalizeCurrency)).toEqual([null, null, null, null, null]);
    expect(['$', 'usd', '€', '£'].map(normalizeCurrency)).toEqual(['USD', 'USD', 'EUR', 'GBP']);
    expect(normalizeCurrency('dollars')).toBeNull();
  });
  it('₪ totals skip foreign invoices', () => {
    const list = [{ amount: 100, status: 'Unpaid' }, { amount: 1000, currency: 'USD', status: 'Unpaid' }, { amount: 50, currency: 'ILS', status: 'Paid' }];
    expect(sumAmount(list)).toBe(150);
    expect(invoiceTotals(list).billed).toBe(150);
    expect(list.map(isForeign)).toEqual([false, true, false]);
  });
  it('shows a foreign amount in its own currency', () => {
    expect(fmtAmount({ amount: 1000, currency: 'USD' }, () => 'ILS')).toMatch(/\$/);
    expect(fmtAmount({ amount: 1000 }, n => `₪${n}`)).toBe('₪1000');
  });
});
