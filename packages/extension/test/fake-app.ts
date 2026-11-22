/**
 * A real Subtitly helper (the app's engine and its HTTP API) running on stand-ins, for the extension tests: the model
 * calls and the subtitle sites are replaced by local fakes, so nothing is ever spent and no network is touched. The
 * browser-specific tests (Edge) point the extension at it.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Cue } from "@subtitly/core";
import type { FindByTitleOptions, FindByTitleResult, TitleFound, TitleQuery } from "@subtitly/core/node";
import { BG_WORDS, EN_WORDS, speechCues } from "./episodes.js";
import { type EngineDeps, type HelperHandle, type TitleSearchDeps, createRealDeps, startHelper } from "@subtitly/helper";

export interface FakeApp {
  helper: HelperHandle;
  port: number;
  /** What the app was asked to translate (the model call itself is a stand-in). */
  translateCalls: { from: string | undefined; to: string; n: number }[];
  /** What the subtitle sites (a stand-in) were asked. */
  titleCalls: { q: TitleQuery; o: FindByTitleOptions }[];
  transcribeCalls: number[];
  /** What the app was asked to listen to: the stream address and the request headers the extension passed ("Name: value" per line). */
  streamCalls: { url: string; headers: string | undefined }[];
  setTitleMode(mode: "nothing" | "found"): void;
  /** In "found" mode, only searches whose title passes this have results (the others find nothing): tests the title fallback chain. */
  setTitleMatcher(fn: ((title: string) => boolean) | null): void;
  /** How many candidates the sites have (3 by default; more are Bulgarian and English variants): tests the "Show all (N)" list. */
  setCandidateCount(n: number): void;
  /** The sites hold forty minutes of this episode (Bulgarian and English files): what a page's own track is checked against. null: the short stand-ins. */
  setSitesEpisode(episode: number | null): void;
  /** The stream's sound (a stand-in) speaks the sites' dialogue this many ms later than the subtitle files; null: the stream cannot be read. */
  setStreamShift(ms: number | null): void;
  /** The windows of the stream's audio the app was asked to listen to. */
  streamSyncCalls: { url: string; headers: string | undefined; startSec: number }[];
  /** What the extension asked the app to read of a platform's own captions (yt-dlp, a stand-in here). */
  pageTrackCalls: { url: string; key: string; auto: boolean }[];
  /** Browsers the window asked to open (never really started in the tests). */
  opened: { browser: string; url: string }[];
  stop(): Promise<void>;
}

const bgLines = (tag: string): Cue[] => Array.from({ length: 40 }, (_, i) => ({ id: i + 1, start: i * 3000, end: i * 3000 + 2500, text: `${tag}: Здравей, Елиът, къде беше цяла нощ? ${i}\nЧакам те тук от часове` }));

const fakeCands = [
  { id: "a", provider: "sab-bz", providerName: "Subs.Sab.bz", lang: "bg", name: "Mr. Robot - 02x08", downloads: 12124, episode: 8 as number | undefined },
  { id: "b", provider: "subsunacs", providerName: "Subsunacs", lang: "bg", name: "Mr. Robot - 02 - Complete Season", downloads: 7185, episode: undefined as number | undefined },
  { id: "c", provider: "opensubtitles-legacy", providerName: "OpenSubtitles", lang: "en", name: "Mr.Robot.S02E08.HDTV.x264-FLEET.srt", downloads: 8662, episode: 8 as number | undefined },
];

/** Module level because the stand-in files are built by a plain function; one fake app lives in a test process. */
let sitesEpisode: number | null = null;

