/** yt-dlp keeps itself current: checked download, test run, atomic switch, the shipped copy as the fallback, quiet offline. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as openpgp from "openpgp";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { YtdlpUpdater, compareYtdlpVersions, parseYtdlpSums, resolveYtdlp, ytdlpCopyDir } from "../src/ytdlp.js";
import { YTDLP_KEY_FINGERPRINT, YTDLP_PUBLIC_KEY, type SumsVerifier, sumsVerifier, verifyYtdlpSums } from "../src/ytdlp-signature.js";

/** A signing key of the tests' own, standing in for yt-dlp's (the real one is checked below on a real release). */
let testKey: { armored: string; fingerprint: string; priv: openpgp.PrivateKey };
let otherKey: openpgp.PrivateKey;
let verifyWithTestKey: SumsVerifier;
const sign = async (data: Uint8Array, key = testKey.priv): Promise<Uint8Array> =>
  (await openpgp.sign({ message: await openpgp.createMessage({ binary: data }), signingKeys: key, detached: true, format: "binary" })) as Uint8Array;
beforeAll(async () => {
  const k = await openpgp.generateKey({ userIDs: [{ name: "subtitly test" }], format: "object" });
  testKey = { armored: k.publicKey.armor(), fingerprint: k.publicKey.getFingerprint(), priv: k.privateKey };
  otherKey = (await openpgp.generateKey({ userIDs: [{ name: "someone else" }], format: "object" })).privateKey;
  verifyWithTestKey = sumsVerifier(testKey.armored, testKey.fingerprint);
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), "subtitly-ytdlp-"));
  dirs.push(d);
  return d;
};
const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

