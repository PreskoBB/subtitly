import { decodeSubtitleBytes, parseSubtitles } from "../formats/index.js";
import { stripAssTags } from "../formats/text.js";
import type { Cue } from "../types.js";
import { parseReleaseName } from "./filename.js";
import type { DownloadedFile, ParsedName } from "./types.js";

/**
 * Getting from "bytes a source gave us" to "one subtitle file". Sources send
 * plain .srt, .gz, .zip or .rar (and sometimes .7z). ZIP and gzip are read here
 * with the platform's DecompressionStream, so this works in a browser too;
 * RAR/7z need an external extractor (Node supplies one in node/find.ts).
 */

export type ArchiveKind = "zip" | "gzip" | "rar" | "7z" | "text";

export interface ArchiveEntry {
  name: string;
  data: Uint8Array;
}

/** Extracts every file of a RAR/7z archive. Supplied by the host (bsdtar, 7-Zip, unrar...). */
export type ExternalExtractor = (bytes: Uint8Array, kind: "rar" | "7z", fileNameHint?: string) => Promise<ArchiveEntry[]>;

export function sniffArchive(bytes: Uint8Array): ArchiveKind {
  const b = bytes;
  if (b[0] === 0x50 && b[1] === 0x4b && (b[2] === 3 || b[2] === 5 || b[2] === 7)) return "zip";
  if (b[0] === 0x1f && b[1] === 0x8b) return "gzip";
  if (b[0] === 0x52 && b[1] === 0x61 && b[2] === 0x72 && b[3] === 0x21) return "rar";
  if (b[0] === 0x37 && b[1] === 0x7a && b[2] === 0xbc && b[3] === 0xaf) return "7z";
  return "text";
}

async function inflate(data: Uint8Array, format: "deflate-raw" | "gzip"): Promise<Uint8Array> {
  const stream = new Blob([data.slice()]).stream().pipeThrough(new DecompressionStream(format));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  return inflate(bytes, "gzip");
}

const MAX_ENTRY = 24 * 1024 * 1024;

/** Read the files of a ZIP (stored or deflate; no ZIP64, no encryption). */
export async function readZip(bytes: Uint8Array): Promise<ArchiveEntry[]> {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a ZIP archive (no end-of-directory record)");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const out: ArchiveEntry[] = [];
  for (let k = 0; k < count; k++) {
    if (p + 46 > bytes.length || dv.getUint32(p, true) !== 0x02014b50) break;
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    const compSize = dv.getUint32(p + 20, true);
    const size = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const nameBytes = bytes.subarray(p + 46, p + 46 + nameLen);
    const name = new TextDecoder(flags & 0x800 ? "utf-8" : "latin1").decode(nameBytes);
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/") || size > MAX_ENTRY || (flags & 1) !== 0) continue;
    if (local + 30 > bytes.length || dv.getUint32(local, true) !== 0x04034b50) continue;
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const comp = bytes.subarray(start, start + compSize);
    try {
      if (method === 0) out.push({ name, data: comp.slice() });
      else if (method === 8) out.push({ name, data: await inflate(comp, "deflate-raw") });
    } catch {
      /* damaged entry: skip it */
    }
  }
  return out;
}

const SUB_EXT = /\.(srt|vtt|ass|ssa|sub)$/i;
export function isSubtitleName(name: string): boolean {
  return SUB_EXT.test(name) && !/(^|[/\\])(__MACOSX|\.)/.test(name) && !/(^|[/\\])\._/.test(name);
}

/** Turn a downloaded file into the subtitle files inside it. */
export async function unpackSubtitleFiles(file: DownloadedFile, extract?: ExternalExtractor): Promise<ArchiveEntry[]> {
  let bytes = file.bytes;
  let kind = sniffArchive(bytes);
  let name = file.fileName ?? "subtitle.srt";
  if (kind === "gzip") {
    bytes = await gunzip(bytes);
    name = name.replace(/\.gz$/i, "") || "subtitle.srt";
    kind = sniffArchive(bytes);
  }
  if (kind === "zip") return (await readZip(bytes)).filter((e) => isSubtitleName(e.name));
  if (kind === "rar" || kind === "7z") {
    if (!extract) throw new Error(`the subtitle comes in a ${kind.toUpperCase()} archive and no extractor is available on this host`);
    return (await extract(bytes, kind, name)).filter((e) => isSubtitleName(e.name));
  }
  return [{ name: isSubtitleName(name) ? name : `${name}.srt`, data: bytes }];
}

export interface EntryWanted {
  season?: number;
  episode?: number;
  release?: ParsedName;
  /** ISO 639-1; entries named for another language lose. */
  lang?: string;
}

