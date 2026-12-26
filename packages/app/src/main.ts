/**
 * Subtitly desktop app (Electron main process).
 *
 *  - runs the helper (local server, job engine, VLC bridge, TV casting) in this process and shows its pages in its
 *    own window; every page that is not the app's own (OpenRouter's sign-in and credit pages, "Search elsewhere", any
 *    link) opens in the person's own browser, never inside the app;
 *  - lives in the tray: closing the window hides it, the right-click entry, VLC and the browser extension keep
 *    working; "Quit" in the tray or in Settings really stops it;
 *  - one instance only: starting it again (right-click "Make subtitles", the Start menu, VLC) talks to the first.
 *
 * Arguments: --make-subtitles <file> (make subtitles for a video; see args.ts), --settings, --background (start hidden in the tray).
 * SUBTITLY_TEST=1 is for automated tests: no tray, the window is never shown.
 */
// first: the safety net (no raw error box) is in place before any other module of the bundle runs
import { startFailed } from "./safety.js";
import { app, BrowserWindow, Menu, Tray, dialog, nativeImage, nativeTheme, screen, session, shell, type MenuItemConstructorOptions } from "electron";
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import electronUpdater from "electron-updater";
import { BRAND, CHANGES, type Desktop, type HelperHandle, VERSION, startHelper, stringTable, testNetPolicy } from "@subtitly/helper";
import { parseArgs } from "./args.js";
import { outsideUrl } from "./links.js";
import { BUBBLE_SIZE, BubbleController, type BubbleWindowLike } from "./bubble.js";
import { foregroundWindow } from "./foreground.js";
import { UPDATE_PUBLIC_KEY, type UpdaterEngine, Updater, takeRestartNote } from "./updater.js";
import { overlayMenuItems, startOverlay } from "./overlay/index.js";
import { PageReader } from "./overlay/page-reader.js";

const here = dirname(fileURLToPath(import.meta.url));
const TEST = process.env.SUBTITLY_TEST === "1";
// A test or QA run happens on a PC that somebody uses, where Subtitly itself may be installed and running. Such a run
// has a data folder and a port of its own or it does not start at all, and nothing it does can open the person's
// browser, Explorer or a file dialog: those are replaced right here, before anything else runs (a test that wants to
// see what would have opened reads globalThis.__subtitlyOpened, or puts its own function in their place).
if (TEST) {
  const port = Number(process.env.SUBTITLY_PORT);
  // on a throwaway machine (the release tests on a GitHub runner) the ordinary data folder is the one under test
  const ownFolder = !!process.env.SUBTITLY_HOME || process.env.SUBTITLY_DISPOSABLE_MACHINE === "1";
  if (!ownFolder || !Number.isInteger(port) || port <= 0 || port === 47123) {
    console.error("NOT STARTED: a test run (SUBTITLY_TEST=1) needs its own SUBTITLY_HOME and its own SUBTITLY_PORT (never 47123, the port of the app a person runs).");
    app.exit(64);
    process.exit(64);
  }
  const opened: string[] = ((globalThis as { __subtitlyOpened?: string[] }).__subtitlyOpened = []);
  shell.openExternal = async (url: string): Promise<void> => void opened.push(String(url));
  shell.openPath = async (path: string): Promise<string> => (opened.push(`path:${path}`), "");
  shell.showItemInFolder = (path: string): void => void opened.push(`folder:${path}`);
  dialog.showOpenDialog = (async () => (opened.push("dialog:open"), { canceled: true, filePaths: [] })) as unknown as typeof dialog.showOpenDialog;
  dialog.showSaveDialog = (async () => (opened.push("dialog:save"), { canceled: true })) as unknown as typeof dialog.showSaveDialog;
  dialog.showMessageBox = (async () => (opened.push("dialog:message"), { response: 0, checkboxChecked: false })) as unknown as typeof dialog.showMessageBox;
  dialog.showErrorBox = (title: string): void => void opened.push(`dialog:error ${title}`);
}
const packaged = app.isPackaged;
const appDir = packaged ? app.getAppPath() : join(here, "..");

const paths = {
  ui: join(appDir, "ui"),
  assets: join(appDir, "assets"),
  vlc: packaged ? join(process.resourcesPath, "vlc") : join(appDir, "..", "vlc"),
  extension: packaged ? join(process.resourcesPath, "extension") : existsSync(join(appDir, "..", "extension", "dist")) ? join(appDir, "..", "extension", "dist") : join(appDir, "..", "extension"),
  bin: packaged ? join(process.resourcesPath, "bin") : join(appDir, "bin"),
};

