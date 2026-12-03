import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

// "Invoices that never synced, even after several tries" — each cause below
// left a file permanently un-imported.
const require = createRequire(import.meta.url);
const supabasePath = require.resolve('../server/lib/supabase.js');

const { advanceBackfill, gmailBeforeTerm, driveBeforeCond, jobMetaFor } = require('../server/lib/listingBackfill.js');
const { nextLastSync, jobCursorResult, LAST_SYNC_OVERLAP_MS } = require('../server/lib/syncCursor.js');

// Fresh syncProcessor with a scripted supabase.from().
const loadSync = (from = () => ({})) => {
  for (const k of Object.keys(require.cache)) if (k.includes('/server/')) delete require.cache[k];
  require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: { from } };
  return require('../server/services/syncProcessor.js');
};

describe('backlog bigger than one listing (Gmail > 5,000 / Drive > 2,000)', () => {
  const t0 = '2026-12-01T10:00:00.000Z';

  it('a capped run stores where to continue, and holds last_sync', () => {
    const r = advanceBackfill({ prev: null, truncated: true, oldestMs: 1000, runStartedAt: t0 });
    expect(r.next).toEqual({ before_ms: 1000, resume_from: t0, had_errors: false });
    expect(r.cursorAt).toBeNull();
    expect(nextLastSync(new Date(), { truncated: true })).toBeNull();
  });

  it('the next capped run continues older and keeps the first start time', () => {
    const prev = { before_ms: 1000, resume_from: t0, had_errors: false };
    const r = advanceBackfill({ prev, truncated: true, oldestMs: 500, runStartedAt: '2026-12-02T00:00:00Z' });
    expect(r.next).toEqual({ before_ms: 500, resume_from: t0, had_errors: false });
  });

  it('when the walk reaches the end, last_sync moves to the first run start (minus overlap)', () => {
    const r = advanceBackfill({ prev: { before_ms: 500, resume_from: t0, had_errors: false }, truncated: false, runStartedAt: new Date() });
    expect(r.next).toBeNull();
    expect(r.cursorAt).toBe(new Date(Date.parse(t0) - LAST_SYNC_OVERLAP_MS).toISOString());
    expect(nextLastSync(new Date(), { cursorAt: r.cursorAt })).toBe(r.cursorAt);
  });

  it('failures during the walk keep last_sync where it was, so failed items are listed again', () => {
    expect(advanceBackfill({ prev: { before_ms: 5, resume_from: t0, had_errors: true }, truncated: false })).toEqual({ next: null, cursorAt: null, hold: true, stuck: false });
    const again = advanceBackfill({ prev: { before_ms: 5, resume_from: t0 }, truncated: false, errors: 2 });
    expect(again.next).toEqual({ before_ms: 5, resume_from: t0 });
    expect(nextLastSync(new Date(), { errors: 1, cursorAt: t0 })).toBeNull();
  });

  it('gives up instead of looping when the oldest item does not move', () => {
    const st = advanceBackfill({ prev: { before_ms: 5000, resume_from: t0 }, truncated: true, oldestMs: 5000 });
    expect(st.stuck).toBe(true);
    expect(st.next.before_ms).toBe(4000);         // keeps walking older, never restarts from the top
  });

  it('builds the "older than" query terms', () => {
    expect(gmailBeforeTerm({ before_ms: 1_700_000_000_500 })).toBe('before:1700000001');
    expect(driveBeforeCond({ before_ms: Date.parse(t0) })).toBe("modifiedTime < '2026-12-01T10:00:00.001Z'");
    expect(gmailBeforeTerm(null)).toBeNull();
  });

  it('a sync job handed off from a capped run never advances last_sync on completion', () => {
    const meta = jobMetaFor({ truncated: true, prev: null, cursorAt: null });
    expect(meta).toEqual({ truncated: true });
    expect(nextLastSync(new Date(), jobCursorResult({ meta }, 0))).toBeNull();
    const done = jobMetaFor({ truncated: false, prev: {}, cursorAt: t0 });
    expect(nextLastSync(new Date(), jobCursorResult({ meta: done }, 0))).toBe(t0);
    expect(nextLastSync(new Date(), jobCursorResult({ meta: null }, 0))).not.toBeNull();
  });
});

