// Supplier name matching — mirror of matchSupplier in src/utils/invoice.js.
// Shared by the sync pipeline and the duplicate cleanup planner.

const norm     = s => s?.normalize('NFC').toLowerCase().trim().replace(/[״"""]+/g, '"') ?? '';
const STOP     = new Set(['בע"מ', 'בעמ', 'ובע"מ']);

const matchSupplier = (name, suppliers) => {
  if (!name || !suppliers?.length) return null;
  const n = norm(name);

  // 1. Exact match
  let hit = suppliers.find(s => norm(s.name) === n);
  if (hit) return hit;

  // 2. Substring match — one name contains the other (no ratio gate so that short
  //    stored names like "ארגל" match longer extracted names like "ארגל אקספרס").
  //    When multiple suppliers match, pick the one with the longest name (most specific).
  const subMatches = suppliers.filter(s => {
    const sn = norm(s.name);
    return n.includes(sn) || sn.includes(n);
  });
  if (subMatches.length === 1) return subMatches[0];
  if (subMatches.length > 1) {
    return subMatches.reduce((best, s) =>
      norm(s.name).length > norm(best.name).length ? s : best
    );
  }

  // 3. Word-overlap scoring
  const words = n.split(/\s+/).filter(w => w.length > 2 && !STOP.has(w));
  if (!words.length) return null;
  let best = null, bestScore = 0, secondBest = 0;
  suppliers.forEach(s => {
    const sw = norm(s.name).split(/\s+/).filter(w => !STOP.has(w));
    const score = words.filter(w => sw.some(x => x.includes(w) || w.includes(x))).length;
    if (score > bestScore)       { secondBest = bestScore; bestScore = score; best = s; }
    else if (score > secondBest) { secondBest = score; }
  });
  return bestScore >= Math.ceil(words.length / 2) && bestScore > secondBest ? best : null;
};

// True when the string has Latin letters and no Hebrew — mirror of isLatinOnly
// in src/utils/invoice.js (the manual-upload translation trigger).
const isLatinOnly = s => Boolean(s) && /[A-Za-z]/.test(s) && !/[א-ת]/.test(s);

// Match an OCR'd supplier name, falling back to a Hebrew transliteration when
// the name is English-only ("Ilans Marketing Ltd" vs saved "אילנס שיווק").
// Manual upload already did this; sync did not, so the same supplier's synced
// invoices came in "unrecognised", with no due date and in their own group.
//   translate(name) → Promise<{ hebrew }>   (extraction.translate)
//   cache: Map name → supplier|null, so each unknown name costs ≤ 1 call per run.
// Never throws: a translation failure just means "no match".
const resolveSupplier = async (name, suppliers, { translate, cache } = {}) => {
  const direct = matchSupplier(name, suppliers);
  if (direct || !translate || !isLatinOnly(name) || !suppliers?.length) return { sup: direct, translated: false };
  const key = norm(name);
  if (cache?.has(key)) { const sup = cache.get(key); return { sup, translated: Boolean(sup) }; }
  let sup = null;
  try {
    const hebrew = (await translate(name))?.hebrew;
    if (hebrew) sup = matchSupplier(hebrew, suppliers);
  } catch { sup = null; }
  cache?.set(key, sup);
  return { sup, translated: Boolean(sup) };
};

module.exports = { matchSupplier, isLatinOnly, resolveSupplier };
