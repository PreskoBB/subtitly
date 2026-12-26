/**
 * The whole helper as a function: local server, job engine, VLC bridge, TV casting, first-run setup.
 * The Electron app (packages/app) calls startHelper() in its own process and shows the served UI in its window;
 * main.ts calls it for a headless run (development, tests, the e2e script).
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRealDeps } from "./deps.js";
import { type Desktop, realDesktop } from "./desktop.js";
import { type Locale } from "./i18n.js";
import { EUR_PER_USD } from "./estimate.js";
import { type EngineDeps, JobManager } from "./jobs.js";
import { KeyStore, type Protector } from "./keystore.js";
import type { LoadKeyOptions } from "@subtitly/core/node";
import { killAllProcesses, sweepOrphans } from "@subtitly/core/node";
import { OfferManager } from "./offer.js";
import { MediaSessionService } from "./media-session-service.js";
import { OpenRouterConnect } from "./openrouter-account.js";
import { RecordStore } from "./records.js";
import { SpendLedger } from "./spend.js";
import { resolveDirs, resolveOutputDir, resolvePort, resolveWorkDir } from "./paths.js";
import type { NetPolicy } from "./safe-net.js";
import { type AppContext, createApp } from "./server.js";
import { DEFAULT_REG_ROOT, DEFAULT_RUN_KEY, type LaunchCommand, SetupManager, type SetupContext, vlcPrefsOf } from "./setup.js";
import { SettingsStore } from "./settings.js";
import { newToken } from "./token.js";
import { type StreamSyncDeps, realStreamSyncDeps } from "./stream-sync.js";
import { type TitleSearchDeps, TitleSearchService, realTitleSearch } from "./title-search.js";
import { type BrowserInfo, detectBrowsers } from "./browsers.js";
import { stableExtensionDir, syncExtensionFolder } from "./extension-folder.js";
import { type Lookup, type PageTrackDeps, PageTrackService, realPageTrackDeps } from "./page-tracks.js";
import { TvController } from "./tv/controller.js";
import { BUILT_AT, VERSION } from "./version.js";
import { VlcBridge } from "./vlc-bridge.js";
import type { UpdatesControl } from "./updates.js";
import { syncVlcExtension, vlcExtensionPath } from "./vlc-extension.js";
import { YtdlpUpdater, clearStaleWork, ytdlpCopyDir } from "./ytdlp.js";
import { PriceBook } from "./prices.js";

const here = dirname(fileURLToPath(import.meta.url));

/** helper.log is moved to helper.old.log past this size (one old file is kept). */
export const LOG_MAX_BYTES = 1_000_000;

export interface HelperOptions {
  env?: NodeJS.ProcessEnv;
  /** How to start this app again (right-click entry, start with Windows, VLC). */
  launch: LaunchCommand;
  /** Folder with index.html, app.js, style.css. Default: ../ui next to the compiled code. */
  uiDir?: string;
  /** Folder with the VLC Lua scripts. Default: ../../vlc in the repository. */
  vlcSourceDir?: string;
  /** Folder of the unpacked browser extension. */
  extensionDir?: string;
  /** Where the browsers load the unpacked extension from (kept up to date from extensionDir). Default: <data folder>\browser-extension. */
  extensionStableDir?: string;
  /** The browsers on this PC (tests: a fixed list). */
  browsers?: () => Promise<BrowserInfo[]>;
  /** Start a browser with one address (tests: record it, never start one). */
  openBrowser?: (b: BrowserInfo, url: string) => boolean;
  /** Replace yt-dlp for the captions of a page (tests: no network). */
  pageTrackDeps?: PageTrackDeps;
  /** Resolve the names of those pages (tests: no DNS). */
  pageTrackLookup?: Lookup;
  /** Replace parts of the desktop integration (the Electron shell shows sign-in pages in its own window). */
  desktop?: Partial<Desktop>;
  protector?: Protector;
  /** Where to look for a key besides the app's own copy (tests turn the developer fallbacks off). */
  keyLoad?: LoadKeyOptions;
  /** Sandbox for the first-run setup (tests): other registry roots and VLC folder. */
  setup?: Partial<SetupContext>;
  /** A job started from the right-click menu or VLC needs the person's go-ahead (paid listening): bring its page up. */
  onAttention?: (jobId: string) => void;
  /** Called when the app is asked to quit (Settings > Quit, or POST /api/quit). */
  onQuit?: () => void;
  /** The desktop app's updater, shown in Settings > Updates. */
  updates?: UpdatesControl;
  /** Keep yt-dlp current (once a day, in the background). Only the installed desktop app turns this on. */
  ytdlpUpdates?: boolean;
  /** Write the right-click / Run entries and VLC files on start when they are on (refresh paths). Default: only with the real home. */
  refreshIntegrations?: boolean;
  fetchImpl?: typeof fetch;
  /** Replace the real engine pieces (tests and screenshots run on fakes). */
  deps?: EngineDeps;
  /** Replace the title search the browser extension uses (tests: no network). */
  titleSearch?: TitleSearchDeps;
  /** Replace the ffmpeg windows the sound-based timing of web video listens with (tests: no network). */
  streamSync?: StreamSyncDeps;
  /**
   * The desktop app's page reader: opens a page a browser plays in the app's own hidden window and says which streams
   * its player loads (the overlay's "from the sound"). Without it that way is never offered.
   */
  readPage?: EngineDeps["readPage"];
  /** Tests: the name lookup and what counts as private for addresses that came from a web page (safe-net.ts). */
  net?: Omit<NetPolicy, "allowOrigin">;
}

