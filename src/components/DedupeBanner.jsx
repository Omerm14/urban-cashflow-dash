import { useState } from "react";
import { CheckCircle2, X } from "lucide-react";
import { useT, useLang } from "../contexts/AppContexts";
import { FONT_UI as SANS } from "../theme";
import { fmt } from "../utils/format";

// Shown after the automatic duplicate cleanup hid extra copies of invoices.
// Nothing was deleted — Undo brings every copy back.
export default function DedupeBanner({ notice, onUndo, onDismiss }) {
  const T = useT();
  const { t } = useLang();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!notice?.ids?.length) return null;
  const undo = async () => {
    setBusy(true); setFailed(false);
    try { await onUndo(notice.ids); } catch { setFailed(true); } finally { setBusy(false); }
  };
  return (
    <div role="status" style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", margin: "16px clamp(20px,3vw,36px) 0", padding: "10px 14px", background: T.accentTint, border: `1px solid ${T.accentBdr}`, borderRadius: 10, fontFamily: SANS, fontSize: 13, color: T.t1 }}>
      <CheckCircle2 size={16} color={T.accent} aria-hidden="true" />
      <span style={{ flex: 1, minWidth: 180 }}>
        {t("dedupe_banner", { n: notice.ids.length })}
        {notice.amount > 0 && <span style={{ color: T.t2 }}> · {t("dedupe_banner_amount", { amount: fmt(notice.amount) })}</span>}
        {failed && <span style={{ color: T.red }}> · {t("inv_action_failed")}</span>}
      </span>
      <button onClick={undo} disabled={busy} style={{ background: "transparent", border: `1px solid ${T.accentBdr}`, borderRadius: 6, padding: "4px 12px", fontFamily: SANS, fontSize: 12, fontWeight: 600, color: T.accent, cursor: busy ? "wait" : "pointer" }}>
        {t("dedupe_undo")}
      </button>
      <button onClick={onDismiss} aria-label={t("usage_dismiss")} style={{ background: "transparent", border: "none", color: T.t3, cursor: "pointer", padding: 2, display: "flex" }}>
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
