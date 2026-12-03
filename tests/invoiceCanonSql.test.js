import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// Migration 024 adds a unique index on the canonical invoice key. Its SQL
// functions were checked value-for-value against server/lib/invoiceKey.js on
// real Postgres; this guards the parts that could drift silently.
const sql = readFileSync(new URL('../supabase/migrations/024_invoice_canonical_unique.sql', import.meta.url), 'utf8');
const js = readFileSync(new URL('../server/lib/invoiceKey.js', import.meta.url), 'utf8');

describe('migration 024', () => {
  it('has no invisible characters (escapes only, reviewable)', () => {
    expect(sql).not.toMatch(/[​-‏‪-‮⁦-⁩؜ ﻿]/);
  });

  it('strips the same bidi marks as the JS key', () => {
    const jsSet = js.match(/BIDI_MARKS = \/\[([^\]]+)\]\/g/)[1];
    expect(sql).toContain(`'[${jsSet}]'`);
  });

  it('functions are IMMUTABLE (required for an expression index)', () => {
    expect(sql.match(/CREATE OR REPLACE FUNCTION (canon_invoice_no|invoice_supplier_key)\(raw text\) RETURNS text\s+LANGUAGE sql IMMUTABLE/g)).toHaveLength(2);
  });

  it('index ignores hidden copies and rows without a number, and is per user + type', () => {
    const idx = sql.match(/CREATE UNIQUE INDEX IF NOT EXISTS invoices_canonical_unique[\s\S]+?;/)[0];
    expect(idx).toContain('(user_id, invoice_type, invoice_supplier_key(supplier), canon_invoice_no(invoice_no), amount)');
    expect(idx).toContain("WHERE duplicate_of IS NULL AND canon_invoice_no(invoice_no) <> ''");
  });

  it('is reversible', () => {
    for (const s of ['DROP INDEX IF EXISTS invoices_canonical_unique', 'DROP FUNCTION IF EXISTS invoice_supplier_key(text)', 'DROP FUNCTION IF EXISTS canon_invoice_no(text)'])
      expect(sql).toContain(`-- ${s};`);
  });
});
