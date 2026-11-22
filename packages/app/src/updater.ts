/**
 * The app updates itself from GitHub Releases (electron-updater): NSIS on Windows, the AppImage on Linux.
 *
 *  - first check about 30 s after the start, then every 6 hours, while "Update automatically" is on (the default);
 *    "Check now" in Settings checks at any time;
 *  - a new version is downloaded in the background, never while a job runs (it waits for the job to end);
 *  - it is installed when the app quits, or when the person picks "Restart to update" (tray or Settings); a version
 *    that was already downloaded before this start installs at once when the app started in the background and is idle
 *    ("at next start"); never while a job runs;
 *  - after an update the window shows a calm note, once: "Updated to vX" and that version's line from the changelog.
 *
 * Who made an update: the builds are not code-signed yet (docs/CODE-SIGNING.md), so electron-updater's Windows signature
 * check stays off (app-update.yml names no publisherName). Instead every release's feed is signed: latest.yml (Windows)
 * and latest-linux.yml (Linux) carry a detached Ed25519 signature, latest.yml.sig, made on the owner's PC with a key that
 * never leaves it (tools/sign-release.mjs). Before anything is downloaded the app fetches the feed and its signature
 * itself, checks the signature with UPDATE_PUBLIC_KEY below, and requires that the signed file names the same version,
 * installer and SHA-512 that electron-updater found. electron-updater then checks the download (full or differential:
 * both end with a SHA-512 over the whole file) against that signed SHA-512. A missing signature, a wrong one or any
 * mismatch: that version is not taken, one line goes to the log, the window shows nothing alarming.
 *
 * SUBTITLY_UPDATE_URL points the updater at a generic feed (a folder with latest.yml and the installer) instead of
 * GitHub: the release workflow's end-to-end update test uses it, with its own throwaway key in SUBTITLY_UPDATE_PUBKEY
 * (accepted only together with SUBTITLY_UPDATE_URL). Without a feed of their own, SUBTITLY_TEST=1 runs never check.
 */
import { verify, createPublicKey } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { load as loadYaml } from "js-yaml";
import type { UpdateStatus, UpdatesControl } from "@subtitly/helper";

/**
 * The Subtitly release key (Ed25519, SPKI DER, base64). Its private half is secrets/update-signing-key.pem on the owner's
 * PC; tools/sign-release.mjs signs each release's latest.yml / latest-linux.yml with it.
 */
export const UPDATE_PUBLIC_KEY = "MCowBQYDK2VwAyEAmrZGlCgTQPUpW4n/PUl8On07ox9nfJ5pxutRsPNeNTo=";

/** What electron-updater says it found (its UpdateInfo, the parts that decide what is downloaded). */
export interface FoundUpdate {
  version: string;
  path?: string;
  sha512?: string;
  files?: { url: string; sha512: string; size?: number }[];
}

export type FeedVerdict = "ok" | "missing" | "invalid";

/** Is this Ed25519 signature (base64) over these exact bytes made by the key (base64 SPKI)? */
export function feedSignatureOk(bytes: Uint8Array, sigBase64: string, publicKeyBase64: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKeyBase64, "base64"), format: "der", type: "spki" });
    const sig = Buffer.from(sigBase64.trim(), "base64");
    return key.asymmetricKeyType === "ed25519" && sig.length === 64 && verify(null, bytes, key, sig);
  } catch {
    return false;
  }
}

/**
 * Fetch the feed file and its signature, check the signature, and require that the signed file describes exactly the
 * update electron-updater found (version, installer path and SHA-512, every file's name and SHA-512).
 * "missing": no signature (or the feed could not be read) yet; "invalid": a bad signature or a mismatch.
 */
export async function vetUpdate(found: FoundUpdate, urls: { yml: string; sig: string }, publicKey: string, fetchImpl: typeof fetch = fetch): Promise<FeedVerdict> {
  let yml: Uint8Array;
  let sig: string;
  try {
    const [y, s] = await Promise.all([fetchImpl(urls.yml, { signal: AbortSignal.timeout(60_000) }), fetchImpl(urls.sig, { signal: AbortSignal.timeout(60_000) })]);
    if (!y.ok || !s.ok) return "missing";
    yml = new Uint8Array(await y.arrayBuffer());
    sig = await s.text();
  } catch {
    return "missing";
  }
  if (!feedSignatureOk(yml, sig, publicKey)) return "invalid";
  let doc: { version?: unknown; path?: unknown; sha512?: unknown; files?: { url?: unknown; sha512?: unknown }[] };
  try {
    doc = (loadYaml(Buffer.from(yml).toString("utf8")) ?? {}) as typeof doc;
  } catch {
    return "invalid";
  }
  const filesOf = (list: { url?: unknown; sha512?: unknown }[] | undefined): string =>
    (Array.isArray(list) ? list : [])
      .map((f) => `${String(f.url)} ${String(f.sha512)}`)
      .sort()
      .join("\n");
  const same =
    String(doc.version) === found.version &&
    (found.path === undefined || String(doc.path) === found.path) &&
    (found.sha512 === undefined || String(doc.sha512) === found.sha512) &&
    filesOf(doc.files) === filesOf(found.files) &&
    filesOf(doc.files) !== "";
  return same ? "ok" : "invalid";
}

