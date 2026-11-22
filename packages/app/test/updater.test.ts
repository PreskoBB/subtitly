/** The update logic around electron-updater, with a fake engine: when it checks, downloads and installs, and when not. */
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type FoundUpdate, UPDATE_PUBLIC_KEY, Updater, type UpdaterEngine, type UpdaterOptions, errorKind, feedSignatureOk, newerThan, takeRestartNote, vetUpdate } from "../src/updater.js";

/** A release key of the tests' own and the signed feed (latest.yml + .sig) of a version, as tools/sign-release.mjs makes it. */
const release = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");
const pub = (k: ReturnType<typeof generateKeyPairSync>) => createPublicKey(k.privateKey).export({ type: "spki", format: "der" }).toString("base64");
const PUB = pub(release);
const sha = (v: string) => `sha-of-${v}==`;
const found = (v: string): FoundUpdate => ({ version: v, path: "Subtitly-Setup.exe", sha512: sha(v), files: [{ url: "Subtitly-Setup.exe", sha512: sha(v), size: 1000 }] });
const yml = (v: string, hash = sha(v)) => `version: ${v}\nfiles:\n  - url: Subtitly-Setup.exe\n    sha512: ${hash}\n    size: 1000\npath: Subtitly-Setup.exe\nsha512: ${hash}\nreleaseDate: '2026-11-20T00:00:00.000Z'\n`;
const sigOf = (text: string, key = release) => sign(null, Buffer.from(text), key.privateKey).toString("base64");
type Feed = { yml?: string; sig?: string };
function feedFetch(feeds: Record<string, Feed>): typeof fetch {
  return (async (url: string | URL) => {
    const m = /\/v([^/]+)\/latest\.yml(\.sig)?$/.exec(String(url));
    const f = m ? feeds[m[1] as string] : undefined;
    const body = m?.[2] ? f?.sig : f?.yml;
    return body === undefined ? new Response("Not Found", { status: 404 }) : new Response(body);
  }) as typeof fetch;
}
const signedFeed = (v: string): Feed => ({ yml: yml(v), sig: sigOf(yml(v)) });

class FakeEngine extends EventEmitter {
  autoDownload = true;
  autoInstallOnAppQuit = true;
  allowDowngrade = true;
  allowPrerelease = true;
  disableWebInstaller = false;
  logger: UpdaterEngine["logger"] = null;
  checks = 0;
  downloads = 0;
  installs: [boolean | undefined, boolean | undefined][] = [];
  feed: Record<string, unknown> | undefined;
  next: { version?: string; error?: Error; cached?: boolean; found?: FoundUpdate } = {};
  async checkForUpdates(): Promise<unknown> {
    this.checks++;
    this.emit("checking-for-update");
    if (this.next.error) {
      this.emit("error", this.next.error);
      throw this.next.error;
    }
    if (this.next.version) this.emit("update-available", this.next.found ?? found(this.next.version));
    else this.emit("update-not-available", {});
    return {};
  }
  async downloadUpdate(): Promise<unknown> {
    this.downloads++;
    if (!this.next.cached) this.emit("download-progress", { percent: 50 });
    this.emit("update-downloaded", { version: this.next.version });
    return [];
  }
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void {
    this.installs.push([isSilent, isForceRunAfter]);
  }
  setFeedURL(o: Record<string, unknown>): void {
    this.feed = o;
  }
}

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
  vi.useRealTimers();
});

function make(over: Partial<UpdaterOptions> = {}, engine = new FakeEngine(), feeds: Record<string, Feed> = { "0.2.4": signedFeed("0.2.4") }) {
  const home = over.home ?? mkdtempSync(join(tmpdir(), "subtitly-upd-"));
  homes.push(home);
  let busy = false;
  const jobEnd = new Set<() => void>();
  let stopped = 0;
  const lines: string[] = [];
  const u = new Updater({
    engine: engine as unknown as UpdaterEngine,
    current: "0.2.3",
    changes: "Faster search.",
    home,
    supported: true,
    auto: () => true,
    busy: () => busy,
    onJobEnd: (fn) => (jobEnd.add(fn), () => jobEnd.delete(fn)),
    windowVisible: () => false,
    backgroundStart: false,
    knownUser: false,
    stopApp: async () => void stopped++,
    log: (l) => void lines.push(l),
    feedFiles: (v) => ({ yml: `https://feed.test/v${v}/latest.yml`, sig: `https://feed.test/v${v}/latest.yml.sig` }),
    publicKey: PUB,
    fetchImpl: feedFetch(feeds),
    ...over,
  });
  return {
    u,
    engine,
    home,
    setBusy(b: boolean) {
      busy = b;
      if (!b) for (const fn of [...jobEnd]) fn();
    },
    stopped: () => stopped,
    lines,
  };
}

