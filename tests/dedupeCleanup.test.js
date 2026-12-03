import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

// Duplicate cleanup: extra copies of one invoice are marked duplicate_of the
// kept row (hidden, undoable) — never deleted. Scoped to the calling user.
const require = createRequire(import.meta.url);
const { planDuplicateCleanup } = require('../server/lib/dedupePlan.js');
const supabasePath = require.resolve('../server/lib/supabase.js');
const storagePath = require.resolve('../server/lib/storage.js');
const plansPath = require.resolve('../server/lib/plans.js');

const inv = (id, o = {}) => ({
  id, user_id: 'u1', supplier: 'אילנס שיווק והפצה', invoice_no: 'SI266000658', amount: 1000,
  invoice_date: '2026-10-01', status: 'Unpaid', invoice_type: 'invoice', attachment_path: null,
  created_at: `2026-10-0${id.length}T00:00:00Z`, duplicate_of: null, ...o,
});

describe('planDuplicateCleanup', () => {
  it('groups RTL-reordered numbers and keeps Paid → file → oldest', () => {
    const rows = [
      inv('a', { created_at: '2026-10-01' }),
      inv('b', { invoice_no: '266000658SI', created_at: '2026-10-02', attachment_path: 'u1/x.pdf' }),
      inv('c', { invoice_no: 'SI 266000658', created_at: '2026-10-03', status: 'paid' }),
    ];
    const { auto, review } = planDuplicateCleanup(rows);
    expect(review).toEqual([]);
    expect(auto).toHaveLength(1);
    expect(auto[0].keep).toBe('c');                // Paid wins
    expect(auto[0].hide.sort()).toEqual(['a', 'b']);
    expect(auto[0].extra_amount).toBe(2000);

    const noPaid = planDuplicateCleanup(rows.slice(0, 2)).auto[0];
    expect(noPaid.keep).toBe('b');                 // has the file
    const plain = planDuplicateCleanup([inv('a', { created_at: '2026-10-05' }), inv('bb', { created_at: '2026-10-01' })]).auto[0];
    expect(plain.keep).toBe('bb');                 // oldest
  });

  it('groups supplier spelling variants that match one saved supplier', () => {
    const rows = [inv('a', { supplier: 'אילנס שיווק' }), inv('b', { supplier: 'אילנס שיווק והפצה בע"מ' })];
    expect(planDuplicateCleanup(rows, [{ id: 's', name: 'אילנס שיווק והפצה' }]).auto).toHaveLength(1);
    expect(planDuplicateCleanup(rows, []).auto).toHaveLength(0);
  });

  it('sends unsure matches to review, never to auto', () => {
    const diffAmount = [inv('a'), inv('b', { amount: 999 })];
    let p = planDuplicateCleanup(diffAmount);
    expect(p.auto).toEqual([]);
    expect(p.review).toHaveLength(1);

    const noNumber = [inv('a', { invoice_no: '' }), inv('b', { invoice_no: null })];
    p = planDuplicateCleanup(noNumber);
    expect(p.auto).toEqual([]);
    expect(p.review).toHaveLength(1);
  });

  it('leaves different invoices, credits vs invoices, and already-hidden rows alone', () => {
    expect(planDuplicateCleanup([inv('a'), inv('b', { invoice_no: 'SI266000659' })])).toEqual({ auto: [], review: [] });
    expect(planDuplicateCleanup([inv('a'), inv('b', { invoice_type: 'credit' })])).toEqual({ auto: [], review: [] });
    expect(planDuplicateCleanup([inv('a'), inv('b', { duplicate_of: 'a' })])).toEqual({ auto: [], review: [] });
    // Same number, different supplier = different invoice.
    expect(planDuplicateCleanup([inv('a'), inv('b', { supplier: 'תנובה' })])).toEqual({ auto: [], review: [] });
  });
});

const makeRes = () => ({
  statusCode: 200, body: null,
  status(c) { this.statusCode = c; return this; },
  json(b) { this.body = b; return this; },
});