// ffmpeg and ffprobe ship in resources/ffmpeg/bin (one pinned LGPL build, scripts/fetch-ffmpeg.mjs; on Linux their libraries
// are in ../lib, found through the programs' own RUNPATH); yt-dlp ships in resources/bin
const ffmpegDir = packaged ? join(process.resourcesPath, "ffmpeg") : join(appDir, "bin", "ffmpeg", process.platform === "win32" ? "win32" : "linux");
const ffTool = (name: string): string => join(ffmpegDir, "bin", process.platform === "win32" ? `${name}.exe` : name);
if (!process.env.FFMPEG_PATH && existsSync(ffTool("ffmpeg"))) process.env.FFMPEG_PATH = ffTool("ffmpeg");
if (!process.env.FFPROBE_PATH && existsSync(ffTool("ffprobe"))) process.env.FFPROBE_PATH = ffTool("ffprobe");
const ytdlp = join(paths.bin, process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
if (!process.env.SUBTITLY_YTDLP && existsSync(ytdlp)) process.env.SUBTITLY_YTDLP = ytdlp;
// YouTube links need a JavaScript runtime for yt-dlp, and a person's PC has no Node: this program is one (ELECTRON_RUN_AS_NODE)
if (!process.env.SUBTITLY_JS_RUNTIME) process.env.SUBTITLY_JS_RUNTIME = process.execPath;

// Electron's own files (caches, local storage) go in a subfolder of the app's data folder, not next to the token
const dataHome = process.env.SUBTITLY_HOME || join(process.env.APPDATA || app.getPath("appData"), "Subtitly");
mkdirSync(dataHome, { recursive: true });
app.setPath("userData", join(dataHome, "electron"));
app.setAppUserModelId("com.subtitly.app");
// Subtitly is no media player: nothing it loads (the overlay's hidden page reader plays a video, muted, for a few
// seconds to see its stream) may show up in Windows' media controls or answer the media keys
app.commandLine.appendSwitch("disable-features", "HardwareMediaKeyHandling,MediaSessionService");

let handle: HelperHandle | undefined;
let win: BrowserWindow | undefined;
let tray: Tray | undefined;
let quitting = false;
let stopping = false;
let updater: Updater | undefined;
/**
 * The overlay's "from the sound" for a page a browser plays: the page opened a second time in a hidden, muted,
 * locked-down window of the app, to see which stream its player loads (overlay/page-reader.ts). Made on first use.
 */
let pageReader: PageReader | undefined;
// automated tests only: a test site on its own loopback address stands in for the internet (safe-net.ts testNetPolicy)
const testNet = TEST ? testNetPolicy(process.env.SUBTITLY_TEST_NET) : undefined;
function readerOfPages(): PageReader {
  pageReader ??= new PageReader({
    selfPorts: handle ? [handle.port] : [],
    ...(testNet ? { net: testNet } : {}),
    log: (line) => handle?.log(`overlay: ${line}`),
    ...(existsSync(join(here, "page-preload.cjs")) ? { preload: join(here, "page-preload.cjs") } : {}),
    ...(TEST && Number(process.env.SUBTITLY_TEST_READ_LIMIT_MS) > 0 ? { limitMs: Number(process.env.SUBTITLY_TEST_READ_LIMIT_MS) } : {}),
  });
  return pageReader;
}

/**
 * Updates: the installed app (and the release workflow's update test, which names its own feed with SUBTITLY_UPDATE_URL).
 * Never in development or in a test run without that feed. On Windows only a program the installer put in place updates
 * (its uninstaller sits next to it): a copy of the build folder, a renamed test copy (SubtitlyQA.exe) or a portable copy
 * never runs an installer, which would go to the registered install instead. On Linux only the AppImage replaces itself.
 */
const UPDATE_URL = process.env.SUBTITLY_UPDATE_URL;
const exePath = app.getPath("exe");
const installedProgram =
  process.platform === "win32"
    ? /^subtitly\.exe$/i.test(basename(exePath)) && existsSync(join(dirname(exePath), "Uninstall Subtitly.exe"))
    : process.platform === "linux" && !!process.env.APPIMAGE;
const NO_INSTALL = process.env.SUBTITLY_UPDATE_NO_INSTALL === "1";
// a test copy may check and download from its own feed when it never installs (SUBTITLY_UPDATE_NO_INSTALL=1)
const updatesSupported = packaged && (!TEST || !!UPDATE_URL) && (installedProgram || (!!UPDATE_URL && NO_INSTALL));
/** Stop the helper once (the quit path and the update path both end here). */
async function stopApp(): Promise<void> {
  if (stopping || !handle) return;
  stopping = true;
  quitting = true;
  await handle.stop().catch(() => undefined);
}

const t = (key: string): string => (stringTable(handle?.settings.get().uiLang ?? "en")[key] ?? key);
const dark = (): boolean => nativeTheme.shouldUseDarkColors;
const icon = (): Electron.NativeImage => nativeImage.createFromPath(join(paths.assets, "icon-256.png"));

/**
 * A page that is not the app's own opens in the person's own browser (OpenRouter's sign-in, RFC 8252: its loopback
 * callback answers "Connected, you can close this tab"; the credit page; "Search elsewhere"; any link). Only a
 * well-formed http(s) address without a user name or password (outsideUrl); nothing else is ever handed to Windows.
 */
function openOutside(url: string): void {
  // a link to one of the app's own pages stays in the app's window
  if (handle && url.startsWith(handle.url)) {
    if (win && !win.isDestroyed()) void win.loadURL(url);
    return;
  }
  const checked = outsideUrl(url);
  if (!checked) return handle?.log(`not opened (not an http(s) address): ${url.slice(0, 80)}`);
  void shell.openExternal(checked).catch((e: Error) => handle?.log(`could not open the browser: ${e.message}`));
}

/** No page in any of the app's sessions gets anything it asks for: camera, microphone, notifications, other programs... */
function lockDown(s: Electron.Session): void {
  s.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  s.setPermissionCheckHandler(() => false);
  s.setDevicePermissionHandler(() => false);
}
app.on("session-created", lockDown);

/**
 * The API token reaches the app's own pages only: the main process adds it to the requests those pages (served by the
 * helper) make to the helper. No response ever contains it, so another program or a browser add-on that fetches the
 * page gets no token.
 */
function giveTokenToOwnPages(s: Electron.Session): void {
  s.webRequest.onBeforeSendHeaders((details, cb) => {
    const h = handle;
    const wc = details.webContents;
    if (h && details.url.startsWith(h.url) && wc && !wc.isDestroyed() && wc.getURL().startsWith(h.url)) details.requestHeaders["X-Subtitly-Token"] = h.token;
    cb({ requestHeaders: details.requestHeaders });
  });
}

/** The "Need subtitles?" bubble over VLC: a window that is shown without taking the focus (see bubble.ts). */
let bubbles: BubbleController | undefined;
function bubbleController(): BubbleController {
  bubbles ??= new BubbleController({
    createWindow: () => {
      const w = new BrowserWindow({
        width: BUBBLE_SIZE.width,
        height: BUBBLE_SIZE.height,
        show: false,
        frame: false,
        transparent: true,
        hasShadow: false,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        focusable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        title: BRAND,
        webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false, backgroundThrottling: false, ...(TEST ? { offscreen: true } : {}) },
      });
      // the bubble is one small page of the app and nothing else: it opens nothing and goes nowhere
      w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      w.webContents.on("will-navigate", (e) => e.preventDefault());
      return w as unknown as BubbleWindowLike;
    },
    screen,
    pageUrl: (id) => `${handle?.url ?? ""}offer.html?id=${encodeURIComponent(id)}`,
    // automated tests never ask Windows which window is in front
    foreground: TEST ? async () => undefined : foregroundWindow,
    neverShow: TEST,
    log: (line) => handle?.log(line),
  });
  return bubbles;
}

