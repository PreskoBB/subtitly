// Turns what a streaming page says about its video (tab title, og:title, JSON-LD, headline, the player's own text, the
// address) into a title, a year, a season and an episode, so the subtitle sites can be searched by name. Pure: no browser
// APIs, so it runs in the service worker and in unit tests. It never invents a language: words for "season" and
// "episode" are matched in several, the title itself is passed on as the page wrote it.

const SEASON_WORDS = "season|seasons|сезон|сез|staffel|saison|temporada|stagione|sezonul|sezon|säsong|seizoen|sezona";
const EPISODE_WORDS = "episode|episodio|épisode|episod|episodul|ep|еп|епизод|серия|серија|folge|capítulo|capitulo|cap|puntata|bölüm|bolum|aflevering|avsnitt|odcinek|díl";

// what a site writes in front of a title. "Free" alone is not in it: Free Guy, Free Willy and Free Solo are films
const BOILER_PREFIX = /^(?:(?:watch|stream|streaming|download|online|гледай|гледайте|гледане|свали|смотреть|смотри|ver|voir|ansehen|guarda)|free(?=\s+(?:online|full|hd|stream(?:ing)?|movies?|download)(?:\s|$)))\s+(?:online\s+|full\s+(?=(?:movies?|films?|episodes?|series|hd)(?:\s|$)))?/i;
const BOILER_WORDS = "online|free|full movie|full episode|full series|hd|4k|1080p|720p|480p|watch|watch online|streaming|stream|download|subtitles|subs|sub|bg sub|bg subs|с бг суб|с бг субтитри|бг суб|бг субтитри|с превод|онлайн|безплатно|филм|сериал|епизод|гледай|субтитри|tv series|tv show";
const BOILER_SUFFIX = new RegExp(`(?:[\\s,.:;|/-]+(?:${BOILER_WORDS}))+\\s*$`, "i");
/** Titles are read up to this length. */
const MAX_TITLE = 300;
/** Words of that list a title may well end with: The Watch, Born Free. */
const TITLE_END = /^(?:watch|free|stream)$/i;
const SEPARATORS = /\s+[-–—|•·»«:]\s+|\s*[|•»«]\s*/;

const clean = (s) =>
  String(s ?? "")
    .replace(/[​-‏⁠﻿]/g, "")
    .replace(/\s+/g, " ")
    .trim();

