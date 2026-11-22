import { parseReleaseName } from "../filename.js";
import { expectOk, getJson, http, mapLimit } from "../http.js";
import { langFromTag, osLangCode } from "../langs.js";
import type { Candidate, DownloadedFile, ParsedName, ProviderContext, SearchQuery, SubtitleProvider } from "../types.js";

/**
 * OpenSubtitles' legacy REST API (rest.opensubtitles.org). No key and no
 * account: it only wants a User-Agent. It is the one source that can identify a
 * video from the file hash ALONE (no title or IMDb id needed) and it returns
 * the IMDb id with every hit.
 *
 * Verified live 2026-10-15 with the generic "TemporaryUserAgent". That value is
 * OpenSubtitles' test agent; a shipped product should register its own agent
 * name with OpenSubtitles and pass it as `userAgent`. The legacy API is the old
 * one and can be switched off; treat it as a bonus rung, not the foundation.
 * Downloads are .gz files from dl.opensubtitles.org (anonymous download quota
 * per IP is not published; the old documentation said 200 per day).
 */

export const OS_LEGACY_BASE = "https://rest.opensubtitles.org/search";
export const OS_LEGACY_TEST_AGENT = "TemporaryUserAgent";

interface LegacyHit {
  MatchedBy?: string;
  IDSubtitleFile: string;
  IDSubtitle?: string;
  SubFileName?: string;
  MovieReleaseName?: string;
  InfoReleaseGroup?: string;
  SubLanguageID?: string;
  SubFormat?: string;
  SubEncoding?: string;
  SubRating?: string;
  SubDownloadsCnt?: string;
  SubHearingImpaired?: string;
  SubAutoTranslation?: string;
  MovieFPS?: string;
  MovieYear?: string;
  MovieName?: string;
  MovieNameEng?: string;
  IDMovieImdb?: string;
  SeriesIMDBParent?: string;
  SeriesSeason?: string;
  SeriesEpisode?: string;
  MovieKind?: string;
  UserNickName?: string;
  SubDownloadLink?: string;
  SubtitlesLink?: string;
}

const num = (s: string | undefined): number | undefined => {
  const n = Number(s);
  return s !== undefined && s !== "" && Number.isFinite(n) ? n : undefined;
};
const imdb = (s: string | undefined): string | undefined => (s && /^\d+$/.test(s) && Number(s) > 0 ? `tt${s.padStart(7, "0")}` : undefined);

/** How informative a parsed name is (used to choose between the file name and the release name). */
function richness(p: ParsedName): number {
  return Number(Boolean(p.group)) * 3 + Number(Boolean(p.source)) + Number(Boolean(p.resolution)) + Number(Boolean(p.codec));
}

