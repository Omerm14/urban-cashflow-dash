import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { useT, useLang } from "../contexts/AppContexts";
import { FONT_UI as SANS, FONT_MONO as MONO } from "../theme";
import { fmt, fmtDate } from "../utils/format";

// "Resolve all" for duplicates the app does not hide on its own (same number
// but different amount, or no number). Shows exactly what will happen, then
// applies only the groups that were shown. Nothing is deleted.
export default function ResolveDuplicatesModal({ onPreview, onResolve, onClose, onError }) {
  const T = useT();
  const { t } = useLang();
  const [groups, setGroups] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    onPreview()
      .then(r => { if (live) setGroups([...(r.auto || []), ...(r.review || [])]); })
      .catch(() => { if (live) { onError?.(); onClose(); } });
    return () => { live = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const hideCount = (groups || []).reduce((n, g) => n + g.hide.length, 0);
  const confirm = async () => {
    setBusy(true);
    try { await onResolve(groups.filter(g => g.tier === "review").map(g => g.keep)); onClose(); }
    catch { onError?.(); setBusy(false); }
  };
  const reason = g => g.tier === "auto" ? null
    : g.reason === "delivery_note" ? t("dedupe_review_delivery_note")
    : g.copies.every(c => c.invoice_no) ? t("dedupe_review_diff_amount") : t("dedupe_review_no_number");

  return (
    <div role="dialog" aria-modal="true" aria-labelledby="dedupe-title" onClick={onClose}
      style={{ position: "fixed", inset: 0, background: "rgba(4,8,6,0.8)", zIndex: 400, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <div onClick={e => e.stopPropagation()} style={{ width: "min(560px, 100%)", maxHeight: "85vh", display: "flex", flexDirection: "column", background: T.surf, border: `1px solid ${T.bdr2}`, borderRadius: 14, fontFamily: SANS, color: T.t1 }}>
        <div style={{ display: "flex", alignItems: "flex-start", gap: 10, padding: "16px 18px 10px" }}>
          <div style={{ flex: 1 }}>
            <h2 id="dedupe-title" style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>{t("dedupe_review_title")}</h2>
            <p style={{ margin: "6px 0 0", fontSize: 12.5, color: T.t2, lineHeight: 1.5 }}>{t("dedupe_review_sub")}</p>
          </div>
          <button onClick={onClose} aria-label={t("dedupe_review_cancel")} style={{ background: "none", border: "none", color: T.t3, cursor: "pointer", padding: 2 }}><X size={16} aria-hidden="true" /></button>
        </div>
        <div style={{ overflowY: "auto", padding: "4px 18px", flex: 1 }}>
          {groups === null && <p style={{ fontSize: 13, color: T.t2 }}>{t("dedupe_review_loading")}</p>}
          {groups?.length === 0 && <p style={{ fontSize: 13, color: T.t2 }}>{t("dedupe_review_empty")}</p>}
          {groups?.map(g => (
            <div key={g.keep} style={{ border: `1px solid ${T.bdr}`, borderRadius: 10, padding: "10px 12px", marginBottom: 10 }}>
              <div style={{ display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap", marginBottom: 6 }}>
                <strong style={{ fontSize: 13 }}>{g.supplier}</strong>
                {reason(g) && <span style={{ fontSize: 11, color: T.amber }}>{reason(g)}</span>}
              </div>
              {g.copies.map(c => {
                const keep = c.id === g.keep;
                return (
                  <div key={c.id} style={{ display: "flex", gap: 10, alignItems: "center", fontSize: 12, padding: "3px 0", color: keep ? T.t1 : T.t3 }}>
                    <span style={{ minWidth: 64, fontWeight: 600, color: keep ? T.accent : T.t3 }}>{keep ? t("dedupe_review_keep") : t("dedupe_review_hide")}</span>
                    <span style={{ fontFamily: MONO, flex: 1, textDecoration: keep ? "none" : "line-through" }} dir="ltr">{c.invoice_no || "—"}</span>
                    <span>{c.invoice_date ? fmtDate(c.invoice_date) : "—"}</span>
                    <span style={{ fontFamily: MONO, minWidth: 80, textAlign: "end" }}>{fmt(c.amount)}</span>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", padding: "12px 18px", borderTop: `1px solid ${T.bdr}` }}>
          <button onClick={onClose} style={{ background: "transparent", border: `1px solid ${T.bdr}`, borderRadius: 8, padding: "7px 14px", fontFamily: SANS, fontSize: 13, color: T.t2, cursor: "pointer" }}>{t("dedupe_review_cancel")}</button>
          <button onClick={confirm} disabled={busy || !hideCount}
            style={{ background: T.accent, border: "none", borderRadius: 8, padding: "7px 14px", fontFamily: SANS, fontSize: 13, fontWeight: 700, color: "var(--accent-ink)", cursor: busy ? "wait" : "pointer", opacity: hideCount ? 1 : 0.5 }}>
            {t("dedupe_review_confirm", { n: hideCount })}
          </button>
        </div>
      </div>
    </div>
  );
}
