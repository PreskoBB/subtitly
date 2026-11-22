import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { languageName, normalizeLangCode } from "../lang.js";
import type { RankedCandidate } from "../search/rank.js";
import { defaultProviders, searchSubtitles } from "../search/search.js";
import { type FindResult, defaultOutputPath, describeVideo, findSubtitles } from "./find.js";

export const FIND_HELP = `  subtitly find <video> --lang <code>          look for an existing human-made subtitle by file hash and name, clean and sync it
      --source-langs en,original   languages worth translating from if the target has none (default en,original)
      --out <file>      where to save (default: <video name>.<lang>.srt next to the video)
      --no-save         search and report only; do not write the .srt
      --list            search only: list the ranked candidates, download nothing
      --no-sync         skip syncing to the audio
      --strip-hi        remove [sound descriptions] and NAME: labels
      --imdb <ttid>     use this IMDb id instead of looking the title up
      --max-downloads <n>  files to try while looking for one that works (default 4)
      --json <file>     write the full result as JSON
      --workdir <dir>   temporary files (RAR extraction)`;

interface Io {
  log: (s: string) => void;
  usage: (message: string) => Error;
}

const fmtS = (ms: number): string => `${ms >= 0 ? "+" : "-"}${(Math.abs(ms) / 1000).toFixed(2)} s`;

function describeCandidate(c: RankedCandidate, i: number): string {
  const flags = [c.fingerprintMatch ? "HASH" : c.idMatch ? "id" : "name", c.hearingImpaired ? "HI" : "", c.machineTranslated ? "machine" : ""].filter(Boolean).join(",");
  return `  ${String(i + 1).padStart(2)}. [${c.tier}] ${(c.lang ?? "??").padEnd(3)} ${c.providerName} | ${c.name.slice(0, 74)}\n      ${flags}; release match ${c.releaseMatch}${c.reasons.length ? `; ${c.reasons.join("; ")}` : ""}\n      ${c.pageUrl ?? c.downloadUrl}`;
}

function summary(r: FindResult, io: Io): void {
  const v = r.video;
  const p = v.parsed;
  io.log(`Video      ${v.name}  (${(v.sizeBytes / 1e6).toFixed(1)} MB${v.durationSec ? `, ${(v.durationSec / 60).toFixed(1)} min` : ""}${v.fps ? `, ${v.fps} fps` : ""})`);
  io.log(`Hash       ${v.hash ?? "none (file too small for a movie hash)"}`);
  io.log(
    `Name       "${p.title}"${p.year ? ` (${p.year})` : ""}${p.season !== undefined ? ` S${String(p.season).padStart(2, "0")}${p.episode !== undefined ? `E${String(p.episode).padStart(2, "0")}` : ""}` : ""}  ${[p.resolution, p.source, p.codec, p.group ? `group ${p.group}` : ""].filter(Boolean).join(" ")}${p.reliable ? "" : "  (name says little)"}`,
  );
  const id = r.search.identity;
  io.log(`Identity   ${id.imdbId ? `${id.imdbId} "${id.title ?? ""}"${id.year ? ` (${id.year})` : ""} via ${id.via}` : "not identified"}${id.originalLang ? `; original language ${languageName(id.originalLang)}` : ""}${id.conflict ? `; WARNING ${id.conflict}` : ""}`);
  io.log(`Languages  target ${languageName(r.search.targetLang)}; also searched: ${r.search.wantedLangs.slice(1).map(languageName).join(", ") || "none"}`);
  io.log(`Searched   ${r.searchedAt}`);
  io.log("Sources");
  for (const rep of r.search.reports) io.log(`  ${rep.status.padEnd(8)} ${String(rep.count).padStart(4)} files  ${String(rep.ms).padStart(5)} ms  ${rep.name}${rep.detail ? `  (${rep.detail})` : ""}`);
}

