import { describe, it, expect } from 'vitest';
import { fmtWithForeign } from '../src/utils/currency.js';
import { fmtDate } from '../src/utils/format.js';

const ils = n => `${n}₪`;

describe('fmtWithForeign', () => {
  it('shows only the foreign sum for a foreign-only group (not ₪0)', () => {
    const out = fmtWithForeign(0, [{ amount: 100, currency: 'USD' }, { amount: 19.99, currency: 'usd' }], ils);
    expect(out).not.toContain('0₪');
    expect(out).toMatch(/119\.99/);
  });
  it('adds foreign sums after the ₪ total, per currency', () => {
    const out = fmtWithForeign(500, [{ amount: 10, currency: 'USD' }, { amount: 5, currency: 'EUR' }], ils);
    expect(out.startsWith('500₪ + ')).toBe(true);
    expect(out.split(' + ')).toHaveLength(3);
  });
  it('falls back to ₪ when there is nothing foreign', () => {
    expect(fmtWithForeign(0, [], ils)).toBe('0₪');
    expect(fmtWithForeign(42, [{ amount: 1, currency: 'ILS' }], ils)).toBe('42₪');
  });
});

describe('fmtDate', () => {
  it('formats ISO dates and shows other input as written', () => {
    expect(fmtDate('2026-07-15')).toBe('Jul 15, 2026');
    expect(fmtDate('15/10/2026')).toBe('15/10/2026');
    expect(fmtDate('')).toBe('—');
    expect(fmtDate('2026-13-45')).not.toMatch(/Invalid/);
  });
});
