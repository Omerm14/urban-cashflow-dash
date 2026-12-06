// Single source of truth for invoice OCR. Both the manual upload path
// (routes/extract.js) and the integration sync path (services/syncProcessor.js)
// call into here so the prompt, JSON parsing, and field rules never drift.

const Anthropic      = require('@anthropic-ai/sdk');
const supabase       = require('./supabase');
const { jsonrepair } = require('jsonrepair');

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL  = 'claude-sonnet-4-6';
// Kept modest: output speed bounds the call time, and Vercel functions stop at 60s.
const MAX_TOKENS_RETRY = 8192;

// ─── Prompt fragments ────────────────────────────────────────────────────────

const SUPPLIER_RULE = `SUPPLIER — the company that ISSUED this invoice (they are owed money):
• The most reliable identifier: find the ח.פ. (company registration number) or ע.מ. (VAT number) on the document — the company name printed beside that number IS the supplier. This works regardless of page orientation.
• PRODUCT BRANDS ARE NOT SUPPLIERS: invoices list purchased products with brand names (e.g. גליל, תנובה, שטראוס, עלית). These are products being sold, NOT the invoice issuer. Never use a food/product brand or line-item description as the supplier.
• The fields "לכבוד", "שם לקוח", "נמען", "עבור" contain the BUYER — do NOT use any name from these fields as the supplier.
• Use the LEGAL registered company name as it appears next to ח.פ./ע.מ. — not a trade name or product line.
• SMALL / EXEMPT DEALERS (עוסק פטור): they show "עוסק פטור", ע.פ., "עוסק פטור מס׳" or ת.ז. instead of ח.פ./ע.מ. Treat that number as the issuer's identifier. If the issuer is a private person, the supplier is that person's name (or business name) as printed in the document header — never the buyer's name.`;

const DATE_RULE = `INVOICE DATE — Israeli format is DD/MM/YYYY or DD/MM/YY (day first, then month, then year):
• "14/04/26" → 2026-04-14   "04/01/2025" → 2025-01-04   "31/12/24" → 2024-12-31
• Convert to ISO format YYYY-MM-DD in your output.`;

// What kind of billing document this is. A חשבון עסקה (transaction account /
// proforma) is not a tax invoice but IS a supplier bill to be paid — the old
// prompt only knew "חשבונית מס", so these came back with no number / wrong
// supplier, or were skipped as "non-invoice pages".
const DOC_TYPE_RULE = `DOC TYPE — classify by the document's title:
• "tax_invoice": חשבונית מס / Tax Invoice / Invoice
• "tax_invoice_receipt": חשבונית מס קבלה / חשבונית מס/קבלה
• "transaction": חשבון עסקה / חשבון עיסקה / דרישת תשלום / Proforma Invoice
• "receipt": קבלה (receipt only)
• "credit": חשבונית זיכוי / מסמך זיכוי / Credit Note
All of these are supplier billing documents and must be extracted.`;

const CREDIT_RULE = `TYPE — use "credit" ONLY if the document title/header explicitly says חשבונית זיכוי, מסמך זיכוי, or Credit Note. Regular invoices that mention a refund in a line item are still "invoice". Default: "invoice".`;

const COMMON_FIELDS = `INVOICE NUMBER: the document number printed beside the document's title — חשבונית מס׳ / חשבון עסקה מס׳ / קבלה מס׳ / מספר חשבונית / מספר מסמך / Invoice No. NEVER use an order number, customer number, delivery-note number (תעודת משלוח), or an ID/registration number (ח.פ. / ע.מ. / ע.פ. / ת.ז.). Copy it exactly as printed, in left-to-right reading order (e.g. "SI266000658", not "266000658SI"); keep its letters and digits, do not add or drop characters.
AMOUNT: the final total (סה"כ לתשלום / סה"כ כולל מע"מ / סה"כ / לתשלום / Total) as a positive number. An עוסק פטור document has no VAT line — its total is still the amount.
CURRENCY: ISO code of that total — "ILS" for ₪ / ש"ח / NIS or when no currency is shown; otherwise e.g. "USD", "EUR".`;

