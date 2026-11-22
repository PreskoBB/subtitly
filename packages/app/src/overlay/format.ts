/** Small pure helpers of the overlay (kept out of the Electron modules so they are tested without Electron). */

/** "file:///.../overlay.html#12:later" -> "later": what a page of the overlay asked for (it changes its hash). */
export function commandOf(url: string): string | undefined {
  const m = /#\d+:([\w:-]{1,40})$/.exec(url);
  return m?.[1];
}

/** Euros as the app's window writes them (a few cents keep a third decimal when below one cent). */
export function fmtEur(eur: number, locale: string): string {
  const v = Number.isFinite(eur) && eur > 0 ? Math.max(eur, 0.001) : 0;
  const digits = v === 0 || v >= 0.01 ? 2 : 3;
  try {
    return new Intl.NumberFormat(locale, { style: "currency", currency: "EUR", minimumFractionDigits: 2, maximumFractionDigits: digits }).format(v);
  } catch {
    return `€${v.toFixed(digits)}`;
  }
}

/** A language's name in the interface language ("en" -> "English", "Английски"). */
export function languageName(code: string, uiLang: string): string {
  try {
    return new Intl.DisplayNames([uiLang, "en"], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
}