const desktop: Partial<Desktop> = {
  showOffer: (offer) => void bubbleController().show(offer).catch((e: Error) => handle?.log(`bubble failed: ${e.message}`)),
  hideOffer: (id) => bubbleController().hide(id),
  openExternal: openOutside,
  openFolder: (file) => shell.showItemInFolder(file),
  async pickVideoFile(title) {
    const r = await dialog.showOpenDialog(win && !win.isDestroyed() ? win : (undefined as never), {
      title,
      properties: ["openFile"],
      filters: [
        { name: "Video", extensions: ["mp4", "mkv", "avi", "mov", "m4v", "webm", "wmv", "ts", "mpg", "mpeg", "flv"] },
        { name: "*", extensions: ["*"] },
      ],
    });
    return r.canceled ? undefined : r.filePaths[0];
  },
};

function createWindow(): BrowserWindow {
  const w = new BrowserWindow({
    width: 1040,
    height: 900,
    minWidth: 560,
    minHeight: 640,
    show: false,
    title: BRAND,
    icon: icon(),
    backgroundColor: dark() ? "#14161a" : "#f6f3ec",
    autoHideMenuBar: true,
    // in tests the page is rendered off screen so it can be captured without any window being shown
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false, ...(TEST ? { offscreen: true } : {}) },
  });
  w.setMenuBarVisibility(false);
  // closing the window keeps the app in the tray
  w.on("close", (e) => {
    if (quitting) return;
    e.preventDefault();
    w.hide();
  });
  // the app's window shows the app's pages only: anything else goes to the person's browser
  w.webContents.setWindowOpenHandler(({ url }) => {
    openOutside(url);
    return { action: "deny" };
  });
  w.webContents.on("will-navigate", (e, url) => {
    if (handle && !url.startsWith(handle.url)) {
      e.preventDefault();
      openOutside(url);
    }
  });
  w.on("page-title-updated", (e) => e.preventDefault());
  return w;
}

