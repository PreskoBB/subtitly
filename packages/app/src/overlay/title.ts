/**
 * What a playing video is called, from what the player tells Windows (the page or media title) and, when it could be
 * read, the address in the browser's address bar. The parsing is the browser extension's own (pure JavaScript shared
 * with it: extension/src/lib/pagetitle.js), so a page gives the same title search whichever way it is watched.
 */
import type { TitleGuess } from "@subtitly/helper";
// @ts-ignore: plain JavaScript shared with the browser extension (no type declarations); bundled by esbuild
import { titleCandidates, understandPage } from "../../../extension/src/lib/pagetitle.js";

type Candidate = { title: string; year?: number; season?: number; episode?: number; imdbId?: string; via: string };

/** "youtube.com/watch?v=1" (how address bars show it) -> "https://youtube.com/watch?v=1"; undefined for anything else. */
export function normalizeAddress(raw: string | undefined): string | undefined {
  const v = (raw ?? "").trim();
  if (!v || /\s/.test(v)) return undefined;
  const withScheme = /^[a-z][\w+.-]*:\/\//i.test(v) ? v : `https://${v}`;
  try {
    const u = new URL(withScheme);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    if (!u.hostname.includes(".") && u.hostname !== "localhost") return undefined;
    return u.toString();
  } catch {
    return undefined;
  }
}

/** A page's site as a person knows it ("example.com"), short enough for the card: its end says whose it is, so that stays. */
export function siteName(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    return host.length > 36 ? `…${host.slice(-35)}` : host || undefined;
  } catch {
    return undefined;
  }
}

/** The page name a browser shows for a page it plays, without the bits the browser or the site add. */
function cleanSessionTitle(title: string): string {
  return title
    .replace(/^\(\d+\)\s+/, "") // "(3) Title" unread counts
    .replace(/\s+[-–—]\s+(YouTube|Vimeo|Dailymotion|Twitch)$/i, "")
    .trim();
}

/** Title guesses, best first (the title search tries up to three). */
export function guessTitles(sessionTitle: string, address?: string): TitleGuess[] {
  const title = cleanSessionTitle(sessionTitle);
  const meta: Record<string, unknown> = { title, ...(address ? { url: address } : {}) };
  let list: Candidate[] = [];
  try {
    const page = understandPage(meta);
    list = titleCandidates(meta, page) as Candidate[];
  } catch {
    list = [];
  }
  const out: TitleGuess[] = list
    .filter((c) => typeof c.title === "string" && c.title.trim().length >= 2)
    .map((c) => ({ title: c.title, ...(c.year ? { year: c.year } : {}), ...(c.season !== undefined ? { season: c.season } : {}), ...(c.episode !== undefined ? { episode: c.episode } : {}) }));
  if (!out.length && title.length >= 2) out.push({ title });
  return out.slice(0, 3);
}

// Video platforms: what their tab titles end with, and their addresses. Their videos are not films or series, so the
// subtitle sites' title search would find the wrong thing there; only the page's own captions (the link path) fit.
const PLATFORMS: Array<{ name: string; title: RegExp; host: RegExp }> = [
  { name: "YouTube", title: /\bYouTube( Music)?$/i, host: /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i },
  { name: "Vimeo", title: /\bVimeo$/i, host: /(^|\.)vimeo\.com$/i },
  { name: "Twitch", title: /\bTwitch$/i, host: /(^|\.)twitch\.tv$/i },
  { name: "Dailymotion", title: /\bDailymotion$/i, host: /(^|\.)dailymotion\.com$/i },
  { name: "Facebook", title: /\b(Facebook|Facebook Watch)$/i, host: /(^|\.)(facebook\.com|fb\.watch)$/i },
  { name: "Instagram", title: /\bInstagram$/i, host: /(^|\.)instagram\.com$/i },
  { name: "TikTok", title: /\bTikTok$/i, host: /(^|\.)tiktok\.com$/i },
  { name: "X", title: /\bon X$|\/ X$|\bTwitter$/, host: /(^|\.)(x\.com|twitter\.com)$/i },
  { name: "Reddit", title: /\bReddit$|\br\/\w+$/i, host: /(^|\.)reddit\.com$/i },
  { name: "Kick", title: /\bKick$/, host: /(^|\.)kick\.com$/i },
  { name: "Rumble", title: /\bRumble$/i, host: /(^|\.)rumble\.com$/i },
  { name: "Bilibili", title: /\bbilibili$/i, host: /(^|\.)bilibili\.(com|tv)$/i },
  { name: "Streamable", title: /\bStreamable$/i, host: /(^|\.)streamable\.com$/i },
  { name: "LinkedIn", title: /\bLinkedIn$/i, host: /(^|\.)linkedin\.com$/i },
  { name: "Odysee", title: /\bOdysee$/i, host: /(^|\.)odysee\.com$/i },
];

/** "Video - YouTube — Mozilla Firefox" -> "Video - YouTube": a browser window's title without the browser's own name. */
export function pageTitleOf(windowTitle: string): string {
  return windowTitle
    .replace(/\s+[-–—]\s+(Google Chrome|Chromium|(Mozilla )?Firefox( Private Browsing| Developer Edition| Nightly)?|Opera|Brave|Vivaldi|Yandex|Arc)\s*$/i, "")
    .replace(/(\s+[-–—]\s+[^-–—]*)?\s+[-–—]\s+Microsoft​?\s*Edge\s*$/i, "")
    .trim();
}

/** Which video platform a page is on, from its tab title ("... - YouTube") or its address; undefined for other pages. */
export function platformOf(pageTitle: string | undefined, address?: string): string | undefined {
  let host = "";
  try {
    host = address ? new URL(address).hostname : "";
  } catch {
    host = "";
  }
  const t = (pageTitle ?? "").trim();
  for (const p of PLATFORMS) {
    if (host && p.host.test(host)) return p.name;
    // "Title - YouTube", "Title | Vimeo", "Title on X" (the platform name is the last part of the tab title)
    const tail = t.split(/\s+[-–—|·•]\s+/).pop() ?? "";
    if (t.includes(" ") && (p.title.test(tail) || p.title.test(t)) && tail !== t) return p.name;
    if (p.name === "X" && p.title.test(t)) return p.name;
  }
  // Firefox with more than one profile puts the profile's name after the page's: "Title - YouTube — Original profile"
  // (— Mozilla Firefox). The site is then the part before the last, and only when that part is the site's whole name
  // ("How to use YouTube | Blog" is a blog).
  const parts = t.split(/\s+[-–—|·•]\s+/);
  const before = parts.length >= 3 ? (parts[parts.length - 2] ?? "").toLowerCase() : "";
  if (before) for (const p of PLATFORMS) if (p.name !== "X" && (before === p.name.toLowerCase() || (p.name === "YouTube" && before === "youtube music"))) return p.name;
  return undefined;
}
