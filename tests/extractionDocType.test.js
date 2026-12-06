import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

// Client feedback: suppliers who send a חשבון עסקה (transaction account /
// proforma) instead of a tax invoice were read wrong — the prompt only knew
// "חשבונית מס", ignored עוסק פטור identifiers, and the PDF path told Claude to
// "skip non-invoice pages". These docs are now classified and stored as
// invoice_type 'transaction' (payable, labelled in the UI).
const require = createRequire(import.meta.url);
const sdkPath = require.resolve('@anthropic-ai/sdk');
const supabasePath = require.resolve('../server/lib/supabase.js');
const extPath = require.resolve('../server/lib/extraction.js');

const load = (responses = []) => {
  class FakeAnthropic {
    constructor() { this.messages = { create: async () => responses.shift() }; }
  }
  require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };
  require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true,
    exports: { from: () => ({ insert: () => Promise.resolve({ error: null }) }) } };
  delete require.cache[extPath];
  return require(extPath);
};
const reply = text => ({ model: 'm', usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'end_turn', content: [{ type: 'text', text }] });

describe('extraction prompt understands חשבון עסקה / עוסק פטור', () => {
  const ext = load();
  for (const name of ['EXTRACT_PROMPT', 'EXTRACT_MULTI_PROMPT']) {
    it(`${name} covers transaction docs, exempt dealers and the doc number`, () => {
      const p = ext[name];
      expect(p).toContain('חשבון עסקה');
      expect(p).toContain('עוסק פטור');
      expect(p).toContain('חשבון עסקה מס׳');
      expect(p).toContain('"docType"');
    });
  }
  it('the PDF prompt no longer skips every "non-invoice" page', () => {
    expect(ext.EXTRACT_MULTI_PROMPT).not.toContain('skip non-invoice pages');
    expect(ext.EXTRACT_MULTI_PROMPT).toMatch(/חשבון עסקה, קבלה or חשבונית מס קבלה IS a billing document/);
  });
});

describe('docTypeToInvoiceType', () => {
  const { docTypeToInvoiceType } = load();
  it.each([
    [{ docType: 'transaction', type: 'invoice' }, 'transaction'],
    [{ docType: 'tax_invoice', type: 'invoice' }, 'invoice'],
    [{ docType: 'tax_invoice_receipt' }, 'invoice'],
    [{ docType: 'receipt' }, 'invoice'],
    [{ docType: 'credit' }, 'credit'],
    [{ type: 'credit' }, 'credit'],
    [{ docType: 'transaction', type: 'credit' }, 'credit'], // credit wins
    [{}, 'invoice'],                                         // old-shape response
  ])('%j → %s', (ex, want) => expect(docTypeToInvoiceType(ex)).toBe(want));
});

describe('extract functions return a normalised type', () => {
  it('single image: חשבון עסקה comes back as type "transaction"', async () => {
    const ext = load([reply('{"supplier":"אביגיל","invoiceNo":"1042","amount":850,"docType":"transaction","type":"invoice"}')]);
    const r = await ext.extractFromImageB64('x', 'image/jpeg');
    expect(r.type).toBe('transaction');
    expect(r.invoiceNo).toBe('1042');
  });
  it('PDF: every page is normalised', async () => {
    const ext = load([reply('[{"docType":"transaction","type":"invoice"},{"docType":"tax_invoice","type":"invoice"},{"type":"credit"}]')]);
    const r = await ext.extractFromBuffer(Buffer.from('x'), 'application/pdf');
    expect(r.map(x => x.type)).toEqual(['transaction', 'invoice', 'credit']);
  });
});