export interface HelperHandle {
  port: number;
  token: string;
  url: string;
  settings: SettingsStore;
  jobs: JobManager;
  ledger: SpendLedger;
  setup: SetupManager;
  keys: KeyStore;
  /** Subtitles for what's playing in any browser or app (the overlay, packages/app/src/overlay). */
  mediaSessions: MediaSessionService;
  log(msg: string): void;
  stop(): Promise<void>;
}

/**
 * Where the system integrations go for a run that has its own data folder (SUBTITLY_HOME). Undefined for the real,
 * installed app (no SUBTITLY_HOME and no override): that one uses the person's real registry keys and %APPDATA%\vlc.
 * Without this, an isolated test run that switches "right-click" or "VLC" on would write into the owner's registry and
 * his VLC folder.
 */
export function isolatedIntegrations(env: NodeJS.ProcessEnv, homeDir: string): { regRoot: string; runKey: string; vlcUserDir: string } | undefined {
  const isolated = !!env.SUBTITLY_HOME;
  if (!isolated && !env.SUBTITLY_TEST_REG_ROOT && !env.SUBTITLY_TEST_VLC_DIR) return undefined;
  const id = createHash("sha1").update(homeDir.toLowerCase()).digest("hex").slice(0, 12);
  const regRoot = env.SUBTITLY_TEST_REG_ROOT || (isolated ? `HKCU\\Software\\SubtitlyIsolated\\${id}` : DEFAULT_REG_ROOT);
  const vlcUserDir = env.SUBTITLY_TEST_VLC_DIR || (isolated ? join(homeDir, "vlc-user") : join(env.APPDATA ?? "", "vlc"));
  return { regRoot, runKey: `${regRoot}\\Run`, vlcUserDir };
}

