/** Guards the installer settings that the owner relies on: one click, this user only, no administrator prompt. */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, "..");
const yml = readFileSync(join(appDir, "electron-builder.yml"), "utf8");
/** The value of a top-level or nested `key: value` line inside one block ("nsis", "win", ...), without a YAML library. */
const block = (name: string): string => new RegExp(`^${name}:\\r?\\n((?:[ \\t]+.*\\r?\\n?|\\r?\\n)*)`, "m").exec(yml)?.[1] ?? "";
const value = (text: string, key: string): string | undefined => new RegExp(`^\\s*${key}:\\s*(.+?)\\s*$`, "m").exec(text)?.[1];

describe("installer configuration", () => {
  it("is a one-click, per-user installer that needs no administrator and starts the app after installing", () => {
    const nsis = block("nsis");
    expect(value(nsis, "oneClick")).toBe("true");
    expect(value(nsis, "perMachine")).toBe("false");
    expect(value(nsis, "allowElevation")).toBe("false");
    expect(value(nsis, "runAfterFinish")).toBe("true");
    expect(value(nsis, "deleteAppDataOnUninstall")).toBe("false");
    expect(value(block("win"), "requestedExecutionLevel")).toBe("asInvoker");
  });

  it("the installer is English only (not the language of Windows) and every name in it is the constant product name", () => {
    const nsis = block("nsis");
    expect(value(nsis, "multiLanguageInstaller")).toBe("false");
    expect(value(nsis, "language")).toBe('"1033"'); // English (United States)
    for (const key of ["shortcutName", "uninstallDisplayName"]) expect(value(nsis, key)).toBe("Subtitly");
    expect(value(yml, "productName")).toBe("Subtitly");
    expect(yml).not.toMatch(/Субтитрач/);
    expect(JSON.parse(readFileSync(join(appDir, "package.json"), "utf8")).productName).toBe("Subtitly");
  });

  it("builds a Windows installer and a Linux AppImage whose update feed is the public repository's GitHub Releases", () => {
    expect(block("win")).toMatch(/target:\s*nsis/);
    expect(block("linux")).toMatch(/target:\s*AppImage/);
    const pub = block("publish");
    expect(value(pub, "provider")).toBe("github");
    expect(value(pub, "owner")).toBe("PreskoBB");
    expect(value(pub, "repo")).toBe("subtitly");
    // unsigned builds must still update: electron-updater only checks a signature when a publisherName is named
    expect(yml).not.toMatch(/^\s*publisherName\s*:/m);
    // electron-builder itself never uploads: the workflow does (and only on a tag of the public repository)
    for (const s of ["dist", "pack"]) expect((JSON.parse(readFileSync(join(appDir, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts[s]).toContain("--publish never");
  });

  it("installs into Programs\\Subtitly (not the workspace package name), with stable download names and update blockmaps", () => {
    expect(value(block("extraMetadata"), "name")).toBe("Subtitly");
    const nsis = block("nsis");
    expect(value(nsis, "artifactName")).toBe("Subtitly-Setup.exe");
    expect(value(nsis, "differentialPackage")).toBe("true");
    expect(value(nsis, "include")).toBe("build/installer.nsh");
    expect(value(block("linux"), "artifactName")).toBe("Subtitly-x86_64.AppImage");
    const nsh = readFileSync(join(appDir, "build", "installer.nsh"), "utf8");
    // an install of 0.1.x (folder @subtitlyapp) moves, and the entries that start the app follow it
    expect(nsh).toMatch(/!macro customInit[\s\S]*"@subtitlyapp"[\s\S]*\\Subtitly"/);
    expect(nsh).toMatch(/!macro customInstall[\s\S]*CurrentVersion\\Run" "Subtitly" '"\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}" --background'/);
    for (const ext of [".mp4", ".mkv", ".avi", ".mov", ".m4v", ".webm", ".wmv", ".ts"]) {
      expect(nsh).toContain(`subtitlyRepointVerb "${ext}"`);
      expect(nsh).toContain(`SystemFileAssociations\\${ext}\\shell\\Subtitly"`);
    }
    // a real uninstall removes them; the removal of the old version during an update does not
    expect(nsh).toMatch(/!macro customUnInstall\s*\r?\n[^\n]*\r?\n\s*\$\{ifNot\} \$\{isUpdated\}/);
  });

  it("names the electron version that is installed (electron-builder cannot see it through the hoisted workspace)", () => {
    const installed = JSON.parse(readFileSync(join(appDir, "..", "..", "node_modules", "electron", "package.json"), "utf8")).version as string;
    expect(value(yml, "electronVersion")).toBe(installed);
  });

  it("each platform ships its own copy of the one pinned FFmpeg build (no npm FFmpeg packages any more)", async () => {
    expect(block("win")).toMatch(/from:\s*bin\/ffmpeg\/win32\s*\r?\n\s*to:\s*ffmpeg/);
    expect(block("linux")).toMatch(/from:\s*bin\/ffmpeg\/linux\s*\r?\n\s*to:\s*ffmpeg/);
    expect(yml).not.toMatch(/ffmpeg-static|ffprobe-static/);
    const pkg = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8")) as { dependencies?: Record<string, string>; scripts: Record<string, string> };
    expect(Object.keys(pkg.dependencies ?? {})).not.toContain("ffmpeg-static");
    for (const s of ["dist", "pack"]) expect(pkg.scripts[s]).toContain("fetch-ffmpeg.mjs");
    const { FFMPEG } = await import("../scripts/fetch-ffmpeg.mjs");
    // one version for both platforms, an LGPL build, every archive pinned by its SHA-256, the source and build info too
    expect(FFMPEG.archives.win32.name).toMatch(new RegExp(`${FFMPEG.version}-win64-lgpl`));
    expect(FFMPEG.archives.linux.name).toMatch(new RegExp(`${FFMPEG.version}-linux64-lgpl`));
    for (const f of [FFMPEG.archives.win32, FFMPEG.archives.linux, FFMPEG.source, FFMPEG.info]) expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(FFMPEG.source.name).toContain(FFMPEG.version);
  });

  it("the Windows installer ships the media-session reader compiled by the build, never the committed development copy", () => {
    expect(block("win")).toMatch(/from:\s*bin\/subtitly-media-session\.exe\s*\r?\n\s*to:\s*bin\/subtitly-media-session\.exe/);
    expect(yml).not.toMatch(/from:\s*\S*native\//);
    const pkg = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8")) as { scripts: Record<string, string> };
    for (const s of ["dist", "pack"]) expect(pkg.scripts[s]).toMatch(/build-media-session\.mjs.*electron-builder/);
    const wf = readFileSync(join(appDir, "..", "..", ".github", "workflows", "release.yml"), "utf8");
    expect(wf.indexOf("node packages/app/scripts/build-media-session.mjs")).toBeGreaterThan(-1);
    expect(wf.indexOf("node packages/app/scripts/build-media-session.mjs")).toBeLessThan(wf.indexOf("npx electron-builder --win"));
  });

  it("fetch-ffmpeg refuses an archive whose SHA-256 is not the pinned one", async () => {
    const { fetchPinned } = await import("../scripts/fetch-ffmpeg.mjs");
    const { mkdtempSync, writeFileSync: write, rmSync, existsSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const deps = mkdtempSync(join(tmpdir(), "ffdeps-"));
    const out = mkdtempSync(join(tmpdir(), "ffout-"));
    const prev = { dir: process.env.SUBTITLY_DEPS_DIR, repo: process.env.SUBTITLY_DEPS_REPO, gh: process.env.GITHUB_REPOSITORY };
    const realFetch = globalThis.fetch;
    try {
      write(join(deps, "tampered.zip"), "not the pinned bytes");
      process.env.SUBTITLY_DEPS_DIR = deps;
      process.env.SUBTITLY_DEPS_REPO = "example/none";
      globalThis.fetch = (async () => new Response("also wrong")) as typeof fetch;
      await expect(fetchPinned({ name: "tampered.zip", sha256: "0".repeat(64) }, out, () => undefined)).rejects.toThrow(/pinned SHA-256/);
      expect(existsSync(join(out, "tampered.zip"))).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
      for (const [k, v] of [["SUBTITLY_DEPS_DIR", prev.dir], ["SUBTITLY_DEPS_REPO", prev.repo], ["GITHUB_REPOSITORY", prev.gh]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(deps, { recursive: true, force: true });
      rmSync(out, { recursive: true, force: true });
    }
  });
});

describe("yt-dlp in the installer", () => {
  const pkg = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8")) as { scripts: Record<string, string> };

  it("is fetched, checked and shipped as resources/bin by every build that makes an installer", () => {
    expect(pkg.scripts.dist).toContain("fetch-ytdlp.mjs");
    expect(pkg.scripts.pack).toContain("fetch-ytdlp.mjs");
    expect(yml).toMatch(/from:\s*bin\s*\r?\n\s*to:\s*bin/);
    expect(yml).toMatch(/filter:\s*\["yt-dlp\*"\]/);
  });

  it("the release workflow uses the same checked download", () => {
    const wf = readFileSync(join(appDir, "..", "..", ".github", "workflows", "release.yml"), "utf8");
    expect(wf).toContain("scripts/fetch-ytdlp.mjs --platform win32");
    expect(wf).toContain("scripts/fetch-ytdlp.mjs --platform linux");
    expect(wf).not.toMatch(/curl[^\n]*yt-dlp/);
  });
});

describe("fetch-ytdlp: only a file that matches the release's SHA2-256SUMS is kept", async () => {
  const { parseSums, fetchYtdlp, sha256File, releaseBase } = await import("../scripts/fetch-ytdlp.mjs");
  const { createHash } = await import("node:crypto");
  const { mkdtempSync, readFileSync: read, rmSync, existsSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");

  const body = Buffer.from("MZ pretend this is yt-dlp.exe");
  const good = createHash("sha256").update(body).digest("hex");

  let sigOk = true;
  // the signature itself is checked by the helper's tests (real yt-dlp key, real release); here: is it asked for and obeyed
  const verifySums = async (_s: Uint8Array, sig: Uint8Array) => sig.length > 0 && Buffer.from(sig).toString() === "signature";
  function withFetch(sums: string, asset: Buffer, run: (calls: string[]) => Promise<void>): Promise<void> {
    const real = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      calls.push(String(url));
      if (String(url).endsWith("SHA2-256SUMS.sig")) return new Response(sigOk ? "signature" : "", { status: sigOk ? 200 : 404 });
      if (String(url).endsWith("SHA2-256SUMS")) return new Response(sums);
      return new Response(new Uint8Array(asset));
    }) as typeof fetch;
    return run(calls).finally(() => {
      globalThis.fetch = real;
    });
  }

  it("reads sha256sum lines", () => {
    const m = parseSums(`${good}  yt-dlp.exe\n${"a".repeat(64)} *yt-dlp_linux\nnot a line\n`);
    expect(m.get("yt-dlp.exe")).toBe(good);
    expect(m.get("yt-dlp_linux")).toBe("a".repeat(64));
    expect(m.size).toBe(2);
    expect(releaseBase()).toBe("https://github.com/yt-dlp/yt-dlp/releases/latest/download");
    expect(releaseBase("2026.10.01")).toBe("https://github.com/yt-dlp/yt-dlp/releases/download/2026.10.01");
  });

  it("keeps a download that matches, and does not download again when the file already matches", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ytdlp-ok-"));
    try {
      await withFetch(`${good}  yt-dlp.exe\n`, body, async (calls) => {
        const r = await fetchYtdlp({ platform: "win32", dir, log: () => undefined, verifySums });
        expect(r).toMatchObject({ downloaded: true, sha256: good });
        expect(read(join(dir, "yt-dlp.exe")).equals(body)).toBe(true);
        expect(await sha256File(join(dir, "yt-dlp.exe"))).toBe(good);
        const again = await fetchYtdlp({ platform: "win32", dir, log: () => undefined, verifySums });
        expect(again.downloaded).toBe(false);
        expect(calls.filter((c) => c.endsWith("yt-dlp.exe"))).toHaveLength(1);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deletes a download that does not match, stops, and leaves an older good file alone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ytdlp-bad-"));
    try {
      await withFetch(`${good}  yt-dlp.exe\n`, Buffer.from("tampered"), async () => {
        await expect(fetchYtdlp({ platform: "win32", dir, log: () => undefined, verifySums })).rejects.toThrow(/checksum mismatch/);
        expect(existsSync(join(dir, "yt-dlp.exe"))).toBe(false);
        expect(existsSync(join(dir, "yt-dlp.exe.download"))).toBe(false);
      });
      writeFileSync(join(dir, "yt-dlp.exe"), body);
      await withFetch(`${"b".repeat(64)}  yt-dlp.exe\n`, Buffer.from("something else"), async () => {
        await expect(fetchYtdlp({ platform: "win32", dir, log: () => undefined, verifySums })).rejects.toThrow(/checksum mismatch/);
        expect(read(join(dir, "yt-dlp.exe")).equals(body)).toBe(true);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops when SHA2-256SUMS is not signed by yt-dlp's key, before anything is downloaded", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ytdlp-unsigned-"));
    try {
      sigOk = false;
      await withFetch(`${good}  yt-dlp.exe
`, body, async (calls) => {
        await expect(fetchYtdlp({ platform: "win32", dir, log: () => undefined, verifySums })).rejects.toThrow(/not signed/);
        expect(calls.some((c) => c.endsWith("/yt-dlp.exe"))).toBe(false);
        expect(existsSync(join(dir, "yt-dlp.exe"))).toBe(false);
      });
    } finally {
      sigOk = true;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops when the release has no checksum for the file, or the platform has no build", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ytdlp-none-"));
    try {
      await withFetch(`${good}  something-else.exe\n`, body, async () => {
        await expect(fetchYtdlp({ platform: "win32", dir, log: () => undefined, verifySums })).rejects.toThrow(/no entry/);
      });
      await expect(fetchYtdlp({ platform: "darwin", dir, log: () => undefined })).rejects.toThrow(/no yt-dlp build/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("what goes into app.asar", () => {
  it("leaves out yt-dlp (it ships once, in resources/bin), the build scripts, screenshots and tests on both platforms", () => {
    for (const platform of ["win", "linux"]) {
      const files = block(platform);
      for (const pattern of ["!bin/**", "!scripts/**", "!screenshots/**", "!test/**", "!src/**"]) expect(files, `${platform} ${pattern}`).toContain(`"${pattern}"`);
    }
  });
});
