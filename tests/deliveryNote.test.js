import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import * as client from '../src/utils/invoiceKey.js';
import { findDuplicates, findLaterDuplicates } from '../src/utils/invoice.js';

// A delivery note (תעודת משלוח, SH…) and the tax invoice for the same goods
// (SI…) are one purchase: flagged for the user to review, never auto-hidden,
// never dropped on upload.
const require = createRequire(import.meta.url);
const server = require('../server/lib/invoiceKey.js');
const { planDuplicateCleanup } = require('../server/lib/dedupePlan.js');

describe.each([['server', server], ['client', client]])('delivery-note keys (%s)', (_, k) => {
  it('detects delivery-note numbers in any order', () => {
    for (const n of ['SH26008764', '26008764SH', 'HS-26008764', 'DN 1234', 'תמ 5521', '5521מת']) expect(k.isDeliveryNoteNo(n)).toBe(true);
    for (const n of ['SI266004016', '266004016', 'SH', '', null, 'INV-12', 'SHI123']) expect(k.isDeliveryNoteNo(n)).toBe(false);
  });
  it('pairs a delivery note with an invoice of the same amount within 31 days', () => {
    expect(k.deliveryNotePair('SH26008764', 'SI266004016', 1432, 1432, '2026-11-02', '2026-11-20')).toBe(true);
    expect(k.deliveryNotePair('SH26008764', 'SI266004016', 1432, 1432, '', '2026-11-20')).toBe(true);
  });
  it('does not pair otherwise', () => {
    expect(k.deliveryNotePair('SH1', 'SI2', 1432, 1433, '2026-11-02', '2026-11-02')).toBe(false); // amount
    expect(k.deliveryNotePair('SH1', 'SI2', 1432, 1432, '2026-09-01', '2026-11-02')).toBe(false); // too far
    expect(k.deliveryNotePair('SH1', 'SH2', 1432, 1432, '2026-11-02', '2026-11-02')).toBe(false); // two notes
    expect(k.deliveryNotePair('SI1', 'SI2', 1432, 1432, '2026-11-02', '2026-11-02')).toBe(false); // two invoices
    expect(k.deliveryNotePair('SH1', '', 1432, 1432, '2026-11-02', '2026-11-02')).toBe(false);
  });
});

const row = (id, invoice_no, o = {}) => ({ id, supplier: 'אחים כהן בע"מ', invoice_no, amount: 1432, invoice_date: '2026-11-10', status: 'pending', created_at: '2026-11-10', ...o });

describe('dedupe plan: delivery note + invoice', () => {
  it('goes to review (not auto), keeps the invoice, labels the reason', () => {
    const { auto, review } = planDuplicateCleanup([row('sh', 'SH26008764', { attachment_path: 'x', created_at: '2026-11-01' }), row('si', 'SI266004016')]);
    expect(auto).toEqual([]);
    expect(review).toHaveLength(1);
    expect(review[0]).toMatchObject({ keep: 'si', hide: ['sh'], reason: 'delivery_note' });
  });
  it('still keeps a Paid delivery note over an unpaid invoice', () => {
    const { review } = planDuplicateCleanup([row('sh', 'SH1', { status: 'paid' }), row('si', 'SI2')]);
    expect(review[0].keep).toBe('sh');
  });
  it('other review groups carry no delivery reason', () => {
    const { review } = planDuplicateCleanup([row('a', 'SI5', { amount: 10 }), row('b', 'SI5', { amount: 11 })]);
    expect(review[0].reason).toBeUndefined();
  });
});

describe('client flagging vs upload', () => {
  const list = [
    { id: 1, supplier: 'אחים כהן', invoiceNo: 'SH26008764', amount: 1432, invoiceDate: '2026-11-02' },
    { id: 2, supplier: 'אחים כהן', invoiceNo: 'SI266004016', amount: 1432, invoiceDate: '2026-11-05' },
  ];
  it('flags both', () => expect([...findDuplicates(list)].sort()).toEqual([1, 2]));
  it('upload never drops either', () => expect(findLaterDuplicates(list).size).toBe(0));
});
