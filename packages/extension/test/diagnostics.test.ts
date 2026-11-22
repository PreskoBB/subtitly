import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript modules
import { browserOf, headersFor, hlsRoleOf, kindOfStreamUrl, rankStreams, segmentShape, streamEntry, urlLine, urlShape } from "../src/lib/diagnostics.js";

const here = fileURLToPath(new URL(".", import.meta.url));

describe("the diagnostics report holds no secrets: host + path pattern, never a query value", () => {
  it("numbers, ids and uuids in a path become patterns; the extension stays", () => {
    expect(urlLine("https://cdn.example.net/hls/61f3e1b6-b90c-4832-8507-b1539f18fa8d/master.m3u8")).toBe("cdn.example.net/hls/{uuid}/master.m3u8");
    expect(urlLine("https://cdn.example.net/hls/61f3e1b6-b90c-4832-8507-b1539f18fa8d/1080p/playlist_007.png")).toBe("cdn.example.net/hls/{uuid}/{n}p/playlist_{n}.png");
    expect(urlLine("https://streamsite.example/watch/tv/62560/2/8")).toBe("streamsite.example/watch/tv/{n}/{n}/{n}");
    expect(urlLine("https://subs.example.org/sub/aHR0cHM6Ly9zdWJzNS5zdHJlbS5pby9lbi9kb3dubG9hZC9zdWJlbmNvZGluZy1zdHJlbWlvLXV0Zjgvc3JjLWFwaS9maWxlLzE5NTUzMDY3MzA")).toBe("subs.example.org/sub/{id}");
    expect(segmentShape("a3f9c2d1e8b74a6f9d0c1b2a3e4f5a6b.mp4")).toBe("{id}.mp4");
    expect(segmentShape("seg-12.ts")).toBe("seg-{n}.ts");
  });

  it("a query keeps its parameter NAMES only; a token, a signature, a user name never appear", () => {
    const u = "https://user:pass@cdn.example/v/master.m3u8?token=SECRETTOKEN123&expires=1760000000&sig=abcDEF#frag";
    expect(urlShape(u)).toEqual({ scheme: "https", host: "cdn.example", path: "/v/master.m3u8", query: ["token", "expires", "sig"] });
    const line = urlLine(u);
    expect(line).toBe("cdn.example/v/master.m3u8?token,expires,sig");
    for (const secret of ["SECRETTOKEN123", "1760000000", "abcDEF", "user", "pass", "frag"]) expect(line).not.toContain(secret);
    expect(urlLine("not a url")).toBe("");
  });

  it("a stream entry shows where it was seen and which header NAMES were sent, never their values", () => {
    const e = streamEntry({ kind: "hls", role: "master", via: ["webRequest", "hook"], frameId: 3, parentFrameId: 0, type: "image/jpeg", requestType: "xmlhttprequest", url: "https://a.example/h/master.m3u8?t=SECRET", headers: { Referer: "https://streamsite.example/", Cookie: "session=SECRET" }, at: Date.now() - 5000 });
    expect(e).toMatchObject({ kind: "hls", role: "master", seenBy: ["webRequest", "hook"], frameId: 3, parentFrameId: 0, contentType: "image/jpeg", url: "a.example/h/master.m3u8?t", sentHeaders: ["Referer", "Cookie"] });
    expect(JSON.stringify(e)).not.toContain("SECRET");
  });

  it("names the browser and its version", () => {
    expect(browserOf("Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:158.0) Gecko/20100101 Firefox/158.0")).toEqual({ name: "Firefox", version: "158.0" });
    expect(browserOf("Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0")).toEqual({ name: "Edge", version: "141.0" });
    expect(browserOf("")).toEqual({ name: "unknown", version: "" });
  });
});

