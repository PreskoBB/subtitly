import { normalizeLangCode } from "../lang.js";
import type { ParsedName } from "./types.js";

/**
 * A release/file name parser in the style of guessit: title, year, season,
 * episode, resolution, source, codec, group. Works on dotted scene names,
 * spaced names, bracketed names, anime fan-sub names and Cyrillic names.
 * Pure and deterministic; it never throws.
 */

// JS \b does not know Cyrillic, so word edges are spelled with lookarounds.
const L = "(?<![\\p{L}\\p{N}])";
const R = "(?![\\p{L}\\p{N}])";
const rx = (src: string, flags = "iu"): RegExp => new RegExp(src, flags);

const VIDEO_EXT = /\.(mkv|mp4|avi|mov|wmv|m4v|ts|m2ts|mts|webm|flv|mpg|mpeg|vob|ogv|3gp|divx|nfo|iso)$/i;
const SUB_EXT = /\.(srt|sub|ass|ssa|vtt|idx|sup|sbv|smi)$/i;

const RES = rx(`${L}(2160|1440|1080|720|576|540|480|360)[pi]${R}|${L}(4k|uhd)${R}`);
const SOURCES: Array<[RegExp, string]> = [
  [rx(`${L}remux${R}`), "Remux"],
  [rx(`${L}(bluray|bdrip|brrip|bdr|bd25|bd50)${R}`), "BluRay"],
  [rx(`${L}webdl${R}`), "WEB-DL"],
  [rx(`${L}webrip${R}`), "WEBRip"],
  [rx(`${L}(hdtv|pdtv|dsr|tvrip)${R}`), "HDTV"],
  [rx(`${L}(dvdrip|dvdr|dvdscr|dvd9|dvd5)${R}`), "DVDRip"],
  [rx(`${L}hdrip${R}`), "HDRip"],
];
/** Words that are also ordinary title words: only trusted next to other technical markers. */
const WEAK_SOURCES: Array<[RegExp, string]> = [
  [rx(`${L}web${R}`), "WEB-DL"],
  [rx(`${L}dvd${R}`), "DVD"],
  [rx(`${L}(hdcam|camrip|cam|telesync|hdts|ts|tc|r5)${R}`), "CAM"],
];
const CODECS: Array<[RegExp, string]> = [
  [rx(`${L}(x265|h265|hevc)${R}`), "x265"],
  [rx(`${L}(x264|h264|avc)${R}`), "x264"],
  [rx(`${L}(xvid|divx)${R}`), "XviD"],
  [rx(`${L}av1${R}`), "AV1"],
];
const AUDIO = rx(`${L}(aac(?:2\\.0)?|ac3|eac3|ddp?(?:5\\.1|7\\.1|2\\.0)?|dtshdma|dtshd|dts|truehd|atmos|flac|mp3)${R}`);
const SERVICE = new RegExp(`${L}(AMZN|NF|DSNP|HMAX|ATVP|HULU|PCOK|PMTP|CRAV|ITV|MAX)${R}`, "u");
const EDITION = rx(
  `${L}(extended|unrated|uncut|remastered|directors?[ ']?s?[ .]?cut|theatrical|imax|criterion|proper|repack|rerip|internal|limited|special[ .]edition|collectors?[ .]edition|complete|multi|dual|dubbed|subbed)${R}`,
  "giu",
);
const LANG_WORDS: Record<string, string> = {
  korean: "ko", french: "fr", german: "de", spanish: "es", italian: "it", russian: "ru", japanese: "ja", chinese: "zh", hindi: "hi",
  swedish: "sv", danish: "da", norwegian: "no", finnish: "fi", polish: "pl", turkish: "tr", greek: "el", dutch: "nl", portuguese: "pt",
};
const KNOWN_GROUPS = new Set(["yify", "yts", "rarbg", "sparks", "geckos", "fgt", "evo", "ntb", "ntg", "cmrg", "tigole", "qxr", "amiable", "drones", "ctrlhd", "fqm", "lol", "dimension", "killers", "flux", "edith", "apex", "playnow", "ethel", "rovers", "tomorrow", "terminal", "galaxytv", "psa", "ion10", "ettv", "eztv"]);
const JUNK_TITLE = /^(video|vid|img|mov|dsc|dscn|clip|untitled|new|movie|film|file|sample|test|download|record(ing)?|screen ?record(ing)?|capture|mvi|pxl|wp|vts)[ _-]?\d*$/i;

