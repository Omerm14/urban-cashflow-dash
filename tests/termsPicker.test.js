import { describe, it, expect } from 'vitest';
import { customTermsValue } from '../src/components/TermsPicker.jsx';
import { calcDueDate } from '../src/utils/dates.js';

// Clicking "Custom" used to store the placeholder "net_custom" (which
// calcDueDate can't parse → every invoice of that supplier lost its due date),
// and typing a number silently converted a net30 supplier to shotef+30.
describe('TermsPicker customTermsValue', () => {
  it('returns null (keep previous value) until a valid number is typed', () => {
    expect(customTermsValue('', 'shotef')).toBeNull();
    expect(customTermsValue('0', 'shotef')).toBeNull();
    expect(customTermsValue('400', 'shotef')).toBeNull();
    expect(customTermsValue('abc', 'shotef')).toBeNull();
  });
  it('keeps the net basis for net suppliers', () => {
    expect(customTermsValue('20', 'net30')).toBe('net20');
  });
  it('uses shotef+N otherwise', () => {
    expect(customTermsValue('20', 'shotef')).toBe('shotef_plus(20)');
    expect(customTermsValue('20', 'shotef_plus(45)')).toBe('shotef_plus(20)');
    expect(customTermsValue('20', undefined)).toBe('shotef_plus(20)');
  });
  it('every value it emits is understood by calcDueDate', () => {
    for (const prev of ['net30', 'shotef', 'immediate']) {
      const v = customTermsValue('17', prev);
      expect(calcDueDate('2026-03-10', { terms: v })).not.toBeNull();
    }
  });
  it('new +60/+90 presets resolve', () => {
    expect(calcDueDate('2026-01-10', { terms: 'shotef_plus(60)' })).not.toBeNull();
    expect(calcDueDate('2026-01-10', { terms: 'shotef_plus(90)' })).not.toBeNull();
  });
});