describe('Drive: files dropped/moved into the folder keep an old modifiedTime', () => {
  const drive = { files: { list: async () => ({ data: { files: [] } }) } };
  it('a folder-scoped sync lists the whole folder, not only files modified since last sync', async () => {
    const sync = loadSync();
    const { conditions } = await sync.driveListConditions(drive, { last_sync: '2026-11-01T00:00:00Z', config: { folder_id: 'abcDEF123_-xyz' } });
    expect(conditions).not.toContain('modifiedTime >');
    expect(conditions).toContain("'abcDEF123_-xyz' in parents");
  });
  it('keeps a chosen lookback window, the whole-Drive cutoff, and the backlog marker', async () => {
    const sync = loadSync();
    const lb = await sync.driveListConditions(drive, { config: { folder_id: 'abcDEF123_-xyz', lookback_days: 30 } });
    expect(lb.conditions).toContain('modifiedTime >');
    const whole = await sync.driveListConditions(drive, { last_sync: '2026-11-01T00:00:00Z', config: { listing_backfill: { before_ms: 0 } } });
    expect(whole.conditions).toContain("modifiedTime > '2026-11-01T00:00:00.000Z'");
    const walk = await sync.driveListConditions(drive, { config: { folder_id: 'abcDEF123_-xyz', listing_backfill: { before_ms: 1000 } } });
    expect(walk.conditions).toContain("modifiedTime < '1970-01-01T00:00:01.001Z'");
  });
});

describe('Gmail: one failed attachment marked the whole email done', () => {
  it('re-processes an email whose last pass left an attachment failed', () => {
    const sync = loadSync();
    const msgs = [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }];
    const imported = [{ sync_source_meta: { message_id: 'm1' } }, { sync_source_meta: { message_id: 'm2' } }];
    const { toProcess, skippedIds } = sync.partitionSeenGmailMessages(msgs, imported, new Set(['m2']));
    expect(skippedIds).toEqual(['m1']);
    expect(toProcess).toEqual([{ id: 'm2', retry: true }, { id: 'm3' }]);
  });

  it('retries until a clean pass or the attempt limit', async () => {
    const events = [
      ['message_incomplete', 'msg:a'],                              // retry
      ['message_incomplete', 'msg:b'], ['message_complete', 'msg:b'], // fixed
      ['message_incomplete', 'msg:c'], ['message_incomplete', 'msg:c'], ['message_incomplete', 'msg:c'], // gave up
    ].map(([event_type, source_file]) => ({ event_type, source_file }));
    const scoped = [];
    const from = () => {
      const c = { select: () => c, in: () => c, order: () => c,
        eq: (k, v) => { scoped.push([k, v]); return c; },
        range: () => Promise.resolve({ data: events, error: null }) };
      return c;
    };
    const sync = loadSync(from);
    expect([...await sync.getIncompleteGmailMessages('u1')]).toEqual(['a']);
    expect(scoped).toContainEqual(['user_id', 'u1']);
  });

  it('photos sent as application/octet-stream are picked up by extension', () => {
    const sync = loadSync();
    const parts = sync.collectGmailAttachmentParts({ parts: [
      { filename: 'scan.JPG', mimeType: 'application/octet-stream', headers: [] },
      { filename: 'inv.pdf', mimeType: 'application/x-pdf', headers: [] },
      { filename: 'notes.txt', mimeType: 'application/octet-stream', headers: [] },
    ] });
    expect(parts.map(p => p.filename)).toEqual(['scan.JPG', 'inv.pdf']);
  });
});

