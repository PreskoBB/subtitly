import { parseReleaseName } from "../filename.js";
import { expectOk, getJson, http } from "../http.js";
import { langFromTag } from "../langs.js";
import type { Candidate, DownloadedFile, ProviderContext, SearchQuery, SubtitleProvider } from "../types.js";

/**
 * Stremio's official OpenSubtitles v3 add-on. Free, no key, no account. It
 * takes the IMDb id (plus season/episode) and, optionally, the OpenSubtitles
 * file hash and size, and answers with the subtitles of the OpenSubtitles
 * database in every language, already converted to UTF-8 on download.
 *
 * Verified live 2026-10-15. Quirks: the reply is a sample (about 30-100 files,
 * all languages mixed, not filtered by language); the hash only helps when the
 * IMDb id in the path is the right one (the add-on matches id AND hash).
 */

export const STREMIO_OS_BASE = "https://opensubtitles-v3.strem.io";

interface StremioSub {
  id: string;
  url: string;
  SubEncoding?: string;
  lang: string;
  /** "h" = matched by file hash, "i" = matched by IMDb id. */
  m?: string;
  subtitleFileName?: string;
  movieReleaseName?: string;
  releaseGroup?: string;
  releaseFormat?: string;
  fpsMilli?: number;
  season?: number;
  episode?: number;
}

export function stremioOpenSubtitles(): SubtitleProvider {
  const id = "stremio-opensubtitles";
  const name = "OpenSubtitles";
  return {
    id,
    name,
    homepage: "https://www.opensubtitles.org",
    canSearch: (q: SearchQuery) => Boolean(q.imdbId),
    async search(q, ctx): Promise<Candidate[]> {
      if (!q.imdbId) return [];
      const episode = q.season !== undefined && q.episode !== undefined;
      const path = episode ? `series/${q.imdbId}:${q.season}:${q.episode}` : `movie/${q.imdbId}`;
      const extra = q.hash && q.size ? `/videoHash=${q.hash}&videoSize=${q.size}` : "";
      const j = await getJson<{ subtitles?: StremioSub[] }>(ctx, `${STREMIO_OS_BASE}/subtitles/${path}${extra}.json`, name);
      return (j.subtitles ?? []).map((s): Candidate => {
        const label = s.movieReleaseName || s.subtitleFileName || s.id;
        const parsed = parseReleaseName(s.subtitleFileName || label);
        const c: Candidate = {
          provider: id,
          providerName: name,
          id: s.id,
          name: label,
          pageUrl: `https://www.opensubtitles.org/en/subtitles/${s.id}`,
          downloadUrl: s.url,
          fingerprintMatch: s.m === "h",
          idMatch: s.m === "h" || s.m === "i",
          hearingImpaired: /(^|[^a-z])(sdh|hi|hearing|cc)([^a-z]|$)/i.test(`${s.subtitleFileName ?? ""} ${s.movieReleaseName ?? ""}`),
          machineTranslated: false,
          release: parsed,
          imdbId: q.imdbId,
          extra: { fileName: s.subtitleFileName ?? "" },
        };
        const lang = langFromTag(s.lang);
        if (lang) c.lang = lang;
        if (s.fpsMilli) c.fps = s.fpsMilli / 1000;
        if (s.season) c.season = s.season;
        if (s.episode) c.episode = s.episode;
        if (s.releaseGroup && !parsed.group) parsed.group = s.releaseGroup;
        return c;
      });
    },
    async download(c, ctx: ProviderContext): Promise<DownloadedFile> {
      const r = expectOk(await http(ctx, c.downloadUrl), name);
      return { bytes: r.bytes, fileName: c.extra?.fileName || undefined, contentType: r.headers.get("content-type") ?? undefined };
    },
  };
}
