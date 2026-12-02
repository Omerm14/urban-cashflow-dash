import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Migrations 001/004 left FOR ALL client policies on integrations and sync_jobs
// (lets a user write their own integration config with the anon key — incl.
// another tenant's WhatsApp phone). Every such policy must be dropped by a
// later migration.
const dir = join(process.cwd(), 'supabase', 'migrations');
const files = readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
const sql = files.map(f => [f, readFileSync(join(dir, f), 'utf8').replace(/--.*$/gm, '')]);

const created = [];
const dropped = new Set();
for (const [file, text] of sql) {
  for (const m of text.matchAll(/create\s+policy\s+("?[^"\s]+[^"]*"?|\S+)\s+on\s+(\w+)([\s\S]*?);/gi)) {
    const name = m[1].replace(/"/g, ''), table = m[2], body = m[3];
    const forClause = (body.match(/\bfor\s+(all|select|insert|update|delete)\b/i) || [, 'all'])[1].toLowerCase();
    created.push({ file, name, table, forClause });
  }
  for (const m of text.matchAll(/drop\s+policy\s+if\s+exists\s+("[^"]+"|\S+)\s+on\s+(\w+)/gi)) {
    dropped.add(`${m[2]}::${m[1].replace(/"/g, '')}`);
  }
}

describe('integrations / sync_jobs RLS', () => {
  it('no client write-capable policy survives on server-mediated tables', () => {
    const live = created.filter(p => ['integrations', 'sync_jobs'].includes(p.table)
      && p.forClause !== 'select' && !dropped.has(`${p.table}::${p.name}`));
    expect(live).toEqual([]);
  });
  it('the parser actually saw the legacy policies (guards against a vacuous pass)', () => {
    expect(created.some(p => p.name === 'Users manage own integrations')).toBe(true);
    expect(created.some(p => p.name === 'sync_jobs_own')).toBe(true);
  });
});
