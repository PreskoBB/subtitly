import { decodeEntities } from "../../formats/text.js";
import { decodeText, expectOk, fileNameFromDisposition, htmlText, http } from "../http.js";
import { parseReleaseName } from "../filename.js";
import { langFromTag } from "../langs.js";
import type { Candidate, DownloadedFile, SearchQuery, SubtitleProvider } from "../types.js";
import { encodeCp1251Query, findReleaseNames, tableCells } from "./common.js";

/**
 * Subs.Sab.bz, a Bulgarian-subtitle community site (English files too). No
 * key, no account. A GET search (windows-1251) that accepts an IMDb id; the
 * download link carries a session id that the search page hands out, so a
 * candidate must be downloaded soon after it was found. RAR or ZIP archives.
 * Verified live 2026-10-15.
 */

export const SABBZ_BASE = "http://subs.sab.bz";
const LANG_IDS: Record<string, string> = { en: "1", bg: "2" };

export function subsSabBz(): SubtitleProvider {
  const id = "sab-bz";
  const name = "Subs.Sab.bz";
  return {
    id,
    name,
    homepage: SABBZ_BASE,
    languages: ["bg", "en"],
    canSearch: (q: SearchQuery) => Boolean(q.imdbId || q.title),
    async search(q, ctx): Promise<Candidate[]> {
      const langs = q.langs.filter((l) => LANG_IDS[l]);
      // One search by IMDb id (or title); for a series also by "Title 02x08" and "Title Season 2": the id search shows
      // only the newest 25 files of a long series, and a single episode or a season pack can be further down.
      const searches: Array<{ lang: string; movie: string; imdb: string; year: string }> = [];
      const pad = (n: number): string => String(n).padStart(2, "0");
      for (const lang of langs) {
        searches.push({ lang, movie: q.imdbId ? "" : encodeCp1251Query(q.title ?? ""), imdb: q.imdbId ?? "", year: q.imdbId || q.season !== undefined ? "" : String(q.year ?? "") });
        if (q.title && q.season !== undefined) {
          if (q.episode !== undefined) searches.push({ lang, movie: encodeCp1251Query(`${q.title} ${pad(q.season)}x${pad(q.episode)}`), imdb: "", year: "" });
          searches.push({ lang, movie: encodeCp1251Query(`${q.title} Season ${q.season}`), imdb: "", year: "" });
        }
      }
      const pages = await Promise.all(
        searches.map(async (sr) => {
          const url = `${SABBZ_BASE}/index.php?act=search&movie=${sr.movie}&imdb=${sr.imdb}&yr=${sr.year}&select-language=${LANG_IDS[sr.lang]}&upldr=&release=`;
          try {
            return { lang: sr.lang, html: decodeText(expectOk(await http(ctx, url), name).bytes, "windows-1251") };
          } catch (e) {
            if (searches.length === 1) throw e; // the only search failed: that is an error; with extras the main one still counts
            return undefined;
          }
        }),
      );
      const out: Candidate[] = [];
      const seen = new Set<string>();
      for (const page of pages) {
        if (!page) continue;
        const { lang, html } = page;
        for (const part of html.split('<tr class="subs-row"').slice(1)) {
          const row = part.slice(0, part.indexOf("</tr>"));
          const dl = /href="([^"]*attach_id=(\d+)[^"]*)"/.exec(row);
          const anchor = /onMouseover="ddrivetip\('([\s\S]*?)','#555'\)"[^>]*>([^<]*)<\/a>\s*(?:\((\d{4})\))?/.exec(row);
          if (!dl || seen.has(`${lang}:${dl[2]}`)) continue;
          seen.add(`${lang}:${dl[2]}`);
          const cells = tableCells(row);
          const tip = decodeEntities(anchor?.[1] ?? "");
          const title = htmlText(anchor?.[2] ?? cells[3] ?? "");
          const releases = findReleaseNames(htmlText(tip.replace(/\\'/g, "'")));
          const parsedTitle = parseReleaseName(title);
          const imdb = /imdb\.com\/title\/(tt\d+)/.exec(cells[9] ?? "")?.[1];
          const rowLang = langFromTag(htmlText(cells[5] ?? "")) ?? lang;
          const rating = Number(/Rating:\s*(\d+)/.exec(cells[11] ?? "")?.[1]);
          const fps = Number(htmlText(cells[7] ?? ""));
          const c: Candidate = {
            provider: id,
            providerName: name,
            id: dl[2]!,
            lang: rowLang,
            title,
            name: releases[0] ? `${title} | ${releases[0]}` : title,
            pageUrl: `${SABBZ_BASE}/index.php?act=search&movie=&imdb=${imdb ?? ""}`,
            downloadUrl: decodeEntities(dl[1]!),
            fingerprintMatch: false,
            idMatch: Boolean(imdb && q.imdbId && imdb === q.imdbId),
            hearingImpaired: false,
            machineTranslated: false,
            release: releases[0] ? parseReleaseName(releases[0]) : parsedTitle,
            extra: { referer: `${SABBZ_BASE}/index.php?act=search` },
          };
          if (anchor?.[3]) c.year = Number(anchor[3]);
          if (imdb) c.imdbId = imdb;
          if (Number.isFinite(fps) && fps > 0) c.fps = fps;
          const downloads = Number(htmlText(cells[10] ?? "").replace(/\D/g, ""));
          if (downloads > 0) c.downloads = downloads;
          if (Number.isFinite(rating) && rating > 0) c.rating = Math.min(10, rating * 2);
          const uploader = htmlText(cells[8] ?? "");
          if (uploader) c.uploader = uploader;
          const season = (releases[0] ? parseReleaseName(releases[0]).season : undefined) ?? parsedTitle.season;
          const episode = (releases[0] ? parseReleaseName(releases[0]).episode : undefined) ?? parsedTitle.episode;
          if (season !== undefined) c.season = season;
          if (episode !== undefined) c.episode = episode;
          out.push(c);
        }
      }
      return out;
    },
    async download(c, ctx): Promise<DownloadedFile> {
      const r = expectOk(await http(ctx, c.downloadUrl, { headers: { referer: c.extra?.referer ?? SABBZ_BASE } }), name);
      const ct = r.headers.get("content-type") ?? "";
      if (/text\/html/i.test(ct)) throw new Error("Subs.Sab.bz returned a web page instead of the file (the session in the link has expired); search again");
      return { bytes: r.bytes, fileName: fileNameFromDisposition(r.headers.get("content-disposition")) ?? `${c.id}.rar`, contentType: ct };
    },
  };
}
