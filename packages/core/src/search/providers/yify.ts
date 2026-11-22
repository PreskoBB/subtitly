import { parseReleaseName } from "../filename.js";
import { decodeText, expectOk, htmlText, http } from "../http.js";
import { langFromTag } from "../langs.js";
import type { Candidate, DownloadedFile, SearchQuery, SubtitleProvider } from "../types.js";

/**
 * YIFY Subtitles (yifysubtitles.ch). Movies only, looked up by IMDb id; plain
 * HTML pages and a .zip per subtitle. No key, no account. Needs a browser-like
 * User-Agent and a Referer on the download. Verified live 2026-10-15.
 * Quirk: the pages are 800 KB+ for popular films.
 */

export const YIFY_BASE = "https://yifysubtitles.ch";

const SPECIAL_LANGS: Record<string, string> = { "brazilian portuguese": "pt", "farsi/persian": "fa", "big 5 code": "zh", "chinese bg code": "zh" };

export function yifySubtitles(): SubtitleProvider {
  const id = "yify";
  const name = "YIFY Subtitles";
  return {
    id,
    name,
    homepage: YIFY_BASE,
    canSearch: (q: SearchQuery) => Boolean(q.imdbId) && q.season === undefined,
    async search(q, ctx): Promise<Candidate[]> {
      if (!q.imdbId) return [];
      const r = expectOk(await http(ctx, `${YIFY_BASE}/movie-imdb/${q.imdbId}`), name);
      const html = decodeText(r.bytes);
      const out: Candidate[] = [];
      for (const m of html.matchAll(/<tr data-id="(\d+)">([\s\S]*?)<\/tr>/g)) {
        const rowId = m[1]!;
        const row = m[2]!;
        const votes = Number(/label[^>]*>\s*(-?\d+)\s*</.exec(row)?.[1] ?? 0);
        const langName = htmlText(/sub-lang">([^<]*)</.exec(row)?.[1] ?? "").toLowerCase();
        const lang = SPECIAL_LANGS[langName] ?? langFromTag(langName);
        const link = /href="(\/subtitles\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(row);
        if (!link || !lang || (q.langs.length && !q.langs.includes(lang))) continue;
        const label = htmlText(link[2]!).replace(/^subtitle\s+/i, "");
        const other = htmlText(/other-cell">([\s\S]*?)<\/td>/.exec(row)?.[1] ?? "");
        const c: Candidate = {
          provider: id,
          providerName: name,
          id: rowId,
          lang,
          name: label,
          ...(q.title ? { title: q.title } : {}),
          pageUrl: `${YIFY_BASE}${link[1]}`,
          downloadUrl: `${YIFY_BASE}${link[1]!.replace("/subtitles/", "/subtitle/")}.zip`,
          fingerprintMatch: false,
          idMatch: true,
          hearingImpaired: /\b(hi|sdh|hearing)\b/i.test(`${other} ${label}`),
          machineTranslated: false,
          rating: Math.max(0, Math.min(10, votes)),
          imdbId: q.imdbId,
          release: parseReleaseName(label),
          extra: { referer: `${YIFY_BASE}${link[1]}` },
        };
        out.push(c);
      }
      return out;
    },
    async download(c, ctx): Promise<DownloadedFile> {
      const r = expectOk(await http(ctx, c.downloadUrl, { headers: { referer: c.extra?.referer ?? c.pageUrl ?? YIFY_BASE } }), name);
      return { bytes: r.bytes, fileName: `${c.id}.zip`, contentType: r.headers.get("content-type") ?? undefined };
    },
  };
}