describe("versions and errors", () => {
  it("compares versions as numbers", () => {
    expect(newerThan("0.2.10", "0.2.9")).toBe(true);
    expect(newerThan("0.2.0", "0.1.7")).toBe(true);
    expect(newerThan("0.2.3", "0.2.3")).toBe(false);
    expect(newerThan("0.1.7", "0.2.0")).toBe(false);
  });
  it("never shows a raw message: no connection is 'offline', the rest 'failed'", () => {
    expect(errorKind(new Error("net::ERR_INTERNET_DISCONNECTED"))).toBe("offline");
    expect(errorKind(Object.assign(new Error("getaddrinfo ENOTFOUND github.com"), { code: "ENOTFOUND" }))).toBe("offline");
    expect(errorKind(new Error("HttpError: 404 Not Found"))).toBe("failed");
  });
});

describe("the signed update feed", () => {
  const urls = { yml: "https://feed.test/v0.2.4/latest.yml", sig: "https://feed.test/v0.2.4/latest.yml.sig" };
  it("the app pins a real Ed25519 public key", () => {
    expect(createPublicKey({ key: Buffer.from(UPDATE_PUBLIC_KEY, "base64"), format: "der", type: "spki" }).asymmetricKeyType).toBe("ed25519");
  });
  it("accepts a feed signed by the release key that names exactly the update found", async () => {
    expect(await vetUpdate(found("0.2.4"), urls, PUB, feedFetch({ "0.2.4": signedFeed("0.2.4") }))).toBe("ok");
    expect(feedSignatureOk(Buffer.from(yml("0.2.4")), sigOf(yml("0.2.4")), PUB)).toBe(true);
  });
  it("refuses a changed feed, a missing signature, another key, and a feed that names another installer or version", async () => {
    const changed = { yml: yml("0.2.4").replace("size: 1000", "size: 1001"), sig: sigOf(yml("0.2.4")) };
    expect(await vetUpdate(found("0.2.4"), urls, PUB, feedFetch({ "0.2.4": changed }))).toBe("invalid");
    expect(await vetUpdate(found("0.2.4"), urls, PUB, feedFetch({ "0.2.4": { yml: yml("0.2.4") } }))).toBe("missing");
    expect(await vetUpdate(found("0.2.4"), urls, PUB, feedFetch({ "0.2.4": { yml: yml("0.2.4"), sig: sigOf(yml("0.2.4"), other) } }))).toBe("invalid");
    expect(await vetUpdate(found("0.2.4"), urls, pub(other), feedFetch({ "0.2.4": signedFeed("0.2.4") }))).toBe("invalid");
    // electron-updater was handed another sha512 than the signed one: the signed feed wins, the update is refused
    expect(await vetUpdate({ ...found("0.2.4"), sha512: "something-else==", files: [{ url: "Subtitly-Setup.exe", sha512: "something-else==" }] }, urls, PUB, feedFetch({ "0.2.4": signedFeed("0.2.4") }))).toBe("invalid");
    expect(await vetUpdate(found("0.2.5"), urls, PUB, feedFetch({ "0.2.4": signedFeed("0.2.4") }))).toBe("invalid");
    expect(await vetUpdate(found("0.2.4"), urls, PUB, feedFetch({ "0.2.4": { yml: yml("0.2.4"), sig: "not base64 at all" } }))).toBe("invalid");
  });
  it("never downloads a version whose feed is not right; a bad one is skipped for this session, later versions are checked as usual", async () => {
    const t = make({}, new FakeEngine(), { "0.2.4": { yml: yml("0.2.4"), sig: sigOf(yml("0.2.4"), other) }, "0.2.5": signedFeed("0.2.5") });
    t.u.start();
    t.engine.next = { version: "0.2.4" };
    expect((await t.u.check()).state).toBe("none");
    expect(t.engine.downloads).toBe(0);
    expect(t.lines.filter((l) => /0\.2\.4 refused/.test(l))).toHaveLength(1);
    expect((await t.u.check()).state).toBe("none");
    expect(t.lines.filter((l) => /refused/.test(l))).toHaveLength(1);
    t.engine.next = { version: "0.2.5" };
    expect((await t.u.check()).state).toBe("ready");
    expect(t.engine.downloads).toBe(1);
    t.u.stop();
  });

  it("a refusal is not for ever: the same version with a corrected feed, or after a restart, is taken", async () => {
    const feeds: Record<string, Feed> = { "0.2.4": { yml: yml("0.2.4"), sig: sigOf(yml("0.2.4"), other) } };
    const engine = new FakeEngine();
    const t = make({}, engine, feeds);
    t.u.start();
    // first an upload that does not match its signed feed
    engine.next = { version: "0.2.4", found: { ...found("0.2.4"), sha512: "old==", files: [{ url: "Subtitly-Setup.exe", sha512: "old==", size: 1000 }] } };
    expect((await t.u.check()).state).toBe("none");
    expect(t.lines.filter((l) => /0\.2\.4 refused/.test(l))).toHaveLength(1);
    // the same offer again: still not taken, and no second line
    expect((await t.u.check()).state).toBe("none");
    expect(t.lines.filter((l) => /refused/.test(l))).toHaveLength(1);
    // the release is fixed and re-uploaded: electron-updater now offers another file for the same version
    feeds["0.2.4"] = signedFeed("0.2.4");
    engine.next = { version: "0.2.4" };
    expect((await t.u.check()).state).toBe("ready");
    t.u.stop();
    // a new start never remembers a refusal (nothing about it is written to update.json)
    const again = make({}, new FakeEngine(), { "0.2.4": signedFeed("0.2.4") });
    again.u.start();
    again.engine.next = { version: "0.2.4" };
    expect((await again.u.check()).state).toBe("ready");
    again.u.stop();
  });
  it("a release that is not signed yet is not taken now but is taken once its signature is there", async () => {
    const feeds: Record<string, Feed> = { "0.2.4": { yml: yml("0.2.4") } };
    const t = make({}, new FakeEngine(), feeds);
    t.u.start();
    t.engine.next = { version: "0.2.4" };
    expect((await t.u.check()).state).toBe("none");
    expect(t.engine.downloads).toBe(0);
    feeds["0.2.4"] = signedFeed("0.2.4");
    expect((await t.u.check()).state).toBe("ready");
    t.u.stop();
  });
});

