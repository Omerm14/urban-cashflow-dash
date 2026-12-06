import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

// Synced invoices (Drive / Gmail / WhatsApp / Green Invoice) never got the
// English→Hebrew supplier fallback that manual upload has, so a supplier whose
// letterhead is in English came in "unrecognised", with no due date, in its own
// group. resolveSupplier adds that fallback to the sync path.
const require = createRequire(import.meta.url);
const { resolveSupplier, isLatinOnly } = require('../server/lib/supplierMatch.js');

const suppliers = [{ name: 'אילנס שיווק והפצה', terms: 'shotef_60' }, { name: 'תנובה', terms: 'shotef' }];
const fakeTranslate = map => {
  const calls = [];
  return { calls, fn: async n => { calls.push(n); if (map[n] instanceof Error) throw map[n]; return { hebrew: map[n] }; } };
};

describe('isLatinOnly', () => {
  it('only English-only names trigger translation', () => {
    expect(isLatinOnly('Ilans Marketing Ltd')).toBe(true);
    expect(isLatinOnly('אילנס Ltd')).toBe(false);
    expect(isLatinOnly('12345')).toBe(false);
  });
});

describe('resolveSupplier', () => {
  it('direct Hebrew match makes no translate call', async () => {
    const tr = fakeTranslate({});
    const r = await resolveSupplier('אילנס שיווק והפצה בע"מ', suppliers, { translate: tr.fn, cache: new Map() });
    expect(r.sup.name).toBe('אילנס שיווק והפצה');
    expect(r.translated).toBe(false);
    expect(tr.calls).toHaveLength(0);
  });
  it('English name translated to a saved Hebrew supplier matches it', async () => {
    const tr = fakeTranslate({ 'Ilans Marketing & Distribution Ltd': 'אילנס שיווק והפצה בע"מ' });
    const r = await resolveSupplier('Ilans Marketing & Distribution Ltd', suppliers, { translate: tr.fn, cache: new Map() });
    expect(r.sup.name).toBe('אילנס שיווק והפצה');
    expect(r.translated).toBe(true);
  });
  it('no match after translation → null', async () => {
    const tr = fakeTranslate({ 'Acme Ltd': 'אקמה בע"מ' });
    const r = await resolveSupplier('Acme Ltd', suppliers, { translate: tr.fn, cache: new Map() });
    expect(r.sup).toBeNull();
  });
  it('same unknown name twice in one run → one translate call', async () => {
    const tr = fakeTranslate({ 'Acme Ltd': 'אקמה' });
    const cache = new Map();
    await resolveSupplier('Acme Ltd', suppliers, { translate: tr.fn, cache });
    await resolveSupplier('acme ltd ', suppliers, { translate: tr.fn, cache });
    expect(tr.calls).toHaveLength(1);
  });
  it('translate failure never throws', async () => {
    const tr = fakeTranslate({ 'Acme Ltd': new Error('429') });
    await expect(resolveSupplier('Acme Ltd', suppliers, { translate: tr.fn, cache: new Map() })).resolves.toEqual({ sup: null, translated: false });
  });
  it('without a translate function it behaves like matchSupplier', async () => {
    expect((await resolveSupplier('Ilans Marketing Ltd', suppliers)).sup).toBeNull();
  });
});

describe('processFile uses the translation fallback', () => {
  const supabasePath = require.resolve('../server/lib/supabase.js');
  const storagePath = require.resolve('../server/lib/storage.js');
  const extractionPath = require.resolve('../server/lib/extraction.js');

  const load = translateCalls => {
    for (const key of Object.keys(require.cache)) {
      if (key.includes('/server/') && ![supabasePath, storagePath, extractionPath].includes(key)) delete require.cache[key];
    }
    require.cache[storagePath] = { id: storagePath, filename: storagePath, loaded: true,
      exports: { putAttachment: async ({ key }) => ({ key, backend: 'supabase' }) } };
    require.cache[extractionPath] = { id: extractionPath, filename: extractionPath, loaded: true, exports: {
      extractFromBuffer: async () => ([
        { supplier: 'Ilans Marketing Ltd', amount: '1000', invoiceDate: '2026-09-01', invoiceNo: 'SI1' },
        { supplier: 'Ilans Marketing Ltd', amount: '2000', invoiceDate: '2026-09-02', invoiceNo: 'SI2' },
      ]),
      translate: async (name, userId) => { translateCalls.push([name, userId]); return { hebrew: 'אילנס שיווק והפצה' }; },
    } };
    require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: {
      from(table) {
        if (table === 'sync_events') return { insert: () => Promise.resolve({ error: null }) };
        let last = null;
        const c = { select: () => c, eq: () => c, in: () => c, gte: () => c, or: () => c,
          limit: () => Promise.resolve({ data: [], error: null }),
          insert: row => { last = row; return c; }, update: () => c,
          single: () => Promise.resolve({ data: { id: 'x', ...last }, error: null }),
          then: resolve => resolve({ data: [], error: null }) };
        return c;
      },
    } };
    return require('../server/services/syncProcessor.js');
  };

  it('saves the saved Hebrew supplier name with a due date from its terms, translating once', async () => {
    const translateCalls = [];
    const sync = load(translateCalls);
    const { saved } = await sync.processFile(Buffer.from('pdf'), 'ilans.pdf', 'application/pdf',
      'user1', [{ name: 'אילנס שיווק והפצה', terms: 'shotef' }], 'int1', 'google_drive', {});
    expect(saved).toHaveLength(2);
    expect(saved.every(r => r.supplier === 'אילנס שיווק והפצה')).toBe(true);
    expect(saved.every(r => r.due_date)).toBe(true);
    expect(translateCalls).toEqual([['Ilans Marketing Ltd', 'user1']]);
  });
});