/** Lower-case, accent-free, punctuation-free title for comparing two titles. */
export function normalizeTitle(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’`]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/^(the|a|an) /, "");
}

interface Span {
  start: number;
  end: number;
}

export function parseReleaseName(input: string): ParsedName {
  const raw = input;
  let s = input.replace(/\\/g, "/");
  // Drop a directory part, but keep "Title A / Title B" (a slash with spaces around it is a title separator).
  for (let i = s.length - 1; i >= 0; i--) {
    if (s[i] === "/" && s[i - 1] !== " " && s[i + 1] !== " ") {
      s = s.slice(i + 1);
      break;
    }
  }
  s = s.trim();

  const langTags: string[] = [];
  if (SUB_EXT.test(s)) {
    // A subtitle file name: "x264-GROUP.bul.srt", "Name.en.sdh.srt". Drop flags, remember the language.
    s = s.replace(SUB_EXT, "");
    for (let i = 0; i < 3; i++) {
      const m = /[.\s_-]([a-z]{2,3}(?:-[a-z]{2,4})?|sdh|hi|cc|forced|hearing[ .]?impaired)$/i.exec(s);
      if (!m || m.index === 0) break;
      const tok = m[1]!.toLowerCase();
      if (/^(sdh|hi|cc|forced)$|^hearing/.test(tok)) {
        s = s.slice(0, m.index);
        continue;
      }
      const lang = normalizeLangCode(tok);
      if (!lang) break;
      langTags.push(lang);
      s = s.slice(0, m.index);
    }
  } else {
    s = s.replace(VIDEO_EXT, "");
  }

  let group: string | undefined;
  let fansub = false;
  const lead = /^\[([^\]]{2,30})\]\s*/.exec(s);
  if (lead) {
    group = lead[1]!.trim();
    fansub = true;
    s = s.slice(lead[0].length);
  }
  s = s.replace(/^\s*(?:www\.)?[A-Za-z0-9-]+\.(?:com|net|org|info|io|cc|me|to|tv|ws|bz|ru|pw)\s*[-–—_]+\s*/i, "");

  // Trailing [GROUP] blocks such as "-[YTS.MX]"; CRC hashes and tech tags in brackets are dropped.
  for (;;) {
    const m = /[\s._-]*\[([^\]]{1,30})\]\s*$/.exec(s);
    if (!m) break;
    const body = m[1]!.trim();
    s = s.slice(0, m.index);
    if (/^[0-9a-f]{8}$/i.test(body) || /^[\d.\s]+$/.test(body)) continue;
    if (RES.test(body) || /blu-?ray|web-?(dl|rip)|dvd|hdtv|remux|x26[45]|hevc|xvid|aac|ac3|dts/i.test(body)) continue;
    if (!group && /^[\p{L}\p{N}. ]+$/u.test(body)) group = body;
  }

  // Glue spellings that contain hyphens or dots so the hyphen-group rule cannot cut them.
  let t = s
    .replace(/web[-.]?dl/gi, "WEBDL")
    .replace(/web[-.]?rip/gi, "WEBRip")
    .replace(/blu[-.]?ray/gi, "BluRay")
    .replace(/dts[-.]?hd([-.]?ma)?/gi, (_m, ma: string | undefined) => (ma ? "DTSHDMA" : "DTSHD"))
    .replace(/(dvd|bd|br|hd|cam|tv)[-.]rip/gi, "$1rip")
    .replace(/\bh[-.]?(26[45])\b/gi, "h$1");

  const hasTech = (x: string): boolean =>
    RES.test(x) || SOURCES.some(([r]) => r.test(x)) || CODECS.some(([r]) => r.test(x)) || /(?<![\p{L}\p{N}])s\d{1,2}e\d{1,3}(?![\p{L}\p{N}])/iu.test(x);
  if (!group) {
    // "x264_hV": some sites join the group to the codec with an underscore.
    const um = /^(.*?(?:x26[45]|xvid|h26[45]|hevc|divx|ac3|aac))_([A-Za-z0-9]{2,16})$/i.exec(t);
    if (um) {
      group = um[2]!;
      t = um[1]!;
    }
  }
  if (!group) {
    const gm = /^(.*?)[\s._]*-\s*([A-Za-z0-9]{2,16})$/.exec(t);
    if (gm && hasTech(gm[1]!) && !/^(19|20)\d{2}$/.test(gm[2]!) && !/^(?:(?:s\d{1,2})?e|\d{1,2}x)?\d+$/i.test(gm[2]!)) {
      group = gm[2]!;
      t = gm[1]!;
    }
  }
  t = t.replace(/[\s._-]+$/, "");

  // Space-separated copy; dots between digits ("5.1") survive.
  const n = t
    .replace(/[\[\]()_]+/g, " ")
    .replace(/(\b\d\.\d\b)|\./g, (_m, keep: string | undefined) => keep ?? " ")
    .replace(/\s+/g, " ")
    .trim();
  const cut: Array<Span & { kind: string }> = [];
  const mark = (m: RegExpExecArray | null, kind: string): void => {
    if (m) cut.push({ start: m.index, end: m.index + m[0].length, kind });
  };

  let season: number | undefined;
  let episode: number | undefined;
  let episodeEnd: number | undefined;
  let airDate: string | undefined;
  let seSpan: Span | undefined;

  const SE_PATTERNS: Array<[RegExp, (m: RegExpExecArray) => void]> = [
    [
      // two episodes: "S01E01E02", "S01E01-E02", "S01E01-S01E02", "S01E01-02"
      rx(`${L}[sс](\\d{1,2})[ ]?[eе](\\d{1,3})((?:[ -]?(?:[sс]\\d{1,2})?[eе]\\d{1,3}|-\\d{1,3}${R})*)`),
      (m) => {
        season = Number(m[1]);
        episode = Number(m[2]);
        const last = Number(/\d+$/.exec(m[3] ?? "")?.[0]);
        if (last > episode) episodeEnd = last; // "S01E05-2" is a second file of episode 5
      },
    ],
    [
      rx(`${L}(\\d{1,2})x(\\d{2,3})(?:-(?:\\d{1,2}x)?(\\d{2,3}))?${R}`),
      (m) => {
        season = Number(m[1]);
        episode = Number(m[2]);
        if (Number(m[3]) > episode) episodeEnd = Number(m[3]);
      },
    ],
    [
      rx(`${L}(?:season|сезон)[ .]?(\\d{1,2})[ ,.-]*(?:episode|епизод|ep|еп|e)[ .]?(\\d{1,3})${R}`),
      (m) => {
        season = Number(m[1]);
        episode = Number(m[2]);
      },
    ],
  ];
  for (const [re, fn] of SE_PATTERNS) {
    const m = re.exec(n);
    if (m) {
      fn(m);
      seSpan = { start: m.index, end: m.index + m[0].length };
      mark(m, "se");
      break;
    }
  }
  if (!seSpan) {
    const dm = /(?<!\d)((?:19|20)\d{2})[ -](\d{2})[ -](\d{2})(?!\d)/.exec(n);
    if (dm && Number(dm[2]) >= 1 && Number(dm[2]) <= 12 && Number(dm[3]) >= 1 && Number(dm[3]) <= 31) {
      airDate = `${dm[1]}-${dm[2]}-${dm[3]}`;
      seSpan = { start: dm.index, end: dm.index + dm[0].length };
      mark(dm, "date");
    }
  }
  if (!seSpan) {
    const sm = rx(`${L}(?:season|сезон)[ .]?(\\d{1,2})${R}`).exec(n) ?? rx(`${L}[sс](\\d{1,2})${R}`).exec(n);
    if (sm) {
      season = Number(sm[1]);
      seSpan = { start: sm.index, end: sm.index + sm[0].length };
      mark(sm, "season");
      const em = rx(`${L}(?:episode|епизод|ep|еп)[ .]?(\\d{1,3})${R}`).exec(n.slice(seSpan.end));
      if (em) episode = Number(em[1]);
    }
  }
  if (!seSpan) {
    const em = rx(`${L}(?:episode|епизод|ep|еп)\\.?[ ]?(\\d{1,3})${R}`).exec(n);
    if (em) {
      episode = Number(em[1]);
      seSpan = { start: em.index, end: em.index + em[0].length };
      mark(em, "ep");
    }
  }
  if (!seSpan && fansub) {
    const am = /\s-\s(\d{1,3})(?:v\d)?(?=\s|$)/.exec(n);
    if (am) {
      episode = Number(am[1]);
      seSpan = { start: am.index, end: am.index + am[0].length };
      mark(am, "abs");
    }
  }

  const res = RES.exec(n);
  mark(res, "res");
  let resolution: string | undefined;
  if (res) resolution = res[1] ? `${res[1]}p` : "2160p";
  let source: string | undefined;
  let sourceM: RegExpExecArray | null = null;
  for (const [re, name] of SOURCES) {
    const m = re.exec(n);
    if (m && (!sourceM || m.index < sourceM.index)) {
      sourceM = m;
      source = name;
    }
  }
  let codec: string | undefined;
  for (const [re, name] of CODECS) {
    const m = re.exec(n);
    if (m) {
      codec = name;
      mark(m, "codec");
      break;
    }
  }
  if (!sourceM && (res || codec || seSpan)) {
    for (const [re, name] of WEAK_SOURCES) {
      const m = re.exec(n);
      if (m && m.index > 0) {
        sourceM = m;
        source = name;
        break;
      }
    }
  }
  mark(sourceM, "source");
  const audioM = AUDIO.exec(n);
  const audio = audioM ? audioM[1]!.toUpperCase() : undefined;
  if (audioM && audioM.index > 0 && (res || source || codec)) mark(audioM, "audio");
  let service: string | undefined;
  if (res || source) {
    const sm = SERVICE.exec(n);
    if (sm && sm.index > 0) {
      service = sm[1]!;
      mark(sm, "service");
    }
  }

  // Edition and language words. Many are ordinary title words too ("The Italian Job", "A Complete Unknown"), so whether
  // one is a tag is decided below, once the year is known.
  const words: Array<Span & { edition?: string; lang?: string }> = [];
  const soft: Span[] = [];
  for (const m of n.matchAll(EDITION)) words.push({ start: m.index, end: m.index + m[0].length, edition: m[1]!.replace(/[ .']/g, "").toLowerCase() });
  // Region tags such as "BG AUDIO", "ES SUB", "FR DUB": a language code followed by what it applies to.
  for (const m of n.matchAll(rx(`${L}([a-z]{2}|бг)[ ]?(?:audio|аудио|dub|subs?|суб)${R}`, "giu"))) {
    const lang = m[1]!.toLowerCase() === "бг" ? "bg" : normalizeLangCode(m[1]!);
    if (!lang) continue;
    soft.push({ start: m.index, end: m.index + m[0].length });
    langTags.push(lang);
  }
  if (res || source || codec) {
    for (const m of n.matchAll(rx(`${L}(${Object.keys(LANG_WORDS).join("|")})${R}`, "giu"))) {
      if (m.index > 0) words.push({ start: m.index, end: m.index + m[0].length, lang: LANG_WORDS[m[1]!.toLowerCase()]! });
    }
  }

  // Year: the last 4-digit year before the first technical marker that is not the first word.
  const firstTech = cut.length ? Math.min(...cut.map((c) => c.start)) : Infinity;
  const years = [...n.matchAll(rx(`${L}((?:19|20)\\d{2})${R}`, "gu"))].filter(
    (m) => !(seSpan && m.index >= seSpan.start && m.index < seSpan.end) && !cut.some((c) => c.kind !== "date" && m.index >= c.start && m.index < c.end),
  );
  let year: number | undefined;
  let yearIdx = Infinity;
  const before = years.filter((m) => m.index > 0 && m.index < firstTech);
  if (before.length) {
    const y = before[before.length - 1]!;
    year = Number(y[1]);
    yearIdx = y.index;
  } else {
    const after = years.find((m) => m.index >= firstTech && m.index > 0);
    if (after) year = Number(after[1]);
    else if (airDate) year = Number(airDate.slice(0, 4));
  }

  // Tags come after the year. Before it, only a word that shouts in a name that does not is one ("Film EXTENDED 2012");
  // the first word of a name is always the title.
  const beforeYear = Number.isFinite(yearIdx) ? n.slice(0, yearIdx) : "";
  const shouts = (x: string): boolean => /\p{Lu}/u.test(x) && !/\p{Ll}/u.test(x);
  const edition: string[] = [];
  for (const w of words) {
    if (w.start === 0) continue;
    if (w.start < yearIdx && beforeYear && (shouts(beforeYear) || !shouts(n.slice(w.start, w.end)))) continue;
    if (w.edition) edition.push(w.edition);
    if (w.lang) langTags.push(w.lang);
    soft.push({ start: w.start, end: w.end });
  }

  const softStart = soft.length ? Math.min(...soft.map((x) => x.start)) : Infinity;
  const strong = Math.min(firstTech, yearIdx);
  // Edition / language words only end the title when something else already proves we are past it.
  const boundary = Math.min(strong, Number.isFinite(strong) ? softStart : Infinity, n.length);
  let title = n.slice(0, boundary).replace(/^[\s:,;|-]+|[\s:,;|-]+$/g, "").trim();

  let episodeTitle: string | undefined;
  if (seSpan) {
    const nextTech = Math.min(
      n.length,
      ...cut.filter((c) => c.start >= seSpan!.end).map((c) => c.start),
      ...years.filter((y) => y.index >= seSpan!.end).map((y) => y.index),
      ...soft.filter((x) => x.start >= seSpan!.end).map((x) => x.start),
    );
    const et = n.slice(seSpan.end, nextTech).replace(/^[\s:,;|-]+|[\s:,;|-]+$/g, "").trim();
    if (et.length > 1 && !/^\d+$/.test(et)) episodeTitle = et;
  }

  // Bilingual "Матрицата / The Matrix": keep the Latin title as the title.
  let altTitle: string | undefined;
  const parts = title.split(/\s+[/|]\s+/);
  if (parts.length === 2) {
    const [a, b] = parts as [string, string];
    const latin = (x: string): boolean => /^[\p{Script=Latin}\p{N}\s'.,:!?&-]+$/u.test(x);
    if (latin(a) !== latin(b)) {
      title = latin(a) ? a : b;
      altTitle = latin(a) ? b : a;
    }
  }

  if (!title) title = n || raw;
  const hasStructure = Boolean(year || seSpan || source || resolution || codec);
  const reliable = title.length >= 2 && !JUNK_TITLE.test(title) && !/^\d+$/.test(title) && (hasStructure || title.split(" ").length >= 2);

  const out: ParsedName = {
    title,
    edition: [...new Set(edition)],
    langTags: [...new Set(langTags)],
    kind: season !== undefined || episode !== undefined || airDate ? "episode" : "movie",
    reliable,
    raw,
  };
  if (altTitle) out.altTitle = altTitle;
  if (year !== undefined) out.year = year;
  if (season !== undefined) out.season = season;
  if (episode !== undefined) out.episode = episode;
  if (episodeEnd !== undefined) out.episodeEnd = episodeEnd;
  if (episodeTitle) out.episodeTitle = episodeTitle;
  if (airDate) out.airDate = airDate;
  if (resolution) out.resolution = resolution;
  if (source) out.source = source;
  if (codec) out.codec = codec;
  if (audio) out.audio = audio;
  if (service) out.service = service;
  if (group) out.group = group;
  else {
    const words = n.split(" ");
    const last = words[words.length - 1];
    if (last && words.length > 1 && KNOWN_GROUPS.has(last.toLowerCase())) out.group = last;
  }
  return out;
}
