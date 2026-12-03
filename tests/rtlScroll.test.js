import { describe, it, expect } from 'vitest';
import { isRtlLang, pageScrollLeft } from '../src/utils/rtl.js';

// In Hebrew the month scroller's "previous" button scrolled toward LATER months:
// earlier months sit on the right in RTL, so the physical scroll sign flips.
describe('pageScrollLeft', () => {
  it('LTR: prev scrolls left, next scrolls right', () => {
    expect(pageScrollLeft(-1, 500, false)).toBe(-300);
    expect(pageScrollLeft(1, 500, false)).toBe(300);
  });
  it('RTL: prev scrolls right (toward earlier months), next scrolls left', () => {
    expect(pageScrollLeft(-1, 500, true)).toBe(300);
    expect(pageScrollLeft(1, 500, true)).toBe(-300);
  });
  it('minimum step is 120px', () => {
    expect(Math.abs(pageScrollLeft(1, 50, false))).toBe(120);
  });
  it('Hebrew is RTL, English is not', () => {
    expect(isRtlLang('he')).toBe(true);
    expect(isRtlLang('en')).toBe(false);
  });
});
