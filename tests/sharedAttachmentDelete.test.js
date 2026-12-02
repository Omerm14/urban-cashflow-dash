import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

// Multi-page PDFs store ONE object (`${userId}/${hash}.pdf`) shared by every
// page's invoice row. Deleting one page's invoice used to delete that object
// and break the preview of the other pages. The object is now deleted only
// when no surviving row of the same user still references it.
const require = createRequire(import.meta.url);
const supabasePath = require.resolve('../server/lib/supabase.js');
const storagePath = require.resolve('../server/lib/storage.js');
const plansPath = require.resolve('../server/lib/plans.js');

const makeRes = () => ({
  statusCode: 200, body: null,
  status(c) { this.statusCode = c; return this; },
  json(b) { this.body = b; return this; },
});

// rows: the user's invoices table. Records every filter for scoping asserts.
const setup = (rows) => {
  const deleted = [];
  const calls = [];
  const db = { rows: [...rows] };
  const from = () => {
    const f = { eq: {}, in: {}, op: 'select' };
    const apply = () => db.rows.filter(r =>
      Object.entries(f.eq).every(([k, v]) => r[k] === v) &&
      Object.entries(f.in).every(([k, v]) => v.includes(r[k])));
    const chain = {
      select: () => chain,
      delete: () => { f.op = 'delete'; return chain; },
      eq: (k, v) => { f.eq[k] = v; calls.push(['eq', k, v]); return chain; },
      in: (k, v) => { f.in[k] = v; return chain; },
      maybeSingle: () => Promise.resolve({ data: apply()[0] || null, error: null }),
      then: (resolve) => {
        const hit = apply();
        if (f.op === 'delete') { db.rows = db.rows.filter(r => !hit.includes(r)); return resolve({ error: null }); }
        return resolve({ data: hit, error: null });
      },
    };
    return chain;
  };
  for (const k of Object.keys(require.cache)) if (k.includes('/server/')) delete require.cache[k];
  require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: { from } };
  require.cache[storagePath] = { id: storagePath, filename: storagePath, loaded: true,
    exports: { deleteAttachment: async (p) => { deleted.push(p); } } };
  require.cache[plansPath] = { id: plansPath, filename: plansPath, loaded: true,
    exports: { assertEntitlement: async () => ({ plan: 'pro' }), assertInvoiceLimit: async () => {} } };
  const invoices = require('../server/routes/invoices.js');
  return { invoices, deleted, calls, db };
};

const shared = 'u1/abc.pdf';

describe('shared-attachment delete', () => {
  it('keeps the object when another page of the same PDF still references it', async () => {
    const { invoices, deleted, db } = setup([
      { id: 'p1', user_id: 'u1', attachment_path: shared },
      { id: 'p2', user_id: 'u1', attachment_path: shared },
    ]);
    const res = makeRes();
    await invoices.remove({ user: { id: 'u1' }, params: { id: 'p1' } }, res);
    expect(res.body).toEqual({ ok: true });
    expect(deleted).toEqual([]);
    expect(db.rows.map(r => r.id)).toEqual(['p2']);
  });

  it('deletes the object once the last referencing row is removed', async () => {
    const { invoices, deleted } = setup([{ id: 'p2', user_id: 'u1', attachment_path: shared }]);
    await invoices.remove({ user: { id: 'u1' }, params: { id: 'p2' } }, makeRes());
    expect(deleted).toEqual([shared]);
  });

  it('bulk delete of all pages deletes the shared object exactly once', async () => {
    const { invoices, deleted } = setup([
      { id: 'p1', user_id: 'u1', attachment_path: shared },
      { id: 'p2', user_id: 'u1', attachment_path: shared },
      { id: 'x', user_id: 'u1', attachment_path: 'u1/other.png' },
    ]);
    const res = makeRes();
    await invoices.bulkRemove({ user: { id: 'u1' }, body: { ids: ['p1', 'p2', 'x'] } }, res);
    expect(res.body).toMatchObject({ ok: true, deleted: 3 });
    expect(deleted.sort()).toEqual(['u1/abc.pdf', 'u1/other.png']);
  });

  it('bulk delete of some pages keeps the object for the surviving page', async () => {
    const { invoices, deleted } = setup([
      { id: 'p1', user_id: 'u1', attachment_path: shared },
      { id: 'p2', user_id: 'u1', attachment_path: shared },
    ]);
    await invoices.bulkRemove({ user: { id: 'u1' }, body: { ids: ['p1'] } }, makeRes());
    expect(deleted).toEqual([]);
  });

  it("another user's row with the same path never blocks or leaks — lookup is user-scoped", async () => {
    const { invoices, deleted, calls } = setup([
      { id: 'p1', user_id: 'u1', attachment_path: shared },
      { id: 'z', user_id: 'u2', attachment_path: shared },
    ]);
    await invoices.remove({ user: { id: 'u1' }, params: { id: 'p1' } }, makeRes());
    expect(deleted).toEqual([shared]);
    expect(calls.filter(c => c[1] === 'user_id').every(c => c[2] === 'u1')).toBe(true);
  });
});
