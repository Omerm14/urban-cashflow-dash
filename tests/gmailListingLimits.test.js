import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const supabasePath = require.resolve('../server/lib/supabase.js');
const spPath = require.resolve('../server/services/syncProcessor.js');
const { nextLastSync } = require('../server/lib/syncCursor.js');

// A Gmail/Drive listing that hit its page cap used to advance last_sync anyway,
// so every message older than the listed ones was skipped forever.
describe('nextLastSync keeps the cursor when the listing was truncated', () => {
  it('returns null for a truncated run', () => {
    expect(nextLastSync(new Date('2026-12-01T10:00:00Z'), { added: 5, errors: 0, truncated: true })).toBeNull();
  });
  it('still advances for a complete run', () => {
    expect(nextLastSync(new Date('2026-12-01T10:00:00Z'), { added: 5, errors: 0 })).toBe('2026-12-01T09:55:00.000Z');
  });
});

// The "already imported" Gmail lookup was a single select (1000-row cap): with
// more Gmail invoices than that, older messages were re-downloaded every run.
describe('getImportedGmailRows', () => {
  it('pages past 1000 rows, scoped by user_id', async () => {
    const total = 2300;
    const eqs = [];
    const from = () => {
      let range = [0, 0];
      const b = {
        select: () => b, order: () => b,
        eq: (k, v) => { eqs.push([k, v]); return b; },
        range: (f, t) => { range = [f, t]; return b; },
        then: r => {
          const [f, t] = range;
          const n = Math.max(0, Math.min(t, total - 1) - f + 1);
          return r({ data: Array.from({ length: n }, (_, i) => ({ sync_source_meta: { gmail_message_id: `m${f + i}` } })), error: null });
        },
      };
      return b;
    };
    require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: { from } };
    delete require.cache[spPath];
    const { getImportedGmailRows } = require(spPath);
    const rows = await getImportedGmailRows('u1');
    expect(rows).toHaveLength(total);
    expect(eqs).toContainEqual(['user_id', 'u1']);
  });
});