describe("which stream the app is given for listening", () => {
  const s = (kind: string, url: string, extra: Record<string, unknown> = {}) => ({ kind, url, at: 1000, via: ["webRequest"], ...extra });

  it("a master playlist first, even when it is served as a picture; segments and subtitle files never lead", () => {
    const list = [s("media", "https://cdn.example/seg1.mp4", { at: 3000 }), s("hls", "https://cdn.example/720p/playlist.jpg", { role: "media", at: 2000 }), s("hls", "https://cdn.example/master.m3u8", { role: "master", at: 1000 }), s("file", "https://cdn.example/en.vtt", { at: 4000 })];
    const ranked = rankStreams(list) as Array<{ url: string }>;
    expect(ranked[0]?.url).toBe("https://cdn.example/master.m3u8");
    expect(ranked.map((x) => x.url)).not.toContain("https://cdn.example/en.vtt");
    expect(ranked[ranked.length - 1]?.url).toBe("https://cdn.example/seg1.mp4");
  });

  it("without a role, a playlist named like a master wins; then the most recent", () => {
    const ranked = rankStreams([s("hls", "https://a.example/x/chunk.m3u8", { at: 9 }), s("hls", "https://a.example/x/index.m3u8", { at: 1 }), s("dash", "https://a.example/m.mpd", { at: 99 })]) as Array<{ url: string }>;
    expect(ranked.map((x) => x.url)).toEqual(["https://a.example/x/index.m3u8", "https://a.example/x/chunk.m3u8", "https://a.example/m.mpd"]);
  });

  it("the browser's own headers when it sent them; otherwise the page that asked stands in", () => {
    expect(headersFor({ headers: { Referer: "https://streamsite.example/watch", Cookie: "a=b" } }, "https://x/", "UA")).toEqual({ Referer: "https://streamsite.example/watch", Cookie: "a=b" });
    expect(headersFor({}, "https://streamsite.example/watch/tv/62560/2/8", "UA/1")).toEqual({ Referer: "https://streamsite.example/", Origin: "https://streamsite.example", "User-Agent": "UA/1" });
    expect(headersFor({}, "", "")).toEqual({});
  });
});

describe("what an address says it is (players hide their playlists)", () => {
  const kinds: Array<[string, string | undefined]> = [
    ["https://cdn.example.net/hls/61f3e1b6-b90c-4832-8507-b1539f18fa8d/master.m3u8", "hls"],
    // one real server: the playlist is "/stream/m3u8" with a long signed query, no dot, no extension
    ["https://edge-2.example.org/stream/m3u8?d=Gxu5KObLvfSQP0JYB37i9iXU28Zl%2Bq&h=nhc7jPwckDgwes6q", "hls"],
    ["https://media.example.com/playlist/gPeL-vsorMLAEIhX0XYEww.m3u8", "hls"],
    ["https://a.example/x/playlist.m3u8.jpg", "hls"],
    ["https://a.example/get?type=m3u8&id=4", "hls"],
    ["https://a.example/dash/manifest.mpd?x=1", "dash"],
    ["https://a.example/api?format=mpd", "dash"],
    ["https://subs.example/en.vtt", "file"],
    ["https://a.example/clip.mp4?token=1", "media"],
    ["https://a.example/video/abc123", undefined],
    ["https://a.example/amp3u8x/file", undefined],
    ["https://a.example/ampd/file", undefined],
    ["https://cdn.example.net/hls/61f3e1b6-b90c-4832-8507-b1539f18fa8d/1080p/playlist_007.png", undefined],
  ];
  for (const [url, kind] of kinds) it(`${kind ?? "nothing"}: ${url.slice(0, 80)}`, () => expect(kindOfStreamUrl(url)).toBe(kind));

  it("hook.js, content.js and lib/diagnostics.js carry the same table (the scripts cannot import it)", () => {
    const table = (text: string, name: string): string[] => {
      const start = text.indexOf(name);
      const body = text.slice(text.indexOf("[", start), text.indexOf("];", start) + 1);
      return [...body.matchAll(/\[(\/.*\/[a-z]*), "(hls|dash|file|media)"\]/g)].map((m) => `${m[1]} ${m[2]}`);
    };
    const read = (f: string): string => readFileSync(join(here, "..", "src", f), "utf8");
    const lib = table(read("lib/diagnostics.js"), "export const STREAM_URL_KINDS");
    expect(lib).toHaveLength(4);
    expect(table(read("hook.js"), "const URL_KINDS")).toEqual(lib);
    expect(table(read("content.js"), "const STREAM_URL =")).toEqual(lib);
  });
});

