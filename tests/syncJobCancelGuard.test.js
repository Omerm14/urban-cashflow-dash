import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

// A user cancelling a sync job while a batch was in flight got overridden: the
// batch's progress write set status back to 'running' (or 'done' and marked the
// integration synced). The progress write is now guarded on status='running'.
const require = createRequire(import.meta.url);
const supabasePath = require.resolve('../server/lib/supabase.js');
const syncProcessorPath = require.resolve('../server/services/syncProcessor.js');

const makeRes = () => ({
  statusCode: 200, body: null,
  status(c) { this.statusCode = c; return this; },
  json(b) { this.body = b; return this; },
});

const run = async ({ cancelledMidBatch, totalFiles = 1 }) => {
  const job = {
    id: 'job1', integration_id: 'int1', user_id: 'user1', status: 'pending', type: 'drive',
    cursor: 0, file_list: ['f1.pdf'], total_files: totalFiles, added: 0, dupes: 0, errors: 0,
    created_at: new Date().toISOString(), updated_at: new Date(0).toISOString(),
  };
  const progressEq = [];
  let integrationUpdated = false;
  require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: {
    from(table) {
      if (table === 'sync_jobs') {
        let isUpdate = false; const eqs = [];
        const c = {
          select: () => c, or: () => c,
          update: () => { isUpdate = true; return c; },
          eq: (k, v) => { eqs.push([k, v]); return c; },
          single: () => Promise.resolve({ data: job, error: null }),
          maybeSingle: () => Promise.resolve({ data: job, error: null }),
          then: (resolve) => {
            if (isUpdate) { progressEq.push(...eqs); return resolve({ data: cancelledMidBatch ? [] : [{ id: 'job1' }], error: null }); }
            return resolve({ data: null, error: null });
          },
        };
        return c;
      }
      if (table === 'integrations') {
        const c = {
          select: () => c, eq: () => c,
          update: () => { integrationUpdated = true; return c; },
          single: () => Promise.resolve({ data: { id: 'int1', user_id: 'user1', sync_count: 0 }, error: null }),
          then: (r) => r({ error: null }),
        };
        return c;
      }
      if (table === 'subscriptions') {
        const c = { select: () => c, eq: () => c, in: () => c, single: () => Promise.resolve({ data: { plan: 'pro' }, error: null }), upsert: () => Promise.resolve({ data: null, error: null }) };
        return c;
      }
      if (table === 'invoices') {
        const c = { select: () => c, eq: () => c, in: () => c, gte: () => Promise.resolve({ data: null, error: null, count: 1 }) };
        return c;
      }
      throw new Error(`unexpected table ${table}`);
    },
  } };
  require.cache[syncProcessorPath] = { id: syncProcessorPath, filename: syncProcessorPath, loaded: true,
    exports: { processGoogleDriveFileBatch: async () => ({ results: [{ id: 'inv' }], skipped: 0, errors: 0 }) } };
  for (const k of Object.keys(require.cache)) if (k.includes('/server/') && k !== supabasePath && k !== syncProcessorPath) delete require.cache[k];
  const integrations = require('../server/routes/integrations.js');
  const res = makeRes();
  await integrations.processSyncJob({ params: { jobId: 'job1' }, user: { id: 'user1' } }, res);
  return { res, progressEq, integrationUpdated };
};

describe('processSyncJob cancel guard', () => {
  it('progress write is guarded on status=running and scoped by user_id', async () => {
    const { progressEq } = await run({ cancelledMidBatch: false });
    expect(progressEq).toContainEqual(['status', 'running']);
    expect(progressEq).toContainEqual(['user_id', 'user1']);
  });

  it('a cancel that landed mid-batch stops polling and does not mark the integration synced', async () => {
    const { res, integrationUpdated } = await run({ cancelledMidBatch: true });
    expect(res.body).toMatchObject({ done: true, cancelled: true });
    expect(integrationUpdated).toBe(false);
  });

  it('normal completion still marks the integration synced', async () => {
    const { res, integrationUpdated } = await run({ cancelledMidBatch: false });
    expect(res.body.done).toBe(true);
    expect(res.body.cancelled).toBeUndefined();
    expect(integrationUpdated).toBe(true);
  });
});
