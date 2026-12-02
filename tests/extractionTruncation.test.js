import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

// A multi-page PDF response cut off at max_tokens is a truncated JSON array.
// jsonrepair "repaired" it by dropping the last invoices, and the file was then
// marked processed — those invoices were lost for good. Now: retry once with a
// larger budget; if still truncated, throw so nothing is saved.
const require = createRequire(import.meta.url);
const sdkPath = require.resolve('@anthropic-ai/sdk');
const supabasePath = require.resolve('../server/lib/supabase.js');
const extPath = require.resolve('../server/lib/extraction.js');

const load = (responses) => {
  const calls = [];
  class FakeAnthropic {
    constructor() {
      this.messages = { create: async (req) => { calls.push(req.max_tokens); return responses.shift(); } };
    }
  }
  require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };
  require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true,
    exports: { from: () => ({ insert: () => Promise.resolve({ error: null }) }) } };
  delete require.cache[extPath];
  return { ext: require(extPath), calls };
};

const reply = (text, stop_reason = 'end_turn') => ({
  model: 'm', usage: { input_tokens: 1, output_tokens: 1 }, stop_reason, content: [{ type: 'text', text }],
});

describe('extraction max_tokens handling', () => {
  it('retries a truncated multi-page PDF with a larger budget and uses the full result', async () => {
    const { ext, calls } = load([
      reply('[{"supplier":"A","amount":1},{"supplier":"B"', 'max_tokens'),
      reply('[{"supplier":"A","amount":1},{"supplier":"B","amount":2},{"supplier":"C","amount":3}]'),
    ]);
    const out = await ext.extractFromBuffer(Buffer.from('x'), 'application/pdf', null);
    expect(out).toHaveLength(3);
    expect(calls[1]).toBeGreaterThan(calls[0]);
  });

  it('throws (saves nothing) when still truncated after the retry', async () => {
    const { ext } = load([
      reply('[{"supplier":"A"', 'max_tokens'),
      reply('[{"supplier":"A"},{"supplier":"B"', 'max_tokens'),
    ]);
    await expect(ext.extractFromBuffer(Buffer.from('x'), 'application/pdf', null)).rejects.toThrow(/truncated/);
  });

  it('single-image path throws on truncation instead of returning a partial object', async () => {
    const { ext } = load([reply('{"supplier":"A","amou', 'max_tokens')]);
    await expect(ext.extractFromImageB64('eA==', 'image/png', null)).rejects.toThrow(/truncated/);
  });

  it('normal responses are unchanged', async () => {
    const { ext, calls } = load([reply('[{"supplier":"A","amount":1}]')]);
    expect(await ext.extractFromBuffer(Buffer.from('x'), 'application/pdf', null)).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });
});
