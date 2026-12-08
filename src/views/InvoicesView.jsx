import { useState, useEffect, useRef, useCallback } from "react";
import { useT, useLayout, useLang } from "../contexts/AppContexts";
import { isRtlLang, pageScrollLeft } from "../utils/rtl";
import { FONT_UI as SANS, FONT_DISPLAY as DISPLAY, FONT_MONO as MONO, chartPalette } from "../theme";
import { fmt, fmtMonth, fmtDate, nextMonthYM, shiftMonthYM } from "../utils/format";
import { downloadCSV } from "../utils/csv";
import { fmtAmount, isForeign, fmtWithForeign } from "../utils/currency";
import StatusPill from "../components/StatusPill";
import TermsPicker from "../components/TermsPicker";
import ListSkeleton from "../components/ListSkeleton";
import BulkBar from "../components/BulkBar";
import SuccessOverlay from "../components/SuccessOverlay";
import ResolveDuplicatesModal from "../components/ResolveDuplicatesModal";
import { isPayable, isCreditInv, sumAmount, monthKey, invoiceTotals, countByKind, NO_DATE_MONTH } from "../utils/invoice";
import { sortInvoices, groupBySupplier, SORT_KEYS } from "../utils/sortInvoices";
import { filterInvoices } from "../utils/invoiceFilters";
import {
  Calendar, Filter, X, Check, CheckCircle2, AlertTriangle, Zap, Paperclip, Pencil, Download, Clock,
  ChevronLeft, ChevronRight, ArrowUpDown, ArrowUp, ArrowDown,
} from "lucide-react";

const currentYM = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
};

const PILLS_VISIBLE = 6;
const PILL_WIDTH = 104;

const SOURCE_LABELS = { google_drive: { icon: "📁", label: "Drive" }, gmail: { icon: "✉️", label: "Gmail" }, whatsapp: { icon: "💬", label: "WA" }, green_invoice: { icon: "🧾", label: "GI" } };
const isPaidStatus = (s) => s === "Paid" || s === "paid";
const SORT_STORAGE_KEY = "cf.invoices.sort";
// Newest uploads first out of the box — the most common thing users look for.
const DEFAULT_SORT = { key: "uploaded", dir: "desc" };
const SORT_LABEL_KEYS = { uploaded: "inv_sort_uploaded", dueDate: "inv_col_due", invoiceDate: "inv_col_issued", amount: "inv_col_amount", supplier: "inv_col_supplier", status: "inv_col_status", invoiceNo: "inv_col_invoice", source: "inv_col_source" };
const readSavedSort = () => {
  try {
    const v = JSON.parse(localStorage.getItem(SORT_STORAGE_KEY) || "null");
    if (v && SORT_KEYS.includes(v.key) && (v.dir === "asc" || v.dir === "desc")) return v;
  } catch { /* storage unavailable */ }
  return DEFAULT_SORT;
};


// Invoices are grouped under their matched saved supplier (see useInvoiceData).
const groupName = inv => inv.supplierGroup || inv.supplier;

function TrashIcon({ size = 12 }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M9 6V4h6v2"/></svg>;
}
function PaidToggleLabel({ isPaid, t }) {
  return isPaid
    ? <><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 18 0 9 9 0 0 0-18 0"/><path d="m8 12 3 3 5-5"/></svg>{t("inv_unpaid")}</>
    : <><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>{t("inv_paid")}</>;
}

// Shown on both copies of a probable duplicate (same supplier + same canonical
// invoice number, or same amount/date with a number missing). Tooltip carries
// the sync's "possible duplicate" note when there is one.
function DupeBadge({ inv }) {
  const T = useT();
  const { t } = useLang();
  return (
    <span title={inv.notes || t("inv_possible_dup_hint")}
      style={{ display: "inline-flex", alignItems: "center", gap: 3, padding: "1px 6px", borderRadius: 4, background: T.amberTint, border: `1px solid ${T.amberBdr}`, color: T.amber, fontFamily: SANS, fontSize: 10, fontWeight: 700, whiteSpace: "nowrap", flexShrink: 0, cursor: "help" }}>
      <AlertTriangle size={9} aria-hidden="true" />{t("inv_possible_dup")}
    </span>
  );
}

// חשבון עסקה (transaction account / proforma): payable, but not a tax invoice yet.
function DocTypeBadge({ inv }) {
  const T = useT();
  const { t } = useLang();
  if (inv.invoice_type !== "transaction") return null;
  return (
    <span title={t("inv_doc_transaction_hint")}
      style={{ display: "inline-flex", alignItems: "center", padding: "1px 6px", borderRadius: 4, background: T.blueTint, border: `1px solid ${T.blueBdr}`, color: T.blue, fontFamily: SANS, fontSize: 10, fontWeight: 700, whiteSpace: "nowrap", flexShrink: 0, cursor: "help" }}>
      {t("inv_doc_transaction")}
    </span>
  );
}

