import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';

// CASH-44: deleteUserData() deleted invoice/supplier/etc. rows but never removed the
// storage objects those invoice rows pointed to, silently orphaning files forever
// (nothing downstream, including GC, can ever discover them once the rows are gone).
// Same require.cache-seeding technique as tests/plans.test.js — accountCleanup.js
// pulls in server/lib/supabase.js and server/lib/storage.js via plain CommonJS
// require() that `vi.mock` cannot intercept.
const require = createRequire(import.meta.url);
const supabasePath = require.resolve('../server/lib/supabase.js');
const storagePath  = require.resolve('../server/lib/storage.js');

const mockModule = (path, exportsObj) => {
  require.cache[path] = { id: path, filename: path, loaded: true, exports: exportsObj };
};

const freshRequire = (relPath) => {
  for (const key of Object.keys(require.cache)) {
    if (key.includes('/server/') && key !== supabasePath && key !== storagePath) delete require.cache[key];
  }
  return require(require.resolve(relPath));
};

// Minimal chainable/thenable query builder mirroring the real supabase-js shape
// closely enough for accountCleanup.js's calls: .select().eq().not() (awaited
// directly, no .single()) for the attachment lookup, and .delete().eq() for each
// table's row deletion.
function makeSupabase({ invoices, deleteUserError = null }) {
  const builder = (table) => {
    let type = null;
    const self = {
      select: () => { type = 'select'; return self; },
      delete: () => { type = 'delete'; return self; },
      eq: () => self,
      not: () => self, order: () => self, range: () => self,
      then: (resolve) => {
        if (type === 'select' && table === 'invoices') return resolve({ data: invoices, error: null });
        return resolve({ data: null, error: null });
      },
    };
    return self;
  };
  return {
    from: builder,
    auth: { admin: { deleteUser: () => Promise.resolve({ error: deleteUserError }) } },
  };
}

