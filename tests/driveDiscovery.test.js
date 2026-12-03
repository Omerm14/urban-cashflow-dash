import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

// discoverGoogleDriveFiles (manual sync / first sync / resync) made ONE
// files.list call with pageSize 50 and ignored nextPageToken: a folder with 300
// invoices imported 50, and last_sync then moved past the rest. It also skipped
// files by filename across all sources, so a different "invoice.pdf" was lost.
const require = createRequire(import.meta.url);
const supabasePath = require.resolve('../server/lib/supabase.js');
const googleapisPath = require.resolve('googleapis');
const spPath = require.resolve('../server/services/syncProcessor.js');

const setup = ({ pages, seenRows }) => {
  const listCalls = [];
  const drive = { files: { list: async params => {
    listCalls.push(params);
    const idx = params.pageToken ? Number(params.pageToken) : 0;
    return { data: { files: pages[idx], nextPageToken: idx + 1 < pages.length ? String(idx + 1) : undefined } };
  } } };
  require.cache[googleapisPath] = { id: googleapisPath, filename: googleapisPath, loaded: true, exports: {
    google: { auth: { OAuth2: class { setCredentials() {} on() {} } }, drive: () => drive, gmail: () => ({}) },
  } };
  const eqs = [];
  require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: {
    from: table => {
      const c = {
        select: () => c, order: () => c,
        eq: (col, val) => { eqs.push([table, col, val]); return c; },
        range: () => Promise.resolve({ data: table === 'invoices' ? seenRows : [], error: null, count: seenRows.length }),
        insert: () => ({ then: r => r({ error: null }) }),
      };
      return c;
    },
  } };
  delete require.cache[spPath];
  return { sp: require(spPath), listCalls, eqs };
};

describe('discoverGoogleDriveFiles', () => {
  it('lists every page, not just the first 50', async () => {
    const mk = (from, n) => Array.from({ length: n }, (_, i) => ({ id: `f${from + i}`, name: `doc${from + i}.pdf`, mimeType: 'application/pdf' }));
    const { sp, listCalls } = setup({ pages: [mk(0, 100), mk(100, 100), mk(200, 100)], seenRows: [] });
    const res = await sp.discoverGoogleDriveFiles({ id: 'i1', credentials: {}, config: {}, last_sync: null }, 'u1');
    expect(res.filesFound).toBe(300);
    expect(res.files).toHaveLength(300);
    expect(listCalls.length).toBe(3);
  });

  it('skips by Drive file id; a different file with an already-seen name is NOT skipped', async () => {
    const files = [
      { id: 'A', name: 'invoice.pdf', mimeType: 'application/pdf' },  // already imported (by id)
      { id: 'B', name: 'invoice.pdf', mimeType: 'application/pdf' },  // different file, same name
      { id: 'C', name: 'old-scan.pdf', mimeType: 'application/pdf' }, // legacy row without drive_file_id
    ];
    const seenRows = [
      { source_file: 'invoice.pdf', sync_source: 'google_drive', sync_source_meta: { drive_file_id: 'A' } },
      { source_file: 'old-scan.pdf (page 2)', sync_source: 'google_drive', sync_source_meta: {} },
    ];
    const { sp, eqs } = setup({ pages: [files], seenRows });
    const res = await sp.discoverGoogleDriveFiles({ id: 'i1', credentials: {}, config: {}, last_sync: null }, 'u1');
    expect(res.files.map(f => f.id)).toEqual(['B']);
    expect(eqs).toContainEqual(['invoices', 'user_id', 'u1']);
    expect(eqs).toContainEqual(['invoices', 'sync_source', 'google_drive']);
  });
});
