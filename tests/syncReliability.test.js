import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const supabasePath      = require.resolve('../server/lib/supabase.js');
const storagePath       = require.resolve('../server/lib/storage.js');
const extractionPath    = require.resolve('../server/lib/extraction.js');
const syncProcessorPath = require.resolve('../server/services/syncProcessor.js');
const { nextLastSync, isAuthError, errorRetryDue, LAST_SYNC_OVERLAP_MS } = require('../server/lib/syncCursor.js');

const stub = (path, exports) => { require.cache[path] = { id: path, filename: path, loaded: true, exports }; };
const freshSync = ({ extract, events = [] } = {}) => {
  stub(storagePath, { putAttachment: async ({ key }) => ({ key, backend: 'supabase' }) });
  stub(extractionPath, { extractFromBuffer: extract || (async () => []) });
  stub(supabasePath, {
    from: table => {
      const c = {
        insert: row => { if (table === 'sync_events') events.push(row); return { then: r => r({ error: null }) }; },
        select: () => c, eq: () => c, like: () => c, limit: () => c,
        then: r => r({ data: [], error: null }),
      };
      return c;
    },
  });
  delete require.cache[syncProcessorPath];
  return require(syncProcessorPath);
};

describe('processFile always returns { saved, skipped }', () => {
  it('on OCR failure (previously returned [] and crashed syncGoogleDrive on every run)', async () => {
    const events = [];
    const { processFile } = freshSync({ extract: async () => { throw new Error('Claude 400: bad image'); }, events });
    const res = await processFile(Buffer.from('x'), 'scan.pdf', 'application/pdf', 'u1', [], 'int1', 'google_drive');
    // failed:1 → counted in the run's errors so last_sync holds and the file is retried.
    expect(res).toEqual({ saved: [], skipped: 0, failed: 1 });
    const { saved, skipped } = res; // the destructure every caller does
    expect(saved.length + skipped).toBe(0);
    expect(events.some(e => e.event_type === 'ocr_failed' && e.user_id === 'u1')).toBe(true);
  });

  it('skips unsupported media (HEIC) before calling Claude', async () => {
    let called = false;
    const events = [];
    const { processFile } = freshSync({ extract: async () => { called = true; return []; }, events });
    const res = await processFile(Buffer.from('x'), 'IMG_0001.HEIC', 'image/heic', 'u1', [], 'int1', 'google_drive');
    expect(res).toEqual({ saved: [], skipped: 1 });
    expect(called).toBe(false);
    expect(events.some(e => e.event_type === 'unsupported_type')).toBe(true);
  });
});

describe('parseAmount: missing is not zero', () => {
  it('null / empty become unparseable, 0 stays 0', () => {
    const { parseAmount } = freshSync();
    expect(parseAmount(null)).toBeNull();
    expect(parseAmount('')).toBeNull();
    expect(parseAmount('  ')).toBeNull();
    expect(parseAmount(0)).toBe(0);
  });
});

describe('server correctSwappedDate (never fired before)', () => {
  it('swaps a YY/MM/DD mis-parse back', () => {
    const { correctSwappedDate } = freshSync();
    expect(correctSwappedDate('2014-04-26')).toBe('2026-04-14');
    expect(correctSwappedDate('2026-04-14')).toBe('2026-04-14');
    expect(correctSwappedDate('')).toBeNull();
  });
  it('matches the client implementation', async () => {
    const { correctSwappedDate } = freshSync();
    const client = await import('../src/utils/dates.js');
    for (const d of ['2014-04-26', '2026-04-14', '2009-12-31', '2005-02-29', '2012-06-15'])
      expect(correctSwappedDate(d)).toBe(client.correctSwappedDate(d));
  });
});

describe('Gmail attachment selection', () => {
  const { collectGmailAttachmentParts } = freshSync();
  it('skips inline signature images, keeps real attachments, accepts octet-stream PDFs', () => {
    const payload = { parts: [
      { filename: 'image001.png', mimeType: 'image/png', headers: [{ name: 'Content-Disposition', value: 'inline; filename=image001.png' }] },
      { filename: 'logo.jpg', mimeType: 'image/jpeg', headers: [{ name: 'Content-ID', value: '<logo>' }] },
      { filename: 'invoice.pdf', mimeType: 'application/octet-stream', headers: [] },
      { filename: 'receipt.jpg', mimeType: 'image/jpeg', headers: [{ name: 'Content-Disposition', value: 'attachment; filename=receipt.jpg' }] },
      { filename: 'notes.txt', mimeType: 'text/plain' },
    ] };
    expect(collectGmailAttachmentParts(payload).map(p => p.filename)).toEqual(['invoice.pdf', 'receipt.jpg']);
  });
});

describe('syncCursor', () => {
  it('last_sync = run start minus overlap, not end time', () => {
    const start = new Date('2026-12-01T10:00:00Z');
    expect(nextLastSync(start, { errors: 0 })).toBe(new Date(start.getTime() - LAST_SYNC_OVERLAP_MS).toISOString());
  });
  it('does not advance when cancelled, blocked or items failed', () => {
    const start = new Date();
    expect(nextLastSync(start, { cancelled: true })).toBeNull();
    expect(nextLastSync(start, { blocked: 'active_job' })).toBeNull();
    expect(nextLastSync(start, { errors: 2 })).toBeNull();
  });
  it('error integrations are retried with exponential backoff; auth errors never', () => {
    const now = Date.parse('2026-12-01T12:00:00Z');
    const base = { status: 'error', error_message: 'Google 503', error_count: 1 };
    expect(errorRetryDue({ ...base, last_error_at: '2026-12-01T11:50:00Z' }, now)).toBe(false); // 10m < 15m
    expect(errorRetryDue({ ...base, last_error_at: '2026-12-01T11:40:00Z' }, now)).toBe(true);  // 20m ≥ 15m
    expect(errorRetryDue({ ...base, error_count: 3, last_error_at: '2026-12-01T11:40:00Z' }, now)).toBe(false); // needs 60m
    expect(errorRetryDue({ ...base, error_count: 50, last_error_at: '2026-11-30T11:00:00Z' }, now)).toBe(true); // capped at 24h
    expect(errorRetryDue({ ...base, error_message: 'invalid_grant', last_error_at: '2026-01-01T00:00:00Z' }, now)).toBe(false);
    expect(errorRetryDue({ status: 'connected' }, now)).toBe(true);
    expect(isAuthError('invalid_grant: Token has been expired or revoked.')).toBe(true);
  });
});
