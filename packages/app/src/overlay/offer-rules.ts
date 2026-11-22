/**
 * When the card comes by itself (the owner, after 0.2.5: "popping up every time is going to be annoying, especially on
 * YouTube, which already has subtitles"). Tray and Home "Get subtitles" never ask these rules.
 *   - music is never offered: a non-browser app that says it plays music (or images). Browsers say "music" for every
 *     video (the spike: Chrome, Edge, Opera and Firefox all report PlaybackType 1 for a <video>), so they are not judged
 *     by it;
 *   - a site or app the person turned off on the card ("Don't offer for YouTube / Firefox") is never offered;
 *   - a video site recognised by the tab title's suffix (" - YouTube", " - Vimeo" ...; never by the address) is offered
 *     only with "Also offer on video sites like YouTube" (off by default);
 *   - only a video at least overlayMinMinutes long (20 by default). The length comes from the session's timeline. A
 *     length the player does not report is waited for a moment (Firefox fills it in a moment after it starts), then the
 *     video is not offered: every browser in the spike reported the length of a normal video (Chrome, Edge, Opera,
 *     Firefox: all of them, in every run), so an unknown length means a live stream or a player without a timeline,
 *     where timed subtitles would not work anyway. A "length" over a day is a live stream too.
 */
import type { SourceKind } from "@subtitly/helper";

export type NotOffered = "music" | "muted" | "site" | "live" | "unknown" | "short";

export interface OfferFacts {
  kind: SourceKind;
  /** the app's name as Subtitly shows it ("Firefox", "Chrome", "vlc" ...) */
  appName: string;
  type?: "unknown" | "music" | "video" | "image";
  /** the session's length in ms (0: the player does not say) */
  endMs: number;
  /** how long it has played since Subtitly started following it */
  playedMs: number;
  /** the video site named by the tab title's suffix, if any */
  site?: string;
  minMinutes: number;
  videoSites: boolean;
  muted: readonly string[];
}

/** how long an unknown length is waited for before the video counts as one without a length */
export const LENGTH_WAIT_MS = 15_000;
const DAY_MS = 24 * 3600_000;

/** Why the card does not come by itself for this video ("wait": not yet decided), or undefined when it comes. */
export function offerRule(x: OfferFacts): NotOffered | "wait" | undefined {
  if (x.kind !== "browser" && (x.type === "music" || x.type === "image")) return "music";
  if (isMuted(x.muted, x.appName) || (x.site && isMuted(x.muted, x.site))) return "muted";
  if (x.site && !x.videoSites) return "site";
  if (x.endMs > DAY_MS) return "live";
  if (!(x.endMs > 0)) return x.playedMs < LENGTH_WAIT_MS ? "wait" : "unknown";
  if (x.endMs < x.minMinutes * 60_000) return "short";
  return undefined;
}

export function isMuted(list: readonly string[], name: string): boolean {
  const n = name.trim().toLowerCase();
  return !!n && list.some((m) => m.trim().toLowerCase() === n);
}

/** What the card's "Don't offer for ..." names: the video site from the tab title, otherwise the app. */
export function muteName(site: string | undefined, appName: string): string {
  return site || appName;
}

/** The list with name added once (Settings keeps at most 50). */
export function withMuted(list: readonly string[], name: string): string[] {
  return isMuted(list, name) ? [...list] : [...list, name.trim()].slice(-50);
}