// Minimal PostgREST mock over an in-memory table; records every user_id filter.
const setup = (invoiceRows, supplierRows = [], { uniqueIndex = false } = {}) => {
  const db = { invoices: invoiceRows.map(r => ({ ...r })), suppliers: supplierRows };
  const scoped = [];
  const from = table => {
    const f = { eq: {}, in: {}, is: {}, not: {}, op: 'select', patch: null, range: null };
    const match = r =>
      Object.entries(f.eq).every(([k, v]) => r[k] === v) &&
      Object.entries(f.in).every(([k, v]) => v.includes(r[k])) &&
      Object.entries(f.is).every(([k]) => r[k] == null) &&
      Object.entries(f.not).every(([k]) => r[k] != null);
    const chain = {
      select: () => chain,
      update: patch => { f.op = 'update'; f.patch = patch; return chain; },
      delete: () => { f.op = 'delete'; return chain; },
      eq: (k, v) => { f.eq[k] = v; if (k === 'user_id') scoped.push([table, f.op, v]); return chain; },
      in: (k, v) => { f.in[k] = v; return chain; },
      is: (k, v) => { f.is[k] = v; return chain; },
      not: (k) => { f.not[k] = true; return chain; },
      order: () => chain,
      range: (a, b) => { f.range = [a, b]; return chain; },
      limit: n => { f.range = [0, n - 1]; return chain; },
      maybeSingle: () => ({ then: resolve => chain.then(({ data, error }) => resolve({ data: data?.[0] ?? null, error })) }),
      then: resolve => {
        let hit = db[table].filter(match);
        if (f.op === 'update') {
          // Migration 024's index: an exact copy can't become active next to its original.
          if (uniqueIndex && f.patch.duplicate_of === null) {
            const active = db[table].filter(r => !r.duplicate_of && !hit.includes(r));
            const key = r => `${r.user_id}|${r.invoice_no}|${r.amount}`;
            const keys = hit.map(key);
            if (keys.some((k, i) => keys.indexOf(k) !== i || active.some(a => key(a) === k)))
              return resolve({ data: null, error: { code: '23505', message: 'duplicate key' } });
          }
          hit.forEach(r => Object.assign(r, f.patch)); return resolve({ data: hit.map(r => ({ id: r.id })), error: null });
        }
        if (f.op === 'delete') { db[table] = db[table].filter(r => !hit.includes(r)); return resolve({ data: null, error: null }); }
        if (f.range) hit = hit.slice(f.range[0], f.range[1] + 1);
        return resolve({ data: hit, error: null });
      },
    };
    return chain;
  };
  for (const k of Object.keys(require.cache)) if (k.includes('/server/')) delete require.cache[k];
  require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: { from } };
  require.cache[storagePath] = { id: storagePath, filename: storagePath, loaded: true, exports: {} };
  require.cache[plansPath] = { id: plansPath, filename: plansPath, loaded: true,
    exports: { assertEntitlement: async () => ({}), assertInvoiceLimit: async () => {} } };
  return { routes: require('../server/routes/invoices.js'), db, scoped };
};

describe('POST /api/invoices/dedupe', () => {
  const rows = () => [
    inv('a', { created_at: '2026-10-01' }),
    inv('b', { invoice_no: '266000658SI', created_at: '2026-10-02' }),
    inv('r1', { invoice_no: 'X1', amount: 50 }), inv('r2', { invoice_no: 'X1', amount: 60 }),
    // Another user's identical invoice must never be touched or matched.
    inv('other', { user_id: 'u2' }),
  ];

  it('dry run changes nothing', async () => {
    const { routes, db } = setup(rows());
    const res = makeRes();
    await routes.dedupe({ user: { id: 'u1' }, body: {} }, res);
    expect(res.body.auto).toHaveLength(1);
    expect(res.body.review).toHaveLength(1);
    expect(res.body.applied).toEqual([]);
    expect(db.invoices.every(r => r.duplicate_of == null)).toBe(true);
  });

  it('apply hides only the auto copies of this user, and is idempotent', async () => {
    const { routes, db, scoped } = setup(rows());
    const res = makeRes();
    await routes.dedupe({ user: { id: 'u1' }, body: { apply: true } }, res);
    expect(res.body.applied).toEqual(['b']);
    expect(db.invoices.find(r => r.id === 'b').duplicate_of).toBe('a');
    expect(db.invoices.filter(r => r.duplicate_of).map(r => r.id)).toEqual(['b']);
    expect(scoped.every(([, , uid]) => uid === 'u1')).toBe(true);
    expect(scoped.some(([t, op]) => t === 'invoices' && op === 'update')).toBe(true);

    const again = makeRes();
    await routes.dedupe({ user: { id: 'u1' }, body: { apply: true } }, again);
    expect(again.body.applied).toEqual([]);
    expect(again.body.hidden_total).toBe(1);
  });

  it('include_review applies only the previewed review groups', async () => {
    const { routes, db } = setup(rows());
    await routes.dedupe({ user: { id: 'u1' }, body: { apply: true, include_review: true, keep_ids: ['nope'] } }, makeRes());
    expect(db.invoices.filter(r => r.duplicate_of).map(r => r.id)).toEqual(['b']);
    await routes.dedupe({ user: { id: 'u1' }, body: { apply: true, include_review: true, keep_ids: ['r1'] } }, makeRes());
    expect(db.invoices.filter(r => r.duplicate_of).map(r => r.id).sort()).toEqual(['b', 'r2']);
  });

  it('undo restores this user\'s hidden copies only', async () => {
    const { routes, db } = setup([
      inv('a'), inv('b', { duplicate_of: 'a' }), inv('c', { duplicate_of: 'a' }),
      inv('x', { user_id: 'u2', duplicate_of: 'other' }),
    ]);
    const one = makeRes();
    await routes.undoDedupe({ user: { id: 'u1' }, body: { ids: ['b', 'x'] } }, one);
    expect(one.body.restored).toEqual(['b']);
    const all = makeRes();
    await routes.undoDedupe({ user: { id: 'u1' }, body: {} }, all);
    expect(all.body.restored).toEqual(['c']);
    expect(db.invoices.find(r => r.id === 'x').duplicate_of).toBe('other');
  });
});