export function openSubtitlesLegacy(): SubtitleProvider {
  const id = "opensubtitles-legacy";
  const name = "OpenSubtitles";

  const request = async (ctx: ProviderContext, segments: string[]): Promise<LegacyHit[]> => {
    // The API wants the parameters in alphabetical order.
    const path = segments.sort().join("/");
    const ua = ctx.userAgent ?? OS_LEGACY_TEST_AGENT;
    const j = await getJson<LegacyHit[] | string>(ctx, `${OS_LEGACY_BASE}/${path}`, name, { headers: { "user-agent": ua } });
    return Array.isArray(j) ? j : [];
  };

  return {
    id,
    name,
    homepage: "https://www.opensubtitles.org",
    canSearch: (q: SearchQuery) => Boolean((q.hash && q.size) || q.imdbId || q.title),
    async search(q, ctx): Promise<Candidate[]> {
      const jobs: string[][] = [];
      const langs = q.langs.map(osLangCode);
      const sp = (extra: string[]): string[][] => (langs.length ? langs.map((l) => [...extra, `sublanguageid-${l}`]) : [extra]);
      if (q.hash && q.size) jobs.push([`moviebytesize-${q.size}`, `moviehash-${q.hash}`]);
      const epPart = q.season !== undefined && q.episode !== undefined ? [`season-${q.season}`, `episode-${q.episode}`] : [];
      if (q.imdbId && langs.length) jobs.push(...sp([`imdbid-${q.imdbId.replace(/^tt/, "")}`, ...epPart]));
      else if (q.title && langs.length) jobs.push(...sp([`query-${encodeURIComponent(q.title.toLowerCase())}`, ...epPart]));
      const replies = await mapLimit(jobs, 4, (segments) => request(ctx, [...segments]).catch((e: unknown) => (jobs.length === 1 ? Promise.reject(e) : [])));
      const seen = new Set<string>();
      const out: Candidate[] = [];
      for (const hit of replies.flat()) {
        if (seen.has(hit.IDSubtitleFile) || !hit.SubDownloadLink) continue;
        seen.add(hit.IDSubtitleFile);
        const byFile = hit.SubFileName ? parseReleaseName(hit.SubFileName) : undefined;
        const byRelease = hit.MovieReleaseName ? parseReleaseName(hit.MovieReleaseName) : undefined;
        const release = byFile && byRelease ? (richness(byRelease) > richness(byFile) ? byRelease : byFile) : (byFile ?? byRelease);
        if (release && hit.InfoReleaseGroup && !release.group) release.group = hit.InfoReleaseGroup;
        const isEpisode = hit.MovieKind === "episode" || Number(hit.SeriesSeason) > 0;
        const c: Candidate = {
          provider: id,
          providerName: name,
          id: hit.IDSubtitleFile,
          name: hit.SubFileName || hit.MovieReleaseName || hit.IDSubtitleFile,
          pageUrl: hit.SubtitlesLink?.replace(/^http:/, "https:"),
          downloadUrl: hit.SubDownloadLink,
          fingerprintMatch: hit.MatchedBy === "moviehash",
          idMatch: hit.MatchedBy === "moviehash" || hit.MatchedBy === "imdbid",
          hearingImpaired: hit.SubHearingImpaired === "1",
          machineTranslated: hit.SubAutoTranslation === "1",
          extra: { fileName: hit.SubFileName ?? "" },
        };
        const lang = langFromTag(hit.SubLanguageID);
        if (lang) c.lang = lang;
        const movieTitle = (hit.MovieNameEng || hit.MovieName || "").replace(/^"([^"]+)".*$/, "$1").trim();
        if (movieTitle) c.title = movieTitle;
        if (release) c.release = release;
        const dl = num(hit.SubDownloadsCnt);
        if (dl !== undefined) c.downloads = dl;
        const rating = num(hit.SubRating);
        if (rating !== undefined && rating > 0) c.rating = rating;
        const fps = num(hit.MovieFPS);
        if (fps) c.fps = fps;
        if (hit.SubEncoding) c.encoding = hit.SubEncoding;
        if (hit.SubFormat) c.format = hit.SubFormat;
        if (hit.UserNickName) c.uploader = hit.UserNickName;
        const year = num(hit.MovieYear);
        if (year) c.year = year;
        const tt = isEpisode ? imdb(hit.SeriesIMDBParent) : imdb(hit.IDMovieImdb);
        if (tt) c.imdbId = tt;
        if (isEpisode) {
          const s = num(hit.SeriesSeason);
          const e = num(hit.SeriesEpisode);
          if (s !== undefined && s > 0) c.season = s;
          if (e !== undefined && e > 0) c.episode = e;
        }
        out.push(c);
      }
      return out;
    },
    async download(c, ctx): Promise<DownloadedFile> {
      const ua = ctx.userAgent ?? OS_LEGACY_TEST_AGENT;
      const r = expectOk(await http(ctx, c.downloadUrl, { headers: { "user-agent": ua } }), name);
      return { bytes: r.bytes, fileName: `${c.extra?.fileName || c.id}.gz` };
    },
  };
}