/** The part of electron-updater's AppUpdater this module uses (tests pass a fake). */
export interface UpdaterEngine {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowDowngrade: boolean;
  allowPrerelease: boolean;
  disableWebInstaller: boolean;
  logger: { info(m: unknown): void; warn(m: unknown): void; error(m: unknown): void; debug?(m: unknown): void } | null;
  on(event: string, listener: (...args: any[]) => void): unknown;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  setFeedURL(options: Record<string, unknown>): void;
}

export interface UpdaterOptions {
  engine: UpdaterEngine;
  /** This app's version and its changelog line. */
  current: string;
  changes: string;
  /** The app's data folder: update.json (last version seen, the note) and update-restart.json. */
  home: string;
  /** False in development, in tests without SUBTITLY_UPDATE_URL, and for a Linux build that is not an AppImage. */
  supported: boolean;
  /** A generic feed instead of GitHub (SUBTITLY_UPDATE_URL). */
  feedUrl?: string;
  /** Check and download only, never install (SUBTITLY_UPDATE_NO_INSTALL=1: a test copy on a PC with a real install). */
  noInstall?: boolean;
  /** Where the signed feed of a version is: latest.yml (latest-linux.yml) and its .sig. */
  feedFiles: (version: string) => { yml: string; sig: string };
  /** The key the feed must be signed with (UPDATE_PUBLIC_KEY; a test feed brings its own). */
  publicKey: string;
  fetchImpl?: typeof fetch;
  auto: () => boolean;
  /** True while a job runs or waits. */
  busy: () => boolean;
  /** Call `fn` whenever a job ends; returns the unsubscribe function. */
  onJobEnd: (fn: () => void) => () => void;
  windowVisible: () => boolean;
  /** Started by Windows, by VLC or by the installer after an update: nobody is looking at the app. */
  backgroundStart: boolean;
  /** The person used the app before (settings existed): an update from 0.1, which kept no update.json, gets the note too. */
  knownUser: boolean;
  /** Stop the helper (server, jobs) before the installer runs. */
  stopApp: () => Promise<void>;
  onChange?: (s: UpdateStatus) => void;
  log: (line: string) => void;
  firstCheckMs?: number;
  everyMs?: number;
  now?: () => number;
}

interface UpdateFile {
  lastRunVersion?: string;
  /** Downloaded and not installed yet: installs at the next start when the app is idle. */
  pendingVersion?: string;
  /** Written by 0.2.0-0.2.3 (a version refused for good); no longer read: a refusal now lasts for the session only. */
  refused?: string[];
  note?: { from: string; to: string; notes: string; seen: boolean };
}

export const FIRST_CHECK_MS = 30_000;
export const CHECK_EVERY_MS = 6 * 3600_000;

/** 0.2.10 > 0.2.9 (numbers, not text); a missing part counts as 0. */
export function newerThan(a: string, b: string): boolean {
  const pa = a.split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  return false;
}

/** No connection, a name that does not resolve, a timeout: "offline". Everything else: "failed". Never the raw text. */
export function errorKind(e: unknown): "offline" | "failed" {
  const m = `${(e as Error)?.message ?? e} ${(e as { code?: string })?.code ?? ""}`;
  return /ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_NETWORK|ERR_CONNECTION|ERR_ADDRESS_UNREACHABLE|ERR_TIMED_OUT|ERR_PROXY|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|socket hang up|net::/i.test(m) ? "offline" : "failed";
}

export class Updater implements UpdatesControl {
  private s: UpdateStatus;
  private file: UpdateFile = {};
  private timers: ReturnType<typeof setTimeout>[] = [];
  private downloading = false;
  private installing = false;
  private waitOff: (() => void) | undefined;
  private manual = false;

  constructor(private readonly o: UpdaterOptions) {
    this.s = { supported: o.supported, auto: o.auto(), current: o.current, state: "idle" };
  }

  private get updateFile(): string {
    return join(this.o.home, "update.json");
  }
  static restartFile(home: string): string {
    return join(home, "update-restart.json");
  }