function showWindow(hash?: string): void {
  if (!handle) return;
  if (!win || win.isDestroyed()) win = createWindow();
  const url = `${handle.url}${hash ? `#${hash}` : ""}`;
  if (win.webContents.getURL().startsWith(handle.url)) {
    if (hash) void win.webContents.executeJavaScript(`location.hash = ${JSON.stringify(`#${hash}`)}`);
  } else {
    void win.loadURL(url);
  }
  if (TEST) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function trayMenu(): Menu {
  const u = updater?.status();
  const items: MenuItemConstructorOptions[] = [
    { label: t("tray.open"), click: () => showWindow() },
    { label: t("tray.settings"), click: () => showWindow("/settings") },
    ...overlayMenuItems(t),
    // a downloaded update: one click installs it and brings the app back (after the running job, if one runs)
    ...(u?.state === "ready" && u.version && !u.waitingForJob ? [{ type: "separator" as const }, { label: t("tray.restartToUpdate").replace("{version}", u.version), click: () => void updater?.install() }] : []),
    { type: "separator" },
    { label: t("tray.quit"), click: () => app.quit() },
  ];
  return Menu.buildFromTemplate(items);
}

function createTray(): void {
  if (TEST || tray) return;
  tray = new Tray(nativeImage.createFromPath(join(paths.assets, "tray.png")));
  tray.setToolTip(`${t("tray.tooltip")} · v${VERSION}`);
  tray.on("click", () => showWindow());
  // rebuilt each time so the labels follow the interface language
  tray.on("right-click", () => tray?.popUpContextMenu(trayMenu()));
}

/** Handle what the command line asks for (also for a second start of the app: Chromium's own switches are ignored). */
function handleArgs(argv: string[], cwd?: string): void {
  const a = parseArgs(argv, cwd ? { cwd } : {});
  handle?.log(`command line: ${JSON.stringify(argv)} -> ${JSON.stringify(a)}`);
  if (a.file && handle) {
    const job = handle.jobs.create({ path: a.file, source: "shell" });
    showWindow(`/job/${job.id}`);
  } else if (a.settings) {
    showWindow("/settings");
  } else if (!a.background) {
    showWindow();
  }
}

// automated tests start the app without the single-instance lock, except the one that tests a second start (SUBTITLY_TEST_LOCK)
if ((!TEST || process.env.SUBTITLY_TEST_LOCK === "1") && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", (_e, argv, workingDirectory) => handleArgs(argv, workingDirectory));
  app.on("window-all-closed", () => {
    /* stay in the tray */
  });
  app.on("before-quit", () => {
    quitting = true;
  });
  app.on("will-quit", (e) => {
    if (stopping || !handle) return;
    e.preventDefault();
    // a downloaded update installs now, silently, once the helper has stopped (the installer waits for this process)
    void stopApp().finally(() => {
      if (updater?.readyToInstall()) updater.installOnQuit();
      else app.exit(0);
    });
  });

  void app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    // nothing a page asks for (camera, location, notifications...) is ever granted, in any session
    lockDown(session.defaultSession);
    giveTokenToOwnPages(session.defaultSession);
    const exe = app.getPath("exe");
    const knownUser = existsSync(join(dataHome, "settings.json"));
    handle = await startHelper({
      launch: { file: exe, args: packaged ? [] : [appDir] },
      uiDir: paths.ui,
      vlcSourceDir: paths.vlc,
      extensionDir: paths.extension,
      desktop,
      onQuit: () => app.quit(),
      onAttention: (id) => showWindow(`/job/${id}`),
      // "from the sound" for a video that plays in a browser: the app finds its stream itself (the page reader)
      readPage: (url, o) => readerOfPages().read(url, o),
      ...(testNet ? { net: testNet } : {}),
      updates: {
        status: () => updater?.status() ?? { supported: false, auto: true, current: VERSION, state: "idle" },
        check: async () => (updater ? updater.check() : { supported: false, auto: true, current: VERSION, state: "idle" }),
        install: async () => (updater ? updater.install() : { supported: false, auto: true, current: VERSION, state: "idle" }),
        seen: async () => updater?.seen(),
        setAuto: (on) => updater?.setAuto(on),
      },
      // yt-dlp keeps itself current in the installed app (a test run only when it names its own release server)
      ytdlpUpdates: packaged && (!TEST || !!process.env.SUBTITLY_YTDLP_RELEASES),
      // the installed app uses only its own key store: the developer fallbacks (OPENROUTER_API_KEY, a secrets/ folder
      // above the working folder) are for a development run, never for a right-click from some folder tree
      ...(packaged || (TEST && process.env.SUBTITLY_TEST_NO_KEY) ? { keyLoad: { searchFrom: [], env: {} } } : {}),
      // the first-run setup of a run with its own SUBTITLY_HOME goes to a sandbox registry key and a VLC folder inside
      // that home (or to SUBTITLY_TEST_REG_ROOT / SUBTITLY_TEST_VLC_DIR): see isolatedIntegrations() in the helper
    });
    const h = handle;
    // the installer starts the app again after an update with --updated: it comes back as it was (window open or tray only)
    const restart = takeRestartNote(dataHome);
    const afterUpdate = process.argv.includes("--updated");
    const backgroundStart = process.argv.includes("--background") || (afterUpdate && !restart?.showWindow);
    updater = new Updater({
      // electron-updater's autoUpdater is created on first use: never in development or in a test run without a feed
      engine: (updatesSupported ? electronUpdater.autoUpdater : {}) as unknown as UpdaterEngine,
      current: VERSION,
      changes: CHANGES,
      home: dataHome,
      supported: updatesSupported,
      ...(UPDATE_URL ? { feedUrl: UPDATE_URL } : {}),
      // the signed feed of a version: on GitHub next to its installer, or in the test feed's folder
      feedFiles: (version) => {
        const name = process.platform === "linux" ? "latest-linux.yml" : "latest.yml";
        const base = UPDATE_URL ? UPDATE_URL.replace(/\/*$/, "/") : `https://github.com/PreskoBB/subtitly/releases/download/v${version}/`;
        return { yml: `${base}${name}`, sig: `${base}${name}.sig` };
      },
      // a test feed brings its own key (only together with its own feed: whoever sets this process's environment owns the PC anyway)
      publicKey: UPDATE_URL && process.env.SUBTITLY_UPDATE_PUBKEY ? process.env.SUBTITLY_UPDATE_PUBKEY : UPDATE_PUBLIC_KEY,
      // a test copy next to a real install: download and check, never run an installer (it would replace the real one)
      noInstall: NO_INSTALL || !installedProgram,
      auto: () => h.settings.get().autoUpdate !== false,
      busy: () => h.jobs.list().some((j) => j.state === "running" || j.state === "queued"),
      onJobEnd: (fn) => h.jobs.subscribe((j) => (j.state === "done" || j.state === "error" || j.state === "cancelled" ? fn() : undefined)),
      windowVisible: () => !!win && !win.isDestroyed() && win.isVisible(),
      backgroundStart,
      knownUser,
      stopApp,
      log: (line) => h.log(line),
      ...(Number(process.env.SUBTITLY_UPDATE_FIRST_CHECK_MS) > 0 ? { firstCheckMs: Number(process.env.SUBTITLY_UPDATE_FIRST_CHECK_MS) } : {}),
    });
    updater.init();
    updater.start();
    startOverlay({ handle, uiDir: paths.ui, appDir, openExternal: openOutside, showApp: (hash) => showWindow(hash), test: TEST });
    if (TEST) (globalThis as { __subtitly?: unknown }).__subtitly = { handle, getWindow: () => win, handleArgs, bubbles: bubbleController, updater, pageReader: readerOfPages, trayMenu };
    createTray();
    const firstRun = !handle.settings.get().setupDone;
    // a start by Windows or by VLC stays hidden in the tray, except on the very first run, which shows the checklist
    const argv = afterUpdate && !restart?.showWindow && !process.argv.includes("--background") ? [...process.argv, "--background"] : process.argv;
    handleArgs(argv.includes("--background") && firstRun ? argv.filter((a) => a !== "--background") : argv);
    if (TEST) showWindow();
  }).catch(startFailed);
}