/** A fake GitHub: /latest redirects to the tag, then SHA2-256SUMS (+ its signature by the test key) and the asset. */
function fakeReleases(o: { version: string; body: Buffer; sums?: string; offline?: boolean; sig?: "good" | "missing" | "other" | "tampered" }) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL) => {
    const u = String(url);
    calls.push(u);
    if (o.offline) throw new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND github.com") });
    const sums = o.sums ?? `${sha(o.body)}  yt-dlp.exe\n${"a".repeat(64)}  yt-dlp_linux\n`;
    if (u.endsWith("/latest")) return new Response(null, { status: 302, headers: { location: `https://github.com/yt-dlp/yt-dlp/releases/tag/${o.version}` } });
    if (u.endsWith("/SHA2-256SUMS.sig")) {
      if (o.sig === "missing") return new Response("Not Found", { status: 404 });
      // "tampered": the signature is of the honest list, but the list served is another one
      const signed = o.sig === "tampered" ? `${"d".repeat(64)}  yt-dlp.exe\n` : sums;
      return new Response(new Uint8Array(await sign(new TextEncoder().encode(signed), o.sig === "other" ? otherKey : testKey.priv)));
    }
    if (u.endsWith("/SHA2-256SUMS")) return new Response(sums);
    if (u.endsWith("/yt-dlp.exe")) return new Response(new Uint8Array(o.body));
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function setup(over: { version?: string; body?: Buffer; sums?: string; offline?: boolean; sig?: "good" | "missing" | "other" | "tampered"; bundledVersion?: string; runs?: (f: string) => string | undefined } = {}) {
  const root = scratch();
  const bundled = join(root, "app", "yt-dlp.exe");
  mkdirSync(join(root, "app"), { recursive: true });
  writeFileSync(bundled, "shipped copy");
  const body = over.body ?? Buffer.from("MZ newer yt-dlp");
  const rel = fakeReleases({ version: over.version ?? "2026.11.10", body, ...(over.sums ? { sums: over.sums } : {}), ...(over.offline ? { offline: true } : {}), ...(over.sig ? { sig: over.sig } : {}) });
  let now = 1_800_000_000_000;
  const dir = join(root, "copies");
  const make = () =>
    new YtdlpUpdater({
      dir,
      bundled,
      platform: "win32",
      fetch: rel.fetchImpl,
      verifySums: verifyWithTestKey,
      now: () => now,
      version: async (f) => (over.runs ? over.runs(f) : f === bundled ? (over.bundledVersion ?? "2026.10.01") : readFileSync(f, "utf8").startsWith("MZ") ? (over.version ?? "2026.11.10") : undefined),
    });
  return { root, dir, bundled, rel, make, later: (ms: number) => (now += ms) };
}

describe("yt-dlp versions and checksums", () => {
  it("orders release versions by date (and the .N re-releases)", () => {
    expect(compareYtdlpVersions("2026.11.10", "2026.10.01")).toBeGreaterThan(0);
    expect(compareYtdlpVersions("2026.11.10.1", "2026.11.10")).toBeGreaterThan(0);
    expect(compareYtdlpVersions("2026.1.5", "2026.01.05")).toBe(0);
    expect(compareYtdlpVersions("nightly", "2026.01.05")).toBeLessThan(0);
  });
  it("reads the release's SHA2-256SUMS", () => {
    expect(parseYtdlpSums(`${"b".repeat(64)}  yt-dlp.exe\r\nnot a line\n`).get("yt-dlp.exe")).toBe("b".repeat(64));
  });
  it("keeps its copies with the app's machine-local data, never in the program folder", () => {
    expect(ytdlpCopyDir({ LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local" }, "win32")).toBe(join("C:\\Users\\x\\AppData\\Local", "Subtitly", "yt-dlp"));
    expect(ytdlpCopyDir({ XDG_DATA_HOME: "/home/x/.local/share" }, "linux")).toBe(join("/home/x/.local/share", "subtitly", "yt-dlp"));
    expect(ytdlpCopyDir({ SUBTITLY_HOME: "/tmp/h", LOCALAPPDATA: "C:\\L" }, "win32")).toBe(join("/tmp/h", "yt-dlp"));
  });
});

describe("the yt-dlp release signature", () => {
  const fixture = (name: string): Uint8Array => new Uint8Array(readFileSync(join(import.meta.dirname, "fixtures", name)));
  const realSums = fixture("yt-dlp-2026.10.26.SHA2-256SUMS");
  const realSig = fixture("yt-dlp-2026.10.26.SHA2-256SUMS.sig");

  it("the pinned key is the yt-dlp release key (fingerprint) and verifies a real release's SHA2-256SUMS.sig", async () => {
    expect((await openpgp.readKey({ armoredKey: YTDLP_PUBLIC_KEY })).getFingerprint().toUpperCase()).toBe(YTDLP_KEY_FINGERPRINT);
    expect(YTDLP_KEY_FINGERPRINT).toBe("AC0CBBE6848D6A873464AF4E57CF65933B5A7581");
    expect(await verifyYtdlpSums(realSums, realSig)).toBe(true);
  });

  it("refuses a changed list, an empty signature and a signature made by another key", async () => {
    const text = Buffer.from(realSums).toString("utf8");
    const changed = new TextEncoder().encode((text[0] === "0" ? "1" : "0") + text.slice(1));
    expect(await verifyYtdlpSums(changed, realSig)).toBe(false);
    expect(await verifyYtdlpSums(realSums, new Uint8Array())).toBe(false);
    expect(await verifyYtdlpSums(realSums, await sign(realSums, otherKey))).toBe(false);
    // a key whose fingerprint is not the pinned one is never trusted, even with its own good signature
    expect(await sumsVerifier(testKey.armored, YTDLP_KEY_FINGERPRINT)(realSums, await sign(realSums))).toBe(false);
  });
});

describe("YtdlpUpdater", () => {
  it("refuses an update whose SHA2-256SUMS is unsigned, signed by another key or not the list that was signed; the copy in use stays", async () => {
    for (const sig of ["missing", "other", "tampered"] as const) {
      const t = setup({ sig });
      const lines: string[] = [];
      const u = new YtdlpUpdater({ dir: t.dir, bundled: t.bundled, platform: "win32", fetch: t.rel.fetchImpl, verifySums: verifyWithTestKey, version: async () => "2026.10.01", log: (l) => lines.push(l) });
      await u.load();
      expect(await u.check(), sig).toBe("unsigned");
      expect(u.best(), sig).toBe(t.bundled);
      expect(t.rel.calls.some((c) => c.endsWith("/yt-dlp.exe")), `${sig}: the program itself is never fetched`).toBe(false);
      expect(lines.filter((l) => /refused/.test(l)), sig).toHaveLength(1);
    }
  });

  it("fetches a newer release, checks it against SHA2-256SUMS, test-runs it and then uses it", async () => {
    const t = setup();
    const u = t.make();
    await u.load();
    expect(u.best()).toBe(t.bundled);
    expect(await u.check()).toBe("updated");
    const best = u.best() as string;
    expect(best).not.toBe(t.bundled);
    expect(readFileSync(best, "utf8")).toBe("MZ newer yt-dlp");
    expect(resolveYtdlp(undefined, { SUBTITLY_YTDLP: t.bundled })).toBe(best);
    // the person's own yt-dlp (Settings) still wins
    expect(resolveYtdlp(t.bundled, {})).toBe(t.bundled);
    expect(u.info()).toMatchObject({ version: "2026.11.10", updated: true });
    // a second start reads the same state
    const again = t.make();
    await again.load();
    expect(again.best()).toBe(best);
  });

  it("checks at most once a day", async () => {
    const t = setup();
    const u = t.make();
    await u.load();
    await u.check();
    const n = t.rel.calls.length;
    expect(await u.check()).toBe("recent");
    expect(t.rel.calls.length).toBe(n);
    t.later(25 * 3600_000);
    expect(await u.check()).toBe("current");
  });

  it("a download that does not match the checksum is thrown away and the shipped copy stays in use", async () => {
    const t = setup({ sums: `${"c".repeat(64)}  yt-dlp.exe\n` });
    const u = t.make();
    await u.load();
    expect(await u.check()).toBe("failed");
    expect(u.best()).toBe(t.bundled);
    const files = existsSync(t.dir) ? readdirSync(t.dir, { recursive: true }).map(String) : [];
    expect(files.some((f) => f.endsWith(".exe") || f.endsWith(".download"))).toBe(false);
  });

  it("a copy that does not run is never used", async () => {
    const t = setup({ runs: (f) => (f.endsWith(join("app", "yt-dlp.exe")) ? "2026.10.01" : undefined) });
    const u = t.make();
    await u.load();
    expect(await u.check()).toBe("failed");
    expect(u.best()).toBe(t.bundled);
  });

  it("nothing to do when the shipped copy is already the newest", async () => {
    const t = setup({ version: "2026.10.01" });
    const u = t.make();
    await u.load();
    expect(await u.check()).toBe("current");
    expect(t.rel.calls.some((c) => c.endsWith("yt-dlp.exe"))).toBe(false);
    expect(u.best()).toBe(t.bundled);
  });

  it("offline: quiet, nothing changes, and it does not hammer the network (next try in a day)", async () => {
    const t = setup({ offline: true });
    const u = t.make();
    await u.load();
    expect(await u.check()).toBe("offline");
    expect(u.best()).toBe(t.bundled);
    expect(await u.check()).toBe("recent");
  });

  it("an app update that ships a newer yt-dlp than the fetched one: the shipped one is used again", async () => {
    const t = setup();
    const u = t.make();
    await u.load();
    await u.check();
    expect(u.best()).not.toBe(t.bundled);
    // the new installer replaced the shipped file with a newer release
    writeFileSync(t.bundled, "a newer shipped copy");
    const after = new YtdlpUpdater({ dir: t.dir, bundled: t.bundled, platform: "win32", fetch: t.rel.fetchImpl, verifySums: verifyWithTestKey, version: async (f) => (f === t.bundled ? "2026.12.01" : "2026.11.10") });
    await after.load();
    expect(after.best()).toBe(t.bundled); // unknown shipped version: trust the shipped copy
    expect(await after.check(true)).toBe("current");
    expect(after.best()).toBe(t.bundled);
    expect(after.info()).toMatchObject({ version: "2026.12.01", updated: false });
  });

  it("removes the older fetched copy after a switch", async () => {
    const t = setup();
    const u = t.make();
    await u.load();
    await u.check();
    const first = u.best() as string;
    const newer = setup({ version: "2026.12.24", body: Buffer.from("MZ even newer") });
    const v = new YtdlpUpdater({ dir: t.dir, bundled: t.bundled, platform: "win32", fetch: newer.rel.fetchImpl, verifySums: verifyWithTestKey, now: () => 1_900_000_000_000, version: async (f) => (f === t.bundled ? "2026.10.01" : readFileSync(f, "utf8") === "MZ even newer" ? "2026.12.24" : "2026.11.10") });
    await v.load();
    expect(await v.check()).toBe("updated");
    expect(v.best()).not.toBe(first);
    expect(existsSync(first)).toBe(false);
  });
});
