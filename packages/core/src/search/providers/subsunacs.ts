import { decodeEntities } from "../../formats/text.js";
import { fileNameFromDisposition, decodeText, expectOk, htmlText, http } from "../http.js";
import { parseReleaseName } from "../filename.js";
import type { Candidate, DownloadedFile, SearchQuery, SubtitleProvider } from "../types.js";
import { encodeCp1251Query, findReleaseNames, tableCells } from "./common.js";

/**
 * Subsunacs (subsunacs.net), a Bulgarian-subtitle community site. No key, no
 * account, no API: a GET search form (windows-1251 pages) and a download link
 * that returns a RAR or ZIP. Verified live 2026-10-15. Holds Bulgarian only.
 * The archive needs the host's RAR extractor (see node/find.ts).
 */

export const SUBSUNACS_BASE = "https://subsunacs.net";

export function subsunacs(): SubtitleProvider {
  const id = "subsunacs";
  const name = "Subsunacs";
  return {
    id,
    name,
    homepage: SUBSUNACS_BASE,
    languages: ["bg"],
    canSearch: (q: SearchQuery) => Boolean(q.title),
    async search(q, ctx): Promise<Candidate[]> {
      if (!q.title) return [];
      // The site lists only the first ten matches. For a series: also "Title 02x08" (the single episode) and "Title 02"
      // (the "02 - Complete Season" pack), because the plain title search is filled by the first season's files.
      const pad = (n: number): string => String(n).padStart(2, "0");
      const queries = [q.title];
      if (q.season !== undefined) {
        if (q.episode !== undefined) queries.push(`${q.title} ${pad(q.season)}x${pad(q.episode)}`);
        queries.push(`${q.title} ${pad(q.season)}`);
      }
      const pages = await Promise.all(
        queries.map(async (query, i) => {
          const params = `m=${encodeCp1251Query(query)}&t=Submit&y=${q.season === undefined && q.year ? q.year : ""}&c=&l=0&a=&d=&u=`;
          try {
            return decodeText(expectOk(await http(ctx, `${SUBSUNACS_BASE}/search.php?${params}`), name).bytes, "windows-1251");
          } catch (e) {
            if (i === 0) throw e; // the plain title search failing is the provider failing; the extra ones only add
            return "";
          }
        }),
      );
      const out: Candidate[] = [];
      const seen = new Set<string>();
      for (const m of pages.flatMap((html) => [...html.matchAll(/<tr[^>]*>(?=\s*<td class="tdMovie")([\s\S]*?)<\/tr>/g)])) {
        const row = m[1]!;
        const link = /<td class="tdMovie"><a href="(\/subtitles\/[^"]*?-(\d+)\/)"([^>]*)>([^<]*)<\/a>(?:<span class="smGray">&nbsp;\((\d{4})\)<\/span>)?/.exec(row);
        if (!link || seen.has(link[2]!)) continue;
        seen.add(link[2]!);
        const tip = decodeEntities(/title="([^"]*)"/.exec(link[3]!)?.[1] ?? "");
        const releases = findReleaseNames(htmlText(tip));
        const title = htmlText(link[4]!);
        const cells = tableCells(row).map(htmlText);
        // cells: movie, discs, fps, info, comments, uploader, downloads
        const fps = Number(cells[2]);
        const downloads = Number((cells[6] ?? "").replace(/\D/g, ""));
        const imdbDigits = /\/ii\/big\/(\d{6,8})\.jpg/.exec(tip)?.[1];
        const label = releases[0] ?? title;
        const parsed = parseReleaseName(label);
        const asTitle = parseReleaseName(title);
        const c: Candidate = {
          provider: id,
          providerName: name,
          id: link[2]!,
          lang: "bg",
          title,
          name: releases[0] ? `${title} | ${releases[0]}` : title,
          pageUrl: `${SUBSUNACS_BASE}${link[1]}`,
          downloadUrl: `${SUBSUNACS_BASE}/get.php?id=${link[2]}`,
          fingerprintMatch: false,
          idMatch: Boolean(imdbDigits && q.imdbId && `tt${imdbDigits.replace(/^0+/, "").padStart(7, "0")}` === q.imdbId),
          hearingImpaired: false,
          machineTranslated: false,
          release: releases[0] ? parsed : asTitle,
          extra: { referer: `${SUBSUNACS_BASE}${link[1]}` },
        };
        if (Number.isFinite(fps) && fps > 0) c.fps = fps;
        if (Number.isFinite(downloads) && downloads > 0) c.downloads = downloads;
        if (link[5]) c.year = Number(link[5]);
        if (imdbDigits) c.imdbId = `tt${imdbDigits.replace(/^0+/, "").padStart(7, "0")}`;
        if (cells[5]) c.uploader = cells[5];
        // "Mr. Robot - 02 - Complete Season": the number is the season
        const pack = /(?:^|[-\s])(\d{1,2})\s*-\s*Complete\s+Season/i.exec(title);
        const season = parsed.season ?? asTitle.season ?? (pack ? Number(pack[1]) : undefined);
        const episode = parsed.episode ?? asTitle.episode;
        if (season !== undefined) c.season = season;
        if (episode !== undefined) c.episode = episode;
        out.push(c);
      }
      return out;
    },
    async download(c, ctx): Promise<DownloadedFile> {
      const r = expectOk(await http(ctx, c.downloadUrl, { headers: { referer: c.extra?.referer ?? SUBSUNACS_BASE } }), name);
      return {
        bytes: r.bytes,
        fileName: fileNameFromDisposition(r.headers.get("content-disposition")) ?? `${c.id}.rar`,
        contentType: r.headers.get("content-type") ?? undefined,
      };
    },
  };
}
