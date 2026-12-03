import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { supplierKey as clientKey } from '../src/utils/invoiceKey.js';
import { matchSupplier as clientMatch } from '../src/utils/invoice.js';

// Production: 17 suppliers of one account stored as `בע""מ` (the model escaped
// each half of the Hebrew abbreviation quote) and no longer matched the saved
// supplier — wrong terms, "Missing suppliers", split groups.
const require = createRequire(import.meta.url);
const { _extractJson } = require('../server/lib/extraction.js');
const { supplierKey } = require('../server/lib/invoiceKey.js');
const { matchSupplier } = require('../server/lib/supplierMatch.js');

describe('doubled quotes in supplier names', () => {
  it('extraction collapses a run of quotes into one', () => {
    const out = _extractJson(String.raw`[{"supplier":"מר קייק בע\"\"מ","invoiceNo":"01/278838","amount":1818}]`, true);
    expect(out[0].supplier).toBe('מר קייק בע"מ');
    expect(out[0].amount).toBe(1818);                    // non-strings untouched
    expect(_extractJson(String.raw`{"supplier":"צח חד\"\"פ בע\"\"מ"}`, false).supplier).toBe('צח חד"פ בע"מ');
    expect(_extractJson('{"supplier":"מאזני שביט בע״מ"}', false).supplier).toBe('מאזני שביט בע״מ');
  });

  it('rows already stored with "" still match the saved supplier (server + client)', () => {
    const saved = [{ id: 's1', name: 'מר קייק בע"מ' }];
    expect(supplierKey('מר קייק בע""מ')).toBe(supplierKey('מר קייק בע"מ'));
    expect(clientKey('מר קייק בע""מ')).toBe(clientKey('מר קייק בע״מ'));
    expect(matchSupplier('מר קייק בע""מ', saved)?.id).toBe('s1');
    expect(clientMatch('מר קייק בע""מ', saved)?.id).toBe('s1');
  });
});
