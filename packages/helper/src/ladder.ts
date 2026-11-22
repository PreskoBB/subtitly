/**
 * The cheapest-path-first ladder for a local file (PLAN.md): every job tries the rungs in order and stops at the
 * first that works. This file only decides the order; jobs.ts runs the rungs.
 *
 *   1. subtitles already in the target language (sidecar file, then embedded text track)  -> use them, cost 0
 *   2. cached result of an earlier run (checked by the engine between rung 2 and 3)
 *   3. subtitles in another language (English first, sidecar before embedded)           -> translate only
 *   4. nothing usable                                                                   -> transcribe + translate
 */
import type { SidecarSubtitle, SubtitleTrack } from "@subtitly/core/node";
import type { Cue } from "@subtitly/core";

export interface LadderFacts {
  targetLang: string;
  sidecars: readonly SidecarSubtitle[];
  tracks: readonly SubtitleTrack[];
  /** Ignore existing target-language subtitles ("make them again"). */
  force?: boolean;
}

export type Rung =
  | { action: "use-sidecar"; sidecar: SidecarSubtitle }
  | { action: "use-embedded"; track: SubtitleTrack }
  | { action: "translate-sidecar"; sidecar: SidecarSubtitle; from: string | undefined }
  | { action: "translate-embedded"; track: SubtitleTrack; from: string | undefined }
  | { action: "transcribe" };

const langRank = (lang: string | undefined): number => (lang === "en" ? 0 : lang ? 1 : 2);

/**
 * Ordered rungs to try. The engine walks the list and falls through to the next rung when a candidate turns out
 * to be unusable (empty, a "forced" file that only holds a few lines). The last rung is always "transcribe".
 */
export function buildLadder(f: LadderFacts): Rung[] {
  const rungs: Rung[] = [];
  const target = f.targetLang;
  const sidecars = f.sidecars.filter((s) => !s.forced);
  const tracks = f.tracks.filter((t) => t.textBased && !t.forced);

  if (!f.force) {
    const sameSidecars = sidecars.filter((s) => s.lang === target).sort((a, b) => Number(a.sdh) - Number(b.sdh) || Number(b.nameMatch) - Number(a.nameMatch));
    for (const sidecar of sameSidecars) rungs.push({ action: "use-sidecar", sidecar });
    const sameTracks = tracks.filter((t) => t.lang === target).sort((a, b) => Number(a.hearingImpaired) - Number(b.hearingImpaired) || Number(b.isDefault) - Number(a.isDefault));
    for (const track of sameTracks) rungs.push({ action: "use-embedded", track });
  }

  // Sources to translate from: anything that is not already the target language.
  type Cand = { rung: Rung; rank: [number, number, number] };
  const cands: Cand[] = [];
  for (const sidecar of sidecars) {
    if (sidecar.lang === target) continue;
    cands.push({ rung: { action: "translate-sidecar", sidecar, from: sidecar.lang }, rank: [langRank(sidecar.lang), 0, Number(sidecar.sdh)] });
  }
  for (const track of tracks) {
    if (track.lang === target) continue;
    cands.push({ rung: { action: "translate-embedded", track, from: track.lang }, rank: [langRank(track.lang), 1, Number(track.hearingImpaired)] });
  }
  cands.sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.rank[2] - b.rank[2]);
  for (const c of cands) rungs.push(c.rung);

  rungs.push({ action: "transcribe" });
  return rungs;
}

/**
 * Guard against "forced subtitles only" files and junk: a track for a film should have at least a couple of
 * lines per minute. Short clips only need a few lines.
 */
export function isPlausibleSubtitle(cues: readonly Cue[], durationSec: number): boolean {
  if (cues.length < 3) return false;
  const minutes = durationSec / 60;
  if (minutes <= 10) return true;
  return cues.length >= Math.min(60, minutes * 1.5);
}
