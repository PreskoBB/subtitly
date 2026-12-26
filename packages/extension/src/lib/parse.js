// Pure parsers for where a web video keeps its subtitles: HLS and DASH manifests, TTML, YouTube caption lists.
// No browser or Node APIs, so they run in the service worker and in unit tests.

const abs = (u, base) => {
  try {
    return new URL(u, base).href;
  } catch {
    return u;
  }
};

function attrs(s) {
  const out = {};
  const re = /([A-Za-z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let m;
  while ((m = re.exec(s))) out[m[1].toUpperCase()] = m[3] !== undefined ? m[3] : m[2];
  return out;
}

export const isHlsMaster = (text) => /#EXT-X-STREAM-INF|#EXT-X-MEDIA:/.test(text);

/** #EXT-X-MEDIA renditions (audio, subtitles) and #EXT-X-STREAM-INF variants of a master playlist. */
export function parseHlsMaster(text, base) {
  const lines = text.split(/\r?\n/);
  const media = [];
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const l = (lines[i] || "").trim();
    if (l.startsWith("#EXT-X-MEDIA:")) {
      const a = attrs(l.slice("#EXT-X-MEDIA:".length));
      media.push({ type: a.TYPE, group: a["GROUP-ID"], lang: a.LANGUAGE, name: a.NAME, uri: a.URI ? abs(a.URI, base) : undefined, default: a.DEFAULT === "YES", forced: a.FORCED === "YES" });
    } else if (l.startsWith("#EXT-X-STREAM-INF:")) {
      const a = attrs(l.slice("#EXT-X-STREAM-INF:".length));
      let j = i + 1;
      while (j < lines.length && (!(lines[j] || "").trim() || (lines[j] || "").startsWith("#"))) j++;
      variants.push({ bandwidth: Number(a.BANDWIDTH || 0), subs: a.SUBTITLES, audio: a.AUDIO, uri: lines[j] ? abs(lines[j].trim(), base) : undefined });
    }
  }
  return { media, variants };
}

/** Segments of a media playlist with their start time in seconds. */
export function parseHlsMedia(text, base) {
  const segments = [];
  let start = 0;
  let dur = 0;
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim();
    if (l.startsWith("#EXTINF:")) dur = Number.parseFloat(l.slice(8)) || 0;
    else if (l && !l.startsWith("#")) {
      segments.push({ uri: abs(l, base), duration: dur, start });
      start += dur;
      dur = 0;
    }
  }
  return { segments, endlist: /#EXT-X-ENDLIST/.test(text) };
}

const xmlAttrs = (tag) => {
  const out = {};
  const re = /([A-Za-z:]+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(tag))) out[m[1]] = m[2];
  return out;
};

const isoSeconds = (s) => {
  const m = /^P(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)$/.exec(s || "");
  return m ? Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0) : 0;
};

/** Text adaptation sets of a DASH manifest: language and the list of subtitle file / segment URLs. */
export function parseMpdText(text, base) {
  const out = [];
  const total = isoSeconds((/mediaPresentationDuration="([^"]+)"/.exec(text) || [])[1]);
  for (const set of text.match(/<AdaptationSet\b[\s\S]*?<\/AdaptationSet>/g) || []) {
    const a = xmlAttrs(set.slice(0, set.indexOf(">") + 1));
    const looksText = /text/.test(a.contentType || "") || /vtt|ttml|stpp|subtitle/i.test(a.mimeType || "") || /<Representation\b[^>]*(?:ttml|vtt|stpp)/i.test(set);
    if (!looksText) continue;
    for (const rep of set.match(/<Representation\b[\s\S]*?(?:<\/Representation>|\/>)/g) || []) {
      const r = xmlAttrs(rep.slice(0, rep.indexOf(">") + 1));
      const mime = r.mimeType || a.mimeType || "";
      const baseUrl = (/<BaseURL>([^<]+)<\/BaseURL>/.exec(rep) || /<BaseURL>([^<]+)<\/BaseURL>/.exec(set) || [])[1];
      let urls = [];
      const tpl = /<SegmentTemplate\b[^>]*>/.exec(rep + set);
      if (tpl) {
        const t = xmlAttrs(tpl[0]);
        const dur = Number(t.duration || 0) / Number(t.timescale || 1);
        const first = Number(t.startNumber || 1);
        if (t.media && dur > 0 && total > 0) {
          const n = Math.min(2000, Math.ceil(total / dur));
          for (let i = 0; i < n; i++) urls.push(abs(t.media.replace(/\$RepresentationID\$/g, r.id || "").replace(/\$Number\$/g, String(first + i)), base));
        } else if (t.media && !t.media.includes("$")) urls = [abs(t.media, base)];
      } else if (baseUrl) urls = [abs(baseUrl, base)];
      if (urls.length) out.push({ lang: a.lang || r.lang || "", mime, urls, label: a.label || "" });
    }
  }
  return out;
}

