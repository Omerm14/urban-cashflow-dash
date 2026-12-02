import { describe, it, expect } from 'vitest';
import { findDuplicates, findLaterDuplicates } from '../src/utils/invoice.js';

const inv = (id, supplier, invoiceNo, amount, invoiceDate) => ({ id, supplier, invoiceNo, amount, invoiceDate });
const S = 'אילנס שיווק והפצה';

describe('findDuplicates (client)', () => {
  it('flags the four screenshot pairs and nothing else', () => {
    const list = [
      inv(1, S, 'SI266000658', 2890, '2026-09-01'), inv(2, S, 'SI266000859', 1699, '2026-09-15'),
      inv(3, S, 'SI266000774', 73, '2026-09-08'),   inv(4, S, 'SI266000730', 2040, '2026-09-06'),
      inv(5, S, 'SI266000834', 2751, '2026-09-14'), inv(6, S, 'SI266001022', 2444, '2026-09-27'),
      inv(7, S, 'SI266000936', 2266, '2026-09-22'), inv(8, S, '266000658SI', 2890, '2026-09-01'),
      inv(9, S, '267000097CR', -2549, '2026-09-15'), inv(10, S, '266000936SI', 2266, '2026-09-22'),
      inv(11, S, '266000730SI', 2040, '2026-09-06'), inv(12, S, '266000834SI', 2751, '2026-09-14'),
    ];
    expect([...findDuplicates(list)].sort((a, b) => a - b)).toEqual([1, 4, 5, 7, 8, 10, 11, 12]);
    expect([...findLaterDuplicates(list)].sort((a, b) => a - b)).toEqual([8, 10, 11, 12]);
  });

  it('two different invoice numbers with the same amount+date are NOT duplicates', () => {
    const list = [inv(1, 'Acme', 'A-1', 100, '2026-01-01'), inv(2, 'Acme', 'A-2', 100, '2026-01-01')];
    expect(findDuplicates(list).size).toBe(0);
  });

  it('falls back to amount+date when an invoice number is missing', () => {
    const list = [inv(1, 'Acme', '', 100, '2026-01-01'), inv(2, 'Acme', 'A-2', 100, '2026-01-01')];
    expect(findDuplicates(list)).toEqual(new Set([1, 2]));
  });

  it('different suppliers never match; gershayim variants do', () => {
    expect(findDuplicates([inv(1, 'A', 'X1', 1, ''), inv(2, 'B', 'X1', 1, '')]).size).toBe(0);
    expect(findDuplicates([inv(1, 'ספק בע״מ', 'X1', 1, ''), inv(2, 'ספק בע"מ', '1X', 1, '')]).size).toBe(2);
  });

  it('findLaterDuplicates keeps one copy when two new uploads duplicate each other', () => {
    const list = [inv('__new_0', 'Acme', 'A-1', 1, ''), inv('__new_1', 'Acme', '1A', 1, '')];
    expect(findLaterDuplicates(list)).toEqual(new Set(['__new_1']));
  });
});

describe('findDuplicates across OCR supplier-name variants', () => {
  it('flags a reordered-number pair whose supplier names differ only by spelling, once grouped', async () => {
    const { findDuplicates } = await import('../src/utils/invoice.js');
    const list = [
      { id: 'a', supplier: 'אילנס שיווק והפצה', supplierGroup: 'אילנס שיווק והפצה', invoiceNo: 'SI266000658', amount: 4120, invoiceDate: '2026-10-05' },
      { id: 'b', supplier: 'אילנס שיווק והפצה בע"מ', supplierGroup: 'אילנס שיווק והפצה', invoiceNo: '266000658SI', amount: 4120, invoiceDate: '2026-10-05' },
    ];
    expect([...findDuplicates(list)].sort()).toEqual(['a', 'b']);
  });
  it('different saved suppliers are never compared', async () => {
    const { findDuplicates } = await import('../src/utils/invoice.js');
    const list = [
      { id: 'a', supplier: 'X', supplierGroup: 'X', invoiceNo: '100', amount: 1, invoiceDate: '2026-01-01' },
      { id: 'b', supplier: 'Y', supplierGroup: 'Y', invoiceNo: '100', amount: 1, invoiceDate: '2026-01-01' },
    ];
    expect(findDuplicates(list).size).toBe(0);
  });
});

describe('dedup false-positive guards (code review)', () => {
  it('different raw numbers with the same canonical key and different amounts are NOT duplicates', async () => {
    const { findDuplicates } = await import('../src/utils/invoice.js');
    const list = [
      { id: 'a', supplier: 'X', invoiceNo: '1-2', amount: 100, invoiceDate: '2026-01-01' },
      { id: 'b', supplier: 'X', invoiceNo: '2-1', amount: 250, invoiceDate: '2026-01-05' },
    ];
    expect(findDuplicates(list).size).toBe(0);
  });
  it('amount+date fallback does not pair different raw suppliers that share a group', async () => {
    const { findDuplicates } = await import('../src/utils/invoice.js');
    const list = [
      { id: 'a', supplier: 'ארגל אקספרס', supplierGroup: 'ארגל', invoiceNo: '', amount: 500, invoiceDate: '2026-11-01' },
      { id: 'b', supplier: 'ארגל שיווק', supplierGroup: 'ארגל', invoiceNo: '', amount: 500, invoiceDate: '2026-11-01' },
    ];
    expect(findDuplicates(list).size).toBe(0);
  });
});