describe('amounts with plain formatting were dropped for good', () => {
  it('parses currency marks and thousands separators', () => {
    const { parseAmount } = loadSync();
    expect(parseAmount('₪1,234.50')).toBe(1234.5);
    expect(parseAmount('1,234')).toBe(1234);
    expect(parseAmount('3500 ש"ח')).toBe(3500);
    expect(parseAmount('ILS 99.90')).toBe(99.9);
    expect(parseAmount('-1,000')).toBe(1000);
  });
  it('still refuses anything ambiguous', () => {
    const { parseAmount } = loadSync();
    for (const v of ['₪1,234 (est)', '1,23', '1.234,50', '12a', '—', 'NaN', Infinity]) expect(parseAmount(v)).toBeNull();
  });
});

describe('a file with no invoice in it is reported, not silently dropped', () => {
  it('logs no_invoice_found', async () => {
    const extractionPath = require.resolve('../server/lib/extraction.js');
    const storagePath = require.resolve('../server/lib/storage.js');
    const logged = [];
    const from = table => {
      const c = { select: () => c, eq: () => c, order: () => c, in: () => c,
        limit: () => Promise.resolve({ data: [], error: null }),
        insert: row => { if (table === 'sync_events') logged.push(row); return Promise.resolve({ error: null }); },
        then: r => r({ count: 0, data: [], error: null }) };
      return c;
    };
    for (const k of Object.keys(require.cache)) if (k.includes('/server/')) delete require.cache[k];
    require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: { from } };
    require.cache[extractionPath] = { id: extractionPath, filename: extractionPath, loaded: true, exports: { extractFromBuffer: async () => [] } };
    require.cache[storagePath] = { id: storagePath, filename: storagePath, loaded: true, exports: { putAttachment: async () => { throw new Error('should not upload'); } } };
    const sync = require('../server/services/syncProcessor.js');
    const r = await sync.processFile(Buffer.from('x'), 'logo.png', 'image/png', 'u1', [], 'int1', 'gmail');
    expect(r).toEqual({ saved: [], skipped: 1 });
    await new Promise(res => setTimeout(res, 0));
    expect(logged.map(e => e.event_type)).toEqual(['no_invoice_found']);
    expect(logged[0].user_id).toBe('u1');
  });
});

describe('review follow-ups: folder sync must not re-read the same files every run', () => {
  it('a file read without an invoice is remembered (by id + modifiedTime) and skipped', () => {
    const sync = loadSync();
    const file = { id: 'f1', name: 'logo.png', modifiedTime: '2026-10-01T00:00:00Z' };
    const seen = { ids: new Set(), legacyNames: new Set(), done: new Set([sync.driveDoneKey(file)]) };
    expect(sync.isSeenDriveFile(seen, file)).toBe(true);
    // Edited since → read again.
    expect(sync.isSeenDriveFile(seen, { ...file, modifiedTime: '2026-11-01T00:00:00Z' })).toBe(false);
  });

  it('getSeenDriveSources loads file_done markers, scoped to the user', async () => {
    const filters = [];
    const chain = (rows) => {
      const c = {
        select: () => c, order: () => c,
        eq: (k, v) => { filters.push([k, v]); return c; },
        range: () => c,
        then: r => r({ data: rows, error: null, count: rows.length }),
      };
      return c;
    };
    const sync = loadSync(t => chain(t === 'sync_events' ? [{ source_file: 'drive:f1:t' }] : []));
    const seen = await sync.getSeenDriveSources('u1');
    expect([...seen.done]).toEqual(['drive:f1:t']);
    expect(filters).toContainEqual(['event_type', 'file_done']);
    expect(filters.filter(([k]) => k === 'user_id').every(([, v]) => v === 'u1')).toBe(true);
  });

  it('a walk that had failures holds last_sync when it finishes', () => {
    const r = advanceBackfill({ prev: { before_ms: 5, resume_from: '2026-12-01T00:00:00Z', had_errors: true }, truncated: false });
    expect(r.hold).toBe(true);
    expect(nextLastSync(new Date(), { truncated: r.hold || undefined })).toBe(null);
  });
});
