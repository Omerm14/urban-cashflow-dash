// Inserts a sync_jobs row. `meta` (migration 023) is optional: if the column
// is not there yet (code deployed before the migration), the job is still
// created without it rather than the whole hand-off failing.
const supabase = require('./supabase');

const insertSyncJob = async (row, { returnRow = false } = {}) => {
  const run = r => {
    const q = supabase.from('sync_jobs').insert(r);
    return returnRow ? q.select().single() : q;
  };
  let res = await run(row);
  if (res.error && row.meta && /meta/i.test(res.error.message || '')) {
    console.error('[sync_jobs] meta column missing (run migration 023) — job created without it');
    const { meta, ...rest } = row; // eslint-disable-line no-unused-vars
    res = await run(rest);
  }
  return res;
};

module.exports = { insertSyncJob };
