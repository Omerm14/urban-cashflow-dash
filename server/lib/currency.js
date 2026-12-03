// Currency of an extracted total → ISO code, or null for shekels / unknown.
// Mirrors src/utils/currency.js. Only non-ILS is stored (invoices.currency,
// migration 023); NULL means ILS, so totals in ₪ skip just the foreign rows.
const ALIASES = { '₪': 'ILS', NIS: 'ILS', 'ש"ח': 'ILS', 'ש״ח': 'ILS', 'שח': 'ILS', $: 'USD', US$: 'USD', '€': 'EUR', '£': 'GBP' };

const normalizeCurrency = raw => {
  if (raw == null) return null;
  const s = String(raw).normalize('NFKC').trim();
  const code = (ALIASES[s] || ALIASES[s.toUpperCase()] || s.toUpperCase());
  if (!/^[A-Z]{3}$/.test(code) || code === 'ILS') return null;
  return code;
};

module.exports = { normalizeCurrency };
