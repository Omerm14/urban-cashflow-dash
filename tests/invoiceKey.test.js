import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import * as client from '../src/utils/invoiceKey.js';

// Customer screenshot bug: the same invoice was imported twice as
// "SI266000658" and "266000658SI" (RTL visual-order OCR). Every dedup layer
// compared raw strings. These keys make the comparison order-insensitive.
const require = createRequire(import.meta.url);
const server = require('../server/lib/invoiceKey.js');

const SAMPLES = [
  'SI266000658', '266000658SI', 'SI-266 000658', '‏SI266000658‎', 'si266000658',
  '267000097CR', 'CR267000097', '2026/0012', '0012/2026', 'INV-001', 'חשבונית 123', '', null, '---',
];

describe('sameInvoiceNo', () => {
  it.each([
    ['SI266000658', '266000658SI'],
    ['SI266000658', 'si266000658'],
    ['SI266000658', 'SI-266 000658'],
    ['SI266000658', '‏SI266000658‎'],
    ['267000097CR', 'CR267000097'],
    ['2026/0012', '0012/2026'],
    ['ＳＩ２６６０００６５８', 'SI266000658'], // full-width (NFKC)
  ])('%s ≡ %s', (a, b) => {
    expect(server.sameInvoiceNo(a, b)).toBe(true);
    expect(server.sameInvoiceNo(b, a)).toBe(true);
  });

  it.each([
    ['SI266000658', 'SI266000659'],
    ['SI266000658', 'SI2660006580'],
    ['INV-001', 'INV-01'],
    ['SI266000658', 'CR266000658'],
  ])('%s ≠ %s', (a, b) => {
    expect(server.sameInvoiceNo(a, b)).toBe(false);
  });

  it('returns empty for empty / symbol-only input', () => {
    for (const v of ['', null, undefined, '---', '  ']) expect(server.canonInvoiceNo(v)).toBe('');
  });

  it('keeps Hebrew letters', () => {
    expect(server.sameInvoiceNo('א123', 'ב123')).toBe(false);
  });

  it('empty never equals empty', () => {
    expect(server.sameInvoiceNo('', '')).toBe(false);
    expect(server.sameInvoiceNo(null, '---')).toBe(false);
  });
});

describe('supplierKey', () => {
  it('folds Hebrew gershayim, case, whitespace, trailing punctuation', () => {
    expect(server.supplierKey('אילנס  שיווק בע״מ.')).toBe(server.supplierKey('אילנס שיווק בע"מ'));
    expect(server.supplierKey(' Acme Ltd ')).toBe(server.supplierKey('acme ltd'));
  });
});

describe('server/client parity', () => {
  it.each(SAMPLES)('canonInvoiceNo/runsKey(%s) match', v => {
    expect(client.canonInvoiceNo(v)).toBe(server.canonInvoiceNo(v));
    expect(client.runsKey(v)).toBe(server.runsKey(v));
  });
  it('sameInvoiceNo matches on every sample pair', () => {
    for (const a of SAMPLES) for (const b of SAMPLES) expect(client.sameInvoiceNo(a, b)).toBe(server.sameInvoiceNo(a, b));
  });
  it.each(['אילנס שיווק בע״מ.', ' Acme  Ltd ', '', null])('supplierKey(%s) matches', v => {
    expect(client.supplierKey(v)).toBe(server.supplierKey(v));
  });
});

describe('classifyDuplicateMatch with the screenshot data', () => {
  const { classifyDuplicateMatch } = require('../server/services/syncProcessor.js');
  const existing = [{ supplier: 'אילנס שיווק והפצה', invoice_no: 'SI266000658', amount: 2890, invoice_date: '2026-09-01' }];

  it('treats the reordered number as an exact duplicate (skipped, not flagged)', () => {
    const c = { supplier: 'אילנס שיווק והפצה', invoice_no: '266000658SI', amount: 2890, invoice_date: '2026-09-01' };
    expect(classifyDuplicateMatch(c, existing)).toBe('exact');
  });

  it('is exact even in strict (same-batch) mode', () => {
    const c = { supplier: 'אילנס שיווק והפצה', invoice_no: '266000658SI', amount: 2890, invoice_date: '2026-09-01' };
    expect(classifyDuplicateMatch(c, existing, true)).toBe('exact');
  });

  it('does not exact-match the same number from a different supplier', () => {
    const c = { supplier: 'ספק אחר', invoice_no: '266000658SI', amount: 2890, invoice_date: '2026-09-01' };
    expect(classifyDuplicateMatch(c, existing)).toBe(null);
  });

  it('a genuinely different number with the same amount+date is still only fuzzy', () => {
    const c = { supplier: 'אילנס שיווק והפצה', invoice_no: 'SI266000999', amount: 2890, invoice_date: '2026-09-01' };
    expect(classifyDuplicateMatch(c, existing)).toBe('fuzzy');
  });
});

describe('findDuplicateCandidates finds reordered numbers', () => {
  it('adds a user-scoped LIKE lookup on the longest digit run', async () => {
    const supabasePath = require.resolve('../server/lib/supabase.js');
    const spPath = require.resolve('../server/services/syncProcessor.js');
    const calls = [];
    const row = { supplier: 'S', invoice_no: 'SI266000658', amount: 1, invoice_date: '2026-01-01' };
    const builder = () => {
      const st = {};
      const b = {
        select: () => b,
        eq: (c, v) => { st[c] = v; return b; },
        like: (c, v) => { st.like = [c, v]; return b; },
        limit: () => b,
        then: r => { calls.push({ ...st }); return r({ data: st.like ? [row] : [], error: null }); },
      };
      return b;
    };
    require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: { from: builder } };
    delete require.cache[spPath];
    const { findDuplicateCandidates } = require('../server/services/syncProcessor.js');
    const res = await findDuplicateCandidates('u1', { invoice_no: '266000658SI', amount: 5, invoice_date: '2026-02-02' });
    expect(res).toContainEqual(row);
    const likeCall = calls.find(c => c.like);
    expect(likeCall.like).toEqual(['invoice_no', '%266000658%']);
    expect(likeCall.user_id).toBe('u1');
    delete require.cache[supabasePath];
    delete require.cache[spPath];
  });
});