const trimTitle = (s) =>
  clean(s)
    .replace(/^[\s"'“”‘’«»([{:,.;|/\\–—-]+/, "")
    .replace(/[\s"'“”‘’«»([{:,.;|/\\–—-]+$/, "")
    .trim();

const pad2 = (n) => String(n).padStart(2, "0");

// What may stand between the "S2" and the "E8" of a marker: spaces, dots, dashes, colons, a middle dot, a slash, a bar,
// an "x" (S02xE08) or a comma. Some sites write "S2:E8".
const SE_GAP = "[\\s._:·•/|\\\\x×,–—-]{0,4}";

/** Marker patterns, most specific first. Each returns { index, length, season?, episode? } for the first hit. */
function findMarker(text, lone = false) {
  const tries = [
    // S02E08, S2E8, S02.E08, S02 E08, S02-E08, S2:E8, S2 · E8, S02/E08, S2|E8, S02xE08, S2, E8, S2 Episode 8
    () => {
      const m = new RegExp(`(?<![A-Za-z0-9])S(\\d{1,2})\\s*${SE_GAP}\\s*E(?:P(?:isode)?)?\\.?\\s*(\\d{1,3})(?!\\d)`, "i").exec(text);
      return m && { index: m.index, length: m[0].length, season: +m[1], episode: +m[2] };
    },
    // Season 2 Episode 8, Сезон 2, Епизод 8, Staffel 2 Folge 8, Saison 2 Épisode 8 ...
    () => {
      const m = new RegExp(`(?<![\\p{L}\\p{N}])(?:${SEASON_WORDS})\\.?\\s*(\\d{1,2})[\\s,.:;|/&·•–—-]*(?:and\\s+)?(?:${EPISODE_WORDS})\\.?\\s*(\\d{1,3})(?![0-9])`, "iu").exec(text);
      return m && { index: m.index, length: m[0].length, season: +m[1], episode: +m[2] };
    },
    // Episode 8 Season 2
    () => {
      const m = new RegExp(`(?<![\\p{L}\\p{N}])(?:${EPISODE_WORDS})\\.?\\s*(\\d{1,3})[\\s,.:;|/&·•–—-]*(?:${SEASON_WORDS})\\.?\\s*(\\d{1,2})(?![0-9])`, "iu").exec(text);
      return m && { index: m.index, length: m[0].length, season: +m[2], episode: +m[1] };
    },
    // 2x08, 02×08 (not 1920x1080)
    () => {
      const m = /(?<![0-9A-Za-z])(\d{1,2})[x×](\d{2,3})(?![0-9A-Za-z])/i.exec(text);
      return m && +m[1] <= 40 && { index: m.index, length: m[0].length, season: +m[1], episode: +m[2] };
    },
    // "Season 2" alone
    () => {
      const m = new RegExp(`(?<![\\p{L}\\p{N}])(?:${SEASON_WORDS})\\.?\\s*(\\d{1,2})(?![0-9])`, "iu").exec(text);
      return m && { index: m.index, length: m[0].length, season: +m[1] };
    },
    // "Episode 8" alone
    () => {
      const m = new RegExp(`(?<![\\p{L}\\p{N}])(?:${EPISODE_WORDS})\\.?\\s*(\\d{1,3})(?![0-9])`, "iu").exec(text);
      return m && { index: m.index, length: m[0].length, episode: +m[1] };
    },
  ];
  // a lone "S2" or "E8" is what is left of a marker that was cut in two: only to clean a title, never to find a marker
  if (lone) {
    tries.push(
      () => {
        const m = /(?<![A-Za-z0-9])S(\d{1,2})(?![A-Za-z0-9])/.exec(text);
        return m && { index: m.index, length: m[0].length, season: +m[1] };
      },
      () => {
        const m = /(?<![A-Za-z0-9])E(\d{1,3})(?![A-Za-z0-9])/.exec(text);
        return m && { index: m.index, length: m[0].length, episode: +m[1] };
      },
    );
  }
  for (const t of tries) {
    const hit = t();
    if (hit) return hit;
  }
  return null;
}

/** Every season / episode marker out of a piece of a title ("Mr. Robot S2:E8 S2 E8" -> "Mr. Robot"). */
function stripMarkers(text) {
  let t = text;
  for (let i = 0; i < 6; i++) {
    const m = findMarker(t, true);
    if (!m) break;
    t = `${t.slice(0, m.index)} ${t.slice(m.index + m.length)}`;
  }
  return t;
}

/**
 * Season and episode written in the S/E style may be cut in two by the segment splitter below ("S2 · E8", "S02 - E08"):
 * write the first marker that has both numbers in one canonical piece, "S02E08", before anything is split.
 */
function canonical(raw) {
  // Bulgarian and Russian sites write the marker with their own letters: С01Е02
  const text = raw.replace(/(?<![\p{L}\p{N}])С(\d{1,2})[\s._-]{0,2}Е(\d{1,3})(?!\d)/gu, "S$1E$2");
  const m = findMarker(text);
  if (!m || m.season === undefined || m.episode === undefined) return text;
  return `${text.slice(0, m.index)} S${pad2(m.season)}E${pad2(m.episode)} ${text.slice(m.index + m.length)}`;
}

const YEAR_IN_BRACKETS = /[([{]\s*((?:19|20)\d{2})(?:\s*[-–]\s*(?:(?:19|20)\d{2})?)?\s*[)\]}]/;

/**
 * The year out of a piece of a title, and what stands before and after it. A year in brackets is the film's; a bare one
 * at the end may be the title's own (Wonder Woman 1984), and one in the future always is (Blade Runner 2049).
 */
function splitYear(text) {
  const m = YEAR_IN_BRACKETS.exec(text);
  if (m) return { before: clean(text.slice(0, m.index)), after: clean(text.slice(m.index + m[0].length).replace(new RegExp(YEAR_IN_BRACKETS, "g"), " ")), year: +m[1], bracketed: true };
  const bare = /^(.*[\s.-])((?:19|20)\d{2})\s*$/.exec(text);
  // ("Watch 1923": there the number is all the title there is)
  if (bare && +bare[2] <= new Date().getFullYear() + 1 && `${clean(bare[1])} `.replace(BOILER_PREFIX, "") !== "") return { before: clean(bare[1]), after: "", year: +bare[2], bracketed: false };
  return { before: clean(text), after: "", bracketed: false };
}

/** The year anywhere in a text. */
const yearIn = (text) => splitYear(text).year;

/** A title without the picture's size and quality: "1920x1080", "720p", "[HD]". */
function withoutQuality(text) {
  return clean(text)
    .replace(/(?<![\dA-Za-z])\d{3,4}\s*x\s*\d{3,4}(?![\dA-Za-z])/gi, " ")
    .replace(/(?<![\dA-Za-z])(?:480|576|720|1080|1440|2160)p(?![A-Za-z])/gi, " ")
    .replace(new RegExp(`[[({]\\s*(?:${BOILER_WORDS})?\\s*[\\])}]`, "gi"), " ");
}

/** Everything a site adds at the end of a title, taken off word by word: "Mr. Robot Watch Online Free" -> ["Mr. Robot", "Watch", "Online", "Free"]. */
function boilerEnd(text) {
  const m = BOILER_SUFFIX.exec(text);
  return m ? [trimTitle(text.slice(0, m.index)), ...m[0].split(/[\s,.:;|/-]+/).filter(Boolean)] : [text];
}

/**
 * One piece of a page's title -> the film's name and year, and the other names it could have. "Watch", "Free" and
 * "Stream" are a site's words and also words of titles, so what is taken off or left on by guess is kept as another name.
 * @param {boolean} sure the text around it shows that the page is a site's ("... Online Free", an episode's number): a "Watch" in front is then the site's
 * @returns {{ title: string, year?: number, others: string[] }}
 */
function cleanTitle(raw, siteNames, sure = false) {
  const text = clean(stripMarkers(withoutQuality(raw)));
  const y = splitYear(text);
  const others = [];
  let year = y.year;
  let t = y.before;
  const yearNext = y.bracketed && !!trimTitle(t);
  if (y.after) {
    // "Free Guy (2021) Watch Online": what follows the year is the site speaking, or at most a second way to read the name
    const [start, ...end] = boilerEnd(y.after.replace(BOILER_PREFIX, ""));
    const rest = trimTitle(start.replace(new RegExp(`^(?:${BOILER_WORDS})$`, "i"), ""));
    const isName = rest.length > 2 && !isCatalogue(rest);
    if (!trimTitle(t)) t = y.after;
    else if (isName) others.push(trimTitle(`${t} ${rest}`));
    if (end.length || !isName) sure = true;
  }
  t = trimTitle(t);
  if (y.year && !y.bracketed) others.push(trimTitle(text));
  for (let i = 0; i < 4; i++) {
    const before = t;
    const prefix = BOILER_PREFIX.exec(t);
    const [start, ...end] = boilerEnd(t);
    if (end.length === 1 && TITLE_END.test(end[0]) && (yearNext || !prefix || isCatalogue(start.replace(BOILER_PREFIX, "")))) {
      // "The Watch (2012)", "Night Watch": the word is the title's
      if (start && start !== trimTitle(t.replace(BOILER_PREFIX, ""))) others.push(start);
    } else if (end.length) {
      if (TITLE_END.test(end[0]) && end.length > 1) others.push(trimTitle(`${start} ${end[0]}`.replace(BOILER_PREFIX, "")));
      t = start;
      sure = true;
      // "The Matrix 1999 online": the year stood before the site's words
      const again = year === undefined ? splitYear(t) : undefined;
      if (again?.year) {
        others.push(t.replace(BOILER_PREFIX, ""));
        year = again.year;
        t = again.before;
      }
    }
    if (prefix) {
      const without = trimTitle(t.replace(BOILER_PREFIX, ""));
      // "Watch online X", "Download full movie X": more than one of a site's words
      if (sure || /\S\s+\S/.test(prefix[0].trim()) || !without || isCatalogue(without)) {
        if (without && t !== without) others.push(t);
        t = without;
      } else {
        others.unshift(without);
        break;
      }
    }
    t = trimTitle(t);
    if (t === before) break;
  }
  // a site name glued to the title ("Mr. Robot StreamSite"): only when the site name is known
  for (const s of siteNames) {
    if (!s) continue;
    const re = new RegExp(`(?:^|\\s)${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i");
    if (re.test(t) && t.length > s.length + 2) t = trimTitle(t.replace(re, ""));
  }
  t = trimTitle(t);
  // what is left of a site's slogan ("Watch Free Movies & Shows" -> "Movies & Shows") names no film; with a year right
  // behind it in brackets it does ("The Watch (2012)", "TV (2001)")
  const title = isCatalogue(t) && !yearNext && !/^the\s+(?:watch|stream)$/i.test(t) ? "" : t;
  return { title, ...(year ? { year } : {}), others: title ? [...new Set(others)].filter((o) => o.length >= 2 && o !== title && !isCatalogue(o)) : [] };
}

// words a site uses for what it offers, never a title on their own ("Movies & Shows", "TV Series Online", "Филми и сериали")
const CATALOGUE_WORDS = new Set(
  "movie movies film films show shows tv series serial serials episode episodes anime cartoon cartoons documentary documentaries cinema kino online free hd watch stream streaming new latest best top popular trending full and or the of in филм филми сериал сериали онлайн безплатно кино аниме и или фильмы фильм сериалы peliculas películas series filme filmes séries serien".split(" "),
);
const isCatalogue = (t) => {
  const words = t.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return words.length > 0 && words.every((w) => CATALOGUE_WORDS.has(w));
};

const siteTokens = (siteName, url) => {
  const out = [];
  if (siteName) out.push(clean(siteName));
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    out.push(host, host.split(".")[0]);
  } catch {
    /* no address */
  }
  return out.filter(Boolean);
};

const isSite = (seg, sites) => {
  const s = seg.toLowerCase().replace(/^www\./, "").trim();
  return sites.some((x) => x.toLowerCase() === s);
};

/** One string ("Mr. Robot - Season 2 Episode 8 - StreamSite", "Mr. Robot S2:E8 - StreamSite") -> what it says. */
export function parseTitleText(text, siteNames = []) {
  const hit = readTitle(text, siteNames);
  if (hit) delete hit.others;
  return hit;
}

/** The same with `others`: more names the film could have, the likelier first. */
function readTitle(text, siteNames = []) {
  // (a page can call itself anything: only the length of a real title is looked at)
  const whole = clean(canonical(clean(String(text ?? "").slice(0, MAX_TITLE)).slice(0, MAX_TITLE)));
  if (!whole) return null;
  const segs = whole.split(SEPARATORS).map(clean).filter(Boolean);
  const sites = siteNames;

  // 1. a segment (or the whole text) with a season / episode marker
  const markerIn = (s) => findMarker(s);
  let seg = -1;
  let marker = null;
  for (let i = 0; i < segs.length; i++) {
    const m = markerIn(segs[i]);
    if (m && (m.season !== undefined || m.episode !== undefined)) {
      // prefer a segment that has both numbers over one that has one
      if (!marker || (m.season !== undefined && m.episode !== undefined && !(marker.season !== undefined && marker.episode !== undefined))) {
        seg = i;
        marker = m;
      }
      if (marker.season !== undefined && marker.episode !== undefined) break;
    }
  }
  if (marker) {
    const s = segs[seg];
    let before = s.slice(0, marker.index);
    const after = s.slice(marker.index + marker.length);
    let c = cleanTitle(before, sites, true);
    // marker in a segment of its own ("Mr. Robot - Season 2 Episode 8"): the title is the segment before it
    if (!c.title) {
      for (let j = seg - 1; j >= 0 && !c.title; j--) if (!isSite(segs[j], sites)) c = cleanTitle(segs[j], sites, true);
    }
    // marker first, title after ("S02E08 - Mr. Robot"): the first segment that is not a site name
    if (!c.title) {
      for (let j = seg + 1; j < segs.length && !c.title; j++) if (!isSite(segs[j], sites)) c = cleanTitle(segs[j], sites, true);
    }
    if (!c.title && after) c = cleanTitle(after, sites, true);
    // an "S02E08 eps2.6_succ3ss0r.p12" tail is the episode's name; the year can be anywhere in the text
    const year = c.year ?? yearIn(whole);
    return { title: c.title, ...(year ? { year } : {}), ...(marker.season !== undefined ? { season: marker.season } : {}), ...(marker.episode !== undefined ? { episode: marker.episode } : {}), others: c.others };
  }

  // 2. no marker: a film (or an unnumbered page). The pieces that are neither a site's name nor only its words.
  const pieces = segs.filter((sg) => !isSite(sg, sites) && cleanTitle(sg, sites, true).title);
  const sure = segs.some((sg) => !isSite(sg, sites) && !cleanTitle(sg, sites, true).title);
  // a year in brackets stands right behind the title, and the title may have a dash or a colon of its own
  // ("Mission: Impossible - Fallout (2018)"): then everything up to the year is the name, and each piece may be it alone
  const k = segs.findIndex((sg) => YEAR_IN_BRACKETS.test(sg));
  const first = pieces[0] === undefined ? -1 : segs.indexOf(pieces[0]);
  if (k > first && first >= 0) {
    const from = whole.indexOf(segs[first]);
    const upTo = whole.slice(from, whole.indexOf(segs[k], from) + segs[k].length);
    const own = cleanTitle(segs[k], sites, sure);
    const c = /[|•·»«]/.test(upTo) ? own : cleanTitle(upTo, sites, sure);
    if (c.title.length >= 2) {
      const others = [own.title, ...c.others, ...pieces.map((p) => cleanTitle(p, sites, sure).title)].filter((t, i, all) => t.length >= 2 && t !== c.title && all.indexOf(t) === i);
      return { title: c.title, ...(own.year ? { year: own.year } : {}), others };
    }
  }
  for (const sg of pieces) {
    const c = cleanTitle(sg, sites, sure);
    if (c.title.length >= 2) return { title: c.title, ...(c.year ? { year: c.year } : {}), others: c.others };
  }
  return null;
}

// -------------------------------------------------------------------------------------------------- JSON-LD

function* walk(node, depth = 0) {
  if (!node || typeof node !== "object" || depth > 8) return;
  if (Array.isArray(node)) {
    for (const n of node) yield* walk(n, depth + 1);
    return;
  }
  yield node;
  for (const k of ["@graph", "mainEntity", "mainEntityOfPage", "video", "itemListElement", "item"]) if (node[k]) yield* walk(node[k], depth + 1);
}

const typeOf = (n) => [].concat(n["@type"] ?? []).map(String);
const text = (v) => clean((typeof v === "string" ? v : typeof v?.name === "string" ? v.name : "").slice(0, MAX_TITLE));
const num = (v) => {
  const n = Number.parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};
const yearOf = (v) => {
  const m = /(19|20)\d{2}/.exec(String(v ?? ""));
  return m ? +m[0] : undefined;
};
const imdbOf = (n) => {
  const blob = JSON.stringify([n.sameAs, n.url, n.identifier, n["@id"]]);
  return /imdb\.com\/title\/(tt\d{6,9})|"(tt\d{6,9})"/.exec(blob)?.slice(1).find(Boolean);
};

/** schema.org TVEpisode / TVSeries / Movie / VideoObject out of the page's ld+json blocks (raw strings). */
export function parseJsonLd(blocks) {
  let best = null;
  for (const raw of blocks ?? []) {
    let json;
    try {
      json = JSON.parse(raw);
    } catch {
      continue;
    }
    for (const n of walk(json)) {
      const types = typeOf(n);
      if (types.includes("TVEpisode") || types.includes("Episode")) {
        const season = num(n.partOfSeason?.seasonNumber ?? n.seasonNumber ?? (typeof n.partOfSeason === "object" ? n.partOfSeason?.position : undefined));
        const episode = num(n.episodeNumber ?? n.position);
        const series = text(n.partOfSeries) || text(n.partOfSeason?.partOfSeries) || text(n.isPartOf);
        const year = yearOf(n.datePublished ?? n.dateCreated);
        const hit = { title: series, season, episode, year, episodeName: text(n.name), kind: "episode" };
        if (series && (episode !== undefined || season !== undefined)) return clip(hit);
        best ??= hit;
      } else if (types.includes("TVSeries") && !best?.title) {
        best = { ...(best ?? {}), title: text(n.name), year: yearOf(n.datePublished ?? n.startDate), kind: "series" };
      } else if (types.includes("Movie")) {
        const hit = { title: text(n.name), year: yearOf(n.datePublished ?? n.dateCreated), imdbId: imdbOf(n), kind: "movie" };
        if (hit.title) return clip(hit);
      } else if (types.includes("VideoObject") && !best) {
        best = { title: text(n.name), year: yearOf(n.uploadDate), kind: "video" };
      }
    }
  }
  return best && best.title ? clip(best) : null;
}

const clip = (h) => {
  const out = {};
  for (const [k, v] of Object.entries(h)) if (v !== undefined && v !== "" && k !== "kind") out[k] = v;
  return out;
};

// -------------------------------------------------------------------------------------------------- the address

// Many streaming sites put the ids and numbers in the address: /tv/{tmdbId}/{season}/{episode}, /watch/tv/62560/2/8,
// /series/tt4158110/2/8, /movie/{tmdbId}. Such an address is a strong signal: it is what the player itself loads.
const SHOW_WORD = "tv|series|show|shows|serial|serials|episode|episodes|anime";
const FILM_WORD = "movie|movies|film|films";
// the segment after /tv/ is an id (62560, 62560-mr-robot, tt4158110) or the show's name as a slug (mr-robot)
const STRONG_TV = new RegExp(`/(?:${SHOW_WORD})/([^/]+)/(?:season[-_ /]?|s)?(\\d{1,2})/(?:episode[-_ /]?|ep[-_ ]?|e)?(\\d{1,3})/?$`, "i");
const STRONG_FILM = new RegExp(`/(?:${FILM_WORD})/((?:tt\\d{6,9}|\\d{1,9})(?:[-_][^/]*)?)/?$`, "i");

/** A piece of an address as text. A "%" that is no escape ("/100%-wolf") leaves it as it is. */
function decoded(s) {
  const part = s.slice(0, 2 * MAX_TITLE);
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** season / episode (and the ids the address carries) out of an address such as /tv/62560/2/8 or /watch/mr-robot-season-2-episode-8. */
export function parseUrlHints(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  // an IMDb id, a TMDB id (digits, maybe followed by the show's slug), or just the show's slug
  const idFields = (seg) => {
    const imdb = /^(tt\d{6,9})(?:[-_]|$)/i.exec(seg);
    if (imdb) return { imdbId: imdb[1].toLowerCase() };
    const tmdb = /^(\d{1,9})(?:[-_]|$)/.exec(seg);
    if (tmdb) return { tmdbId: Number(tmdb[1]) };
    return { slug: clean(decoded(seg).replace(/[-_+]+/g, " ")) };
  };
  const path = u.pathname.replace(/\/+$/, "");
  // 1. /tv/62560/2/8 (also behind /watch/, /player/, /embed/ ...)
  const tv = STRONG_TV.exec(path);
  if (tv) return { season: +tv[2], episode: +tv[3], ...idFields(tv[1]), strong: true, kind: "episode" };
  // 2. ?season=2&episode=8
  const qs = u.searchParams.get("season") ?? u.searchParams.get("s");
  const qe = u.searchParams.get("episode") ?? u.searchParams.get("e") ?? u.searchParams.get("ep");
  if (qs && qe && /^\d{1,2}$/.test(qs) && /^\d{1,3}$/.test(qe)) return { season: +qs, episode: +qe, strong: true, kind: "episode" };
  // 3. /movie/603
  const film = STRONG_FILM.exec(path);
  if (film) return { ...idFields(film[1]), strong: true, kind: "movie" };
  // 4. words in the slug: mr-robot-season-2-episode-8, mr-robot-s02e08
  const words = decoded(path).replace(/[-_/+]+/g, " ").trim();
  const m = findMarker(words);
  if (m && m.season !== undefined && m.episode !== undefined) return { season: m.season, episode: m.episode, slug: clean(words.slice(0, m.index)) };
  return m ? { ...(m.season !== undefined ? { season: m.season } : {}), ...(m.episode !== undefined ? { episode: m.episode } : {}) } : null;
}

// -------------------------------------------------------------------------------------------------- put together

// lines of a player that are no title: the year, a rating, an age class, a length, a button
const META_LINE = /^(?:\d{4}|\d{1,2}(?:\.\d)?|tv-[a-z0-9]+|pg(?:-13)?|r|nc-17|g|\d+\s?(?:min|m|h)|\d+h\s?\d*m?|hd|4k|cc|sd|new|play|pause|auto)$/i;
// a player's own labels, in the languages of the interface: never the film's name
const PLAYER_LABEL = /^(?:you(?:'re|’re| are) (?:now )?watching|now (?:playing|watching|streaming|showing)|(?:currently )?(?:watching|playing)(?: now)?|up next|next(?: episode| up)?|previous(?: episode)?|skip(?: intro| recap| ad| credits)?|watch (?:trailer|now|later|again)|trailer|loading\W*|live|resume|replay|subtitles?|audio|quality|settings|speed|full ?screen|гледате|в момента гледате|следващ(?: епизод)?|сейчас (?:смотрите|играет)|vous regardez|sie sehen|estás viendo)$/i;
// what a player writes while it plays an ADVERT ("Ad · 1 of 3 · :28 · Learn More"): then nothing on it names the film
const ADVERT_LINE = /^(?:ad|ads|advert|advertisement|sponsored|promoted|commercial|skip ads?|learn more|visit (?:advertiser|site)|ad \d+ of \d+|\d+ of \d+|реклама|рекламата|werbung|anzeige|publicité|anuncio|publicidad|pubblicità|reklama|reklam)$/i;

/**
 * The player's own text (what a single-page site writes on the video: an episode's name, the year, a rating, "S2 E8",
 * "Mr. Robot" ...). The line with the season and episode is the anchor; the title is on it, or on the line next to it.
 * @returns {{ titles: string[], season?: number, episode?: number, year?: number }}
 */
export function parseOverlay(overlay, sites = []) {
  const lines = String(overlay ?? "")
    .split(/\n+/)
    .map(clean)
    .filter(Boolean)
    .slice(0, 14);
  // an advert is playing (BUG-205: "Ad" became the title and "Ad Vitam" the film): the player's text names nothing
  if (lines.some((l) => ADVERT_LINE.test(l))) return { titles: [] };
  const isMeta = (l) => META_LINE.test(l) || PLAYER_LABEL.test(l) || !/\p{L}/u.test(l) || /^\d{1,2}:\d{2}/.test(l);
  // a year on a line of its own ("YOU ARE WATCHING / 1999 / 2h 16m / The Matrix"): the film's year
  const yearLine = lines.map((l) => /^((?:19|20)\d{2})$/.exec(l)?.[1]).find(Boolean);
  for (let i = 0; i < lines.length; i++) {
    const m = findMarker(canonical(lines[i]));
    if (m?.season === undefined || m.episode === undefined) continue;
    const out = { titles: [], season: m.season, episode: m.episode };
    const own = parseTitleText(lines[i], sites);
    if (own?.title && !isMeta(own.title)) out.titles.push(own.title);
    for (const j of [i - 1, i + 1]) {
      const l = lines[j];
      if (!l || isMeta(l) || findMarker(l)) continue;
      const p = parseTitleText(l, sites);
      if (p?.title && !isMeta(p.title)) out.titles.push(p.title);
    }
    return out;
  }
  for (const l of lines) {
    if (isMeta(l)) continue;
    const p = parseTitleText(l, sites);
    if (p?.title && !isMeta(p.title)) return { titles: [p.title], ...(p.year || yearLine ? { year: p.year ?? +yearLine } : {}) };
  }
  return { titles: [] };
}

/**
 * What the page says about its video.
 * @param {{ title?: string, og?: string, siteName?: string, h1?: string, h2?: string, jsonld?: string[], url?: string, overlay?: string, imdb?: string[] }} meta
 * @returns {{ title: string, others?: string[], year?: number, season?: number, episode?: number, tmdbId?: number, imdbId?: string, kind: "episode"|"movie"|"unknown", from: "jsonld"|"og"|"title"|"headline"|"player"|"address"|"none" }}
 */
export function understandPage(meta = {}) {
  const sites = siteTokens(meta.siteName, meta.url);
  const out = { title: "", kind: "unknown", from: "none" };
  const apply = (hit, from) => {
    if (!hit) return;
    if (hit.title && !out.title) {
      out.title = hit.title;
      out.from = from;
      if (hit.others?.length) out.others = hit.others;
    }
    if (hit.year && out.year === undefined) out.year = hit.year;
    if (hit.season !== undefined && out.season === undefined) out.season = hit.season;
    if (hit.episode !== undefined && out.episode === undefined) out.episode = hit.episode;
    if (hit.imdbId && !out.imdbId) out.imdbId = hit.imdbId;
  };
  const ld = parseJsonLd(meta.jsonld);
  apply(ld, "jsonld");

  // the address with ids and numbers in it is read before the tab title: it is what the player itself loads
  const hints = parseUrlHints(meta.url);
  if (hints?.strong) {
    if (hints.season !== undefined && out.season === undefined) out.season = hints.season;
    if (hints.episode !== undefined && out.episode === undefined) out.episode = hints.episode;
    if (hints.tmdbId) out.tmdbId = hints.tmdbId;
    if (hints.imdbId && !out.imdbId) out.imdbId = hints.imdbId;
  }

  const texts = [
    [meta.og, "og"],
    [meta.title, "title"],
    [meta.h1, "headline"],
    [meta.h2, "headline"],
  ];
  // The text that carries a season AND an episode is the one to believe (a single-page site keeps a generic tab title
  // such as "StreamSite - Watch series" and puts the real name in a headline); without one, the first text with a title.
  const parsed = texts.map(([t, from]) => [readTitle(t, sites), from]).filter(([h]) => h);
  const ov = parseOverlay(meta.overlay, sites);
  if (ov.titles.length || ov.season !== undefined) parsed.push([{ title: ov.titles[0] || "", ...(ov.year ? { year: ov.year } : {}), ...(ov.season !== undefined ? { season: ov.season } : {}), ...(ov.episode !== undefined ? { episode: ov.episode } : {}) }, "player"]);
  const complete = () => out.title && out.season !== undefined && out.episode !== undefined;
  if (!complete()) {
    const both = parsed.find(([h]) => h.title && h.season !== undefined && h.episode !== undefined);
    if (both) apply(both[0], both[1]);
  }
  if (!out.title) {
    const first = parsed.find(([h]) => h.title);
    if (first) apply(first[0], first[1]);
  }
  for (const [h] of parsed) {
    if (out.season === undefined && h.season !== undefined) out.season = h.season;
    if (out.episode === undefined && h.episode !== undefined) out.episode = h.episode;
  }
  if (hints) {
    if (out.season === undefined && hints.season !== undefined) out.season = hints.season;
    if (out.episode === undefined && hints.episode !== undefined) out.episode = hints.episode;
    // no text names the show: the words of the address do
    if (!out.title && hints.slug) {
      out.title = hints.slug.replace(/\b\w/g, (c) => c.toUpperCase());
      out.from = "address";
    }
  }
  // an IMDb id the page itself names (its own requests carry imdb_id=tt...): used only when exactly one is named
  if (!out.imdbId && Array.isArray(meta.imdb) && new Set(meta.imdb).size === 1) out.imdbId = meta.imdb[0];
  if (out.season !== undefined && out.episode !== undefined) out.kind = "episode";
  else if (hints?.kind === "movie" || (out.title && out.season === undefined && out.episode === undefined)) out.kind = out.title || hints?.kind === "movie" ? "movie" : "unknown";
  return out;
}

// -------------------------------------------------------------------------------------------------- the search ladder

/** "Mr. Robot: Season 2 Finale" -> "Mr. Robot": everything after the first separator, and every marker, gone. */
export function shortTitle(title) {
  const cut = clean(title).split(/\s*[:|•·»«(\[]\s*|\s+[-–—]\s+/)[0] ?? "";
  const t = trimTitle(clean(stripMarkers(cut)));
  return t.length >= 2 ? t : "";
}

const keyOf = (c) => `${clean(c.title).toLowerCase()}|${c.season ?? ""}|${c.episode ?? ""}`;

/**
 * The titles to try, best first, when the first search finds nothing. Each one is {title, year?, season?, episode?, via}
 * where via says where it came from (shown to the person): "page" (what the page's title says), "short" (the same read
 * another way, or with everything after the first separator cut off), "heading" (og:title or the page's headline), "player" (the text on the
 * player), "address" (the words of the address). Season and episode carry over from the page when a candidate has none.
 * @returns {Array<{ title: string, year?: number, season?: number, episode?: number, imdbId?: string, via: string }>}
 */
export function titleCandidates(meta = {}, page = understandPage(meta)) {
  const sites = siteTokens(meta.siteName, meta.url);
  const out = [];
  const seen = new Set();
  const add = (c, via) => {
    if (!c || !c.title || c.title.length < 2) return;
    // a number is a title when the page gives it a year or an episode (1917, 24, 9-1-1), and else a counter or an error
    if (!/\p{L}/u.test(c.title) && !(/\d/.test(c.title) && (c.year ?? page.year ?? c.season ?? page.season) !== undefined)) return;
    const withNumbers = { title: c.title, ...(c.year ?? page.year ? { year: c.year ?? page.year } : {}), via };
    const season = c.season ?? page.season;
    const episode = c.episode ?? page.episode;
    if (season !== undefined) withNumbers.season = season;
    if (episode !== undefined) withNumbers.episode = episode;
    const k = keyOf(withNumbers);
    if (seen.has(k)) return;
    seen.add(k);
    out.push(withNumbers);
  };
  if (page.title) add({ title: page.title, year: page.year, season: page.season, episode: page.episode }, "page");
  for (const title of page.others ?? []) add({ title }, "short");
  if (page.title) add({ title: shortTitle(page.title) }, "short");
  for (const t of [meta.og, meta.h1, meta.h2]) add(parseTitleText(t, sites), "heading");
  const ov = parseOverlay(meta.overlay, sites);
  for (const title of ov.titles.slice(0, 2)) add({ title, ...(ov.season !== undefined ? { season: ov.season } : {}), ...(ov.episode !== undefined ? { episode: ov.episode } : {}), ...(ov.year ? { year: ov.year } : {}) }, "player");
  const hints = parseUrlHints(meta.url);
  if (hints?.slug) add({ title: hints.slug.replace(/\b\w/g, (c) => c.toUpperCase()) }, "address");
  return out.slice(0, 5);
}