function fakeFound(c: (typeof fakeCands)[number], o: FindByTitleOptions, target: string): TitleFound {
  const cues = sitesEpisode !== null ? speechCues(sitesEpisode, c.lang === "en" ? EN_WORDS : BG_WORDS, c.id === "a" ? 0 : c.id === "b" ? 700 : 2200) : c.lang === "en" ? Array.from({ length: 40 }, (_, i) => ({ id: i + 1, start: i * 3000, end: i * 3000 + 2500, text: `English line number ${i} of the episode\nand a second line` })) : bgLines(c.id);
  const withRef = Boolean(o.reference?.length);
  return {
    key: `${c.provider}:${c.id}`,
    candidate: { ...c, fingerprintMatch: false, idMatch: true, hearingImpaired: false, machineTranslated: false, score: 1, releaseMatch: 0, tier: "target", sourceRank: -1, reasons: [], downloadUrl: "x" },
    source: { provider: c.provider, providerName: c.providerName, name: c.name, downloadUrl: "x", pageUrl: `https://subs.example/${c.id}` },
    lang: c.lang,
    languageMeasured: true,
    needsTranslation: c.lang !== target,
    cues,
    srt: "",
    clean: {},
    timingUncertain: !withRef,
    timingBasis: withRef ? "reference" : "none",
    coverageOk: true,
    ...(withRef ? { sync: { applied: true, alreadyInSync: false, estimate: { offsetMs: 3200, ratio: 1, confidence: 0.9 } } } : {}),
  } as unknown as TitleFound;
}

export interface FakeAppOptions {
  /** What the stand-in translation returns (default: every line prefixed with "Превод: "). */
  translate?: (cues: Cue[], to: string) => Cue[];
  /** The captions a video platform keeps for a page (the app reads them with yt-dlp): page address -> tracks. */
  pageTracks?: Record<string, { subtitles: Record<string, Cue[]>; auto: Record<string, Cue[]> }>;
  /** The browsers of the PC as the wizard lists them (no registry is read). */
  browsers?: import("@subtitly/helper").BrowserInfo[];
  /** The extension folder the app ships (the stable copy is made from it). */
  extensionDir?: string;
}