describe("a playlist is a master or a media playlist whatever it is called", () => {
  it("reads the first lines", () => {
    expect(hlsRoleOf("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow.m3u8\n")).toBe("master");
    expect(hlsRoleOf("﻿#EXTM3U".slice(1) + "\n#EXTINF:6,\nseg.ts\n")).toBe("media");
    expect(hlsRoleOf("<html>Bad gateway</html>")).toBeUndefined();
    expect(hlsRoleOf("")).toBeUndefined();
  });
});

describe("which stream: the master over its variants, the video's own frame, the page as it is now", () => {
  const s = (kind: string, url: string, extra: Record<string, unknown> = {}) => ({ kind, url, at: 1000, via: ["webRequest"], ...extra });

  it("one real server: the master 'playlist/<id>.m3u8' beats video_1080p.m3u8 and audio_1.m3u8 even when they are newer", () => {
    const ranked = rankStreams([
      s("hls", "https://media.example.com/playlist/gPeL-vsorMLAEIhX0XYEww.m3u8", { at: 1000 }),
      s("hls", "https://media.example.com/video/ynGG_ih9sue0y9X6hy1FgAJo3t2DqrkQ7xibxzuQbDE/video_1080p.m3u8", { at: 3000 }),
      s("hls", "https://media.example.com/hls/CLj107FIzV8La12RNa7lC2oZ9Li0LLeDtD0R0MSShkw/audio_1.m3u8", { at: 4000 }),
    ]) as Array<{ url: string }>;
    expect(ranked[0]?.url).toContain("/playlist/gPeL");
  });

  it("a variant inside a quality folder (720p/playlist.jpg with no role yet) is no master; a known role always decides", () => {
    const ranked = rankStreams([s("hls", "https://cdn.example/hls/abc/720p/playlist.m3u8", { at: 9 }), s("hls", "https://cdn.example/hls/abc/stream.m3u8", { at: 1 })]) as Array<{ url: string }>;
    expect(ranked[0]?.url).toBe("https://cdn.example/hls/abc/stream.m3u8");
    const withRole = rankStreams([s("hls", "https://cdn.example/a/master.m3u8", { role: "media", at: 9 }), s("hls", "https://cdn.example/b/odd.m3u8", { role: "master", at: 1 })]) as Array<{ url: string }>;
    expect(withRole[0]?.url).toBe("https://cdn.example/b/odd.m3u8");
  });

  it("pieces a script loaded (weak) are never the stream", () => {
    const ranked = rankStreams([s("media", "https://cdn.example/chunk-12.mp4", { weak: true, at: 9 })]) as unknown[];
    expect(ranked).toEqual([]);
  });

  it("the video's own address leads; a master in the video's own frame leads its equals; streams before an in-page navigation (stale) come last", () => {
    expect((rankStreams([s("hls", "https://a.example/master.m3u8", { role: "master" }), s("media", "https://a.example/movie.mp4", { via: ["video"] })]) as Array<{ url: string }>)[0]?.url).toBe("https://a.example/movie.mp4");
    const two = [s("hls", "https://ads.example/ad/master.m3u8", { role: "master", frameId: 0, at: 5000 }), s("hls", "https://cdn.example/film/master.m3u8", { role: "master", frameId: 3, at: 1000 })];
    expect((rankStreams(two, { frameId: 3 }) as Array<{ url: string }>)[0]?.url).toBe("https://cdn.example/film/master.m3u8");
    expect((rankStreams(two) as Array<{ url: string }>)[0]?.url).toBe("https://ads.example/ad/master.m3u8"); // equal otherwise: the newest
    const stale = [s("hls", "https://cdn.example/ep1/master.m3u8", { role: "master", at: 9000, stale: true }), s("hls", "https://cdn.example/ep2/index.m3u8", { at: 1000 })];
    expect((rankStreams(stale) as Array<{ url: string }>)[0]?.url).toBe("https://cdn.example/ep2/index.m3u8");
  });
});
