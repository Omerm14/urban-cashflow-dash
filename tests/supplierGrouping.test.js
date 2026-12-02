import { describe, it, expect } from 'vitest';
import { supplierGroupName } from '../src/utils/invoice.js';

// OCR spells one supplier several ways; the invoices view split them into
// separate groups (and separate totals). They now group under the saved
// supplier they already match for payment terms.
const suppliers = [{ name: 'אילנס שיווק והפצה' }, { name: 'תנובה' }];

describe('supplierGroupName', () => {
  it('groups OCR name variants under the matched saved supplier', () => {
    expect(supplierGroupName('אילנס שיווק והפצה בע"מ', suppliers)).toBe('אילנס שיווק והפצה');
    expect(supplierGroupName('אילנס שיווק והפצה', suppliers)).toBe('אילנס שיווק והפצה');
  });
  it('keeps the raw name when no saved supplier matches', () => {
    expect(supplierGroupName('ספק חדש לגמרי', suppliers)).toBe('ספק חדש לגמרי');
    expect(supplierGroupName('X', [])).toBe('X');
  });
  it('accepts an already-matched supplier object or null', () => {
    expect(supplierGroupName('raw', { name: 'Saved' })).toBe('Saved');
    expect(supplierGroupName('raw', null)).toBe('raw');
  });
});