export async function startFakeApp(dir: string, port: number, opts: FakeAppOptions = {}): Promise<FakeApp> {
  const translateCalls: FakeApp["translateCalls"] = [];
  const titleCalls: FakeApp["titleCalls"] = [];
  const transcribeCalls: number[] = [];
  const streamCalls: FakeApp["streamCalls"] = [];
  const streamSyncCalls: FakeApp["streamSyncCalls"] = [];
  let streamShift: number | null = 3300;
  let titleMode: "nothing" | "found" = "nothing";
  let matcher: ((title: string) => boolean) | null = null;
  let extra = 0;
  const allCands = (): typeof fakeCands =>
    extra <= 0
      ? fakeCands
      : [
          ...fakeCands,
          ...Array.from({ length: extra }, (_, i) => ({ id: `x${i}`, provider: i % 2 ? "subsunacs" : "sab-bz", providerName: i % 2 ? "Subsunacs" : "Subs.Sab.bz", lang: i % 3 === 0 ? "en" : "bg", name: `Mr. Robot - variant ${i + 1}`, downloads: 100 + i, episode: 8 as number | undefined })),
        ];
  const fakeTitle: TitleSearchDeps = {
    async find(q, o) {
      titleCalls.push({ q, o });
      const all = titleMode === "found" && (!matcher || matcher(q.title)) ? allCands() : [];
      const want = o.only ? all.filter((c) => o.only!.includes(`${c.provider}:${c.id}`)) : o.fetchAll ? all.slice(0, o.maxDownloads ?? 4) : all.slice(0, 1);
      const found = want.map((c) => fakeFound(c, o, o.targetLang));
      return {
        searchedAt: new Date().toISOString(),
        outcome: found.length ? "found" : "nothing-found",
        query: { ...q, kind: q.season !== undefined ? "episode" : "movie" },
        search: { identity: { imdbId: "tt4158110", title: "Mr. Robot", kind: "episode", via: "title" }, reports: [{ provider: "fake", name: "Subtitle sites (stand-in)", status: "ok", count: all.length, ms: 1 }], candidates: all.map((c) => ({ ...fakeFound(c, o, o.targetLang).candidate })) },
        found,
        tried: found.map((f) => ({ provider: f.candidate.provider, name: f.candidate.name, ok: true })),
        ...(found[0] ? { best: found[0] } : {}),
      } as unknown as FindByTitleResult;
    },
    async prepare(c, _s, o) {
      return fakeFound(allCands().find((x) => x.id === c.id)!, o as FindByTitleOptions, o.targetLang);
    },
  };

  let helper: HelperHandle | undefined;
  const home = join(dir, `home-${Date.now()}`);
  await mkdir(home, { recursive: true });
  const env = { ...process.env, SUBTITLY_HOME: home, SUBTITLY_PORT: String(port), SUBTITLY_WORK_DIR: join(dir, "work"), SUBTITLY_OUTPUT_DIR: join(dir, "out") } as NodeJS.ProcessEnv;
  const real = createRealDeps({ getKey: async () => undefined, settings: () => helper!.settings.get(), cacheDir: join(home, "cache"), workDir: join(dir, "work"), env });
  const deps: EngineDeps = {
    ...real,
    // the app checks the key before it downloads anything paid (BUG-294); the paid calls here are stand-ins, so there is one
    hasKey: async () => true,
    translate: async (p) => {
      translateCalls.push({ from: p.from, to: p.to, n: p.cues.length });
      return { cues: opts.translate ? opts.translate(p.cues, p.to) : p.cues.map((c) => ({ ...c, text: `Превод: ${c.text}` })), costUsd: 0, warnings: [] };
    },
    // the audio of a stream is not fetched in the tests (the sites are local stand-ins): what the extension asked for is recorded
    streamAudio: async (url, headers, workDir) => {
      streamCalls.push({ url, headers });
      await mkdir(workDir, { recursive: true });
      const file = join(workDir, `fake-audio-${streamCalls.length}.ogg`);
      await writeFile(file, Buffer.from(`not really audio: ${url}`));
      return { file, cleanup: async () => undefined };
    },
    transcribe: async () => {
      transcribeCalls.push(Date.now());
      return { cues: Array.from({ length: 30 }, (_, i) => ({ id: i + 1, start: i * 3000, end: i * 3000 + 2500, text: `Heard line ${i}` })), words: [], language: "en" };
    },
  };
  const streamSync = {
    async window(url: string, headers: string | undefined, startSec: number, durSec: number) {
      streamSyncCalls.push({ url, headers, startSec });
      if (streamShift === null) throw new Error("the stream refused");
      const frameMs = 20;
      const values = new Float32Array(Math.floor((durSec * 1000) / frameMs)).fill(0.04);
      for (const c of speechCues(sitesEpisode ?? 8, BG_WORDS, 0)) {
        const a = Math.round((c.start + 100 + streamShift - startSec * 1000) / frameMs);
        const b = Math.round((c.end - 150 + streamShift - startSec * 1000) / frameMs);
        for (let k = Math.max(0, a); k < Math.min(values.length, b); k++) values[k] = 0.9;
      }
      return { startSec, frameMs, values };
    },
  };
  const pageTrackCalls: FakeApp["pageTrackCalls"] = [];
  const opened: FakeApp["opened"] = [];
  const pageTrackDeps = {
    meta: async (url: string) => {
      const t = opts.pageTracks?.[url];
      if (!t) throw new Error("unsupported url");
      return { subtitles: Object.keys(t.subtitles), autoCaptions: Object.keys(t.auto) };
    },
    captions: async (url: string, key: string, auto: boolean) => {
      pageTrackCalls.push({ url, key, auto });
      return (auto ? opts.pageTracks?.[url]?.auto[key] : opts.pageTracks?.[url]?.subtitles[key]) ?? [];
    },
  };
  helper = await startHelper({
    env,
    deps,
    titleSearch: fakeTitle,
    streamSync,
    launch: { file: process.execPath, args: [] },
    keyLoad: { searchFrom: [], env: {} },
    refreshIntegrations: false,
    setup: { platform: "linux" },
    pageTrackDeps,
    pageTrackLookup: async () => [{ address: "93.184.215.14", family: 4 }],
    browsers: async () => opts.browsers ?? [],
    openBrowser: (b, url) => (opened.push({ browser: b.id, url }), true),
    ...(opts.extensionDir ? { extensionDir: opts.extensionDir } : {}),
  });
  // pretend the app is connected to OpenRouter (nothing is ever sent with this key)
  await helper.keys.save("sk-or-e2e-fake-key-0000").catch(() => undefined);
  return {
    helper,
    port,
    translateCalls,
    titleCalls,
    transcribeCalls,
    streamCalls,
    setTitleMode: (m) => (titleMode = m),
    setTitleMatcher: (fn) => (matcher = fn),
    setCandidateCount: (n) => (extra = Math.max(0, n - fakeCands.length)),
    setSitesEpisode: (n) => (sitesEpisode = n),
    setStreamShift: (ms) => (streamShift = ms),
    streamSyncCalls,
    pageTrackCalls,
    opened,
    stop: () => helper!.stop(),
  };
}