export async function runFindCommand(args: string[], io: Io): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      lang: { type: "string" },
      "source-langs": { type: "string" },
      out: { type: "string" },
      "no-save": { type: "boolean" },
      list: { type: "boolean" },
      "no-sync": { type: "boolean" },
      "strip-hi": { type: "boolean" },
      imdb: { type: "string" },
      "max-downloads": { type: "string" },
      json: { type: "string" },
      workdir: { type: "string" },
      "user-agent": { type: "string" },
    },
  });
  const video = positionals[0];
  if (!video) throw io.usage("find needs a video file");
  if (!values.lang) throw io.usage("find needs --lang <code> (the subtitle language you want, for example --lang es)");
  const lang = normalizeLangCode(values.lang);
  if (!lang) throw io.usage(`unknown language "${values.lang}"`);
  const sourceLangs = values["source-langs"]?.split(",").map((s) => (s === "original" ? s : (normalizeLangCode(s) ?? s)));
  const path = resolve(video);
  const common = {
    targetLang: lang,
    ...(sourceLangs ? { sourceLangs } : {}),
    ...(values["user-agent"] ? { userAgent: values["user-agent"] } : {}),
    onProgress: (m: string) => io.log(`... ${m}`),
  };

  if (values.list) {
    const facts = await describeVideo(path);
    const res = await searchSubtitles(
      { fileName: facts.name, release: facts.parsed, ...(facts.hash ? { hash: facts.hash } : {}), size: facts.sizeBytes, ...(facts.parsed.reliable ? { title: facts.parsed.title } : {}), ...(facts.parsed.year ? { year: facts.parsed.year } : {}), ...(facts.parsed.season !== undefined ? { season: facts.parsed.season } : {}), ...(facts.parsed.episode !== undefined ? { episode: facts.parsed.episode } : {}), ...(values.imdb ? { imdbId: values.imdb } : {}) },
      { ...common, providers: defaultProviders() },
    );
    summary({ searchedAt: res.searchedAt, outcome: res.outcome, video: facts, search: res, tried: [] }, io);
    io.log(`Outcome    ${res.outcome}; ${res.candidates.length} candidates`);
    res.candidates.slice(0, 20).forEach((c, i) => io.log(describeCandidate(c, i)));
    return;
  }

  const result = await findSubtitles(path, {
    ...common,
    ...(values["no-sync"] ? { sync: false } : {}),
    ...(values["strip-hi"] ? { stripHearingImpaired: true } : {}),
    ...(values["max-downloads"] ? { maxDownloads: Number(values["max-downloads"]) } : {}),
    ...(values.workdir ? { workDir: resolve(values.workdir) } : {}),
    ...(values.imdb ? { hints: { imdbId: values.imdb } } : {}),
  });
  summary(result, io);
  io.log(`Outcome    ${result.outcome}; ${result.search.candidates.length} candidates`);
  result.search.candidates.slice(0, 6).forEach((c, i) => io.log(describeCandidate(c, i)));
  for (const t of result.tried.filter((x) => !x.ok)) io.log(`  skipped  ${t.provider}: ${t.name.slice(0, 60)} - ${t.reason}`);

  const best = result.best;
  if (!best) {
    io.log(
      result.outcome === "sources-unavailable"
        ? "Nothing found: every source failed or timed out. Try again later."
        : result.outcome === "no-usable-file"
          ? "Nothing usable: candidates were found but none could be downloaded and read."
          : `Nothing found for ${languageName(lang)} (or the fallback languages). Searched at ${result.searchedAt}; search again later.`,
    );
  } else {
    io.log("");
    io.log(`Chosen     ${best.source.providerName}  ${best.source.name}`);
    io.log(`           ${best.source.pageUrl ?? best.source.downloadUrl}${best.source.uploader ? `  (uploader ${best.source.uploader})` : ""}`);
    io.log(`Language   ${languageName(best.lang)} (${best.languageMeasured ? "measured from the text" : "as labelled by the source"})${best.needsTranslation ? `  -> NEEDS TRANSLATION to ${languageName(lang)}` : ""}`);
    io.log(`Cleaned    ${best.clean.junkLines} advert/credit lines, ${best.clean.hearingImpairedLines} hearing-impaired lines, ${best.clean.droppedCues} cues dropped; ${best.cues.length} cues left`);
    if (best.sync) {
      const e = best.sync.estimate;
      io.log(
        `Sync       ${best.sync.alreadyInSync ? "already in sync" : best.sync.applied ? "corrected" : "NOT applied"}: shift ${fmtS(e.offsetMs)}, stretch ${e.ratio.toFixed(5)} (${e.ratioLabel}); confidence ${e.confidence.toFixed(2)} ${e.level} (corr ${e.correlation.toFixed(2)}, z ${e.z.toFixed(1)}, windows agree ${(e.consistency * 100).toFixed(0)}%); ${(best.sync.analysisMs / 1000).toFixed(1)} s on ${(best.sync.analysedSec / 60).toFixed(1)} min of audio`,
      );
    } else io.log(`Sync       skipped: ${best.syncSkipped}`);
    if (best.timingUncertain) io.log("           TIMING UNCERTAIN: could not be confirmed against the audio.");
    if (best.coverage !== undefined && (best.coverage < 0.6 || best.coverage > 1.15)) io.log(`           note: the subtitle ends at ${(best.coverage * 100).toFixed(0)}% of the video length (partial file or other cut?)`);
    if (!values["no-save"]) {
      const out = resolve(values.out ?? defaultOutputPath(path, best.lang));
      await mkdir(dirname(out), { recursive: true });
      await writeFile(out, best.srt, "utf8");
      io.log(`Saved      ${out}`);
    }
  }
  if (values.json) {
    const slim = { ...result, best: result.best ? { ...result.best, srt: undefined, cues: result.best.cues.length } : undefined };
    await writeFile(resolve(values.json), JSON.stringify(slim, null, 2), "utf8");
    io.log(`JSON       ${resolve(values.json)}`);
  }
}
