import { describe, it, expect, vi, afterEach } from 'vitest';
import { createRequire } from 'node:module';

// A multi-page WhatsApp PDF saves several invoice rows with one wa_message_id.
// The idempotency check used .maybeSingle(), which errors on >1 row (data null),
// so a Meta webhook retry re-downloaded and re-imported every page.
const require = createRequire(import.meta.url);
const supabasePath = require.resolve('../server/lib/supabase.js');
const spPath = require.resolve('../server/services/syncProcessor.js');

const load = (rowsForMessage, error = null) => {
  const scoped = [];
  const from = () => {
    const chain = {
      select: () => chain,
      eq: (k, v) => { if (k === 'user_id') scoped.push(v); return chain; },
      contains: () => chain,
      limit: () => Promise.resolve({ data: rowsForMessage, error }),
      maybeSingle: () => Promise.resolve(rowsForMessage.length > 1
        ? { data: null, error: { message: 'multiple rows' } }
        : { data: rowsForMessage[0] || null, error: null }),
    };
    return chain;
  };
  require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: { from } };
  delete require.cache[spPath];
  return { sp: require(spPath), scoped };
};

describe('processWhatsAppMedia idempotency', () => {
  const OLD = process.env.WHATSAPP_API_TOKEN;
  afterEach(() => { process.env.WHATSAPP_API_TOKEN = OLD; delete global.fetch; });

  it('skips a message already saved as several pages (no download)', async () => {
    process.env.WHATSAPP_API_TOKEN = 't';
    global.fetch = vi.fn();
    const { sp, scoped } = load([{ id: 'a' }, { id: 'b' }]);
    const res = await sp.processWhatsAppMedia({ id: 'i' }, 'u1', 'm', 'f.pdf', 'application/pdf', 'wamid.1');
    expect(res).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(scoped).toEqual(['u1']);
  });

  it('throws instead of re-importing when the check itself fails', async () => {
    process.env.WHATSAPP_API_TOKEN = 't';
    global.fetch = vi.fn();
    const { sp } = load([], { message: 'boom' });
    await expect(sp.processWhatsAppMedia({ id: 'i' }, 'u1', 'm', 'f.pdf', 'application/pdf', 'wamid.1'))
      .rejects.toThrow(/idempotency/);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