describe("checking and downloading", () => {
  it("configures electron-updater: no download or install of its own, no prereleases or downgrades", () => {
    const { u, engine } = make({ feedUrl: "http://127.0.0.1:9/feed" });
    u.start();
    expect(engine).toMatchObject({ autoDownload: false, autoInstallOnAppQuit: false, allowDowngrade: false, allowPrerelease: false, disableWebInstaller: true });
    expect(engine.feed).toEqual({ provider: "generic", url: "http://127.0.0.1:9/feed", useMultipleRangeRequest: false });
    u.stop();
  });

  it("first checks 30 s after the start, then every 6 hours; never when automatic updates are off", async () => {
    vi.useFakeTimers();
    const a = make();
    a.u.start();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(a.engine.checks).toBe(0);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(a.engine.checks).toBe(1);
    await vi.advanceTimersByTimeAsync(6 * 3600_000);
    expect(a.engine.checks).toBe(2);
    a.u.stop();
    const off = make({ auto: () => false });
    off.u.start();
    await vi.advanceTimersByTimeAsync(7 * 3600_000);
    expect(off.engine.checks).toBe(0);
    // "Check now" works with automatic updates off, and downloads what it finds
    off.engine.next = { version: "0.2.4" };
    expect((await off.u.check()).state).toBe("ready");
    expect(off.engine.downloads).toBe(1);
  });

  it("downloads in the background and is ready to install; nothing newer means 'none'", async () => {
    const { u, engine } = make();
    u.start();
    expect((await u.check()).state).toBe("none");
    engine.next = { version: "0.2.4" };
    const s = await u.check();
    expect(s).toMatchObject({ state: "ready", version: "0.2.4", percent: 100 });
    expect(u.readyToInstall()).toBe(true);
    u.stop();
  });

  it("never downloads while a job runs: the download waits for the job to end", async () => {
    const t = make();
    t.u.start();
    t.setBusy(true);
    t.engine.next = { version: "0.2.4" };
    expect((await t.u.check()).state).toBe("available");
    expect(t.engine.downloads).toBe(0);
    t.setBusy(false);
    expect(t.engine.downloads).toBe(1);
    expect(t.u.status().state).toBe("ready");
    t.u.stop();
  });

  it("an offline check is a quiet 'offline' state, no exception", async () => {
    const { u, engine } = make();
    u.start();
    engine.next = { error: new Error("net::ERR_NAME_NOT_RESOLVED") };
    expect(await u.check()).toMatchObject({ state: "error", error: "offline" });
    u.stop();
  });

  it("does nothing at all where updates are not supported (development, tests)", async () => {
    const { u, engine } = make({ supported: false });
    u.start();
    expect((await u.check()).supported).toBe(false);
    expect(engine.checks).toBe(0);
    expect(engine.autoDownload).toBe(true); // untouched
  });
});