// Single image (JPG, PNG, rendered PDF page, WhatsApp attachment)
const EXTRACT_PROMPT = `Extract invoice data from this document.

${SUPPLIER_RULE}

${DATE_RULE}

${COMMON_FIELDS}

${DOC_TYPE_RULE}

${CREDIT_RULE}

Return ONLY valid JSON — no markdown, no explanation:
{"supplier":"<legal company name from letterhead>","invoiceNo":"<invoice number>","invoiceDate":"<YYYY-MM-DD>","amount":<positive number>,"currency":"ILS","docType":"tax_invoice","type":"invoice"}`;

// Multi-page PDF sent as a document
const EXTRACT_MULTI_PROMPT = `Extract ALL invoice data from this PDF. Each page is a SEPARATE, INDEPENDENT invoice from a DIFFERENT supplier.

IMPORTANT — PAGE INDEPENDENCE: Each page was scanned from a different physical document. Do NOT carry over the supplier name, invoice number, or any other field from one page to another. Identify each page completely on its own.

IMPORTANT — ROTATED SCANS: Some pages may be upside down or rotated (scanned in the wrong orientation). Read the text regardless of orientation. The company letterhead and ח.פ./ע.מ. number may appear at the bottom of the rendered page if the scan is upside down — still use them to identify the supplier.

${SUPPLIER_RULE}

${DATE_RULE}

${COMMON_FIELDS}

${DOC_TYPE_RULE}

${CREDIT_RULE}

Return ONLY a valid JSON array — one object per billing-document page, no markdown, no explanation. Skip ONLY pages that are not a supplier billing document (cover letters, terms & conditions, blank pages, delivery notes); a חשבון עסקה, קבלה or חשבונית מס קבלה IS a billing document and must be included:
[{"supplier":"<legal company name from letterhead>","invoiceNo":"<invoice number>","invoiceDate":"<YYYY-MM-DD>","amount":<positive number>,"currency":"ILS","docType":"tax_invoice","type":"invoice"}]`;

// Collections import: free-form SMS / phone-note text → receivables (money owed TO the user).
const collectionsPrompt = (text, today) => `You are reading a small Israeli business owner's own notes and text messages about money their CUSTOMERS owe them (receivables / גבייה). Extract every receivable mentioned.

Today's date is ${today}.

RULES:
• customer — the person or business that owes the money (or that paid it). Keep the name exactly as written (Hebrew stays Hebrew).
• amount — a positive number in shekels. "3,500", "3500 ש\"ח", "₪3.5K" → 3500. Never invent an amount; skip the entry if none is stated.
• Dates are Israeli day-first: "12/9" = 12 September, "2.11" = 2 November, "14/04/26" = 2026-04-14. A date with no year takes the most recent occurrence on or before today. Relative words ("אתמול", "היום", "סוף החודש", "סוף אוקטובר") resolve against today. Output ISO YYYY-MM-DD.
• expected_date — when the money was due or expected. If only one date exists, use it.
• collected_date — set ONLY if the text says the money was received: שילם, שילמה, שילמו, העביר, העבירה, קיבלתי, התקבל, נגבה, נכנס, הופקד, סגר, ✓, paid, received. Use the payment date stated, otherwise the message date, otherwise expected_date. If not clearly paid, null.
• payment_method — only when collected and the text says how: העברה/העביר/בנק → "bank_transfer", אשראי/כרטיס → "credit_card", מזומן/קאש → "cash", צ'ק/שיק → "cheque", ביט/פייבוקס/bit/paybox → "bit_paybox". Otherwise null.
• reference — invoice / receipt number if one appears (e.g. "חשבונית 1042"), else null.
• description — a few words about what it was for, else null.
• source — the exact original line or fragment this entry came from (max ~120 characters).
• Skip lines that are not about money owed to the user (greetings, the user's own expenses, supplier bills). Never invent data; use null when unknown. One entry per distinct debt — if a later line says an earlier debt was paid, return ONE entry with collected_date set.

Return ONLY a valid JSON array, no markdown, no explanation (empty array if nothing found):
[{"customer":"<name>","amount":<number>,"expected_date":"<YYYY-MM-DD or null>","collected_date":"<YYYY-MM-DD or null>","payment_method":null,"reference":null,"description":null,"source":"<original text>"}]

TEXT:
"""
${text}
"""`;