  /** Read update.json: was this start the first one after an update? Then the note is set (shown once). */
  init(): void {
    try {
      this.file = JSON.parse(readFileSync(this.updateFile, "utf8")) as UpdateFile;
    } catch {
      this.file = {};
    }
    const last = this.file.lastRunVersion;
    if ((last && last !== this.o.current && newerThan(this.o.current, last)) || (!last && this.o.knownUser)) {
      this.file.note = { from: last ?? "", to: this.o.current, notes: this.o.changes, seen: false };
      this.o.log(`update: now running ${this.o.current} (was ${last ?? "an older version"})`);
    }
    if (this.file.pendingVersion && !newerThan(this.file.pendingVersion, this.o.current)) delete this.file.pendingVersion;
    this.file.lastRunVersion = this.o.current;
    this.save();
    if (this.file.note && !this.file.note.seen) this.s.justUpdated = { from: this.file.note.from, to: this.file.note.to, notes: this.file.note.notes };
  }

  private save(): void {
    try {
      mkdirSync(this.o.home, { recursive: true });
      const tmp = `${this.updateFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.file, null, 2), "utf8");
      renameSync(tmp, this.updateFile);
    } catch (e) {
      this.o.log(`update: cannot write update.json (${(e as Error).message})`);
    }
  }

  private set(patch: Partial<UpdateStatus>, drop: (keyof UpdateStatus)[] = []): void {
    const next = { ...this.s, ...patch, auto: this.o.auto() };
    for (const k of drop) delete next[k];
    this.s = next;
    this.o.onChange?.(this.status());
  }

  status(): UpdateStatus {
    return { ...this.s, auto: this.o.auto() };
  }

  /** Wire electron-updater and plan the checks. Nothing happens when updates are not supported here. */
  start(): void {
    if (!this.o.supported) return;
    const e = this.o.engine;
    e.autoDownload = false; // downloads wait for a moment without a job
    e.autoInstallOnAppQuit = false; // the quit path installs it itself, after the helper has stopped
    e.allowDowngrade = false;
    e.allowPrerelease = false;
    e.disableWebInstaller = true;
    e.logger = {
      info: (m) => this.o.log(`update: ${String(m)}`),
      warn: (m) => this.o.log(`update: ${String(m)}`),
      error: (m) => this.o.log(`update error: ${String(m).split("\n")[0]}`),
      debug: () => undefined,
    };
    if (this.o.feedUrl) e.setFeedURL({ provider: "generic", url: this.o.feedUrl, useMultipleRangeRequest: false });
    e.on("checking-for-update", () => this.set({ state: "checking" }, ["error"]));
    e.on("update-available", (info: FoundUpdate) => {
      if (!this.o.auto() && !this.manual) return void this.set({ state: "available", version: info.version }, ["error", "percent"]);
      this.vetting = this.vetThenDownload(info);
    });
    e.on("update-not-available", () => this.set({ state: "none", checkedAt: this.now() }, ["version", "percent", "error"]));
    e.on("download-progress", (p: { percent: number }) => this.set({ state: "downloading", percent: Math.max(0, Math.min(100, p.percent)) }));
    e.on("update-downloaded", (info: { version: string }) => {
      this.downloading = false;
      const before = this.file.pendingVersion;
      this.file.pendingVersion = info.version;
      this.save();
      this.set({ state: "ready", version: info.version, percent: 100 }, ["error"]);
      this.o.log(`update: ${info.version} is downloaded and checked`);
      // downloaded before this start and nobody is using the app: this is the "next start" it was waiting for
      if (before === info.version && this.o.backgroundStart && !this.o.windowVisible() && !this.o.busy()) void this.installNow(true);
    });
    e.on("error", (err: unknown) => {
      this.downloading = false;
      this.set({ state: "error", error: errorKind(err), checkedAt: this.now() }, ["percent"]);
    });
    this.plan();
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private plan(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    if (!this.o.supported || !this.o.auto()) return;
    const first = setTimeout(() => void this.runCheck(false), this.o.firstCheckMs ?? FIRST_CHECK_MS);
    const every = setInterval(() => void this.runCheck(false), this.o.everyMs ?? CHECK_EVERY_MS);
    first.unref?.();
    every.unref?.();
    this.timers.push(first, every);
  }

  setAuto(_on: boolean): void {
    this.s.auto = this.o.auto();
    this.plan();
    this.o.onChange?.(this.status());
  }

  private async runCheck(manual: boolean): Promise<void> {
    if (!this.o.supported || this.installing) return;
    if (this.s.state === "ready" || this.downloading) return;
    this.manual = manual;
    try {
      await this.o.engine.checkForUpdates();
      // "Check now" answers once the signed feed was checked too
      await this.vetting;
    } catch (err) {
      this.set({ state: "error", error: errorKind(err), checkedAt: this.now() }, ["percent"]);
    }
  }

  async check(): Promise<UpdateStatus> {
    await this.runCheck(true);
    return this.status();
  }

  private noted = new Set<string>();
  /**
   * Versions whose signed feed did not check out, with what the update offered: not taken again in this session while it
   * offers the same thing. A changed feed for that version, or the next start, is checked again (a feed re-uploaded
   * between the two fetches must not block a version for ever).
   */
  private refused = new Map<string, string>();
  private vetting: Promise<void> | undefined;

  /** Nothing is downloaded before the release's signed feed says it is exactly this update. */
  private async vetThenDownload(info: FoundUpdate): Promise<void> {
    const v = info.version;
    const offered = `${info.path ?? ""}|${info.sha512 ?? ""}|${(info.files ?? []).map((f) => `${f.url}:${f.sha512}`).join(",")}`;
    if (this.refused.get(v) === offered) return void this.set({ state: "none", checkedAt: this.now() }, ["version", "percent", "error"]);
    this.set({ state: "available", version: v }, ["error", "percent"]);
    const verdict = await vetUpdate(info, this.o.feedFiles(v), this.o.publicKey, this.o.fetchImpl ?? fetch);
    if (verdict === "ok") return this.downloadWhenIdle();
    // calm in the window (it looks like "nothing new"); one line in the log
    this.set({ state: "none", checkedAt: this.now() }, ["version", "percent", "error"]);
    if (verdict === "invalid") {
      this.refused.set(v, offered);
      this.o.log(`update: ${v} refused: its update feed is not signed by the Subtitly release key or does not match the update offered (checked again when its feed changes or at the next start)`);
    } else if (!this.noted.has(v)) {
      // a release whose signature is not there yet (or the feed could not be read): not taken now, checked again later
      this.noted.add(v);
      this.o.log(`update: ${v} not taken yet: its signed update feed could not be read; checking again later`);
    }
  }

  private downloadWhenIdle(): void {
    if (this.downloading) return;
    if (this.o.busy()) {
      this.waitOff?.();
      this.waitOff = this.o.onJobEnd(() => {
        if (this.o.busy()) return;
        this.waitOff?.();
        this.waitOff = undefined;
        this.downloadWhenIdle();
      });
      return;
    }
    this.downloading = true;
    this.set({ state: "downloading", percent: 0 });
    this.o.engine.downloadUpdate().catch((err: unknown) => {
      this.downloading = false;
      this.set({ state: "error", error: errorKind(err), checkedAt: this.now() }, ["percent"]);
    });
  }

  /** "Restart to update": now, or as soon as no job runs. */
  async install(): Promise<UpdateStatus> {
    if (this.s.state !== "ready") return this.status();
    if (this.o.noInstall) return this.status();
    if (!this.o.busy()) {
      // a moment later: the answer to the click goes out before the helper stops
      setTimeout(() => void this.installNow(true), 300);
      return this.status();
    }
    this.set({ waitingForJob: true });
    this.waitOff?.();
    this.waitOff = this.o.onJobEnd(() => {
      if (this.o.busy()) return;
      this.waitOff?.();
      this.waitOff = undefined;
      void this.installNow(true);
    });
    return this.status();
  }

  /** The app is quitting: install the downloaded version (silently, without starting the app again). */
  readyToInstall(): boolean {
    return this.o.supported && !this.o.noInstall && this.s.state === "ready" && !this.installing;
  }

  installOnQuit(): void {
    if (!this.readyToInstall()) return;
    this.installing = true;
    this.o.log(`update: installing ${this.s.version} on quit`);
    this.o.engine.quitAndInstall(true, false);
  }

  private async installNow(runAfter: boolean): Promise<void> {
    if (!this.readyToInstall()) return;
    this.installing = true;
    try {
      writeFileSync(Updater.restartFile(this.o.home), JSON.stringify({ showWindow: this.o.windowVisible(), version: this.s.version, at: this.now() }), "utf8");
    } catch {
      /* the app comes back in the tray */
    }
    this.o.log(`update: installing ${this.s.version} and starting again`);
    await this.o.stopApp().catch(() => undefined);
    this.o.engine.quitAndInstall(true, runAfter);
  }

  async seen(): Promise<void> {
    if (this.file.note) this.file.note.seen = true;
    this.save();
    this.set({}, ["justUpdated"]);
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    this.waitOff?.();
  }
}

/** After "Restart to update" the app comes back as it was: with its window when the window was open. Read once. */
export function takeRestartNote(home: string): { showWindow: boolean } | undefined {
  const f = Updater.restartFile(home);
  if (!existsSync(f)) return undefined;
  try {
    const j = JSON.parse(readFileSync(f, "utf8")) as { showWindow?: boolean };
    return { showWindow: j.showWindow === true };
  } catch {
    return { showWindow: false };
  } finally {
    rmSync(f, { force: true });
  }
}
