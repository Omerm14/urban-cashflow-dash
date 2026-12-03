import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { calcDueDate, toYMD } from '../src/utils/dates.js';

// Every browser-computed due date was one day early in Israel: calcDueDate
// returns local midnight and callers did .toISOString().split('T')[0] (UTC).
// The customer screenshot shows it: credit note "Dec 13" next to invoices "Dec 14".
let prevTZ;
beforeAll(() => { prevTZ = process.env.TZ; process.env.TZ = 'Asia/Jerusalem'; });
afterAll(() => { if (prevTZ === undefined) delete process.env.TZ; else process.env.TZ = prevTZ; });

const due = (date, terms) => toYMD(calcDueDate(date, { terms }));

describe('calcDueDate + toYMD in Asia/Jerusalem', () => {
  it.each([
    ['2026-09-01', 'shotef_plus(75)', '2026-12-14'],
    ['2026-09-15', 'shotef_plus(75)', '2026-12-14'],
    ['2026-01-15', 'shotef', '2026-01-31'],
    ['2026-01-15', 'shotef_plus(30)', '2026-03-02'],
    ['2026-01-15', 'shotef_plus(60)', '2026-04-01'],
    ['2026-03-20', 'net30', '2026-04-19'],          // crosses the DST change
    ['2026-10-10', 'net30', '2026-11-09'],          // crosses DST end
    ['2026-05-05', 'immediate', '2026-05-05'],
  ])('%s %s → %s', (d, terms, expected) => {
    expect(due(d, terms)).toBe(expected);
  });

  it('toYMD uses local calendar day, not UTC', () => {
    expect(toYMD(new Date(2026, 11, 14))).toBe('2026-12-14');
    expect(toYMD(null)).toBe(null);
    expect(toYMD('garbage')).toBe(null);
  });
});