const translatePrompt = name =>
  `You are a transliteration assistant. The following is an Israeli company name written in English. Transliterate/translate it to Hebrew as it appears on Israeli business documents. Return ONLY valid JSON: {"hebrew":"<Hebrew company name>"}. No markdown, no explanation.\n\nCompany name: ${name}`;

// ─── Robust JSON extraction ──────────────────────────────────────────────────
// Strip markdown fences, then repair malformed JSON (e.g. unescaped Hebrew
// quotes like בע"מ, trailing commas) via jsonrepair before parsing.
// The model escapes each half of a Hebrew abbreviation quote separately
// (\"\"), so names arrived as בע""מ - 17 suppliers of one account were
// stored that way and stopped matching their saved supplier. A run of quote
// marks inside a value is always one quote: collapse it in every string field.
const QUOTE_RUN = /(["״“”])["״“”]+/g;
const collapseQuotes = v =>
  typeof v === 'string' ? v.replace(QUOTE_RUN, '$1')
  : Array.isArray(v) ? v.map(collapseQuotes)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, collapseQuotes(x)]))
  : v;

const extractJson = (text, wantArray) => {
  const clean = text.replace(/```json\s*/gi, '').replace(/```/g, '').trim();
  if (wantArray) {
    const arr = clean.match(/\[[\s\S]*\]/);
    if (arr) { try { return collapseQuotes(JSON.parse(jsonrepair(arr[0]))); } catch { /* fall through */ } }
  }
  const obj = clean.match(/\{[\s\S]*\}/);
  if (obj) {
    try {
      const parsed = collapseQuotes(JSON.parse(jsonrepair(obj[0])));
      return wantArray ? [parsed] : parsed;
    } catch { /* fall through */ }
  }
  throw new Error(`No valid JSON in Claude response: ${clean.slice(0, 120)}`);
};

// Collapse docType/type into the stored invoice_type: 'credit' | 'transaction' |
// 'invoice'. `type` stays the field both save paths read, so older callers that
// only check type === 'credit' keep working. Credit wins over any other docType.
const docTypeToInvoiceType = ex => {
  const doc = String(ex?.docType || '').toLowerCase();
  if (String(ex?.type || '').toLowerCase() === 'credit' || doc === 'credit') return 'credit';
  if (doc === 'transaction') return 'transaction';
  return 'invoice';
};
const normalizeExtracted = ex =>
  ex && typeof ex === 'object' ? { ...ex, type: docTypeToInvoiceType(ex) } : ex;

// ─── Anthropic call with bounded retry/backoff ───────────────────────────────
// Retries transient 429/5xx/network errors; surfaces 4xx (bad request) at once.
// 429s get a much longer backoff than 5xx/network errors — sustained rate-limiting
// needs tens of seconds to clear, not the sub-second gap that's enough for a blip.
const DEFAULT_BACKOFF_MS    = [500, 1000];
const RATE_LIMIT_BACKOFF_MS = [30000, 60000];

const getRetryDelayMs = (attempt, isRateLimited) => {
  const table = isRateLimited ? RATE_LIMIT_BACKOFF_MS : DEFAULT_BACKOFF_MS;
  return table[Math.min(attempt - 1, table.length - 1)];
};

const callClaude = async ({ messages, maxTokens }) => {
  const MAX_ATTEMPTS = 3;
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await client.messages.create({ model: MODEL, max_tokens: maxTokens, messages });
    } catch (err) {
      const status = err.status || err.statusCode;
      const isRateLimited = status === 429;
      const retryable = isRateLimited || status >= 500 || status === undefined;
      lastErr = err;
      if (!retryable || attempt === MAX_ATTEMPTS) break;
      await new Promise(r => setTimeout(r, getRetryDelayMs(attempt, isRateLimited)));
    }
  }
  throw lastErr;
};