function entryScore(e: ArchiveEntry, w: EntryWanted): number {
  const p = parseReleaseName(e.name);
  let s = 0;
  if (w.episode !== undefined) {
    if (p.episode === w.episode && (w.season === undefined || p.season === undefined || p.season === w.season)) s += 100;
    else if (p.episode !== undefined) s -= 100;
  }
  if (w.release?.group && p.group && w.release.group.toLowerCase() === p.group.toLowerCase()) s += 20;
  if (w.release?.source && p.source === w.release.source) s += 8;
  if (w.release?.resolution && p.resolution === w.release.resolution) s += 4;
  if (w.lang) {
    if (p.langTags.length && !p.langTags.includes(w.lang)) s -= 30;
    else if (p.langTags.includes(w.lang)) s += 10;
  }
  if (/\.srt$/i.test(e.name)) s += 3;
  if (/\.sub$/i.test(e.name)) s -= 4;
  if (/\b(sdh|hi|forced|commentary)\b/i.test(e.name)) s -= 5;
  return s + Math.min(2, e.data.length / 100000);
}

/** The best file of an archive for this video (episode number first, then release match). */
export function pickEntry(entries: readonly ArchiveEntry[], w: EntryWanted): ArchiveEntry | undefined {
  let best: ArchiveEntry | undefined;
  let bestScore = -Infinity;
  for (const e of entries) {
    const s = entryScore(e, w);
    if (s > bestScore) {
      best = e;
      bestScore = s;
    }
  }
  return best;
}

/** Minimal ASS/SSA reader: Dialogue lines to cues (styles and drawing commands ignored). */
export function parseAss(text: string): Cue[] {
  let tIdx = 9;
  let sIdx = 1;
  let eIdx = 2;
  const cues: Cue[] = [];
  const toMs = (s: string): number => {
    const m = /^(\d+):(\d{2}):(\d{2})[.](\d{1,3})$/.exec(s.trim());
    if (!m) return NaN;
    const frac = m[4]!.length === 3 ? Number(m[4]) : Number(m[4]) * (m[4]!.length === 2 ? 10 : 100);
    return ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + frac;
  };
  for (const line of text.split(/\r?\n/)) {
    if (/^Format:/i.test(line) && /\bText\b/i.test(line)) {
      const cols = line.slice(7).split(",").map((c) => c.trim().toLowerCase());
      tIdx = cols.indexOf("text");
      sIdx = cols.indexOf("start");
      eIdx = cols.indexOf("end");
      continue;
    }
    if (!/^Dialogue:/i.test(line)) continue;
    const parts = line.slice(9).split(",");
    const textPart = parts.slice(tIdx).join(",");
    const start = toMs(parts[sIdx] ?? "");
    const end = toMs(parts[eIdx] ?? "");
    const clean = stripAssTags(textPart).replace(/\{[^}]*\}/g, "").trim();
    if (!Number.isFinite(start) || !Number.isFinite(end) || !clean || /^m\s+-?\d/.test(clean)) continue;
    cues.push({ id: 0, start, end, text: clean });
  }
  cues.sort((a, b) => a.start - b.start);
  return cues.map((c, i) => ({ ...c, id: i + 1 }));
}

/** MicroDVD (.sub text): `{start frame}{end frame}Text|Second line`; the frame rate comes from a `{1}{1}23.976` header or the fallback. */
export function parseMicroDvd(text: string, fallbackFps = 23.976): Cue[] {
  let fps = fallbackFps;
  const cues: Cue[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\{(\d+)\}\{(\d+)\}(.*)$/.exec(line.trim());
    if (!m) continue;
    const a = Number(m[1]);
    const b = Number(m[2]);
    const body = m[3] ?? "";
    if (a <= 1 && b <= 1 && /^\d+(\.\d+)?$/.test(body.trim())) {
      fps = Number(body) > 5 ? Number(body) : fps;
      continue;
    }
    const clean = body.replace(/\{[^}]*\}/g, "").replace(/\|/g, "\n").trim();
    if (clean) cues.push({ id: 0, start: Math.round((a / fps) * 1000), end: Math.round((b / fps) * 1000), text: clean });
  }
  return cues.map((c, i) => ({ ...c, id: i + 1 }));
}

/** Decode and parse one subtitle file (SRT, WebVTT, ASS/SSA). `encodingHint` is used only for non-UTF-8, non-Cyrillic 8-bit files. */
export function parseSubtitleFile(entry: ArchiveEntry, encodingHint?: string, fps?: number): { cues: Cue[]; text: string } {
  let text = decodeSubtitleBytes(entry.data);
  const hint = encodingHint?.toLowerCase();
  if (hint && !/^(utf-?8|ascii|us-ascii)$/.test(hint) && /�|[À-ÿ]{3}/.test(text)) {
    try {
      text = new TextDecoder(hint.replace(/^cp/, "windows-")).decode(entry.data);
    } catch {
      /* unknown label: keep the sniffed decoding */
    }
  }
  let cues: Cue[];
  if (/^\s*\{\d+\}\{\d+\}/.test(text)) cues = parseMicroDvd(text, fps);
  else if (/\.(ass|ssa)$/i.test(entry.name) || /^\s*\[Script Info\]/i.test(text)) cues = parseAss(text);
  else cues = /\.sub$/i.test(entry.name) ? [] : parseSubtitles(text, entry.name);
  return { cues, text };
}
