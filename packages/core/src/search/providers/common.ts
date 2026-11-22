import { parseReleaseName } from "../filename.js";

/** Percent-encode text the way a windows-1251 site expects it in a query string. */
export function encodeCp1251Query(s: string): string {
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x80) out += encodeURIComponent(ch);
    else if (cp >= 0x410 && cp <= 0x44f) out += `%${(cp - 0x410 + 0xc0).toString(16).toUpperCase()}`;
    else if (cp === 0x401) out += "%A8";
    else if (cp === 0x451) out += "%B8";
    else out += "%3F";
  }
  return out;
}

/** Release-looking tokens ("The.Matrix.1999.BDRip.XviD-TmG") inside free text such as a tooltip. */
export function findReleaseNames(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/[A-Za-z0-9][A-Za-z0-9._()[\]'+-]{9,}/g)) {
    const tok = m[0];
    if (!/[.-]/.test(tok)) continue;
    const p = parseReleaseName(tok);
    const score = Number(Boolean(p.source)) + Number(Boolean(p.resolution)) + Number(Boolean(p.codec)) + Number(Boolean(p.group));
    if (score >= 2) out.push(tok);
  }
  return [...new Set(out)];
}

/** The `<td>` cells of one table row as raw inner HTML. */
export function tableCells(rowHtml: string): string[] {
  return [...rowHtml.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1]!);
}
