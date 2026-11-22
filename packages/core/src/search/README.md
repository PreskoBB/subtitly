# Subtitle search (`packages/core/src/search/` + `node/find.ts`, `node/sync.ts`)

Before any AI is used, find an existing human-made subtitle for a video **by fingerprint and by name**, pick the
best one, clean it, check its language from the text, and sync it to the audio. No account, no key, no AI cost.

Everything here was verified with real HTTP requests on **2026-10-15**. Nothing is hard-coded to one language:
the caller passes `targetLang` (from the user's settings) and, optionally, the fallback languages worth
translating from (default `["en", "original"]`, where `original` is the film's original language guessed from its
production country).

## Use

```ts
import { findSubtitles } from "@subtitly/core/node";

const r = await findSubtitles("D:/Films/The.Matrix.1999.1080p.BluRay.x264-GROUP.mkv", {
  targetLang: settings.subtitleLang,        // required, ISO 639-1, nothing is assumed
  sourceLangs: ["en", "original"],          // optional fallback list, best first
});

r.searchedAt   // ISO time of this search: store it next to the video
r.outcome      // "found" | "nothing-found" | "sources-unavailable" | "no-usable-file"
r.best         // undefined unless found:
  // .srt .cues .lang .needsTranslation (lang !== targetLang -> hand to translateCues)
  // .timingUncertain (could not be confirmed against the audio -> tell the user)
  // .source { providerName, pageUrl, downloadUrl, name, uploader }  <- show the user
  // .sync { applied, alreadyInSync, estimate { offsetMs, ratio, confidence, level, ... } }
  // .clean { junkLines, hearingImpairedLines, droppedCues }
r.search       // identity (IMDb id, how it was found), per-source reports, the whole ranked candidate list
r.tried        // files that were downloaded and passed over, with the reason
```

`"nothing-found"` means the sources answered and hold nothing (search again later; `searchedAt` says when we
looked). `"sources-unavailable"` means every source failed or timed out (retry soon, do not remember it as
"nothing exists"). `"no-usable-file"` means candidates existed but none could be downloaded and read.

The pure parts (`searchSubtitles`, `fetchCandidate`, `parseReleaseName`, `rankCandidates`, `estimateSync`, ...) are
exported from `@subtitly/core` and use only `fetch`, `DecompressionStream` and typed arrays, so an extension can
use them. Node adds: hashing the file, ffprobe, RAR extraction (`archiveExtractor`: Windows' own `tar.exe`, else
bsdtar / 7-Zip / unrar), and the audio decode for syncing. CLI: `subtitly find <video> --lang <code>` (see
`subtitly --help`); `--list` searches without downloading.

## By title, with no file (a web page's video)

`findSubtitlesByTitle` (`node/find-title.ts`) is the same search for a video that is not a file on this PC: all that is
known is what the page says. Used by the browser extension through the helper's `POST /api/ext/find-by-title`.

```ts
import { findSubtitlesByTitle } from "@subtitly/core/node";

const r = await findSubtitlesByTitle(
  { title: "Mr. Robot", season: 2, episode: 8, durationSec: 2700 },   // year?, imdbId? too
  { targetLang: settings.subtitleLang, reference: pageTrackCues },   // reference: the page's own track, any language
);
r.best      // TitleFound: .cues .lang .needsTranslation .timingBasis ("reference" | "none") .timingUncertain .coverageOk .key
r.found     // every file that was downloaded and read, best first (`fetchAll: true` downloads several for a picker)
r.search    // identity, per-source reports, the whole ranked candidate list (as for a file)
```

- A series goes through Cinemeta to the series' IMDb id, then the sources are asked for exactly that season and episode.
  An episode's name (`eps2.6_succ3ss0r.p12`) is never needed: the numbers decide. Files for another episode are dropped
  whether the site's own episode field or the file name says so (OpenSubtitles files "S02E09" under episode 8 now and then).
- Subs.Sab.bz is also asked for `Title 02x08` and `Title Season 2`, Subsunacs for `Title 02x08` and `Title 02`: the id/title
  search of both shows only the newest 10-25 files, and the single episode or the season pack is often further down.
  Subsunacs' `02 - Complete Season` is read as season 2. A pack is opened and the episode taken out of it.
- **Timing** has no audio. With `reference` (any subtitle track the page has) `alignToReference` (`ref-align.ts`, the same
  cross-correlation as the audio sync, frame-rate ratios included) moves the found file onto the page track's timing and
  says how sure it is; the file whose timing matches beats a better-ranked one that does not. Without a reference the file
  is returned as is, `timingUncertain: true`, and the caller shows the early/late buttons. `durationSec` flags a file whose
  last line is far past (or far short of) the video (`coverageOk`).
- Checked live on 2026-10-16 (`node tools/live-title.mjs "Mr. Robot" 2 8 bg --reference-from-english --all`): Mr. Robot S02E08
  found in 1-2 s through Cinemeta (tt4158110), 17 ranked candidates from OpenSubtitles (Stremio add-on and legacy), Subs.Sab.bz
  and Subsunacs; the Bulgarian single-episode file from Subs.Sab.bz (452 lines, 12,124 downloads) matched the English file's
  timing with confidence 0.87; the two Bulgarian season packs also matched (episode taken out of the pack).

## Pipeline

1. **Identify.** OpenSubtitles hash (64 KiB head + tail + size; `breakdance.avi` gives the official
   `8e245d9679d31e12`) plus the file size. In parallel: the hash goes to the OpenSubtitles legacy API (the only
   source that answers from the hash alone and returns the IMDb id), the parsed file name goes to Cinemeta
   (title -> IMDb id). When the hash and the name disagree the hash wins. Hash hits for a title most hits do not
   agree on are demoted (the database has wrong attachments: its own test file carries subtitles of three films).
2. **Search** every source that can use what is known, at once, each with a hard deadline (a stuck source cannot
   hold the others).
3. **Rank** (`rank.ts`): exact fingerprint, then scope (exact episode beats season pack, film beats trilogy pack),
   then release-name match (group, source, resolution, codec, cut/edition, frame rate), then language, then
   not-hearing-impaired, then downloads and rating. Machine-translated files rank last. By default the language tier
   is applied first (`languageFirst`): a subtitle in the user's language that syncs is free, any other language costs a
   translation, and the sync step catches wrong-release files. `languageFirst: false` sorts exactly in the order above.
   Files that cannot belong to the video (other episode, year, IMDb title) are dropped.
4. **Fetch + clean** (`fetchCandidate`): download, unpack (gzip, ZIP, RAR/7z through the host), choose the right
   file inside a season pack (a pack without the episode is refused), decode (UTF-8, UTF-16, windows-1251, source
   hint), parse SRT / WebVTT / ASS / MicroDVD, drop advert and credit cues (site URLs, "Subtitles by", "Support
   us and become VIP", language tags, credits typed with letters from the wrong alphabet), optionally strip
   `[sounds]` and `NAME:` labels, and **measure the language from the text** (about 30 languages by script and
   function words); a file labelled one language that reads as another is skipped.
5. **Sync** (`node/sync.ts`, `search/align.ts`): see below. Candidates are tried in rank order (up to
   `maxDownloads`, default 4) until one has timing that checks out; otherwise the top-ranked one is returned with
   `timingUncertain: true`.

## Sources

| Source | Status | Key / account | Finds by | Languages | Limits and quirks |
|---|---|---|---|---|---|
| **OpenSubtitles via Stremio's add-on** `opensubtitles-v3.strem.io` | **works** | none | IMDb id (+ season/episode) and **hash + size** | all | Returns a *sample* of 30-100 files, all languages mixed, no language filter: for `tt0133093` it returned no English or Bulgarian at all. Hash hits only come back when the IMDb id in the path is the right one. Downloads are already UTF-8. Latency 60-600 ms. No published rate limit; it is Stremio's public add-on, not a documented API for third parties. |
| **OpenSubtitles legacy REST** `rest.opensubtitles.org` | **works** | none; needs a User-Agent (`TemporaryUserAgent` works today) | **hash alone**, IMDb id, title | all, one `sublanguageid` per request | Gives the IMDb id, ratings, download counts, HI flag, fps. Parameters must be alphabetical and the IMDb id zero-padded to 7 digits (`imdbid-0133093`; unpadded redirects to a broken URL). Downloads are `.gz` from `dl.opensubtitles.org`; anonymous download quota is unpublished (the old docs said 200 per day per IP, unverified). `TemporaryUserAgent` is OpenSubtitles' test agent: ship your own registered agent name (`userAgent` option). It is the old API and can be switched off. |
| **YIFY Subtitles** `yifysubtitles.ch` | **works** | none | IMDb id, **movies only** | ~38 languages | HTML scrape (the film page is 0.8 MB). Download is a `.zip` and needs a browser User-Agent and a `Referer`. Typical: 1 Bulgarian, ~80 English for a popular film. |
| **Subs.Sab.bz** `subs.sab.bz` | **works** | none | IMDb id or title | Bulgarian + English | HTML scrape (windows-1251). The download link carries a session id from the search page: download soon after searching. RAR or ZIP, season packs hold many episodes. |
| **Subsunacs** `subsunacs.net` | **works** | none | title (+ year) | Bulgarian only | HTML scrape (windows-1251), the IMDb id is read from the poster path. `get.php?id=` returns RAR or ZIP. Skipped unless Bulgarian is wanted. |
| OpenSubtitles.com REST `api.opensubtitles.com` | **needs key** | `Api-Key` header: 403 "You cannot consume this service" without one; **downloads also need a per-user login** (JWT) and have a per-account daily quota | hash, IMDb id, title | all | An app-level key can be shipped for searching, but every end user needs their own OpenSubtitles account to download. Quota numbers in forum posts conflict (5 per IP per day, 10, 20 for free accounts, 200); the official docs could not be fetched (the page is a JavaScript app), so no number is claimed. Not built. |
| SubDL `api.subdl.com` | **needs key** | 403 `not_authorized` without `api_key` (free registration) | IMDb id | all | Not built (untested without a key). Would slot in as one more provider. |
| Wyzie Subs | **needs key** | `sub.wyzie.ru` redirects (301) to `sub.wyzie.io`, which answers 401 "API key required" (free key at `store.wyzie.io/redeem`) | IMDb id | all | Not built. |
| Subsource `api.subsource.net` | **needs key** | 401 "API key required" (`X-API-Key`) | title / id | all | Not built. |
| Podnapisi | **dead** | - | - | - | `podnapisi.net` and `www.podnapisi.net` do not resolve (NXDOMAIN, also on 8.8.8.8). |
| Yavka.net | **blocked** | - | - | Bulgarian | Only the home page answers plain HTTP. `/search` is behind a Cloudflare managed challenge ("Just a moment...", HTTP 403 for GET and POST). Getting past it would be bot-detection bypass, so it is not attempted; it works only inside a real browser session. |
| subf2m, Addic7ed, tvsubtitles, moviesubtitles | **not usable now** | - | - | - | subf2m: HTTP 500 behind Cloudflare; Addic7ed: HTTP 503; the other two are low-value mirrors. Not built. |

The public-apis GitHub list (2026-10-15) has one real subtitle entry: OpenSubtitles (`apiKey`). Nothing there
works without a key.

Adding a source = one file that implements `SubtitleProvider` (`canSearch`, `search -> Candidate[]`,
`download -> bytes`, optional `languages`) and one line in `defaultProviders()`.

Platform note: `User-Agent` and `Referer` cannot be set from a browser extension's `fetch`. The legacy API and YIFY
need them, so those two are Node/helper-side; the Stremio add-on and Cinemeta need no special headers.

## Sync (no AI)

`extractSpeechActivity` makes one ffmpeg pass (mono 8 kHz, 200-3400 Hz) and turns the 20 ms frame levels into a
0..1 speech-likelihood (loudness above the file's own noise floor times syllable-rate modulation, so a music bed
does not look like speech). `estimateSync` builds the on/off signal of the subtitles (a cue counts as speech from
100 ms after it appears for chars / 20 per second, because captions stay up longer than speech and YouTube-style
captions are back-to-back), and cross-correlates it with the audio by FFT for the shift, once per frame-rate
hypothesis: 1.0, 25/23.976, 23.976/25, 24/23.976, 23.976/24, 25/24, 24/25 (a non-trivial ratio must be clearly better
than leaving the timing alone, then is fine-tuned if the file is long enough to tell). Confidence combines the
peak's height in standard deviations over all other shifts, the peak over the best rival shift, the correlation and
the share of five time windows that agree with the global shift. Level `high` >= 0.65, `medium` >= 0.45, else
`low`. The correction is applied at confidence >= 0.55; a shift under 250 ms with no stretch is "already in sync"
(captions are never frame-exact). Below that the subtitle is returned unchanged and flagged `timingUncertain`.
A 2 h film decodes in about 20 s (350x real time); the correlation takes well under a second.

Measured on the 8 bake-off clips (`bakeoff/media/*/clip.mp4` with the human-made `source.srt`), each captioned
file distorted 7 ways (+3.2 s, -2.7 s, x25/23.976, x23.976/25, x25/23.976 and +3.2 s, x24/25 and -1.5 s, and
unchanged): **54 of 56 cases recovered within 0.15 s**; 7 of 8 clips were 7/7 with confidence `high` or `medium`.
Against the injected +3.2 s shift the recovered shift was off by 0.01-0.13 s (the human captions themselves sit up
to 0.14 s from the speech); worst cue after correcting a frame-rate stretch: 0.125 s. The 2 misses are in the
eighth clip, a sung musical number, where speech detection is meaningless: confidence was `low` there, so nothing
would have been applied. Subtitles of a *different* clip score 0.09-0.52 (all below the 0.55 apply threshold).
Clips are 80-200 s long, the hardest case; feature-length films give far more evidence per decision.

Limits: one linear map (shift + stretch) for the whole file. A different *cut* (director's cut with extra scenes)
needs piecewise alignment and is only detected as low consistency. A clip that is a small part of a longer
subtitle cannot be located (the search window is 30 % of the audio length, at most 90 s either way).

## Tests

`npm test -w @subtitly/core` (no network; `search-title.test.ts` covers the title search, exact episodes, season packs, language
checks, the reference timing on synthetic speech): file-name parser (33 names, Cyrillic and messy ones), cleaning and
language detection, archives (ZIP, gzip, RAR through a fake extractor, ASS, MicroDVD), every provider against
recorded page shapes with a mocked `fetch`, orchestration (identity, fallbacks, deadlines, outcomes), ranking, the
alignment maths on synthetic speech, and the sync check on the real bake-off clips (skipped without ffmpeg or the
clips). The official hash vector runs when `OPENSUBTITLES_TEST_VECTOR` points at `breakdance.avi`
(`http://www.opensubtitles.org/addons/avi/breakdance.avi`, 12,909,756 bytes).
