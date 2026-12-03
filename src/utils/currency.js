// Mirror of server/lib/currency.js. NULL / "ILS" = shekels.
const ALIASES = { "₪": "ILS", NIS: "ILS", 'ש"ח': "ILS", "ש״ח": "ILS", "שח": "ILS", $: "USD", US$: "USD", "€": "EUR", "£": "GBP" };

export const normalizeCurrency = raw => {
  if (raw == null) return null;
  const s = String(raw).normalize("NFKC").trim();
  const code = ALIASES[s] || ALIASES[s.toUpperCase()] || s.toUpperCase();
  if (!/^[A-Z]{3}$/.test(code) || code === "ILS") return null;
  return code;
};

// A foreign-currency invoice: shown in its own currency, left out of ₪ totals.
export const isForeign = inv => Boolean(normalizeCurrency(inv?.currency));

// Amount for display in the invoice's own currency.
export const fmtAmount = (inv, fmtIls) => {
  const cur = normalizeCurrency(inv?.currency);
  if (!cur) return fmtIls(inv?.amount);
  try {
    return new Intl.NumberFormat("he-IL", { style: "currency", currency: cur, maximumFractionDigits: 2 }).format(Number(inv.amount) || 0);
  } catch { return `${cur} ${Number(inv.amount) || 0}`; }
};

// "₪1,200 + $119.99": a ₪ total plus each foreign currency summed on its own
// (never converted). A group with only foreign invoices shows just those, not
// "₪0". `foreignInvs` = the rows that count toward the total being shown.
export const fmtWithForeign = (ilsTotal, foreignInvs, fmtIls) => {
  const sums = new Map();
  for (const inv of foreignInvs || []) {
    const cur = normalizeCurrency(inv?.currency);
    if (cur) sums.set(cur, (sums.get(cur) || 0) + (Number(inv.amount) || 0));
  }
  const parts = [...sums].filter(([, a]) => a !== 0).map(([currency, amount]) => fmtAmount({ currency, amount }, fmtIls));
  if (ilsTotal || !parts.length) parts.unshift(fmtIls(ilsTotal));
  return parts.join(" + ");
};