describe("installing", () => {
  it("installs on quit, silently and without starting again", async () => {
    const { u, engine } = make();
    u.start();
    engine.next = { version: "0.2.4" };
    await u.check();
    u.installOnQuit();
    expect(engine.installs).toEqual([[true, false]]);
    u.installOnQuit();
    expect(engine.installs).toHaveLength(1);
  });

  it("'Restart to update' stops the app first, installs silently and starts it again; it comes back as it was", async () => {
    const t = make({ windowVisible: () => true });
    t.u.start();
    t.engine.next = { version: "0.2.4" };
    await t.u.check();
    await t.u.install();
    await vi.waitFor(() => expect(t.engine.installs).toEqual([[true, true]]));
    expect(t.stopped()).toBe(1);
    expect(takeRestartNote(t.home)).toEqual({ showWindow: true });
    expect(takeRestartNote(t.home)).toBeUndefined();
  });

  it("'Restart to update' during a job waits for the job", async () => {
    const t = make();
    t.u.start();
    t.engine.next = { version: "0.2.4" };
    await t.u.check();
    t.setBusy(true);
    expect((await t.u.install()).waitingForJob).toBe(true);
    expect(t.engine.installs).toHaveLength(0);
    t.setBusy(false);
    await vi.waitFor(() => expect(t.engine.installs).toEqual([[true, true]]));
  });

  it("at the next start: a version downloaded before installs at once when the app started in the background and is idle", async () => {
    const home = mkdtempSync(join(tmpdir(), "subtitly-upd-"));
    writeFileSync(join(home, "update.json"), JSON.stringify({ lastRunVersion: "0.2.3", pendingVersion: "0.2.4" }));
    const t = make({ home, backgroundStart: true });
    t.u.init();
    t.u.start();
    t.engine.next = { version: "0.2.4", cached: true };
    await t.u.check();
    await vi.waitFor(() => expect(t.engine.installs).toEqual([[true, true]]));
    // with the window open it waits for the quit instead
    const home2 = mkdtempSync(join(tmpdir(), "subtitly-upd-"));
    writeFileSync(join(home2, "update.json"), JSON.stringify({ lastRunVersion: "0.2.3", pendingVersion: "0.2.4" }));
    const v = make({ home: home2, backgroundStart: true, windowVisible: () => true });
    v.u.init();
    v.u.start();
    v.engine.next = { version: "0.2.4", cached: true };
    expect((await v.u.check()).state).toBe("ready");
    expect(v.engine.installs).toHaveLength(0);
  });
});

describe("the 'Updated to vX' note", () => {
  it("is set once after an update, with this version's changelog line, and stays away once seen", async () => {
    const home = mkdtempSync(join(tmpdir(), "subtitly-upd-"));
    writeFileSync(join(home, "update.json"), JSON.stringify({ lastRunVersion: "0.2.2" }));
    const a = make({ home });
    a.u.init();
    expect(a.u.status().justUpdated).toEqual({ from: "0.2.2", to: "0.2.3", notes: "Faster search." });
    await a.u.seen();
    expect(a.u.status().justUpdated).toBeUndefined();
    const b = make({ home });
    b.u.init();
    expect(b.u.status().justUpdated).toBeUndefined();
    expect(JSON.parse(readFileSync(join(home, "update.json"), "utf8")).lastRunVersion).toBe("0.2.3");
  });

  it("a first install shows no note; an update from 0.1 (no update.json, but settings) does", () => {
    const fresh = make();
    fresh.u.init();
    expect(fresh.u.status().justUpdated).toBeUndefined();
    expect(existsSync(join(fresh.home, "update.json"))).toBe(true);
    const old = make({ knownUser: true });
    old.u.init();
    expect(old.u.status().justUpdated).toMatchObject({ from: "", to: "0.2.3" });
  });
});
