/**
 * The unpacked extension's stable folder (made at the first start, refreshed by an app update, swapped in whole), the
 * browsers of the PC (registry and xdg answers as Windows and Linux give them), and the page-track route's key choice.
 * The real-browser proofs (branded Chrome, Edge, Opera: the folder is loaded by path and a refreshed one is picked up)
 * are packages/extension/scripts/unpacked-proof.mjs; these are the parts that need no browser.
 */
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STAMP_FILE, folderHash, readStamp, stableExtensionDir, syncExtensionFolder } from "../src/extension-folder.js";
import { type BrowserProbe, browserIdOf, browserIdOfProgId, detectBrowsers, exeOfCommand, parseStartMenuInternet } from "../src/browsers.js";
import { PageTrackService, ipBlocked, pageTrackHostOk, pageTrackUrlOk, parsePageTrackRequest, pickKey } from "../src/page-tracks.js";
import { YtdlpError } from "../src/errors.js";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "subtitly-extfolder-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function makeBuild(name: string, version: string, extra: Record<string, string> = {}): Promise<string> {
  const d = join(dir, name);
  await mkdir(join(d, "core"), { recursive: true });
  await writeFile(join(d, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Subtitly", version, key: "KEY" }));
  await writeFile(join(d, "background.js"), `// ${version}\n`);
  await writeFile(join(d, "core", "index.js"), "export {};\n");
  for (const [f, text] of Object.entries(extra)) await writeFile(join(d, f), text);
  return d;
}

describe("the stable folder of the unpacked extension", () => {
  it("is in the app's data folder, never in the install folder an update replaces", () => {
    expect(stableExtensionDir("C:\\Users\\x\\AppData\\Roaming\\Subtitly")).toBe(join("C:\\Users\\x\\AppData\\Roaming\\Subtitly", "browser-extension"));
  });

  it("first start: made from the app's copy; same app again: left alone; an update: refreshed in place, old files gone", async () => {
    const target = join(dir, "data", "browser-extension");
    const v1 = await makeBuild("app1", "0.2.1", { "old-only.js": "gone after the update" });
    const first = await syncExtensionFolder(v1, target);
    expect(first).toMatchObject({ action: "created", version: "0.2.1", dir: target });
    expect(JSON.parse(await readFile(join(target, "manifest.json"), "utf8")).version).toBe("0.2.1");
    expect(readStamp(target)).toMatchObject({ version: "0.2.1", hash: await folderHash(v1) });

    expect((await syncExtensionFolder(v1, target)).action).toBe("current");

    const v2 = await makeBuild("app2", "0.2.2");
    const second = await syncExtensionFolder(v2, target);
    expect(second).toMatchObject({ action: "refreshed", version: "0.2.2" });
    expect(JSON.parse(await readFile(join(target, "manifest.json"), "utf8")).version).toBe("0.2.2");
    expect(existsSync(join(target, "old-only.js"))).toBe(false);
    expect(await readFile(join(target, "background.js"), "utf8")).toContain("0.2.2");
    // nothing is left beside it (the browser loads exactly this path)
    expect((await readdir(join(dir, "data"))).sort()).toEqual(["browser-extension"]);
  });

  it("the same version with other files (a rebuild) is refreshed too; the stamp is not part of the content", async () => {
    const target = join(dir, "data2", "browser-extension");
    await syncExtensionFolder(await makeBuild("r1", "0.2.5"), target);
    const again = await syncExtensionFolder(await makeBuild("r2", "0.2.5", { "fix.js": "a fix" }), target);
    expect(again.action).toBe("refreshed");
    expect(existsSync(join(target, "fix.js"))).toBe(true);
    expect(await folderHash(target)).toBe(await folderHash(join(dir, "r2")));
    expect(existsSync(join(target, STAMP_FILE))).toBe(true);
  });

  it("a folder somebody emptied or broke is made again; a missing source is a reported failure, never a throw", async () => {
    const target = join(dir, "data3", "browser-extension");
    const src = await makeBuild("b1", "0.2.6");
    await syncExtensionFolder(src, target);
    await rm(join(target, "manifest.json"));
    expect((await syncExtensionFolder(src, target)).action).toBe("created");
    const bad = await syncExtensionFolder(join(dir, "nowhere"), join(dir, "data4", "browser-extension"));
    expect(bad.action).toBe("failed");
    expect(bad.error).toMatch(/no extension/);
  });
});

const REG_HKLM = `
HKEY_LOCAL_MACHINE\\SOFTWARE\\Clients\\StartMenuInternet\\Google Chrome
    (Default)    REG_SZ    Google Chrome

HKEY_LOCAL_MACHINE\\SOFTWARE\\Clients\\StartMenuInternet\\Google Chrome\\shell\\open\\command
    (Default)    REG_SZ    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"

HKEY_LOCAL_MACHINE\\SOFTWARE\\Clients\\StartMenuInternet\\Microsoft Edge\\shell\\open\\command
    (Default)    REG_SZ    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"

HKEY_LOCAL_MACHINE\\SOFTWARE\\Clients\\StartMenuInternet\\Firefox-308046B0AF4A39CB\\shell\\open\\command
    (Default)    REG_SZ    "C:\\Program Files\\Mozilla Firefox\\firefox.exe"

HKEY_LOCAL_MACHINE\\SOFTWARE\\Clients\\StartMenuInternet\\IEXPLORE.EXE\\shell\\open\\command
    (Default)    REG_SZ    "C:\\Program Files\\Internet Explorer\\iexplore.exe"
`;
const REG_HKCU = `
HKEY_CURRENT_USER\\SOFTWARE\\Clients\\StartMenuInternet\\Opera GXStable\\shell\\open\\command
    (Default)    REG_SZ    "C:\\Users\\p\\AppData\\Local\\Programs\\Opera GX\\opera.exe"

HKEY_CURRENT_USER\\SOFTWARE\\Clients\\StartMenuInternet\\OperaStable\\shell\\open\\command
    (Default)    REG_SZ    "C:\\Users\\p\\AppData\\Local\\Programs\\Opera\\opera.exe"

HKEY_CURRENT_USER\\SOFTWARE\\Clients\\StartMenuInternet\\Brave\\shell\\open\\command
    (Default)    REG_SZ    "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe" --single-argument %1

HKEY_CURRENT_USER\\SOFTWARE\\Clients\\StartMenuInternet\\Vivaldi.ABCDEF\\shell\\open\\command
    (Default)    REG_SZ    C:\\Users\\p\\AppData\\Local\\Vivaldi\\Application\\vivaldi.exe
`;

const probe = (platform: NodeJS.Platform, answers: Record<string, string>, present = (_p: string) => true): BrowserProbe => ({
  platform,
  exists: present,
  query: async (file, args) => answers[`${file} ${args.join(" ")}`] ?? "",
});

describe("the browsers of the PC", () => {
  it("reads the registry's start-menu browsers and the program of each", () => {
    const list = parseStartMenuInternet(REG_HKLM);
    expect(list.map((x) => x.keyName)).toEqual(["Google Chrome", "Microsoft Edge", "Firefox-308046B0AF4A39CB", "IEXPLORE.EXE"]);
    expect(list[0]!.exe).toBe("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe");
    expect(exeOfCommand('"C:\\a b\\brave.exe" --single-argument %1')).toBe("C:\\a b\\brave.exe");
    expect(exeOfCommand("C:\\x\\vivaldi.exe %1")).toBe("C:\\x\\vivaldi.exe");
  });

  it("knows every browser by its key or program, and the default one by the ProgId behind https", () => {
    expect(browserIdOf("Google Chrome", "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe")).toBe("chrome");
    expect(browserIdOf("Microsoft Edge", "C:\\x\\msedge.exe")).toBe("edge");
    expect(browserIdOf("Opera GXStable", "C:\\Users\\p\\AppData\\Local\\Programs\\Opera GX\\opera.exe")).toBe("operagx");
    expect(browserIdOf("OperaStable", "C:\\Users\\p\\AppData\\Local\\Programs\\Opera\\opera.exe")).toBe("opera");
    expect(browserIdOf("Brave", "C:\\x\\brave.exe")).toBe("brave");
    expect(browserIdOf("Vivaldi.ABCDEF", "C:\\x\\vivaldi.exe")).toBe("vivaldi");
    expect(browserIdOf("Chromium", "C:\\x\\Chromium\\Application\\chrome.exe")).toBe("chromium");
    expect(browserIdOf("IEXPLORE.EXE", "C:\\x\\iexplore.exe")).toBeUndefined();
    expect(browserIdOfProgId("FirefoxURL-308046B0AF4A39CB")).toBe("firefox");
    expect(browserIdOfProgId("ChromeHTML")).toBe("chrome");
    expect(browserIdOfProgId("MSEdgeHTM")).toBe("edge");
    expect(browserIdOfProgId("BraveHTML")).toBe("brave");
    expect(browserIdOfProgId("Opera GXStable")).toBe("operagx");
    expect(browserIdOfProgId("OperaStable")).toBe("opera");
    expect(browserIdOfProgId("VivaldiHTM.ABCDEF")).toBe("vivaldi");
  });

  it("Windows: every browser once, its extensions page, the default first (UserChoiceLatest before UserChoice)", async () => {
    const list = await detectBrowsers(
      probe("win32", {
        "reg query HKCU\\SOFTWARE\\Clients\\StartMenuInternet /s": REG_HKCU,
        "reg query HKLM\\SOFTWARE\\Clients\\StartMenuInternet /s": REG_HKLM,
        "reg query HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoiceLatest /v ProgId": "",
        "reg query HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice /v ProgId": "\n    ProgId    REG_SZ    MSEdgeHTM\n",
      }),
    );
    expect(list.map((b) => b.id)).toEqual(["edge", "chrome", "firefox", "brave", "opera", "operagx", "vivaldi"]);
    expect(list[0]).toMatchObject({ id: "edge", name: "Microsoft Edge", family: "chromium", isDefault: true, extensionsUrl: "edge://extensions" });
    expect(list.find((b) => b.id === "firefox")).toMatchObject({ family: "firefox", isDefault: false });
    expect(list.find((b) => b.id === "opera")?.extensionsUrl).toBe("opera://extensions");
    expect(list.find((b) => b.id === "brave")?.extensionsUrl).toBe("brave://extensions");
    expect(list.find((b) => b.id === "vivaldi")?.extensionsUrl).toBe("vivaldi://extensions");
  });

  it("Windows: a browser whose program is gone (uninstalled, a leftover key) is not listed", async () => {
    const list = await detectBrowsers(probe("win32", { "reg query HKLM\\SOFTWARE\\Clients\\StartMenuInternet /s": REG_HKLM }, (p) => !p.includes("Edge")));
    expect(list.map((b) => b.id)).toEqual(["chrome", "firefox"]);
  });

  it("Linux: the usual program names and xdg's default", async () => {
    const list = await detectBrowsers(
      probe("linux", { "sh -c command -v firefox": "/usr/bin/firefox\n", "sh -c command -v chromium": "/usr/bin/chromium\n", "xdg-settings get default-web-browser": "chromium.desktop\n" }),
    );
    expect(list.map((b) => [b.id, b.isDefault])).toEqual([
      ["chromium", true],
      ["firefox", false],
    ]);
  });
});

describe("no Firefox add-on and no store: the overlay is the way in every browser", () => {
  it("the app never asks Mozilla's add-on site or a browser store, and its window offers no Firefox add-on", async () => {
    const here = join(import.meta.dirname, "..");
    const files: string[] = [];
    for (const dir of ["src", "ui"]) for (const f of await readdir(join(here, dir), { recursive: true })) if (/\.(ts|js|html|json)$/.test(f)) files.push(join(here, dir, f));
    expect(files.length).toBeGreaterThan(20);
    for (const f of files) {
      const text = await readFile(f, "utf8");
      expect(text, f).not.toMatch(/addons\.mozilla\.org|chromewebstore\.google\.com|microsoftedge\.microsoft\.com\/addons/i);
      expect(text, f).not.toMatch(/amoListing|SUBTITLY_FIREFOX_LISTED|ext\.guide\.ff/);
    }
  });
});

describe("the captions a video platform keeps for a page (yt-dlp)", () => {
  it("only web addresses, never this PC", () => {
    expect(pageTrackUrlOk("https://www.youtube.com/watch?v=abc")).toBe(true);
    expect(pageTrackUrlOk("http://127.0.0.1:47123/api/ping")).toBe(false);
    expect(pageTrackUrlOk("http://localhost/x")).toBe(false);
    expect(pageTrackUrlOk("file:///C:/x.srt")).toBe(false);
    expect(parsePageTrackRequest({ pageUrl: "https://www.youtube.com/watch?v=abc", lang: "en", auto: true })).toEqual({ pageUrl: "https://www.youtube.com/watch?v=abc", lang: "en", auto: true });
    expect(parsePageTrackRequest({ pageUrl: "https://x.example/", lang: "" })).toBeUndefined();
  });

  it("picks yt-dlp's key: the human track by name or base language, the automatic one in the spoken language (-orig)", () => {
    expect(pickKey(["en", "de", "pt-BR"], "pt", false)).toBe("pt-BR");
    expect(pickKey(["en", "de"], "de", false)).toBe("de");
    expect(pickKey(["en-orig", "en", "bg", "de"], "en", true)).toBe("en-orig");
    expect(pickKey(["bg", "de"], "fr", false)).toBeUndefined();
    expect(pickKey(["live_chat"], "live_chat", false)).toBeUndefined();
  });

  it("asks yt-dlp once per page for the list (15 minutes), then reads the one track", async () => {
    let metas = 0;
    const reads: string[] = [];
    const svc = new PageTrackService(
      {
        meta: async () => (metas++, { subtitles: ["en", "de"], autoCaptions: ["en-orig", "bg"] }),
        captions: async (_url, key, auto) => (reads.push(`${key}:${auto}`), [{ id: 1, start: 0, end: 1000, text: key }]),
      },
      { workDir: () => dir, lookup: async () => [{ address: "142.250.74.110", family: 4 }] },
    );
    const a = await svc.read({ pageUrl: "https://www.youtube.com/watch?v=1", lang: "de", auto: false });
    const b = await svc.read({ pageUrl: "https://www.youtube.com/watch?v=1", lang: "en", auto: true });
    const none = await svc.read({ pageUrl: "https://www.youtube.com/watch?v=1", lang: "fr", auto: false });
    expect(a).toMatchObject({ key: "de", cues: [{ text: "de" }] });
    expect(b.key).toBe("en-orig");
    expect(none).toEqual({ cues: [] });
    expect(metas).toBe(1);
    expect(reads).toEqual(["de:false", "en-orig:true"]);
  });

  it("BUG-207: whether yt-dlp can read a page with no stream address: yes for a site it knows, no for one it does not or a LAN address", async () => {
    const svc = new PageTrackService(
      {
        meta: async (url) => {
          if (/unknown\.example/.test(url)) throw new YtdlpError("failed", "ERROR: Unsupported URL: https://unknown.example/news");
          return { subtitles: [], autoCaptions: [] };
        },
        captions: async () => [],
      },
      { workDir: () => dir, lookup: async () => [{ address: "142.250.74.110", family: 4 }] },
    );
    expect(await svc.readable("https://www.bilibili.com/video/BV1atse6EEfx")).toBe(true);
    expect(await svc.readable("https://unknown.example/news")).toBe(false);
    expect(await svc.readable("http://192.168.1.20/video")).toBe(false);
  });

  it("BUG-204: a caption file YouTube refused once (429: yt-dlp writes nothing) is asked for once more; other errors are not", async () => {
    let n = 0;
    const svc = new PageTrackService(
      {
        meta: async () => ({ subtitles: ["en"], autoCaptions: [] }),
        captions: async () => {
          n += 1;
          if (n === 1) throw new YtdlpError("unavailable", "no caption file was written");
          if (n === 3) throw new YtdlpError("bot", "Sign in to confirm you're not a bot");
          return [{ id: 1, start: 0, end: 1000, text: "human" }];
        },
      },
      { workDir: () => dir, lookup: async () => [{ address: "142.250.74.110", family: 4 }], retryDelayMs: 10 },
    );
    expect(await svc.read({ pageUrl: "https://www.youtube.com/watch?v=2", lang: "en", auto: false })).toMatchObject({ key: "en", cues: [{ text: "human" }] });
    expect(n).toBe(2);
    await expect(svc.read({ pageUrl: "https://www.youtube.com/watch?v=2", lang: "en", auto: false })).rejects.toThrow(/bot/);
    expect(n).toBe(3);
  });
});

describe("page-track addresses come from web pages: never this PC or the local network (SSRF)", () => {
  it("IP literals in every spelling: loopback, private, link-local, CGNAT, unspecified, multicast, broadcast, IPv4-mapped", () => {
    const blocked = [
      "http://127.0.0.1/",
      "http://127.1.2.3/",
      "http://0.0.0.0/",
      "http://0x7f.0.0.1/", // the URL parser writes it 127.0.0.1
      "http://2130706433/", // 127.0.0.1 as one number
      "http://10.0.0.5/",
      "http://172.16.0.1/",
      "http://172.31.255.254/",
      "http://192.168.1.10/",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.64.0.1/",
      "http://224.0.0.1/",
      "http://255.255.255.255/",
      "http://[::1]/",
      "http://[::]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:7f00:1]/",
      "http://[::ffff:c0a8:10a]/", // 192.168.1.10
      "http://[::ffff:10.0.0.1]/",
      "http://[64:ff9b::7f00:1]/", // NAT64 of 127.0.0.1
      "http://[2002:c0a8:0101::1]/", // 6to4 of 192.168.1.1
      "http://[fc00::1]/",
      "http://[fd12:3456::1]/",
      "http://[fe80::1]/",
      "http://[ff02::1]/",
    ];
    for (const u of blocked) expect(pageTrackUrlOk(u), u).toBe(false);
    for (const u of ["https://8.8.8.8/", "https://[2606:4700:4700::1111]/", "https://172.32.0.1/", "https://100.128.0.1/"]) expect(pageTrackUrlOk(u), u).toBe(true);
    expect(ipBlocked("::ffff:7f00:1")).toBe(true);
    expect(ipBlocked("2a00:1450:4001:80b::200e")).toBe(false);
    expect(ipBlocked("not-an-ip")).toBe(true);
  });

  it("names of this PC and the LAN: single labels, .local .lan .internal .localhost .home.arpa; other schemes and credentials", () => {
    for (const u of ["http://localhost/", "http://router/", "http://nas/", "http://printer.local/", "http://box.lan/", "http://db.internal/", "http://app.localhost/", "http://tv.home.arpa/", "http://x.localdomain/", "ftp://example.com/", "javascript:alert(1)", "https://user:pw@www.youtube.com/", "file:///etc/passwd"]) expect(pageTrackUrlOk(u), u).toBe(false);
    expect(pageTrackUrlOk("https://www.youtube.com/watch?v=abc")).toBe(true);
    expect(pageTrackUrlOk("https://vimeo.com/123")).toBe(true);
  });

  it("a public-looking name that resolves to this PC or the LAN is refused (any one of its addresses)", async () => {
    const dns = (answers: Record<string, string[]>) => async (host: string) => (answers[host] ?? []).map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
    const lookup = dns({ "evil.example.com": ["127.0.0.1"], "mixed.example.com": ["93.184.215.14", "192.168.0.7"], "v6.example.com": ["::ffff:10.1.2.3"], "ok.example.com": ["93.184.215.14", "2606:2800:21f:cb07:6820:80da:af6b:8b2c"] });
    expect(await pageTrackHostOk("https://evil.example.com/watch?v=1", lookup)).toBe(false);
    expect(await pageTrackHostOk("https://mixed.example.com/", lookup)).toBe(false);
    expect(await pageTrackHostOk("https://v6.example.com/", lookup)).toBe(false);
    expect(await pageTrackHostOk("https://nxdomain.example.com/", lookup)).toBe(false); // nothing resolved: nothing to trust
    expect(await pageTrackHostOk("https://ok.example.com/", lookup)).toBe(true);
  });

  it("the service never calls yt-dlp for such a page, always with the site extractors only, and 'Unsupported URL' is no tracks", async () => {
    const seen: { url: string; siteOnly: boolean | undefined }[] = [];
    const svc = new PageTrackService(
      {
        meta: async (url, o) => {
          seen.push({ url, siteOnly: o.siteExtractorsOnly });
          if (url.includes("unknown")) throw new YtdlpError("failed", "ERROR: No suitable extractor found for URL https://unknown.example.com/");
          return { subtitles: ["en"], autoCaptions: [] };
        },
        captions: async (url, _k, _a, _w, _i, o) => (seen.push({ url, siteOnly: o.siteExtractorsOnly }), [{ id: 1, start: 0, end: 1, text: "x" }]),
      },
      { workDir: () => dir, lookup: async (h) => [{ address: h === "lan.example.com" ? "10.0.0.2" : "93.184.215.14", family: 4 }] },
    );
    expect(await svc.read({ pageUrl: "https://lan.example.com/watch?v=1", lang: "en", auto: false })).toEqual({ cues: [] });
    expect(await svc.read({ pageUrl: "https://unknown.example.com/", lang: "en", auto: false })).toEqual({ cues: [] });
    expect((await svc.read({ pageUrl: "https://www.youtube.com/watch?v=2", lang: "en", auto: false })).cues).toHaveLength(1);
    expect(seen.map((x) => x.url)).not.toContain("https://lan.example.com/watch?v=1");
    expect(seen.every((x) => x.siteOnly === true)).toBe(true);
  });
});