describe('review follow-ups', () => {
  it('undo after migration 024 restores what it can and reports exact copies as blocked', async () => {
    const { routes, db } = setup([
      inv('a'), inv('b', { duplicate_of: 'a' }),                          // exact copy: stays hidden
      inv('c', { invoice_no: 'X9', amount: 5 }), inv('d', { invoice_no: 'X9', amount: 6, duplicate_of: 'c' }),
    ], [], { uniqueIndex: true });
    const res = makeRes();
    await routes.undoDedupe({ user: { id: 'u1' }, body: {} }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body.restored).toEqual(['d']);
    expect(res.body.blocked).toEqual(['b']);
    expect(db.invoices.find(r => r.id === 'b').duplicate_of).toBe('a');
  });

  it('deleting a kept invoice deletes its hidden copies too (never un-hides them)', async () => {
    const { routes, db } = setup([
      inv('a'), inv('b', { duplicate_of: 'a' }), inv('c', { duplicate_of: 'a' }),
      inv('x', { user_id: 'u2', duplicate_of: 'a' }),                     // other user's row is never touched
      inv('keep-me', { invoice_no: 'Z1' }),
    ]);
    const res = makeRes();
    await routes.remove({ user: { id: 'u1' }, params: { id: 'a' } }, res);
    expect(res.body.ok).toBe(true);
    expect(db.invoices.map(r => r.id).sort()).toEqual(['keep-me', 'x']);
  });

  it('a stale plan never hides rows under a kept row that is itself hidden', async () => {
    const { routes, db } = setup([inv('a', { duplicate_of: 'zz' }), inv('b'), inv('c', { duplicate_of: 'b' })]);
    // Plan made before 'a' was hidden: keep a, hide b.
    expect(await routes._markGroup('u1', { keep: 'a', hide: ['b'] })).toEqual([]);
    expect(db.invoices.find(r => r.id === 'b').duplicate_of).toBe(null);
    // Kept row active: b is hidden, and c (pointing at b) follows to a — no chains.
    db.invoices.find(r => r.id === 'a').duplicate_of = null;
    expect(await routes._markGroup('u1', { keep: 'a', hide: ['b'] })).toEqual(['b']);
    expect(db.invoices.find(r => r.id === 'c').duplicate_of).toBe('a');
  });
});

describe('client: hidden duplicates', async () => {
  const { splitHiddenDuplicates, shouldAutoDedupe } = await import('../src/utils/dedupe.js');

  it('splits marked copies out of the visible list', () => {
    const { visible, hidden } = splitHiddenDuplicates([{ id: 'a' }, { id: 'b', duplicate_of: 'a' }, { id: 'c', duplicate_of: null }]);
    expect(visible.map(r => r.id)).toEqual(['a', 'c']);
    expect(hidden.map(r => r.id)).toEqual(['b']);
  });

  it('auto-cleans only when a flagged duplicate has an invoice number', () => {
    const rows = [{ id: 'a', invoiceNo: 'SI1' }, { id: 'b', invoiceNo: '' }];
    expect(shouldAutoDedupe(rows, new Set())).toBe(false);
    expect(shouldAutoDedupe(rows, new Set(['b']))).toBe(false);
    expect(shouldAutoDedupe(rows, new Set(['a', 'b']))).toBe(true);
  });
});
