import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

// Code-review fixes:
//  - a partially saved file (one page's save failed) must be retried, not
//    skipped forever by the file_hash check;
//  - a failed file counts as an error (holds last_sync) only while attempts remain,
//    so one permanently broken file can't freeze the cursor;
//  - a canonical-only invoice-number match needs the same amount to be "exact".
const require = createRequire(import.meta.url);
const supabasePath = require.resolve('../server/lib/supabase.js');
const extractionPath = require.resolve('../server/lib/extraction.js');
const spPath = require.resolve('../server/services/syncProcessor.js');

const load = ({ hashRows = [], priorFailures = 0, extract }) => {
  const calls = { extract: 0 };
  const from = table => {
    const b = {
      select: () => b, eq: () => b, limit: () => b, like: () => b, order: () => b, range: () => b,
      insert: () => (table === 'sync_events' ? { then: r => r({ error: null }) } : b),
      then: r => {
        if (table === 'sync_events') return r({ count: priorFailures, error: null });
        return r({ data: hashRows, error: null });
      },
    };
    return b;
  };
  require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: { from } };
  require.cache[extractionPath] = { id: extractionPath, filename: extractionPath, loaded: true,
    exports: { extractFromBuffer: async () => { calls.extract++; return extract(); } } };
  delete require.cache[spPath];
  return { sp: require(spPath), calls };
};

describe('processFile retry bounds', () => {
  it('skips identical bytes when the earlier import had no failures', async () => {
    const { sp, calls } = load({ hashRows: [{ id: 'x' }], priorFailures: 0, extract: () => [] });
    const res = await sp.processFile(Buffer.from('a'), 'a.pdf', 'application/pdf', 'u1', [], 'i', 'google_drive');
    expect(res.skipped).toBe(1);
    expect(calls.extract).toBe(0);
  });

  it('re-runs a file whose earlier import partially failed', async () => {
    const { sp, calls } = load({ hashRows: [{ id: 'x' }], priorFailures: 1, extract: () => [] });
    await sp.processFile(Buffer.from('a'), 'a.pdf', 'application/pdf', 'u1', [], 'i', 'google_drive');
    expect(calls.extract).toBe(1);
  });

  it('an OCR failure holds the cursor while attempts remain, and stops after the limit', async () => {
    const boom = () => { throw new Error('bad'); };
    let { sp } = load({ priorFailures: 0, extract: boom });
    expect((await sp.processFile(Buffer.from('a'), 'a.pdf', 'application/pdf', 'u1', [], 'i', 'google_drive')).failed).toBe(1);
    ({ sp } = load({ priorFailures: sp.MAX_ITEM_ATTEMPTS - 1, extract: boom }));
    expect((await sp.processFile(Buffer.from('a'), 'a.pdf', 'application/pdf', 'u1', [], 'i', 'google_drive')).failed).toBe(0);
  });
});

describe('server classifyDuplicateMatch: canonical-only match needs same amount', () => {
  it('reordered number + same amount → exact; different raw numbers + different amount → not exact', () => {
    const { sp } = load({ extract: () => [] });
    const existing = [{ supplier: 'X', invoice_no: 'SI266000658', amount: 4120, invoice_date: '2026-10-05' }];
    expect(sp.classifyDuplicateMatch({ supplier: 'X', invoice_no: '266000658SI', amount: 4120, invoice_date: '2026-10-05' }, existing)).toBe('exact');
    const ex2 = [{ supplier: 'X', invoice_no: '1-2', amount: 100, invoice_date: '2026-01-01' }];
    expect(sp.classifyDuplicateMatch({ supplier: 'X', invoice_no: '2-1', amount: 250, invoice_date: '2026-01-05' }, ex2)).toBeNull();
    expect(sp.classifyDuplicateMatch({ supplier: 'X', invoice_no: '1-2', amount: 250, invoice_date: '2026-01-05' }, ex2)).toBe('exact');
  });
});