// fire-and-forget usage logging
const logUsage = (userId, msg) => {
  if (!userId) return;
  supabase.from('api_calls').insert({
    user_id:       userId,
    model:         msg.model,
    input_tokens:  msg.usage.input_tokens,
    output_tokens: msg.usage.output_tokens,
  }).then(({ error }) => { if (error) console.error('usage log:', error.message); });
};

const assertComplete = msg => {
  if (msg.stop_reason === 'max_tokens') throw new Error('Extraction truncated (max_tokens)');
};

const collectText = msg => msg.content.map(b => b.text || '').join('').trim();

// ─── Public extraction API ───────────────────────────────────────────────────

// Buffer → array of extracted invoice objects (one for images, one+ for PDFs).
const extractFromBuffer = async (buffer, mediaType, userId) => {
  const isPdf = mediaType === 'application/pdf';
  const b64   = buffer.toString('base64');

  const content = isPdf
    ? [
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64 } },
        { type: 'text', text: EXTRACT_MULTI_PROMPT },
      ]
    : [
        { type: 'image', source: { type: 'base64', media_type: mediaType, data: b64 } },
        { type: 'text', text: EXTRACT_PROMPT },
      ];

  let msg = await callClaude({ messages: [{ role: 'user', content }], maxTokens: isPdf ? 4096 : 1000 });
  logUsage(userId, msg);
  // A response cut off at max_tokens is a truncated JSON array: jsonrepair
  // would "fix" it by dropping the last pages, and the file would then be
  // marked processed with those invoices lost. Retry once with room to spare,
  // and fail (so nothing is saved and the file is retried) if still cut off.
  if (msg.stop_reason === 'max_tokens') {
    msg = await callClaude({ messages: [{ role: 'user', content }], maxTokens: MAX_TOKENS_RETRY });
    logUsage(userId, msg);
    if (msg.stop_reason === 'max_tokens') throw new Error('Extraction truncated (max_tokens) — document too long to extract in one call');
  }

  const parsed = extractJson(collectText(msg), true); // always wantArray
  return (Array.isArray(parsed) ? parsed : [parsed]).map(normalizeExtracted);
};

// Single base64 image (manual upload path) → one extracted invoice object.
const extractFromImageB64 = async (b64, mediaType, userId) => {
  const msg = await callClaude({
    messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: mediaType, data: b64 } },
      { type: 'text', text: EXTRACT_PROMPT },
    ] }],
    maxTokens: 1000,
  });
  logUsage(userId, msg);
  assertComplete(msg);
  return normalizeExtracted(extractJson(collectText(msg), false));
};

// Plain-text invoice (e.g. email body) → one extracted invoice object.
const extractFromText = async (text, userId) => {
  const msg = await callClaude({
    messages: [{ role: 'user', content: [{ type: 'text', text: `${EXTRACT_PROMPT}\n\n${text}` }] }],
    maxTokens: 1000,
  });
  logUsage(userId, msg);
  return normalizeExtracted(extractJson(collectText(msg), false));
};

// Free-form receivables text (Collections history import) → raw array of entries.
// Parse only: the caller normalizes the result and never writes it to the DB here.
const extractCollectionsFromText = async (text, userId, today) => {
  const msg = await callClaude({
    messages: [{ role: 'user', content: [{ type: 'text', text: collectionsPrompt(text, today) }] }],
    maxTokens: 6000,
  });
  logUsage(userId, msg);
  const parsed = extractJson(collectText(msg), true);
  return Array.isArray(parsed) ? parsed : [parsed];
};

// Transliterate an English company name to Hebrew. Returns { hebrew } or throws.
const translate = async (name, userId) => {
  const msg = await callClaude({
    messages: [{ role: 'user', content: [{ type: 'text', text: translatePrompt(name) }] }],
    maxTokens: 1000,
  });
  logUsage(userId, msg);
  return extractJson(collectText(msg), false);
};

module.exports = {
  _extractJson: extractJson,
  MODEL,
  EXTRACT_PROMPT,
  EXTRACT_MULTI_PROMPT,
  extractJson,
  docTypeToInvoiceType,
  normalizeExtracted,
  extractFromBuffer,
  extractFromImageB64,
  extractFromText,
  extractCollectionsFromText,
  translate,
};
