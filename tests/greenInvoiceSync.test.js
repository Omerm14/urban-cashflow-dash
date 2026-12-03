import { describe, it, expect, vi, afterEach } from 'vitest';
import { createRequire } from 'node:module';

// Green Invoice: only page 1 was fetched (backlog > 100 lost), and expenses
// were re-imported on every rolling-lookback sync because nothing checked the
// expense id.
const require = createRequire(import.meta.url);
const supabasePath = require.resolve('../server/lib/supabase.js');
const spPath = require.resolve('../server/services/syncProcessor.js');

const setup = ({ alreadyImported = new Set() } = {}) => {
  const inserted = [];
  const lookups = [];
  require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: {
    from: table => {
      const st = {};
      const b = {
        select: () => b, limit: () => b, like: () => b, order: () => b, range: () => b,
        eq: (c, v) => { st[c] = v; return b; },
        insert: row => { if (table === 'invoices') inserted.push(row); return table === 'sync_events' ? { then: r => r({ error: null }) } : b; },
        single: () => table === 'integrations'
          ? Promise.resolve({ data: { cancel_requested: false }, error: null })
          : Promise.resolve({ data: { id: 'x' }, error: null }),
        then: r => {
          if (table === 'invoices' && st.sync_source === 'green_invoice') {
            lookups.push({ ...st });
            return r({ data: [...alreadyImported].map(source_file => ({ source_file })), error: null });
          }
          if (table === 'invoices' && st.source_file) {
            lookups.push({ ...st });
            return r({ data: alreadyImported.has(st.source_file) ? [{ id: 'old' }] : [], error: null });
          }
          return r({ data: [], error: null });
        },
      };
      return b;
    },
  } };
  delete require.cache[spPath];
  return { sp: require(spPath), inserted, lookups };
};

const doc = id => ({ id, number: '', date: '2026-11-01T00:00:00Z', amount: 100, supplier: { name: 'ספק' } });
afterEach(() => { delete global.fetch; });

describe('syncGreenInvoice', () => {
  it('fetches every page until a short page', async () => {
    const pages = [Array.from({ length: 100 }, (_, i) => doc(`a${i}`)), Array.from({ length: 100 }, (_, i) => doc(`b${i}`)), [doc('c0')]];
    const bodies = [];
    global.fetch = vi.fn(async (url, opts) => {
      if (url.endsWith('/account/token')) return { ok: true, json: async () => ({ token: 't' }) };
      const body = JSON.parse(opts.body); bodies.push(body);
      return { ok: true, json: async () => ({ items: pages[body.page - 1] || [] }) };
    });
    const { sp, inserted } = setup();
    const res = await sp.syncGreenInvoice({ id: 'i', credentials: { apiKey: 'k', apiSecret: 's' }, config: {} }, 'u1');
    expect(bodies.map(b => b.page)).toEqual([1, 2, 3]);
    expect(res.filesFound).toBe(201);
    expect(inserted).toHaveLength(201);
    expect(inserted[0].attachment_status).toBe('missing');
  });

  it('skips expenses already imported (by green invoice id, scoped to the user)', async () => {
    global.fetch = vi.fn(async url => url.endsWith('/account/token')
      ? { ok: true, json: async () => ({ token: 't' }) }
      : { ok: true, json: async () => ({ items: [doc('g1'), doc('g2')] }) });
    const { sp, inserted, lookups } = setup({ alreadyImported: new Set(['green_invoice_g1']) });
    const res = await sp.syncGreenInvoice({ id: 'i', credentials: { apiKey: 'k', apiSecret: 's' }, config: {} }, 'u1');
    expect(inserted.map(r => r.source_file)).toEqual(['green_invoice_g2']);
    expect(res.skipped).toBe(1);
    expect(lookups.every(l => l.user_id === 'u1')).toBe(true);
  });

  it('looks back an extra window before last_sync (back-dated expenses)', async () => {
    let body;
    global.fetch = vi.fn(async (url, opts) => {
      if (url.endsWith('/account/token')) return { ok: true, json: async () => ({ token: 't' }) };
      body = JSON.parse(opts.body);
      return { ok: true, json: async () => ({ items: [] }) };
    });
    const { sp } = setup();
    await sp.syncGreenInvoice({ id: 'i', credentials: { apiKey: 'k', apiSecret: 's' }, config: {}, last_sync: '2026-12-01T00:00:00Z' }, 'u1');
    expect(body.fromDate).toBe('2026-10-02');
  });
});