let consoleSpy;
beforeEach(() => {
  consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('accountCleanup.js deleteUserData — attachment cleanup', () => {
  it('deletes every invoice attachment via storage.deleteAttachment', async () => {
    const invoices = [
      { attachment_path: 'u1/a1.pdf', attachment_backend: 'supabase' },
      { attachment_path: 'u1/a2.pdf', attachment_backend: 'r2' },
    ];
    mockModule(supabasePath, makeSupabase({ invoices }));
    const deleteAttachment = vi.fn().mockResolvedValue(undefined);
    mockModule(storagePath, { deleteAttachment });

    const { deleteUserData } = freshRequire('../server/lib/accountCleanup.js');
    await deleteUserData('u1');

    expect(deleteAttachment).toHaveBeenCalledTimes(2);
    expect(deleteAttachment).toHaveBeenCalledWith('u1/a1.pdf', 'supabase');
    expect(deleteAttachment).toHaveBeenCalledWith('u1/a2.pdf', 'r2');
  });

  it('completes account deletion even when one attachment delete rejects', async () => {
    const invoices = [
      { attachment_path: 'u1/bad.pdf', attachment_backend: 'supabase' },
      { attachment_path: 'u1/good.pdf', attachment_backend: 'supabase' },
    ];
    mockModule(supabasePath, makeSupabase({ invoices }));
    const deleteAttachment = vi.fn()
      .mockRejectedValueOnce(new Error('object not found'))
      .mockResolvedValueOnce(undefined);
    mockModule(storagePath, { deleteAttachment });

    const { deleteUserData } = freshRequire('../server/lib/accountCleanup.js');
    await expect(deleteUserData('u1')).resolves.toBeUndefined();

    expect(deleteAttachment).toHaveBeenCalledTimes(2);
    expect(consoleSpy.mock.calls.some(args => args.some(a => typeof a === 'string' && a.includes('bad.pdf')))).toBe(true);
  });

  it('skips attachment deletion cleanly when the user has no attachments', async () => {
    mockModule(supabasePath, makeSupabase({ invoices: [] }));
    const deleteAttachment = vi.fn();
    mockModule(storagePath, { deleteAttachment });

    const { deleteUserData } = freshRequire('../server/lib/accountCleanup.js');
    await deleteUserData('u1');

    expect(deleteAttachment).not.toHaveBeenCalled();
  });
});

describe('accountCleanup.js deleteUserData — logos and pagination', () => {
  it("deletes the user's logos (GC never reaps logos/) and each shared attachment once", async () => {
    const invoices = [
      { attachment_path: 'u1/shared.pdf', attachment_backend: 'r2' },
      { attachment_path: 'u1/shared.pdf', attachment_backend: 'r2' },
    ];
    mockModule(supabasePath, makeSupabase({ invoices }));
    const deleteAttachment = vi.fn().mockResolvedValue(undefined);
    // A logo on each backend (uploaded before STORAGE_BACKEND was switched).
    const listKeysWithPrefix = vi.fn(async (_p, backend) => backend === 'r2' ? ['logos/u1/2.png'] : ['logos/u1/1.png']);
    mockModule(storagePath, { deleteAttachment, listKeysWithPrefix, activeBackend: () => 'r2' });
    const { deleteUserData } = freshRequire('../server/lib/accountCleanup.js');

    await deleteUserData('u1');

    expect(listKeysWithPrefix.mock.calls).toEqual([['logos/u1/', 'supabase'], ['logos/u1/', 'r2']]);
    expect(deleteAttachment.mock.calls).toEqual([['u1/shared.pdf', 'r2'], ['logos/u1/1.png', 'supabase'], ['logos/u1/2.png', 'r2']]);
  });

  it('skips R2 quietly when it is not configured', async () => {
    mockModule(supabasePath, makeSupabase({ invoices: [] }));
    const deleteAttachment = vi.fn().mockResolvedValue(undefined);
    const listKeysWithPrefix = vi.fn(async (_p, backend) => {
      if (backend === 'r2') throw new Error('R2 storage selected but R2_* env vars are not configured');
      return ['logos/u1/1.png'];
    });
    mockModule(storagePath, { deleteAttachment, listKeysWithPrefix, activeBackend: () => 'supabase' });
    const { deleteUserData } = freshRequire('../server/lib/accountCleanup.js');
    await deleteUserData('u1');
    expect(deleteAttachment.mock.calls).toEqual([['logos/u1/1.png', 'supabase']]);
  });

  it('reads attachments past the 1000-row cap', async () => {
    const page1 = Array.from({ length: 1000 }, (_, i) => ({ attachment_path: `u1/${i}.pdf`, attachment_backend: 'supabase' }));
    const page2 = [{ attachment_path: 'u1/last.pdf', attachment_backend: 'supabase' }];
    let from = 0;
    const self = {
      select: () => self, eq: () => self, not: () => self, order: () => self,
      range: (f) => { from = f; return self; },
      delete: () => ({ eq: () => Promise.resolve({ error: null }) }),
      then: (r) => r({ data: from === 0 ? page1 : page2, error: null }),
    };
    mockModule(supabasePath, { from: () => self, auth: { admin: { deleteUser: () => Promise.resolve({ error: null }) } } });
    const deleteAttachment = vi.fn().mockResolvedValue(undefined);
    mockModule(storagePath, { deleteAttachment, listKeysWithPrefix: async () => [], activeBackend: () => 'supabase' });
    const { deleteUserData } = freshRequire('../server/lib/accountCleanup.js');

    await deleteUserData('u1');

    expect(deleteAttachment).toHaveBeenCalledTimes(1001);
    expect(deleteAttachment).toHaveBeenCalledWith('u1/last.pdf', 'supabase');
  });
});

describe('accountCleanup.js deleteUserData — ordering', () => {
  it('deletes no storage object when a table delete fails (account stays usable)', async () => {
    const self = {
      select: () => self, eq: () => self, not: () => self, order: () => self, range: () => self,
      delete: () => ({ eq: () => Promise.resolve({ error: { message: 'fk violation' } }) }),
      then: (r) => r({ data: [{ attachment_path: 'u1/a.pdf', attachment_backend: 'supabase' }], error: null }),
    };
    mockModule(supabasePath, { from: () => self, auth: { admin: { deleteUser: () => Promise.resolve({ error: null }) } } });
    const deleteAttachment = vi.fn().mockResolvedValue(undefined);
    const listKeysWithPrefix = vi.fn().mockResolvedValue(['logos/u1/1.png']);
    mockModule(storagePath, { deleteAttachment, listKeysWithPrefix, activeBackend: () => 'supabase' });
    const { deleteUserData } = freshRequire('../server/lib/accountCleanup.js');

    await expect(deleteUserData('u1')).rejects.toThrow();
    expect(deleteAttachment).not.toHaveBeenCalled();
    expect(listKeysWithPrefix).not.toHaveBeenCalled();
  });
});