const clock = (s) => {
  const t = (s || "").trim();
  let m = /^(\d+):(\d{2}):(\d{2})(?:[.,](\d+))?$/.exec(t);
  if (m) return Math.round((Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 + Number(`0.${m[4] || 0}`) * 1000);
  m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(t);
  if (m) return Math.round(Number(m[1]) * { ms: 1, s: 1000, m: 60000, h: 3600000, undefined: 1000 }[m[2]]);
  return NaN;
};

const unescapeXml = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** TTML / DFXP / IMSC text: <p begin end>line<br/>line</p>. */
export function parseTtml(text) {
  const cues = [];
  for (const m of text.matchAll(/<p\b([^>]*)>([\s\S]*?)<\/p>/g)) {
    const a = xmlAttrs(m[1] || "");
    const start = clock(a.begin);
    const end = Number.isNaN(clock(a.end)) && !Number.isNaN(clock(a.dur)) ? start + clock(a.dur) : clock(a.end);
    if (Number.isNaN(start) || Number.isNaN(end) || end <= start) continue;
    const body = unescapeXml((m[2] || "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "")).replace(/[ \t]+\n/g, "\n").trim();
    if (body) cues.push({ id: cues.length + 1, start, end, text: body });
  }
  return cues;
}

/** The balanced {...} that follows a marker such as `ytInitialPlayerResponse = `. */
export function extractJsonAfter(html, marker) {
  const at = html.indexOf(marker);
  if (at < 0) return undefined;
  let i = html.indexOf("{", at + marker.length);
  if (i < 0) return undefined;
  const start = i;
  let depth = 0;
  let inStr = false;
  for (; i < html.length; i++) {
    const c = html[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      try {
        return JSON.parse(html.slice(start, i + 1));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/** Caption tracks of a YouTube watch page: manual ones and automatic ("asr") ones. */
export function parseYoutubeCaptionTracks(html) {
  const data = extractJsonAfter(html, "ytInitialPlayerResponse =") || extractJsonAfter(html, "ytInitialPlayerResponse=");
  const tracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  if (!Array.isArray(tracks)) return [];
  return tracks
    .filter((t) => t && typeof t.baseUrl === "string")
    .map((t) => ({ lang: t.languageCode || "", name: t.name?.simpleText || t.name?.runs?.[0]?.text || "", baseUrl: t.baseUrl, auto: t.kind === "asr" }));
}

/** YouTube json3 captions -> cues. Automatic captions roll (each line stays up while the next one is typed): a line ends where the next begins. */
export function parseJson3(json) {
  const cues = [];
  for (const e of json?.events || []) {
    if (!Array.isArray(e.segs) || typeof e.tStartMs !== "number" || e.aAppend) continue;
    const text = e.segs.map((s) => s.utf8 || "").join("").replace(/\n+/g, "\n").trim();
    if (!text) continue;
    const end = e.tStartMs + (e.dDurationMs || 2000);
    cues.push({ id: cues.length + 1, start: e.tStartMs, end, text });
  }
  for (let i = 0; i + 1 < cues.length; i++) if (cues[i].end > cues[i + 1].start && cues[i + 1].start > cues[i].start) cues[i].end = cues[i + 1].start;
  return cues;
}

/** An address with one query parameter set (added or replaced). */
export function withParam(url, key, value) {
  try {
    const u = new URL(url);
    u.searchParams.set(key, value);
    return u.href;
  } catch {
    return url;
  }
}

/**
 * A caption track's own address plus what the player's own caption request carried and the track's address lacks (the
 * token YouTube now asks for, made by its player for this video): only for the same video on the same site.
 */
export function withTokenOf(trackUrl, playerUrl) {
  try {
    const a = new URL(trackUrl);
    const b = new URL(playerUrl);
    if (a.origin !== b.origin || !a.searchParams.get("v") || a.searchParams.get("v") !== b.searchParams.get("v") || !b.searchParams.get("pot")) return "";
    for (const [k, v] of b.searchParams) if (!a.searchParams.has(k) && !["lang", "name", "kind", "tlang", "fmt"].includes(k)) a.searchParams.set(k, v);
    return a.href;
  } catch {
    return "";
  }
}

export const norm = (l) => (l || "").toLowerCase().split(/[-_]/)[0];

/**
 * Cheapest first (same ladder as the app): real subtitles in the target language, real subtitles in another language
 * (English first), automatic captions. null = nothing usable, the audio has to be listened to.
 */
export function pickSource(cands, target) {
  const t = norm(target);
  const manual = cands.filter((c) => !c.auto);
  const same = manual.find((c) => norm(c.lang) === t);
  if (same) return { cand: same, translate: false };
  const other = manual.find((c) => norm(c.lang) === "en") || manual.find((c) => norm(c.lang)) || manual[0];
  if (other) return { cand: other, translate: true };
  const autos = cands.filter((c) => c.auto);
  const auto = autos.find((c) => norm(c.lang) === t) || autos[0];
  if (auto) return { cand: auto, translate: norm(auto.lang) !== t };
  return null;
}

/** A stable id for a subtitle source, the same on every look at the same page (the version picker names sources by it). */
export function candidateId(c) {
  return c.kind === "track" ? `track:${c.frameId}:${c.videoId}:${c.index}` : `${c.kind}:${c.url}`;
}

/** The source the person picked by id, with whether it must be translated; null when the page no longer offers it. */
export function pickById(cands, id, target) {
  const cand = cands.find((c) => candidateId(c) === id);
  return cand ? { cand, translate: norm(cand.lang) !== norm(target) } : null;
}

/** Two lines from the middle of the subtitles, so a version can be judged at a glance. */
export function previewOf(cues) {
  if (!cues.length) return "";
  const sorted = [...cues].sort((a, b) => a.start - b.start);
  const from = Math.max(0, Math.floor(sorted.length / 2));
  return sorted
    .slice(from, from + 3)
    .flatMap((c) => String(c.text).split("\n"))
    .map((l) => l.replace(/<[^>]+>/g, "").trim())
    .filter(Boolean)
    .slice(0, 2)
    .join("\n");
}

// ISO 639-1, and the three-letter codes subtitle files are named with
const LANG_2 = new Set("aa ab af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu".split(" "));
const LANG_3 = new Set("eng bul spa fra fre deu ger ita por rus ukr pol ces cze slk slo ron rum hun ell gre tur nld dut swe nor dan fin jpn kor zho chi ara heb hin tha vie ind srp hrv slv est lav lit kaz cat isl fas per msa may".split(" "));

/**
 * A language hint from a file name such as film.en.vtt, film_bg.srt, subtitles-eng.vtt. Only a real language code
 * counts: "film.asr.srt" (automatic speech recognition), "film.auto.vtt" or "film.new.srt" name no language (BUG-211).
 */
export function guessLangFromUrl(url) {
  const name = (url.split("?")[0] || "").split("/").pop() || "";
  const m = /[._-]([a-z]{2,3})(-[A-Za-z]{2})?\.(?:vtt|srt|ttml|dfxp|xml)$/i.exec(name);
  if (!m) return "";
  const code = m[1].toLowerCase();
  return LANG_2.has(code) || LANG_3.has(code) ? `${code}${(m[2] || "").toLowerCase()}` : "";
}

/** A file named as automatic captions (film.asr.srt, film.auto.vtt): ranked after captions a person wrote. */
export function isAutoCaptionName(url) {
  const name = (url.split("?")[0] || "").split("/").pop() || "";
  return /[._-](?:asr|auto|autogen(?:erated)?)[._-]/i.test(name);
}

/**
 * Not subtitles: a file whose lines are addresses or picture names (the thumbnail strip of a player's seek bar is a
 * WebVTT file too: "film_000240.jpg#xywh=0,0,160,90"). BUG-212.
 */
export function isPictureTrack(cues) {
  if (!cues || cues.length === 0) return false;
  const pictures = cues.filter((c) => /^(?:https?:\/\/\S+|\S+\.(?:jpe?g|png|webp|gif|bmp)(?:[#?]\S*)?)$/i.test(String(c.text || "").trim())).length;
  return pictures / cues.length >= 0.8;
}

/**
 * Captions typed live roll: every line stays up while the next ones come, and shown together they fill the picture. Such
 * a track is cut to one line at a time; a few overlaps in a film (a sign, two speakers) stay.
 */
export function unrollCues(cues) {
  const over = (i) => i + 1 < cues.length && cues[i].end > cues[i + 1].start && cues[i + 1].start > cues[i].start;
  const n = cues.filter((_c, i) => over(i)).length;
  if (cues.length < 10 || n / cues.length <= 0.4) return cues;
  return cues.map((c, i) => (over(i) ? { ...c, end: cues[i + 1].start } : c));
}

/** The cues on screen at time t (ms), first one first: two people talking at once are two cues. Cues are sorted by start. */
export function cuesAt(cues, t) {
  let lo = 0;
  let hi = cues.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= t) lo = mid + 1;
    else hi = mid;
  }
  const out = [];
  for (let i = lo - 1; i >= 0 && i >= lo - 8; i--) if (cues[i].end > t) out.unshift(cues[i]);
  return out.slice(-3);
}
