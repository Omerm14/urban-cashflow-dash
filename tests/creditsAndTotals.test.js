import { describe, it, expect } from 'vitest';
import { isCreditInv, isPayable, isPaidInv, invoiceTotals, countByKind, monthKey, sumAmount } from '../src/utils/invoice.js';

// Screenshot group: 11 invoices (4 of them duplicates) + 1 credit note.
const row = (status, amount, extra = {}) => ({ status, amount, ...extra });

describe('credit / payable predicates', () => {
  it('credit is never payable or paid, by status or by invoice_type', () => {
    expect(isCreditInv(row('Credit', -2549))).toBe(true);
    expect(isCreditInv(row('credit', -1))).toBe(true);
    // A credit that the old bug already overwrote to "Paid" is still a credit.
    expect(isCreditInv(row('Paid', -1, { invoice_type: 'credit' }))).toBe(true);
    expect(isPayable(row('Credit', -2549))).toBe(false);
    expect(isPaidInv(row('Paid', -1, { invoice_type: 'credit' }))).toBe(false);
  });
  it('unpaid and overdue are payable; paid is not', () => {
    expect(isPayable(row('Unpaid', 1))).toBe(true);
    expect(isPayable(row('Overdue', 1))).toBe(true);
    expect(isPayable(row('Paid', 1))).toBe(false);
  });
});

describe('invoiceTotals', () => {
  it('paid + outstanding + overdue = billed; credits separate; net nets them', () => {
    const list = [row('Paid', 1000), row('Unpaid', '2890'), row('Overdue', 500), row('Credit', -2549)];
    const t = invoiceTotals(list);
    expect(t.billed).toBe(4390);
    expect(t.paid + t.outstanding + t.overdue).toBe(t.billed);
    expect(t.credits).toBe(-2549);
    expect(t.owed).toBe(3390);
    expect(t.net).toBe(841);
  });
  it('coerces string amounts (old group total string-concatenated)', () => {
    expect(sumAmount([{ amount: '10' }, { amount: 5 }, { amount: null }])).toBe(15);
  });
});

describe('supplier group header (client screenshot: 7 paid + 1 credit)', () => {
  const group = [2890, 1699, 73, 2040, 2751, 2444, 2266].map(a => row('Paid', a)).concat(row('Credit', -2549));
  it('counts invoices and credits separately', () => {
    expect(countByKind(group)).toEqual({ invoices: 7, credits: 1, open: 0 });
  });
  it('exposes the gross billed total, not only the net owed', () => {
    const t = invoiceTotals(group);
    expect(t.billed).toBe(14163);
    expect(t.paid).toBe(14163);
    expect(t.owed).toBe(0);
    expect(t.net).toBe(-2549);
  });
  it('a negative amount is a credit even when its status is not Credit', () => {
    const neg = row('Unpaid', -300);
    expect(isCreditInv(neg)).toBe(true);
    expect(isPayable(neg)).toBe(false);
    expect(countByKind([row('Unpaid', 100), neg])).toEqual({ invoices: 1, credits: 1, open: 1 });
    expect(invoiceTotals([row('Unpaid', 100), neg])).toMatchObject({ owed: 100, credits: -300, net: -200 });
  });
});

describe('client feedback: marking Paid must not zero the group total', () => {
  // פלחפות / פרי האדמה / פרי הבוסתן — all paid: billed stays, owed is 0, open 0 (→ "paid in full").
  it.each([
    ['פלחפות', [491, 212], 703],
    ['פרי האדמה', [10201], 10201],
    ['פרי הבוסתן', [566, 413], 979],
  ])('%s', (_name, amounts, billed) => {
    const group = amounts.map(a => row('Paid', a));
    expect(invoiceTotals(group)).toMatchObject({ billed, owed: 0 });
    expect(countByKind(group)).toEqual({ invoices: amounts.length, credits: 0, open: 0 });
  });
  it('an unpaid group is not paid in full', () => {
    expect(countByKind([row('Unpaid', 1668)]).open).toBe(1);
  });
});

describe('month banner (client month: Ilans 7 paid + credit, Avigail 2 unpaid)', () => {
  it('"total due" is what is still owed; billed and net are separate', () => {
    const month = [2890, 1699, 73, 2040, 2751, 2444, 2266].map(a => row('Paid', a))
      .concat(row('Credit', -2549), row('Unpaid', 850, { invoice_type: 'transaction' }), row('Unpaid', 1200));
    expect(invoiceTotals(month)).toMatchObject({ owed: 2050, billed: 16213, credits: -2549, net: -499 });
  });
});

describe('monthKey', () => {
  it('uses the terms cycle date for credits, falls back to issue date when no due date', () => {
    expect(monthKey({ cycleDate: '2026-12-14', dueDate: null, invoiceDate: '2026-09-15' })).toBe('2026-12');
    expect(monthKey({ dueDate: '2026-12-14', invoiceDate: '2026-09-01' })).toBe('2026-12');
    expect(monthKey({ dueDate: null, invoiceDate: '2026-09-01' })).toBe('2026-09');
    expect(monthKey({})).toBe('none'); // "No date" bucket — was '' (matched no month)
  });
});

describe('monthKey — invoices without a usable date', async () => {
  const { monthKey, NO_DATE_MONTH } = await import('../src/utils/invoice.js');
  it('puts missing and non-ISO dates in the "No date" bucket instead of a key no month matches', () => {
    expect(monthKey({ invoiceDate: '2026-10-05' })).toBe('2026-10');
    expect(monthKey({ cycleDate: '2026-11-30', invoiceDate: '2026-10-05' })).toBe('2026-11');
    for (const inv of [{}, { invoiceDate: '' }, { invoiceDate: '15/10/2026' }, { dueDate: '2026-13-01' }, null])
      expect(monthKey(inv)).toBe(NO_DATE_MONTH);
  });
});
