import { describe, it, expect, vi, afterEach } from 'vitest';
import { createRequire } from 'node:module';

// The invoices_dedup_key unique index (migration 005) is the last-resort dedup
// guard. When it fires (e.g. two syncs racing), the row is a duplicate: it must
// be logged as dedup_skipped and counted as skipped, not as an OCR failure.
const require = createRequire(import.meta.url);
const supabasePath = require.resolve('../server/lib/supabase.js');
const spPath = require.resolve('../server/services/syncProcessor.js');

const setup = (insertError) => {
  const events = [];
  require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: {
    from: table => {
      let payload;
      const b = {
        select: () => b, limit: () => b, like: () => b, eq: () => b, order: () => b, range: () => b,
        insert: row => {
          if (table === 'sync_events') { events.push(row.event_type || row.type || row); return { then: r => r({ error: null }) }; }
          payload = row; return b;
        },
        single: () => table === 'integrations'
          ? Promise.resolve({ data: { cancel_requested: false }, error: null })
          : Promise.resolve({ data: null, error: insertError }),
        then: r => r({ data: [], error: null }),
      };
      return b;
    },
  } };
  delete require.cache[spPath];
  return { sp: require(spPath), events };
};

const run = async (sp) => {
  global.fetch = vi.fn(async url => url.endsWith('/account/token')
    ? { ok: true, json: async () => ({ token: 't' }) }
    : { ok: true, json: async () => ({ items: [{ id: 'g1', number: 'A1', date: '2026-11-01T00:00:00Z', amount: 50, supplier: { name: 'ספק' } }] }) });
  return sp.syncGreenInvoice({ id: 'i', credentials: { apiKey: 'k', apiSecret: 's' }, config: {} }, 'u1');
};

afterEach(() => { delete global.fetch; vi.restoreAllMocks(); });

describe('unique violation (23505) on insert', () => {
  it('is a skip, not an error', async () => {
    const { sp, events } = setup({ code: '23505', message: 'duplicate key value violates unique constraint "invoices_dedup_key"' });
    const res = await run(sp);
    expect(res).toMatchObject({ added: 0, skipped: 1, errors: 0 });
    expect(JSON.stringify(events)).toContain('dedup_skipped');
    expect(JSON.stringify(events)).not.toContain('ocr_failed');
  });

  it('other insert errors still count as errors', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { sp } = setup({ code: '23502', message: 'null value' });
    const res = await run(sp);
    expect(res).toMatchObject({ added: 0, errors: 1 });
  });

  it('isUniqueViolation only matches 23505', () => {
    const { sp } = setup(null);
    expect(sp.isUniqueViolation({ code: '23505' })).toBe(true);
    expect(sp.isUniqueViolation({ message: 'duplicate key' })).toBe(false);
    expect(sp.isUniqueViolation(null)).toBe(false);
  });
});