export async function startHelper(o: HelperOptions): Promise<HelperHandle> {
  const env = o.env ?? process.env;
  const dirs = resolveDirs(env);
  const port = resolvePort(env);
  mkdirSync(dirs.home, { recursive: true });
  // helper.log stays small: past 1 MB it becomes helper.old.log (one old file kept, the one before it goes)
  const logFile = join(dirs.home, "helper.log");
  let logBytes = -1;
  const log = (msg: string): void => {
    try {
      const line = `${new Date().toISOString()} ${msg.replace(/sk-or-[\w-]+/g, "[key]")}\n`;
      if (logBytes < 0) logBytes = existsSync(logFile) ? statSync(logFile).size : 0;
      if (logBytes + line.length > LOG_MAX_BYTES) {
        try {
          renameSync(logFile, join(dirs.home, "helper.old.log"));
        } catch {
          /* locked: keep writing to the same file */
        }
        logBytes = 0;
      }
      appendFileSync(logFile, line);
      logBytes += Buffer.byteLength(line);
    } catch {
      /* logging must never stop the helper */
    }
  };

  // a new token on every start (the old one is worth nothing once the app has quit)
  const token = await newToken(dirs.home);
  const settings = new SettingsStore(dirs.home);
  await settings.load();
  const keys = new KeyStore(dirs.home, o.protector, o.keyLoad);
  const workDir = (): string => resolveWorkDir(settings.get().workDir, env);

  const deps = o.deps ?? createRealDeps({ getKey: async () => (await keys.get())?.key, settings: () => settings.get(), cacheDir: dirs.cache, workDir, env, ...(o.readPage ? { readPage: o.readPage } : {}), ...(o.net ? { net: o.net } : {}) });
  const records = new RecordStore(join(dirs.home, "records"));
  const ledger = new SpendLedger(dirs.home);
  await ledger.load();
  // prices from OpenRouter's public model list (once a day, no key; the last good list or the built-in table offline)
  const prices = new PriceBook({ file: join(dirs.home, "prices.json"), ...(o.fetchImpl ? { fetch: o.fetchImpl } : {}), log });
  await prices.load();
  if (!o.deps) prices.start();
  const jobs = new JobManager({
    deps,
    records,
    ledger,
    capUsd: () => settings.get().monthlyCapEur / EUR_PER_USD,
    settings: () => settings.get(),
    workDir,
    outputDir: () => resolveOutputDir(settings.get().outputDir, env),
    persistFile: join(dirs.home, "jobs.json"),
  });
  await jobs.load();
  // a crash or a forced quit of an earlier run may have left yt-dlp or ffmpeg running on our own work folder, and its
  // half-written downloads: no job runs yet, so those (and only those) are ended and removed; checkpoints stay
  if (!o.deps) {
    void sweepOrphans({ names: /^(yt-dlp|ffmpeg|ffprobe)(\.exe)?$/i, under: [workDir()], appNames: /subtitly|electron|^node(\.exe)?$/i })
      .then(async (gone) => {
        if (gone.length > 0) log(`ended ${gone.length} program(s) an earlier run left on the work folder: ${gone.map((p) => `${p.name} ${p.pid}`).join(", ")}`);
        await clearStaleWork(workDir());
      })
      .catch(() => undefined);
  }
  jobs.subscribe((j) => {
    if (j.state === "error" && j.error?.code === "confirmPaid" && (j.source === "shell" || j.source === "vlc")) o.onAttention?.(j.id);
  });

  // yt-dlp: the newest good copy (a fetched one when it is newer than the one that ships with the app)
  const ytdlpUpdater = new YtdlpUpdater({
    dir: ytdlpCopyDir(env),
    ...(env.SUBTITLY_YTDLP ? { bundled: env.SUBTITLY_YTDLP } : {}),
    ...(env.SUBTITLY_YTDLP_RELEASES ? { releases: env.SUBTITLY_YTDLP_RELEASES } : {}),
    busy: () => jobs.list().some((j) => j.state === "running" || j.state === "queued"),
    log,
  });
  await ytdlpUpdater.load();

  const bridge = new VlcBridge(dirs.vlc, () => settings.get().uiLang);
  await bridge.writeLabels();
  bridge.attach(jobs);

  const desktop: Desktop = { ...realDesktop, ...o.desktop };
  const connect = new OpenRouterConnect(async (key) => keys.save(key));
  const tv = new TvController();
  const home = !env.SUBTITLY_HOME;
  // A run with its own data folder (SUBTITLY_HOME: tests, QA) never touches the person's registry or their VLC folder:
  // the right-click entry, the start-with-Windows entry and the VLC scripts go to a sandbox key and a folder inside that
  // data folder, unless the caller names others (SUBTITLY_TEST_REG_ROOT, SUBTITLY_TEST_VLC_DIR, or the setup option).
  const sandbox = isolatedIntegrations(env, dirs.home);
  const setup = new SetupManager({
    home: dirs.home,
    launch: o.launch,
    vlcUserDir: sandbox?.vlcUserDir ?? join(env.APPDATA ?? "", "vlc"),
    vlcSourceDir: o.vlcSourceDir ?? join(here, "..", "..", "vlc"),
    regRoot: sandbox?.regRoot ?? DEFAULT_REG_ROOT,
    runKey: sandbox?.runKey ?? DEFAULT_RUN_KEY,
    token,
    port,
    locale: () => settings.get().uiLang,
    // VLC follows what the person chose here, never a language fixed in code
    vlcPrefs: () => vlcPrefsOf(settings.get()),
    ...o.setup,
  });

  const onLanguageChanged = async (locale: Locale): Promise<void> => {
    await setup.relabel(locale);
    await syncVlcExtension(vlcExtensionPath(env, sandbox?.vlcUserDir), { token, port, locale });
  };

  const titleSearch = env.SUBTITLY_NO_ONLINE_SEARCH === "1" && !o.titleSearch ? undefined : new TitleSearchService(o.titleSearch ?? realTitleSearch, { workDir, env, ...(o.fetchImpl ? { fetch: o.fetchImpl } : {}) });
  const offers = new OfferManager({ jobs, settings: () => settings.get(), desktop, home: dirs.home });
  const mediaSessions = new MediaSessionService({ jobs, ...(titleSearch ? { titleSearch } : {}), settings: () => settings.get(), home: dirs.home, log });
  // the unpacked extension is loaded from a folder that outlives app updates; it is refreshed when this app brings another one
  let extensionDir = o.extensionDir;
  if (o.extensionDir) {
    const folder = await syncExtensionFolder(o.extensionDir, o.extensionStableDir ?? stableExtensionDir(dirs.home));
    if (folder.action === "failed") log(`extension folder: ${folder.error}`);
    else {
      extensionDir = folder.dir;
      if (folder.action !== "current") log(`extension folder ${folder.action}: ${folder.dir} (v${folder.version})`);
    }
  }
  let browserList: { at: number; list: Promise<BrowserInfo[]> } | undefined;
  const browsers = o.browsers ?? ((): Promise<BrowserInfo[]> => {
    if (!browserList || Date.now() - browserList.at > 60_000) browserList = { at: Date.now(), list: detectBrowsers() };
    return browserList.list;
  });
  const pageTracks = new PageTrackService(o.pageTrackDeps ?? realPageTrackDeps, { workDir, env, ...(o.pageTrackLookup ? { lookup: o.pageTrackLookup } : {}) });
  const ctx: AppContext = {
    token,
    port,
    version: VERSION,
    builtAt: BUILT_AT,
    uiDir: o.uiDir ?? join(here, "..", "ui"),
    settings,
    keys,
    jobs,
    ledger,
    tv,
    bridge,
    connect,
    setup,
    ...(extensionDir ? { extensionDir } : {}),
    browsers,
    ...(o.openBrowser ? { openBrowser: o.openBrowser } : {}),
    pageTracks,
    ...(titleSearch ? { titleSearch } : {}),
    streamSync: o.streamSync ?? realStreamSyncDeps(env, workDir),
    offers,
    mediaSessions,
    desktop,
    onLanguageChanged,
    ...(o.onQuit ? { onQuit: o.onQuit } : {}),
    ...(o.updates ? { updates: o.updates } : {}),
    ytdlpInfo: () => ytdlpUpdater.info(),
    ...(o.fetchImpl ? { fetchImpl: o.fetchImpl } : {}),
  };
  const app = createApp(ctx);
  await app.listen();
  await writeFile(join(dirs.home, "port"), String(port), "utf8");
  log(`helper ${VERSION} listening on 127.0.0.1:${port}`);

  if (o.ytdlpUpdates) ytdlpUpdater.start(Number(env.SUBTITLY_YTDLP_FIRST_CHECK_MS) > 0 ? Number(env.SUBTITLY_YTDLP_FIRST_CHECK_MS) : undefined);

  // the setup items that are on keep pointing at this exe, and the VLC extension keeps this token
  if (o.refreshIntegrations ?? home) {
    void setup.refresh().catch((e: Error) => log(`setup refresh failed: ${e.message}`));
    void syncVlcExtension(vlcExtensionPath(env, sandbox?.vlcUserDir), { token, port, locale: settings.get().uiLang }).catch(() => undefined);
  }

  return {
    port,
    token,
    url: `http://127.0.0.1:${port}/`,
    settings,
    jobs,
    ledger,
    setup,
    keys,
    mediaSessions,
    log,
    async stop() {
      ytdlpUpdater.stop();
      prices.stop();
      mediaSessions.appQuits();
      for (const j of jobs.list()) if (j.state === "running" || j.state === "queued") jobs.cancel(j.id);
      // every program a job started (yt-dlp and the ffmpeg it starts, ffmpeg for the sound) ends with the app, whole trees
      await killAllProcesses().catch(() => undefined);
      await tv.shutdown().catch(() => undefined);
      connect.stop();
      await app.close();
      log("stopped");
    },
  };
}
