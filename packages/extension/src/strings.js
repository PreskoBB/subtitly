// Every visible string of the extension, in sixteen languages. English is the default and the source; Bulgarian was
// written by hand; the other fourteen are MACHINE-TRANSLATED from the English table (Gemini, see
// MACHINE_TRANSLATED below and locales/MACHINE-TRANSLATED.txt) and were not read by a native speaker.
// {name} placeholders are filled by t(). The product name is a constant (BRAND), never a string of a table.
import bg from "./locales/bg.js";
import cs from "./locales/cs.js";
import de from "./locales/de.js";
import el from "./locales/el.js";
import en from "./locales/en.js";
import es from "./locales/es.js";
import fr from "./locales/fr.js";
import it from "./locales/it.js";
import kk from "./locales/kk.js";
import nl from "./locales/nl.js";
import pl from "./locales/pl.js";
import pt from "./locales/pt.js";
import ro from "./locales/ro.js";
import ru from "./locales/ru.js";
import tr from "./locales/tr.js";
import uk from "./locales/uk.js";

/** The product name. It is never translated: every language shows exactly this. */
export const BRAND = "Subtitly";

export const STRINGS = { en, bg, cs, de, el, es, fr, it, kk, nl, pl, pt, ro, ru, tr, uk };

/** The languages of the extension's own screens. English is the default; none of the others is "the second one". */
export const UI_LANGUAGES = Object.keys(STRINGS);

/** Machine-translated tables: every language but the source (en) and the hand-written Bulgarian. */
export const MACHINE_TRANSLATED = UI_LANGUAGES.filter((c) => c !== "en" && c !== "bg");

export const LANGUAGES = ["bg", "en", "de", "fr", "es", "it", "ru", "uk", "ro", "el", "tr", "pl", "cs", "sk", "sr", "hr", "mk", "sl", "hu", "nl", "pt", "sv", "da", "no", "fi", "ja", "ko", "zh", "ar", "he", "hi"];

export function t(lang, key, params) {
  const raw = STRINGS[lang]?.[key] ?? STRINGS.en[key] ?? key;
  return params ? raw.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m)) : raw;
}

/** A language's name as a word, in the case the interface language writes it inside a sentence ("английски", "anglais", "Englisch"). */
export function languageWord(code, uiLang) {
  try {
    return new Intl.DisplayNames([uiLang], { type: "language" }).of(code) || code;
  } catch {
    return code;
  }
}

/** "bg" -> "Bulgarian" / "Български" standing alone (a list item, a heading): first letter capitalised. */
export function languageName(code, uiLang) {
  const n = languageWord(code, uiLang);
  return n.charAt(0).toLocaleUpperCase(uiLang) + n.slice(1);
}

/** t() for a sentence with a {lang} parameter (an ISO code): the name keeps its sentence case and is capitalised only when the sentence starts with it. */
export function tLang(lang, key, params) {
  const word = languageWord(params.lang, lang);
  const s = t(lang, key, { ...params, lang: word });
  return word && s.startsWith(word) ? languageName(params.lang, lang) + s.slice(word.length) : s;
}

/** A language written in its own language ("es" -> "Español"). */
export function ownName(code) {
  return languageName(code, code);
}

/** The picker's list: English first (the default), then every other language by its own name. */
export function uiLanguageList() {
  const collator = new Intl.Collator("en");
  const others = UI_LANGUAGES.filter((c) => c !== "en")
    .map((code) => ({ code, name: ownName(code) }))
    .sort((a, b) => collator.compare(a.name, b.name));
  return [{ code: "en", name: ownName("en") }, ...others];
}

/** "v0.1.12 · 17 Oct 22:40": the build number and, in the viewer's own time zone, when it was built. */
export function buildLabel(uiLang, build) {
  if (!build?.version) return "";
  let when = "";
  try {
    const d = new Date(build.builtAt);
    if (!Number.isNaN(d.getTime())) {
      const loc = uiLang === "en" ? "en-GB" : uiLang;
      const parts = Object.fromEntries(new Intl.DateTimeFormat(loc, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d).map((p) => [p.type, p.value]));
      when = ` · ${parts.day} ${String(parts.month).replace(/\.$/, "")} ${parts.hour}:${parts.minute}`;
    }
  } catch {
    /* an unknown locale: just the number */
  }
  return `v${build.version}${when}`;
}

/** -1, 0 or 1 for "0.1.11" against "0.1.12"; undefined when either is not a dotted number. */
export function compareVersions(a, b) {
  const pa = String(a ?? "").split(".").map(Number);
  const pb = String(b ?? "").split(".").map(Number);
  if (!pa.length || !pb.length || pa.some(Number.isNaN) || pb.some(Number.isNaN)) return undefined;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** The gentle note when the app and the extension are not the same build; "" when they match or the app is unknown. */
export function versionNote(lang, extVersion, appVersion) {
  const c = compareVersions(extVersion, appVersion);
  if (!appVersion || c === undefined || c === 0) return "";
  return t(lang, c < 0 ? "popup.version.updateExt" : "popup.version.updateApp", { v: appVersion });
}