function SupplierGroup({ supplier, invoices, selectedIds, onToggleSelect, onToggleAll, onMarkPaid, onPayGroup, onEditInvoice, onViewAttachment, anomalyMap, color, onDeleteInvoice, onAddSupplier, dupeIds }) {
  const T = useT();
  const { isMobile } = useLayout();
  const { t } = useLang();
  const [hov, setHov] = useState(false);
  const [addingSupplier, setAddingSupplier] = useState(false);
  const [newTerms, setNewTerms] = useState("shotef");
  const c = color || T.accentDeep;
  const unpaidIds = invoices.filter(isPayable).map(i => i.id);
  const allIds = invoices.map(i => i.id);
  const allSel = allIds.length > 0 && allIds.every(id => selectedIds.has(id));
  const someSel = !allSel && allIds.some(id => selectedIds.has(id));
  // Header: counts invoices and credit notes separately, shows the gross billed
  // total, plus what is still owed and (when there are credits) the net balance.
  // The badge used to count every row while the amount was only the net owed —
  // 7 paid invoices + 1 credit read as "8 · −2,549 ₪" with no total in sight.
  const totals = invoiceTotals(invoices);
  const counts = countByKind(invoices);
  const hasCredits = counts.credits > 0;
  // Every invoice paid: say so, so "Owed 0" doesn't read as missing data.
  const paidInFull = counts.invoices > 0 && counts.open === 0;
  const billedLabel = fmtWithForeign(totals.billed, invoices.filter(i => isForeign(i) && !isCreditInv(i)), fmt);
  const owedLabel = fmtWithForeign(totals.owed, invoices.filter(i => isForeign(i) && isPayable(i)), fmt);
  const netLabel = fmtWithForeign(totals.net, invoices.filter(i => isForeign(i) && isPayable(i)), fmt);
  const countLabel = t(counts.invoices === 1 ? "inv_count_invoices" : "inv_count_invoices_plural", { n: counts.invoices })
    + (hasCredits ? ` · ${t(counts.credits === 1 ? "inv_count_credits" : "inv_count_credits_plural", { n: counts.credits })}` : "");
  const chip = { fontFamily: SANS, fontSize: 11, color: T.t3, whiteSpace: "nowrap" };
  const checkRef = useRef(null);
  const supplierAnomaly = anomalyMap?.get(supplier) || anomalyMap?.get(invoices[0]?.supplier);
  const supplierUnmatched = invoices[0] && invoices[0].supplier && invoices[0].supplierMatched === false;
  useEffect(() => { if (checkRef.current) checkRef.current.indeterminate = someSel; }, [someSel]);

  return (
    <div className="card" style={{ borderColor: (supplierUnmatched || supplierAnomaly) ? T.amberBdr : T.bdr, marginBottom: 10, overflow: "hidden" }}
      onMouseEnter={() => setHov(true)} onMouseLeave={() => setHov(false)}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "11px 14px", borderBottom: `1px solid ${T.bdr}`, background: (supplierUnmatched || supplierAnomaly) ? T.amberTint : "transparent" }}>
        <input type="checkbox" ref={checkRef} checked={allSel} onChange={() => onToggleAll(allIds)} aria-label={`Select all ${supplier} invoices`} style={{ accentColor: T.accent, cursor: "pointer", width: 14, height: 14, flexShrink: 0 }} />
        <span aria-hidden="true" style={{ width: 28, height: 28, borderRadius: "50%", background: c, display: "flex", alignItems: "center", justifyContent: "center", fontFamily: SANS, fontWeight: 700, fontSize: 12, color: "#fff", flexShrink: 0 }}>{supplier.charAt(0)}</span>
        <span style={{ fontFamily: SANS, fontWeight: 600, fontSize: 13, color: T.t1, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{supplier}</span>
        {supplierUnmatched && (
          <button onClick={e => { e.stopPropagation(); setAddingSupplier(v => !v); setNewTerms("shotef"); }}
            title={t("sup_add_unrecognized")}
            style={{ display: "flex", alignItems: "center", gap: 4, padding: "3px 8px", background: T.amberTint, border: `1px solid ${T.amberBdr}`, borderRadius: 5, color: T.amber, cursor: "pointer", fontFamily: SANS, fontSize: 11, fontWeight: 700, flexShrink: 0 }}>
            <AlertTriangle size={10} aria-hidden="true" />{t("sup_add_unrecognized")}
          </button>
        )}
        {supplierAnomaly && (
          <span title={`Monthly total is ${supplierAnomaly.deviationPct}% ${supplierAnomaly.direction} than baseline`} style={{ display: "flex", alignItems: "center", gap: 3, padding: "2px 7px", background: T.amberTint, border: `1px solid ${T.amberBdr}`, borderRadius: 4, color: T.amber, fontFamily: SANS, fontSize: 10, fontWeight: 700, cursor: "help" }}>
            <AlertTriangle size={9} aria-hidden="true" />{supplierAnomaly.direction === "higher" ? "↑" : "↓"}{supplierAnomaly.deviationPct}%
          </span>
        )}
        {hov && unpaidIds.length > 0 && !isMobile && (
          <button onClick={e => { e.stopPropagation(); onPayGroup(unpaidIds); }} style={{ padding: "4px 10px", borderRadius: 999, background: T.accent, border: "none", cursor: "pointer", fontFamily: SANS, fontWeight: 600, fontSize: 12, color: T.accentInk, display: "flex", alignItems: "center", gap: 4, animation: "fadeIn 0.15s" }}>
            <Zap size={11} aria-hidden="true" />{t("inv_pay_group")}
          </button>
        )}
        <span style={{ fontFamily: SANS, fontSize: 11, color: T.t3, background: T.surf2, padding: "2px 8px", borderRadius: 10, fontWeight: 600, whiteSpace: "nowrap" }}>{countLabel}</span>
        {paidInFull ? (
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "2px 8px", borderRadius: 10, background: T.greenTint, border: `1px solid ${T.greenBdr}`, color: T.green, fontFamily: SANS, fontSize: 11, fontWeight: 700, whiteSpace: "nowrap", flexShrink: 0 }}>
            <Check size={10} aria-hidden="true" />{t("inv_paid_in_full")}
          </span>
        ) : !isMobile && (
          <span style={chip}>{t("inv_owed")}: <span className="num" style={{ color: totals.owed > 0 ? T.t1 : T.t3 }}>{owedLabel}</span></span>
        )}
        {!isMobile && hasCredits && (
          <span style={chip}>{t("inv_net")}: <span className="num" style={{ color: T.t2 }}>{netLabel}</span></span>
        )}
        <span style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", lineHeight: 1.1, flexShrink: 0 }}>
          <span style={{ fontFamily: SANS, fontSize: 9, color: T.t3, textTransform: "uppercase", letterSpacing: "0.06em" }}>{t("inv_billed")}</span>
          <span className="num" style={{ fontWeight: 500, fontSize: 13, color: T.t1 }}>{billedLabel}</span>
        </span>
      </div>
      {addingSupplier && (
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", padding: "10px 14px", background: T.amberTint, borderBottom: `1px solid ${T.amberBdr}` }}>
          <span style={{ fontFamily: SANS, fontSize: 12, fontWeight: 600, color: T.amber, whiteSpace: "nowrap" }}>{t("sup_add_named", { name: supplier })}</span>
          <TermsPicker value={newTerms} onChange={setNewTerms} />
          <button className="btn btn-accent" style={{ height: 30, padding: "0 12px", fontSize: 12 }}
            onClick={async () => { try { await onAddSupplier?.({ name: supplier, terms: newTerms, notes: "" }); setAddingSupplier(false); } catch (e) { console.error(e); } }}>{t("sup_save")}</button>
          <button className="btn btn-ghost" style={{ height: 30, padding: "0 10px", fontSize: 12 }} onClick={() => setAddingSupplier(false)}>{t("cancel")}</button>
        </div>
      )}
      <div style={{ overflowX: isMobile ? "auto" : "visible" }}>
        <div style={{ display: "grid", gridTemplateColumns: isMobile ? "32px 1fr 90px 100px 160px" : "36px 1fr 80px 100px 100px 90px 90px 190px", alignItems: "center", padding: isMobile ? "0 10px" : "0 14px", height: 28, background: T.surf2, borderTop: `1px solid ${T.bdr}`, gap: 8, minWidth: isMobile ? 460 : "auto" }}>
          {(isMobile
            ? ["", t("inv_col_invoice"), t("inv_col_amount"), t("inv_col_status"), ""]
            : ["", t("inv_col_invoice"), t("inv_col_source"), t("inv_col_amount"), t("inv_col_status"), t("inv_col_issued"), t("inv_col_due"), ""]
          ).map((h, i, arr) => (
            <div key={i} style={{ fontFamily: SANS, fontSize: 9, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.07em", color: T.t3, textAlign: i === arr.length - 1 ? "end" : i >= 3 ? "center" : "start" }}>{h}</div>
          ))}
        </div>
        {invoices.map(inv => {
          const isSel = selectedIds.has(inv.id);
          const isPaid = isPaidStatus(inv.status);
          const isOverdue = inv.status === "Overdue" || inv.status === "overdue";
          const src = SOURCE_LABELS[inv.sync_source];
          const cols = isMobile ? "32px 1fr 90px 100px 160px" : "36px 1fr 80px 100px 100px 90px 90px 190px";
          return (
            <div key={inv.id} onClick={() => onToggleSelect(inv.id)}
              style={{ display: "grid", gridTemplateColumns: cols, alignItems: "center", gap: 8, padding: isMobile ? "9px 10px" : "9px 14px", borderTop: `1px solid ${T.bdr}`, background: isSel ? T.accentTint : "transparent", cursor: "pointer", transition: "background 0.1s", minWidth: isMobile ? 460 : "auto", opacity: isPaid ? 0.72 : 1 }}
              onMouseEnter={e => { if (!isSel) e.currentTarget.style.background = T.surf2; }}
              onMouseLeave={e => { e.currentTarget.style.background = isSel ? T.accentTint : "transparent"; }}>
              <input type="checkbox" checked={isSel} onChange={() => onToggleSelect(inv.id)} onClick={e => e.stopPropagation()} aria-label={`Select invoice ${inv.invoiceNo || ""}`} style={{ accentColor: T.accent, cursor: "pointer", width: 13, height: 13 }} />
              <span style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                <span className="num" style={{ fontSize: 12, color: T.t3, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{inv.invoiceNo || "—"}</span>
                <DocTypeBadge inv={inv} />
                {dupeIds?.has(inv.id) && <DupeBadge inv={inv} />}
              </span>
              {!isMobile && (
                <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 1 }}>
                  <span style={{ fontSize: 12 }} aria-hidden="true">{src ? src.icon : "📤"}</span>
                  <span style={{ fontFamily: SANS, fontSize: 9, color: T.t3 }}>{src ? src.label : "Manual"}</span>
                </div>
              )}
              <span className="num" style={{ fontWeight: 600, fontSize: 13, color: T.t1, textAlign: "center" }}>{fmtAmount(inv, fmt)}</span>
              <div style={{ display: "flex", justifyContent: "center" }}><StatusPill status={inv.status} /></div>
              {!isMobile && <span className="num" style={{ fontSize: 11, color: T.t3, textAlign: "center" }}>{fmtDate(inv.invoiceDate)}</span>}
              {!isMobile && <span className="num" style={{ fontSize: 11, color: isOverdue ? T.red : T.t3, fontWeight: isOverdue ? 600 : 400, textAlign: "center" }}>{inv.dueDate ? fmtDate(inv.dueDate) : "—"}</span>}
              <div style={{ display: "flex", gap: 4, justifyContent: "flex-end", alignItems: "center" }}>
                {inv.attachment_path && (
                  <button onClick={e => { e.stopPropagation(); onViewAttachment?.(inv); }} title={t("inv_preview")} aria-label={t("inv_preview")}
                    style={{ width: 28, height: 28, background: T.surf2, border: `1px solid ${T.bdr}`, borderRadius: 6, color: T.t2, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                    <Paperclip size={12} aria-hidden="true" />
                  </button>
                )}
                {!isCreditInv(inv) && <button onClick={e => { e.stopPropagation(); onMarkPaid(inv.id); }}
                  style={{ height: 28, padding: "0 9px", background: isPaid ? T.surf2 : T.greenTint, border: `1px solid ${isPaid ? T.bdr : T.greenBdr}`, borderRadius: 6, color: isPaid ? T.t3 : T.green, cursor: "pointer", fontFamily: SANS, fontSize: 11, fontWeight: 600, display: "flex", alignItems: "center", gap: 3, flexShrink: 0 }}>
                  <PaidToggleLabel isPaid={isPaid} t={t} />
                </button>}
                {!isMobile && (
                  <button onClick={e => { e.stopPropagation(); onEditInvoice?.(inv); }} title={t("inv_edit")} aria-label={t("inv_edit")}
                    style={{ width: 28, height: 28, background: T.surf2, border: `1px solid ${T.bdr}`, borderRadius: 6, color: T.t2, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                    <Pencil size={12} aria-hidden="true" />
                  </button>
                )}
                <button onClick={e => { e.stopPropagation(); if (window.confirm(t("inv_delete_confirm"))) onDeleteInvoice?.(inv.id); }} title={t("inv_delete")} aria-label={t("inv_delete")}
                  style={{ width: 28, height: 28, background: T.redTint, border: `1px solid ${T.redBdr}`, borderRadius: 6, color: T.red, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, opacity: 0.85 }}>
                  <TrashIcon />
                </button>
              </div>
            </div>
          );
        })}
      </div>
      <div style={{ padding: "6px 14px", borderTop: `1px solid ${T.bdr}`, display: "flex", justifyContent: "space-between" }}>
        <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer", fontFamily: SANS, fontSize: 12, color: T.t3 }}>
          <input type="checkbox" checked={allSel} onChange={() => onToggleAll(allIds)} style={{ accentColor: T.accent, width: 12, height: 12 }} />{t("inv_select_all")}
        </label>
        <span style={{ fontFamily: SANS, fontSize: 12, color: T.t3, display: "flex", gap: 12, flexWrap: "wrap", justifyContent: "flex-end" }}>
          <span>{t("inv_billed")}: <span className="num" style={{ color: T.t2 }}>{billedLabel}</span></span>
          {totals.paid !== 0 && <span>{t("inv_paid")}: <span className="num" style={{ color: T.t2 }}>{fmt(totals.paid)}</span></span>}
          <span>{t("inv_owed")}: <span className="num" style={{ color: T.t2 }}>{owedLabel}</span></span>
          {hasCredits && <span>{t("inv_credits")}: <span className="num" style={{ color: T.t2 }}>{fmt(totals.credits)}</span></span>}
          {hasCredits && <span>{t("inv_net")}: <span className="num" style={{ color: T.t1, fontWeight: 600 }}>{netLabel}</span></span>}
        </span>
      </div>
    </div>
  );
}

// Month labels/navigation that also handle the "No date" bucket.
const monthLabel = (ym, t) => ym === NO_DATE_MONTH ? t("inv_no_date") : fmtMonth(ym);
const nextOf = ym => ym === NO_DATE_MONTH ? currentYM() : nextMonthYM(ym);

function GroupedView({ invoices, allInvoices, selectedMonth, onMonthChange, selectedIds, onToggleSelect, onToggleAll, onMarkPaid, onSelectAll, onAllPaid, onEditInvoice, onViewAttachment, anomalyMap, onDeleteInvoice, onAddSupplier, supplierColor, onFilterStatus, dupeIds, sort }) {
  const T = useT();
  const { isMobile } = useLayout();
  const { t, lang } = useLang();
  const rtl = isRtlLang(lang);
  const PrevIcon = rtl ? ChevronRight : ChevronLeft;
  const NextIcon = rtl ? ChevronLeft : ChevronRight;
  const scrollerRef = useRef(null);
  const dragRef = useRef({ dragging: false, moved: false, startX: 0, startScroll: 0 });
  const monthPills = (() => {
    const today = currentYM();
    const defaultRange = [-3, -2, -1, 0, 1, 2].map(delta => shiftMonthYM(today, delta));
    const withData = allInvoices.map(monthKey).filter(Boolean);
    const yms = [...new Set([...defaultRange, ...withData, selectedMonth])].sort();
    return yms.filter(ym => ym === selectedMonth || allInvoices.some(i => monthKey(i) === ym));
  })();
  useEffect(() => {
    const el = scrollerRef.current?.querySelector(`[data-ym="${selectedMonth}"]`);
    el?.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
  }, [selectedMonth]);
  const scrollByPage = (dir) => {
    const el = scrollerRef.current;
    if (!el) return;
    el.scrollBy({ left: pageScrollLeft(dir, el.clientWidth, rtl), behavior: "smooth" });
  };
  const onPointerDown = (e) => {
    const el = scrollerRef.current;
    if (!el) return;
    dragRef.current = { dragging: true, moved: false, startX: e.clientX, startScroll: el.scrollLeft };
    el.style.scrollBehavior = "auto";
    el.style.cursor = "grabbing";
    const handleMove = (ev) => {
      const d = dragRef.current;
      if (!d.dragging) return;
      const dx = ev.clientX - d.startX;
      if (Math.abs(dx) > 4) d.moved = true;
      el.scrollLeft = d.startScroll - dx;
    };
    const handleUp = () => {
      dragRef.current.dragging = false;
      el.style.scrollBehavior = "smooth";
      el.style.cursor = "grab";
      document.removeEventListener("pointermove", handleMove);
      document.removeEventListener("pointerup", handleUp);
    };
    document.addEventListener("pointermove", handleMove);
    document.addEventListener("pointerup", handleUp);
  };
  const onPillClick = (ym) => { if (dragRef.current.moved) return; onMonthChange(ym); };
  const monthInvoices = invoices.filter(inv => monthKey(inv) === selectedMonth);
  // Credit notes are neither paid nor unpaid: they don't count toward progress
  // and are reported as their own line so paid + unpaid + overdue = total.
  const billable = monthInvoices.filter(i => !isCreditInv(i));
  const unpaid = billable.filter(isPayable);
  const paidCount = billable.length - unpaid.length;
  const progress = billable.length > 0 ? Math.round((paidCount / billable.length) * 100) : 0;
  const allPaid = billable.length > 0 && paidCount === billable.length;
  const mt = invoiceTotals(monthInvoices);
  // Banner is labelled "Total due": show what is still owed (paid rows used to
  // inflate it — 16,213 "due" when only 2,050 was unpaid). Billed and net are chips.
  const monthOwedLabel = fmtWithForeign(mt.owed, monthInvoices.filter(i => isForeign(i) && isPayable(i)), fmt);
  const paidAmount = mt.paid;
  const outstandingAmount = mt.outstanding;
  const overdueAmount = mt.overdue;
  const creditAmount = mt.credits;
  const foreignCount = monthInvoices.filter(isForeign).length;
  const prevAllPaid = useRef(false);
  useEffect(() => { if (allPaid && !prevAllPaid.current && monthInvoices.length > 0) onAllPaid(); prevAllPaid.current = allPaid; }, [allPaid]); // eslint-disable-line react-hooks/exhaustive-deps
  // Grouped under the matched saved supplier (OCR spelling variants together).
  const groups = groupBySupplier(monthInvoices, sort?.key, sort?.dir, groupName);

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 14 }}>
        <button onClick={() => scrollByPage(-1)} aria-label={t("inv_month_prev")} style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 28, height: 28, flexShrink: 0, borderRadius: "50%", background: "transparent", border: `1px solid ${T.bdr}`, color: T.t2, cursor: "pointer" }}>
          <PrevIcon size={14} aria-hidden="true" />
        </button>
        <div
          ref={scrollerRef}
          className="scroll-hidden"
          onPointerDown={onPointerDown}
          style={{ display: "flex", gap: 6, flexWrap: "nowrap", overflowX: "auto", flex: "1 1 auto", maxWidth: PILLS_VISIBLE * (PILL_WIDTH + 6) - 6, minWidth: 0, scrollBehavior: "smooth", scrollSnapType: "x proximity", cursor: "grab", touchAction: "pan-x" }}
        >
          {monthPills.map(ym => {
            const active = ym === selectedMonth;
            const mInvoices = allInvoices.filter(i => monthKey(i) === ym);
            const mTotal = sumAmount(mInvoices.filter(i => !isCreditInv(i)));
            const [y, m] = ym.split("-").map(Number);
            const shortLabel = ym === NO_DATE_MONTH ? t("inv_no_date") : new Date(y, m - 1, 1).toLocaleDateString("en-US", { month: "short" }) + " '" + String(y).slice(2);
            return (
              <button key={ym} data-ym={ym} onClick={() => onPillClick(ym)} style={{ width: PILL_WIDTH, padding: "7px 8px", display: "flex", alignItems: "center", justifyContent: "center", background: active ? T.accent : T.surf2, border: `1px solid ${active ? "transparent" : T.bdr}`, borderRadius: 24, fontFamily: SANS, fontSize: 13, fontWeight: active ? 700 : 500, color: active ? T.accentInk : T.t2, cursor: "pointer", whiteSpace: "nowrap", overflow: "hidden", flexShrink: 0, scrollSnapAlign: "start" }}>
                {shortLabel}
                {mTotal > 0 && <span className="num" style={{ opacity: active ? 0.75 : 0.7, fontWeight: 400, marginInlineStart: 4 }}>{mTotal >= 1000 ? `₪${Math.round(mTotal / 1000)}k` : `₪${Math.round(mTotal)}`}</span>}
              </button>
            );
          })}
        </div>
        <button onClick={() => scrollByPage(1)} aria-label={t("inv_month_next")} style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 28, height: 28, flexShrink: 0, borderRadius: "50%", background: "transparent", border: `1px solid ${T.bdr}`, color: T.t2, cursor: "pointer" }}>
          <NextIcon size={14} aria-hidden="true" />
        </button>
      </div>
      {monthInvoices.length > 0 && (
        <>
          <div style={{ marginBottom: 10 }}>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
              <span style={{ fontFamily: SANS, fontSize: 12, color: T.t3 }}>{t("inv_paid_of", { paid: paidCount, total: billable.length })}</span>
              <span className="num" style={{ fontSize: 12, color: allPaid ? T.green : T.accent, fontWeight: 500 }}>{progress}%</span>
            </div>
            <div style={{ height: 3, background: T.surf3, borderRadius: 2 }}>
              <div style={{ height: "100%", width: `${progress}%`, background: allPaid ? T.green : T.accent, borderRadius: 2, transition: "width 0.6s cubic-bezier(.16,1,.3,1)" }} />
            </div>
          </div>
          <div style={{ padding: "10px 14px", background: T.accentTint, border: `1px solid ${T.accentBdr}`, borderRadius: 8, marginBottom: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <span style={{ fontFamily: SANS, fontSize: 12, fontWeight: 600, color: T.accent, flex: 1, minWidth: 0 }}>{isMobile ? monthLabel(selectedMonth, t) : `${t("inv_total_due")} · ${monthLabel(selectedMonth, t)}`}</span>
              <span className="num" style={{ fontWeight: 500, fontSize: isMobile ? 15 : 18, color: T.t1, flexShrink: 0 }}>{monthOwedLabel}</span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 16, flexWrap: "wrap", marginTop: 10, paddingTop: 8, borderTop: `1px solid ${T.accentBdr}` }}>
              {mt.billed > 0 && (
                <span style={{ display: "flex", alignItems: "center", gap: 6, fontFamily: SANS, fontSize: 12, color: T.t2, whiteSpace: "nowrap" }}>
                  <span style={{ width: 6, height: 6, borderRadius: "50%", background: T.t3, flexShrink: 0 }} aria-hidden="true" />
                  {t("inv_billed")}&nbsp;<span className="num" style={{ color: T.t1, fontWeight: 600 }}>{fmt(mt.billed)}</span>
                </span>
              )}
              {paidAmount > 0 && (
                <button onClick={() => onFilterStatus?.("Paid")} style={{ display: "flex", alignItems: "center", gap: 6, background: "none", border: "none", padding: 0, cursor: "pointer", fontFamily: SANS, fontSize: 12, color: T.t2, whiteSpace: "nowrap" }}>
                  <span style={{ width: 6, height: 6, borderRadius: "50%", background: T.green, flexShrink: 0 }} aria-hidden="true" />
                  {t("inv_paid")}&nbsp;<span className="num" style={{ color: T.t1, fontWeight: 600 }}>{fmt(paidAmount)}</span>
                </button>
              )}
              {outstandingAmount > 0 && (
                <button onClick={() => onFilterStatus?.("Unpaid")} style={{ display: "flex", alignItems: "center", gap: 6, background: "none", border: "none", padding: 0, cursor: "pointer", fontFamily: SANS, fontSize: 12, color: T.t2, whiteSpace: "nowrap" }}>
                  <span style={{ width: 6, height: 6, borderRadius: "50%", background: T.amber, flexShrink: 0 }} aria-hidden="true" />
                  {t("inv_unpaid")}&nbsp;<span className="num" style={{ color: T.t1, fontWeight: 600 }}>{fmt(outstandingAmount)}</span>
                </button>
              )}
              {overdueAmount > 0 && (
                <button onClick={() => onFilterStatus?.("Overdue")} style={{ display: "flex", alignItems: "center", gap: 6, background: "none", border: "none", padding: 0, cursor: "pointer", fontFamily: SANS, fontSize: 12, color: T.t2, whiteSpace: "nowrap" }}>
                  <span style={{ width: 6, height: 6, borderRadius: "50%", background: T.red, flexShrink: 0 }} aria-hidden="true" />
                  {t("inv_overdue")}&nbsp;<span className="num" style={{ color: T.t1, fontWeight: 600 }}>{fmt(overdueAmount)}</span>
                </button>
              )}
              {creditAmount !== 0 && (
                <span style={{ display: "flex", alignItems: "center", gap: 6, fontFamily: SANS, fontSize: 12, color: T.t2, whiteSpace: "nowrap" }}>
                  <span style={{ width: 6, height: 6, borderRadius: "50%", background: T.blue || T.accent, flexShrink: 0 }} aria-hidden="true" />
                  {t("inv_credits")}&nbsp;<span className="num" style={{ color: T.t1, fontWeight: 600 }}>{fmt(creditAmount)}</span>
                </span>
              )}
              {creditAmount !== 0 && (
                <span style={{ display: "flex", alignItems: "center", gap: 6, fontFamily: SANS, fontSize: 12, color: T.t2, whiteSpace: "nowrap" }}>
                  {t("inv_net")}&nbsp;<span className="num" style={{ color: T.t1, fontWeight: 600 }}>{fmt(mt.net)}</span>
                </span>
              )}
              {foreignCount > 0 && (
                <span style={{ fontFamily: SANS, fontSize: 11.5, color: T.t3, whiteSpace: "nowrap" }}>{t("inv_foreign_note", { n: foreignCount })}</span>
              )}
              {unpaid.length > 0 && <button onClick={() => onSelectAll(unpaid.map(i => i.id))} style={{ marginInlineStart: "auto", padding: "4px 9px", background: "transparent", border: `1px solid ${T.accentBdr}`, borderRadius: 5, color: T.accent, cursor: "pointer", fontFamily: SANS, fontSize: 12, fontWeight: 600, whiteSpace: "nowrap" }}>{t("inv_select_all")} ({unpaid.length})</button>}
            </div>
          </div>
        </>
      )}
      {groups.length === 0 && (
        <div style={{ textAlign: "center", padding: "60px 0", color: T.t3 }}>
          <Calendar size={28} strokeWidth={1} style={{ margin: "0 auto 10px", display: "block" }} aria-hidden="true" />
          <div style={{ fontFamily: SANS, fontSize: 13 }}>{t("inv_none_month", { month: monthLabel(selectedMonth, t) })}</div>
        </div>
      )}
      {groups.map(([supplier, supInvoices]) => (
        <SupplierGroup key={supplier} supplier={supplier} invoices={supInvoices} selectedIds={selectedIds}
          onToggleSelect={onToggleSelect} onToggleAll={onToggleAll} onMarkPaid={onMarkPaid}
          onPayGroup={ids => onSelectAll(ids)} onEditInvoice={onEditInvoice} onViewAttachment={onViewAttachment} anomalyMap={anomalyMap}
          color={supplierColor(supplier)} onDeleteInvoice={onDeleteInvoice} onAddSupplier={onAddSupplier} dupeIds={dupeIds} />
      ))}
    </div>
  );
}

