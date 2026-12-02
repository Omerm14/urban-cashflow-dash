// Horizontal scrolling in a dir="rtl" scroller: DOM order runs right→left, so
// "previous" (earlier items) is physically to the RIGHT. scrollBy({ left })
// is physical in every modern browser, so the sign flips for RTL.
export const isRtlLang = (lang) => lang === "he";
export const pageScrollLeft = (dir, width, rtl) =>
  (rtl ? -dir : dir) * Math.max(width * 0.6, 120);