export default function InvoicesView({ invoices, loading, selectedMonth, onMonthChange, onMarkPaid, onAddSupplier, onDeleteInvoice, onBulkPaid, onBulkUnpaid, onBulkDelete, onError, dupeIds, preSelectAll, onEditInvoice, onViewAttachment, anomalyMap, missingSuppliers, onMissingAlert, initialFilterStatus, initialSelectedId, supplierColor: supplierColorProp, entitlements, onUpgrade, onCheckExportEntitlement, onPreviewDedupe, onResolveDuplicates }) {
  const canExportCsv  = entitlements?.csvExport ?? true;
  const canBulkAct    = entitlements?.bulkActions ?? true;
  const T = useT();
  const { isMobile, isTablet } = useLayout();
  const { t } = useLang();
  const supplierList = [...new Set(invoices.map(groupName))];
  const palette = chartPalette(T.isDark);
  const supplierColor = supplierColorProp || (name => palette[Math.max(supplierList.indexOf(name), 0) % palette.length]);
  const [viewMode, setViewMode] = useState("grouped");
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [showPayConfirm, setShowPayConfirm] = useState(false);
  const [showSuccess, setShowSuccess] = useState(false);
  const [showCelebration, setShowCelebration] = useState(false);
  const [successData, setSuccessData] = useState(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterStatuses, setFilterStatuses] = useState(new Set());
  const [filterSuppliers, setFilterSuppliers] = useState(new Set());
  const filterRef = useRef(null);
  const [sort, setSort] = useState(readSavedSort);
  const [sortOpen, setSortOpen] = useState(false);
  const sortRef = useRef(null);
  useEffect(() => { try { localStorage.setItem(SORT_STORAGE_KEY, JSON.stringify(sort)); } catch { /* ignore */ } }, [sort]);
  useEffect(() => {
    if (!sortOpen) return;
    const h = (e) => { if (sortRef.current && !sortRef.current.contains(e.target)) setSortOpen(false); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [sortOpen]);
  // Header click: asc → desc → back to default order.
  const cycleSort = (key) => setSort(prev => prev.key !== key ? { key, dir: "asc" } : prev.dir === "asc" ? { key, dir: "desc" } : { key: null, dir: "asc" });
  useEffect(() => {
    if (!filterOpen) return;
    const h = (e) => { if (filterRef.current && !filterRef.current.contains(e.target)) setFilterOpen(false); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [filterOpen]);

  const allStatuses = ["Paid", "Unpaid", "Overdue", "Credit"];
  const statusLabel = (s) => s === "Paid" ? t("inv_paid") : s === "Unpaid" ? t("inv_unpaid") : s === "Overdue" ? t("inv_overdue") : t("inv_credit");
  const toggleStatus = (s) => setFilterStatuses(prev => { const n = new Set(prev); n.has(s) ? n.delete(s) : n.add(s); return n; });
  const toggleSupplier = (s) => setFilterSuppliers(prev => { const n = new Set(prev); n.has(s) ? n.delete(s) : n.add(s); return n; });
  const [onlyDupes, setOnlyDupes] = useState(false);
  const [showResolve, setShowResolve] = useState(false);
  const dupeCount = dupeIds ? invoices.filter(i => dupeIds.has(i.id)).length : 0;
  const activeFilters = filterStatuses.size + filterSuppliers.size;
  const filteredInvoices = sortInvoices(
    filterInvoices(invoices, { onlyDupes, dupeIds, statuses: filterStatuses, suppliers: filterSuppliers, nameOf: groupName }),
    sort.key, sort.dir);
  // Duplicates all resolved/hidden → the toggle disappears, so switch it off too.
  useEffect(() => { if (onlyDupes && dupeCount === 0) setOnlyDupes(false); }, [onlyDupes, dupeCount]);
  const overdueThisMonth = invoices.filter(inv => monthKey(inv) === selectedMonth && (inv.status === "Overdue" || inv.status === "overdue"));

  useEffect(() => {
    if (preSelectAll) {
      const ids = invoices.filter(i => monthKey(i) === selectedMonth && isPayable(i)).map(i => i.id);
      setSelectedIds(new Set(ids));
    }
  }, [preSelectAll, selectedMonth]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (initialFilterStatus) setFilterStatuses(new Set([initialFilterStatus])); }, [initialFilterStatus]);
  useEffect(() => { if (initialSelectedId) setSelectedIds(new Set([initialSelectedId])); }, [initialSelectedId]);

  const [addingSupplierFor, setAddingSupplierFor] = useState(null);
  const [newSupplierTerms, setNewSupplierTerms] = useState("shotef");
  const toggleSelect = useCallback((id) => { setSelectedIds(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; }); }, []);
  const toggleAll = useCallback((ids) => { setSelectedIds(prev => { const allSel = ids.every(id => prev.has(id)); const n = new Set(prev); if (allSel) ids.forEach(id => n.delete(id)); else ids.forEach(id => n.add(id)); return n; }); }, []);

  if (loading) return <ListSkeleton rows={6} label={t("inv_title")} />;

  const selInvs = invoices.filter(i => selectedIds.has(i.id));
  const selTotal = sumAmount(selInvs);
  // "Pay" only ever applies to payable rows — selected credits / already-paid
  // rows are left untouched instead of being overwritten to Paid.
  const payInvs = selInvs.filter(isPayable);
  const payTotal = sumAmount(payInvs);
  // Server-side entitlement check (CASH-95) before generating the CSV client-side
  // — a disallowed-tier user calling this button (or the underlying endpoint
  // directly) gets rejected the same way a real mutation endpoint would.
  const handleExportSelected = async () => {
    const entitled = await onCheckExportEntitlement?.();
    if (entitled === false) { onUpgrade?.(); return; }
    downloadCSV(
      `invoices-${selectedMonth}.csv`, selInvs,
      ["supplier", "invoiceNo", "invoiceDate", "dueDate", "amount", "status"]
    );
  };

  // Success UI only after the server confirms — previously the confetti showed
  // "N paid" even when the request was rejected (403 plan / 500 / network).
  const runBulk = async (fn, ids) => {
    try { await fn?.(ids); return true; }
    catch (e) { console.error(e); onError?.(t("inv_action_failed")); return false; }
  };
  const handleConfirmPay = async () => {
    const ids = payInvs.map(i => i.id), count = ids.length, total = payTotal, nm = nextOf(selectedMonth);
    setShowPayConfirm(false);
    if (!ids.length) return;
    if (!(await runBulk(onBulkPaid, ids))) return;
    setSelectedIds(new Set());
    setSuccessData({ count, total, nextMonth: nm }); setShowSuccess(true);
  };
  const handleBulkUnpaid = async () => {
    const ids = selInvs.filter(i => !isCreditInv(i)).map(i => i.id);
    if (ids.length && await runBulk(onBulkUnpaid, ids)) setSelectedIds(new Set());
  };
  const handleBulkDelete = async () => {
    if (!window.confirm(t("inv_bulk_delete_confirm", { n: selectedIds.size }))) return;
    if (await runBulk(onBulkDelete, [...selectedIds])) setSelectedIds(new Set());
  };
  const modalBg = "rgba(4,8,6,0.8)";

  return (
    <div style={{ animation: "slideUp 0.35s cubic-bezier(.16,1,.3,1)" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
        {!isMobile && (
          <div style={{ display: "flex", background: T.surf, border: `1px solid ${T.bdr}`, borderRadius: 8, padding: 2, gap: 2 }}>
            {["grouped", "table"].map(mode => (
              <button key={mode} onClick={() => setViewMode(mode)} style={{ padding: "4px 12px", borderRadius: 6, border: "none", cursor: "pointer", fontFamily: SANS, fontSize: 12, fontWeight: viewMode === mode ? 600 : 400, background: viewMode === mode ? T.accentTint : "transparent", color: viewMode === mode ? T.accent : T.t2 }}>{mode === "grouped" ? t("inv_grouped") : t("inv_table")}</button>
            ))}
          </div>
        )}
        {dupeCount > 0 && (
          <button onClick={() => setOnlyDupes(v => !v)} aria-pressed={onlyDupes}
            style={{ display: "flex", alignItems: "center", gap: 5, padding: "6px 10px", borderRadius: 6, background: onlyDupes ? T.amber : T.amberTint, border: `1px solid ${T.amberBdr}`, color: onlyDupes ? T.surf : T.amber, cursor: "pointer", fontFamily: SANS, fontSize: 12, fontWeight: 600 }}>
            <AlertTriangle size={12} aria-hidden="true" />{t("inv_possible_dups", { n: dupeCount })}
          </button>
        )}
        {dupeCount > 0 && onlyDupes && onResolveDuplicates && (
          <button onClick={() => setShowResolve(true)}
            style={{ padding: "6px 10px", borderRadius: 6, background: "transparent", border: `1px solid ${T.amberBdr}`, color: T.amber, cursor: "pointer", fontFamily: SANS, fontSize: 12, fontWeight: 600 }}>
            {t("dedupe_resolve_all")}
          </button>
        )}
        {showResolve && (
          <ResolveDuplicatesModal onPreview={onPreviewDedupe} onResolve={onResolveDuplicates}
            onClose={() => setShowResolve(false)} onError={() => onError?.(t("inv_action_failed"))} />
        )}
        <div ref={filterRef} style={{ position: "relative" }}>
          <button onClick={() => setFilterOpen(v => !v)} aria-expanded={filterOpen} style={{ display: "flex", alignItems: "center", gap: 5, padding: "6px 10px", borderRadius: 6, background: activeFilters > 0 ? T.accentTint : "transparent", border: `1px solid ${activeFilters > 0 ? T.accentBdr : T.bdr}`, color: activeFilters > 0 ? T.accent : T.t2, cursor: "pointer", fontFamily: SANS, fontSize: 12, fontWeight: activeFilters > 0 ? 600 : 400 }}>
            <Filter size={12} strokeWidth={1.75} aria-hidden="true" />{t("inv_filter")}{activeFilters > 0 ? ` (${activeFilters})` : ""}
          </button>
          {filterOpen && (
            <div style={{ position: "absolute", top: 36, insetInlineStart: 0, width: 240, background: T.surf, border: `1px solid ${T.bdr2}`, borderRadius: 10, boxShadow: "var(--shadow-pop)", zIndex: 200, overflow: "hidden", animation: "scaleIn 0.15s cubic-bezier(.16,1,.3,1)" }}>
              <div style={{ padding: "10px 12px 6px", display: "flex", justifyContent: "space-between", alignItems: "center", borderBottom: `1px solid ${T.bdr}` }}>
                <span style={{ fontFamily: SANS, fontSize: 11, fontWeight: 700, color: T.t2, textTransform: "uppercase", letterSpacing: "0.06em" }}>{t("inv_col_status")}</span>
                {activeFilters > 0 && <button onClick={() => { setFilterStatuses(new Set()); setFilterSuppliers(new Set()); }} style={{ fontFamily: SANS, fontSize: 11, color: T.accent, background: "none", border: "none", cursor: "pointer", padding: 0 }}>{t("notif_clear")}</button>}
              </div>
              <div style={{ padding: "6px 8px" }}>
                {allStatuses.map(s => (
                  <button key={s} onClick={() => toggleStatus(s)}
                    style={{ width: "100%", display: "flex", alignItems: "center", gap: 8, padding: "6px 8px", background: filterStatuses.has(s) ? T.accentTint : "transparent", border: "none", borderRadius: 5, cursor: "pointer", textAlign: "start" }}>
                    <span style={{ width: 14, height: 14, border: `1.5px solid ${filterStatuses.has(s) ? T.accent : T.bdr2}`, borderRadius: 3, background: filterStatuses.has(s) ? T.accent : "transparent", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                      {filterStatuses.has(s) && <svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke={T.accentInk} strokeWidth="3.5" strokeLinecap="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>}
                    </span>
                    <span style={{ fontFamily: SANS, fontSize: 12, color: filterStatuses.has(s) ? T.accent : T.t1 }}>{statusLabel(s)}</span>
                  </button>
                ))}
              </div>
              {supplierList.length > 0 && (
                <>
                  <div style={{ padding: "6px 12px", borderTop: `1px solid ${T.bdr}` }}>
                    <span style={{ fontFamily: SANS, fontSize: 11, fontWeight: 700, color: T.t2, textTransform: "uppercase", letterSpacing: "0.06em" }}>{t("inv_col_supplier")}</span>
                  </div>
                  <div style={{ padding: "6px 8px", maxHeight: 160, overflowY: "auto" }}>
                    {supplierList.map(s => (
                      <button key={s} onClick={() => toggleSupplier(s)}
                        style={{ width: "100%", display: "flex", alignItems: "center", gap: 8, padding: "6px 8px", background: filterSuppliers.has(s) ? T.accentTint : "transparent", border: "none", borderRadius: 5, cursor: "pointer", textAlign: "start" }}>
                        <span style={{ width: 14, height: 14, border: `1.5px solid ${filterSuppliers.has(s) ? T.accent : T.bdr2}`, borderRadius: 3, background: filterSuppliers.has(s) ? T.accent : "transparent", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                          {filterSuppliers.has(s) && <svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke={T.accentInk} strokeWidth="3.5" strokeLinecap="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>}
                        </span>
                        <span style={{ fontFamily: SANS, fontSize: 12, color: filterSuppliers.has(s) ? T.accent : T.t1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s}</span>
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}
        </div>
        <div ref={sortRef} style={{ position: "relative" }}>
          <button onClick={() => setSortOpen(v => !v)} aria-expanded={sortOpen} aria-haspopup="menu" style={{ display: "flex", alignItems: "center", gap: 5, padding: "6px 10px", borderRadius: 6, background: sort.key ? T.accentTint : "transparent", border: `1px solid ${sort.key ? T.accentBdr : T.bdr}`, color: sort.key ? T.accent : T.t2, cursor: "pointer", fontFamily: SANS, fontSize: 12, fontWeight: sort.key ? 600 : 400, whiteSpace: "nowrap" }}>
            {sort.key ? (sort.dir === "asc" ? <ArrowUp size={12} aria-hidden="true" /> : <ArrowDown size={12} aria-hidden="true" />) : <ArrowUpDown size={12} strokeWidth={1.75} aria-hidden="true" />}
            {t("inv_sort")}{sort.key ? `: ${t(SORT_LABEL_KEYS[sort.key])}` : ""}
          </button>
          {sortOpen && (
            <div role="menu" style={{ position: "absolute", top: 36, insetInlineStart: 0, width: 220, background: T.surf, border: `1px solid ${T.bdr2}`, borderRadius: 10, boxShadow: "var(--shadow-pop)", zIndex: 200, overflow: "hidden", animation: "scaleIn 0.15s cubic-bezier(.16,1,.3,1)" }}>
              <div style={{ padding: "6px 8px" }}>
                {[null, ...SORT_KEYS].map(k => {
                  const active = sort.key === k;
                  return (
                    <button key={k || "default"} role="menuitemradio" aria-checked={active} onClick={() => setSort(prev => ({ key: k, dir: k && prev.key === k ? prev.dir : (k === "amount" || k === "uploaded" ? "desc" : "asc") }))}
                      style={{ width: "100%", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "6px 8px", background: active ? T.accentTint : "transparent", border: "none", borderRadius: 5, cursor: "pointer", textAlign: "start", fontFamily: SANS, fontSize: 12, color: active ? T.accent : T.t1, fontWeight: active ? 600 : 400 }}>
                      {k ? t(SORT_LABEL_KEYS[k]) : t("inv_sort_default")}
                      {active && <Check size={12} aria-hidden="true" />}
                    </button>
                  );
                })}
              </div>
              {sort.key && (
                <div style={{ display: "flex", gap: 4, padding: "6px 8px 8px", borderTop: `1px solid ${T.bdr}` }}>
                  {["asc", "desc"].map(d => (
                    <button key={d} onClick={() => setSort(prev => ({ ...prev, dir: d }))} aria-pressed={sort.dir === d}
                      style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", gap: 4, padding: "5px 6px", borderRadius: 5, border: `1px solid ${sort.dir === d ? T.accentBdr : T.bdr}`, background: sort.dir === d ? T.accentTint : "transparent", color: sort.dir === d ? T.accent : T.t2, cursor: "pointer", fontFamily: SANS, fontSize: 11, fontWeight: sort.dir === d ? 600 : 400 }}>
                      {d === "asc" ? <ArrowUp size={11} aria-hidden="true" /> : <ArrowDown size={11} aria-hidden="true" />}{t(d === "asc" ? "inv_sort_asc" : "inv_sort_desc")}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
        {selectedIds.size > 0 && <button onClick={() => setSelectedIds(new Set())} style={{ display: "flex", alignItems: "center", gap: 5, padding: "6px 10px", borderRadius: 6, background: "transparent", border: `1px solid ${T.redBdr}`, color: T.red, cursor: "pointer", fontFamily: SANS, fontSize: 12 }}><X size={12} aria-hidden="true" />{t("notif_clear")}</button>}
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginInlineStart: "auto" }}>
          {overdueThisMonth.length > 0 && (
            <button onClick={() => setFilterStatuses(new Set(["Overdue"]))} style={{ display: "flex", alignItems: "center", gap: 5, padding: "5px 10px", borderRadius: 999, background: T.redTint, border: `1px solid ${T.redBdr}`, color: T.red, cursor: "pointer", fontFamily: SANS, fontSize: 12, fontWeight: 600, whiteSpace: "nowrap" }}>
              <Clock size={12} aria-hidden="true" />{t("inv_overdue_of", { n: overdueThisMonth.length })}
            </button>
          )}
          {missingSuppliers?.length > 0 && (
            <button onClick={() => onMissingAlert?.()} style={{ display: "flex", alignItems: "center", gap: 5, padding: "5px 10px", borderRadius: 999, background: T.amberTint, border: `1px solid ${T.amberBdr}`, color: T.amber, cursor: "pointer", fontFamily: SANS, fontSize: 12, fontWeight: 600, whiteSpace: "nowrap" }}>
              <AlertTriangle size={12} aria-hidden="true" />{t("dash_missing_title", { n: missingSuppliers.length })}
            </button>
          )}
          <div className="num" style={{ fontSize: 11, color: T.t3 }}>{filteredInvoices.length}{activeFilters > 0 ? ` / ${invoices.length}` : ""} {t("inv_invoices")}</div>
        </div>
      </div>

      {(isMobile || viewMode === "grouped") ? (
        <GroupedView invoices={filteredInvoices} allInvoices={invoices} selectedMonth={selectedMonth} onMonthChange={onMonthChange}
          selectedIds={selectedIds} onToggleSelect={toggleSelect} onToggleAll={toggleAll}
          onMarkPaid={onMarkPaid} onSelectAll={ids => setSelectedIds(new Set(ids))}
          onAllPaid={() => setShowCelebration(true)} onEditInvoice={onEditInvoice} onViewAttachment={onViewAttachment}
          anomalyMap={anomalyMap} dupeIds={dupeIds} onFilterStatus={s => setFilterStatuses(new Set([s]))}
          onDeleteInvoice={onDeleteInvoice} onAddSupplier={onAddSupplier} supplierColor={supplierColor} sort={sort} />
      ) : (
        <div className="card" style={{ overflow: "hidden" }}>
          <div style={{ display: "grid", gridTemplateColumns: "44px minmax(160px,1.6fr) 120px 96px 96px 120px 80px 100px 200px", alignItems: "center", padding: "0 16px", height: 38, background: T.surf2, borderBottom: `1px solid ${T.bdr}` }}>
            {[
              { label: "", align: "center" },
              { label: t("inv_col_supplier"), align: "start", key: "supplier" },
              { label: t("inv_col_invoice"), align: "center", key: "invoiceNo" },
              { label: t("inv_col_issued"), align: "center", key: "invoiceDate" },
              { label: t("inv_col_due"), align: "center", key: "dueDate" },
              { label: t("inv_col_amount"), align: "end", key: "amount" },
              { label: t("inv_col_source"), align: "center", key: "source" },
              { label: t("inv_col_status"), align: "center", key: "status" },
              { label: "", align: "end" },
            ].map((h, i) => {
              const base = { fontFamily: SANS, fontSize: 10, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.08em", color: T.t3 };
              if (!h.key) return <div key={i} style={{ ...base, textAlign: h.align }}>{h.label}</div>;
              const active = sort.key === h.key;
              const Icon = !active ? ArrowUpDown : sort.dir === "asc" ? ArrowUp : ArrowDown;
              return (
                <button key={i} onClick={() => cycleSort(h.key)} aria-label={`${t("inv_sort")}: ${h.label}${active ? ` (${t(sort.dir === "asc" ? "inv_sort_asc" : "inv_sort_desc")})` : ""}`}
                  style={{ ...base, color: active ? T.accent : T.t3, background: "none", border: "none", padding: 0, cursor: "pointer", display: "flex", alignItems: "center", gap: 3, justifyContent: h.align === "start" ? "flex-start" : h.align === "end" ? "flex-end" : "center", minWidth: 0 }}>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{h.label}</span>
                  <Icon size={10} style={{ opacity: active ? 1 : 0.45, flexShrink: 0 }} aria-hidden="true" />
                </button>
              );
            })}
          </div>
          {filteredInvoices.map(inv => {
            const isSel = selectedIds.has(inv.id);
            const srcInfo = SOURCE_LABELS[inv.sync_source];
            const isAddingSupplier = addingSupplierFor === inv.id;
            const isPaid = isPaidStatus(inv.status);
            const isOverdueRow = inv.status === "Overdue" || inv.status === "overdue";
            return (
              <div key={inv.id}>
                <div onClick={() => toggleSelect(inv.id)}
                  style={{ display: "grid", gridTemplateColumns: "44px minmax(160px,1.6fr) 120px 96px 96px 120px 80px 100px 200px", alignItems: "center", padding: "0 16px", height: 54, borderBottom: isAddingSupplier ? "none" : `1px solid ${T.bdr}`, background: isSel ? T.accentTint : "transparent", cursor: "pointer", transition: "background 0.1s", opacity: isPaid ? 0.72 : 1 }}
                  onMouseEnter={e => { if (!isSel) e.currentTarget.style.background = T.surf2; }}
                  onMouseLeave={e => { e.currentTarget.style.background = isSel ? T.accentTint : "transparent"; }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "center" }}>
                    <span style={{ width: 15, height: 15, border: `1.5px solid ${isSel ? T.accent : T.bdr2}`, borderRadius: 4, background: isSel ? T.accent : "transparent", display: "flex", alignItems: "center", justifyContent: "center", transition: "all 0.12s" }}>
                      {isSel && <svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke={T.accentInk} strokeWidth="3.5" strokeLinecap="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>}
                    </span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 9, minWidth: 0 }}>
                    <span aria-hidden="true" style={{ width: 30, height: 30, borderRadius: "50%", background: supplierColor(inv.supplier), display: "flex", alignItems: "center", justifyContent: "center", fontFamily: SANS, fontWeight: 700, fontSize: 11, color: "#fff", flexShrink: 0 }}>{(inv.supplier || "?").charAt(0)}</span>
                    <div style={{ minWidth: 0 }}>
                      <span style={{ fontFamily: SANS, fontWeight: 500, fontSize: 13, color: T.t1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", display: "block" }}>{inv.supplier}</span>
                      {inv.supplier && !inv.supplierMatched && (
                        <button onClick={e => { e.stopPropagation(); setAddingSupplierFor(isAddingSupplier ? null : inv.id); setNewSupplierTerms("shotef"); }} title={t("sup_add_unrecognized")} style={{ display: "inline-flex", alignItems: "center", gap: 3, marginTop: 2, padding: "2px 6px", border: `1px solid ${T.amberBdr}`, borderRadius: 4, background: T.amberTint, cursor: "pointer", fontFamily: SANS, fontSize: 9, fontWeight: 700, color: T.amber, lineHeight: 1.4 }}>
                          <AlertTriangle size={8} aria-hidden="true" />{t("sup_add_unrecognized")}
                        </button>
                      )}
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 4, minWidth: 0 }}>
                    <span className="num" style={{ fontSize: 12, color: T.t2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{inv.invoiceNo || "—"}</span>
                    <DocTypeBadge inv={inv} />
                {dupeIds?.has(inv.id) && <DupeBadge inv={inv} />}
                  </div>
                  <div className="num" style={{ fontSize: 12, color: T.t2, textAlign: "center" }}>{fmtDate(inv.invoiceDate)}</div>
                  <div className="num" style={{ fontSize: 12, color: isOverdueRow ? T.red : T.t2, fontWeight: isOverdueRow ? 600 : 400, textAlign: "center" }}>{inv.dueDate ? fmtDate(inv.dueDate) : "—"}</div>
                  <div className="num" style={{ fontSize: 14, fontWeight: 600, color: T.t1, textAlign: "end" }}>{fmtAmount(inv, fmt)}</div>
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 1 }}>
                    <span style={{ fontSize: 13 }} aria-hidden="true">{srcInfo ? srcInfo.icon : "📤"}</span>
                    <span style={{ fontFamily: SANS, fontSize: 9, color: T.t3, fontWeight: 500 }}>{srcInfo ? srcInfo.label : "Manual"}</span>
                  </div>
                  <div style={{ display: "flex", justifyContent: "center" }}>
                    <StatusPill status={inv.status} />
                  </div>
                  <div style={{ display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 5 }}>
                    {!isCreditInv(inv) && <button onClick={e => { e.stopPropagation(); onMarkPaid?.(inv.id); }}
                      style={{ height: 30, padding: "0 10px", border: `1px solid ${isPaid ? T.bdr : T.greenBdr}`, borderRadius: 7, background: isPaid ? T.surf2 : T.greenTint, cursor: "pointer", display: "flex", alignItems: "center", gap: 4, fontFamily: SANS, fontSize: 11, fontWeight: 600, color: isPaid ? T.t3 : T.green, flexShrink: 0 }}>
                      <PaidToggleLabel isPaid={isPaid} t={t} />
                    </button>}
                    {inv.attachment_path && (
                      <button onClick={e => { e.stopPropagation(); onViewAttachment?.(inv); }} title={t("inv_preview")} aria-label={t("inv_preview")}
                        style={{ width: 30, height: 30, border: `1px solid ${T.bdr}`, borderRadius: 7, background: T.surf2, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                        <Paperclip size={13} strokeWidth={1.75} color={T.t2} aria-hidden="true" />
                      </button>
                    )}
                    <button onClick={e => { e.stopPropagation(); onEditInvoice?.(inv); }} title={t("inv_edit")} aria-label={t("inv_edit")}
                      style={{ width: 30, height: 30, border: `1px solid ${T.bdr}`, borderRadius: 7, background: T.surf2, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                      <Pencil size={13} color={T.t2} aria-hidden="true" />
                    </button>
                    <button onClick={e => { e.stopPropagation(); if (window.confirm(t("inv_delete_confirm"))) onDeleteInvoice?.(inv.id); }} title={t("inv_delete")} aria-label={t("inv_delete")}
                      style={{ width: 30, height: 30, border: `1px solid ${T.redBdr}`, borderRadius: 7, background: T.redTint, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, color: T.red, opacity: 0.85 }}>
                      <TrashIcon size={13} />
                    </button>
                  </div>
                </div>
                {isAddingSupplier && (
                  <div onClick={e => e.stopPropagation()} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", padding: "8px 18px 10px 76px", borderBottom: `1px solid ${T.bdr}`, background: T.amberTint }}>
                    <span style={{ fontFamily: SANS, fontSize: 12, color: T.amber, fontWeight: 600, whiteSpace: "nowrap" }}>{t("sup_add_named", { name: inv.supplier })}</span>
                    <TermsPicker value={newSupplierTerms} onChange={setNewSupplierTerms} />
                    <button className="btn btn-accent" style={{ height: 30, padding: "0 12px", fontSize: 12 }} onClick={async () => { try { await onAddSupplier?.({ name: inv.supplier, terms: newSupplierTerms, notes: "" }); setAddingSupplierFor(null); } catch (e) { console.error(e); } }}>{t("sup_save")}</button>
                    <button className="btn btn-ghost" style={{ height: 30, padding: "0 10px", fontSize: 12 }} onClick={() => setAddingSupplierFor(null)}>{t("cancel")}</button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Floating batch bar */}
      <BulkBar count={selectedIds.size} onClear={() => setSelectedIds(new Set())}
        label={<>{t("inv_selected", { n: selectedIds.size })} · <span className="num" style={{ color: T.t1 }}>{fmt(selTotal)}</span></>}>
        <button className="btn btn-ghost btn-pill" style={{ padding: "7px 14px", opacity: canExportCsv ? 1 : .6 }} title={canExportCsv ? undefined : t("entitlement_locked")} onClick={canExportCsv ? handleExportSelected : onUpgrade}><Download size={12} aria-hidden="true" />{canExportCsv ? t("inv_export") : `🔒 ${t("inv_export")}`}</button>
        <button className="btn btn-ghost btn-pill" style={{ padding: "7px 14px", opacity: canBulkAct ? 1 : .6 }} title={canBulkAct ? undefined : t("entitlement_locked")} onClick={canBulkAct ? handleBulkUnpaid : onUpgrade}><X size={12} aria-hidden="true" />{canBulkAct ? t("inv_unpaid") : `🔒 ${t("inv_unpaid")}`}</button>
        <button className="btn btn-accent btn-pill" style={{ padding: "7px 18px", opacity: canBulkAct ? 1 : .6 }} title={canBulkAct ? undefined : t("entitlement_locked")} onClick={canBulkAct ? () => setShowPayConfirm(true) : onUpgrade}>{canBulkAct ? t("inv_pay_selected") : `🔒 ${t("inv_pay_selected")}`} →</button>
        <button className="btn btn-danger btn-pill" style={{ padding: "7px 14px", opacity: canBulkAct ? 1 : .6 }} title={canBulkAct ? undefined : t("entitlement_locked")} onClick={canBulkAct ? handleBulkDelete : onUpgrade}>
          <TrashIcon />{canBulkAct ? t("delete") : `🔒 ${t("delete")}`}
        </button>
      </BulkBar>

      {/* Pay confirm */}
      {showPayConfirm && (
        <div style={{ position: "fixed", inset: 0, zIndex: 300, background: modalBg, backdropFilter: "blur(4px)", display: "flex", alignItems: isMobile ? "flex-end" : "center", justifyContent: "center", padding: isMobile ? 0 : 20, animation: "fadeIn 0.2s" }}>
          <div role="dialog" aria-modal="true" aria-label={t("inv_confirm_title")} style={{ background: T.surf, border: `1px solid ${T.bdr2}`, borderRadius: isMobile ? "16px 16px 0 0" : 14, padding: 24, width: "100%", maxWidth: isMobile ? "100%" : 500, boxShadow: "var(--shadow-modal)", animation: isMobile ? "slideUp 0.25s ease" : "scaleIn 0.2s cubic-bezier(.16,1,.3,1)" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 18 }}>
              <div>
                <div style={{ fontFamily: DISPLAY, fontWeight: 700, fontSize: 17, color: T.t1 }}>{t("inv_confirm_title")}</div>
                <div style={{ fontFamily: SANS, fontSize: 13, color: T.t3, marginTop: 2 }}>{t("inv_confirm_sub", { n: payInvs.length })}</div>
              </div>
              <button onClick={() => setShowPayConfirm(false)} aria-label={t("close")} style={{ background: "none", border: "none", color: T.t3, cursor: "pointer", display: "flex" }}><X size={18} /></button>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 200, overflowY: "auto", marginBottom: 14 }}>
              {payInvs.map(inv => (
                <div key={inv.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 12px", background: T.surf2, borderRadius: 7, border: `1px solid ${T.bdr}` }}>
                  <span aria-hidden="true" style={{ width: 26, height: 26, borderRadius: "50%", background: supplierColor(inv.supplier), display: "flex", alignItems: "center", justifyContent: "center", fontFamily: SANS, fontWeight: 700, fontSize: 11, color: "#fff", flexShrink: 0 }}>{inv.supplier.charAt(0)}</span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontFamily: SANS, fontWeight: 600, fontSize: 13, color: T.t1 }}>{inv.supplier}</div>
                    <div className="num" style={{ fontSize: 10, color: T.t3 }}>{inv.invoiceNo}</div>
                  </div>
                  <span className="num" style={{ fontWeight: 500, fontSize: 13, color: T.t1 }}>{fmtAmount(inv, fmt)}</span>
                </div>
              ))}
            </div>
            <div style={{ padding: "11px 14px", background: T.accentTint, border: `1px solid ${T.accentBdr}`, borderRadius: 8, marginBottom: 14, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ fontFamily: SANS, color: T.accent, fontSize: 13, fontWeight: 500 }}>{t("inv_total")}</span>
              <span className="num" style={{ fontWeight: 500, fontSize: 20, color: T.accent }}>{fmt(payTotal)}</span>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button className="btn btn-ghost" style={{ flex: 1, padding: "11px 0" }} onClick={() => setShowPayConfirm(false)}>{t("cancel")}</button>
              <button className="btn btn-accent" style={{ flex: 2, padding: "11px 0", fontSize: 14, fontWeight: 700 }} onClick={handleConfirmPay}>
                <Check size={15} strokeWidth={2.5} aria-hidden="true" />{t("confirm")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Month cleared celebration */}
      {showCelebration && (
        <div onClick={() => setShowCelebration(false)} style={{ position: "fixed", inset: 0, zIndex: 300, background: modalBg, backdropFilter: "blur(4px)", display: "flex", alignItems: isMobile ? "flex-end" : "center", justifyContent: "center", padding: isMobile ? 0 : 20, animation: "fadeIn 0.2s" }}>
          <div role="dialog" aria-modal="true" onClick={e => e.stopPropagation()} style={{ background: T.surf, border: `1px solid ${T.brassBdr}`, borderRadius: isMobile ? "16px 16px 0 0" : 14, padding: "32px 28px", textAlign: "center", width: "100%", maxWidth: isMobile ? "100%" : 380, position: "relative", animation: isMobile ? "slideUp 0.25s ease" : "scaleIn 0.25s cubic-bezier(.16,1,.3,1)", backgroundImage: `linear-gradient(180deg, ${T.brassTint}, transparent 55%)` }}>
            <button onClick={() => setShowCelebration(false)} aria-label={t("close")} style={{ position: "absolute", top: 14, insetInlineEnd: 16, background: "none", border: "none", color: T.t3, cursor: "pointer", display: "flex" }}><X size={18} /></button>
            <div style={{ width: 60, height: 60, borderRadius: "50%", background: T.brassTint, border: `1px solid ${T.brassBdr}`, display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 16px" }}>
              <CheckCircle2 size={28} color={T.brass} strokeWidth={1.5} aria-hidden="true" />
            </div>
            <div style={{ fontFamily: DISPLAY, fontWeight: 700, fontSize: 19, color: T.t1, marginBottom: 7 }}>{t("inv_cleared_title", { month: monthLabel(selectedMonth, t) })}</div>
            <div style={{ fontFamily: SANS, color: T.t2, fontSize: 14, marginBottom: 20 }}>{t("inv_cleared_sub")}</div>
            <div style={{ display: "flex", gap: 8 }}>
              <button className="btn btn-ghost" style={{ flex: 1, padding: "10px 0" }} onClick={() => setShowCelebration(false)}>{t("back")}</button>
              <button className="btn btn-accent" style={{ flex: 2, padding: "10px 0" }} onClick={() => { setShowCelebration(false); onMonthChange(nextOf(selectedMonth)); }}>{t("inv_next_month")} →</button>
            </div>
          </div>
        </div>
      )}

      {/* Payment success overlay with confetti */}
      {showSuccess && successData && (
        <SuccessOverlay title={t("inv_success_title")} sub={t("inv_success_sub", { n: successData.count })} total={successData.total}
          onBack={() => setShowSuccess(false)}
          nextLabel={t("inv_next_label", { month: monthLabel(successData.nextMonth, t) })}
          onNext={() => { setShowSuccess(false); onMonthChange(successData.nextMonth); }} />
      )}
    </div>
  );
}
