/**
 * F16: the page's Cookie and Authorization (handed over with a stream by the extension) go only to the stream's own host
 * and hosts of the same site (registrable domain by the public suffix list), never to a redirect, a playlist piece or a
 * key on another site: a browser would not send them there either. Real sockets; every name resolves to 127.0.0.2, which
 * the test treats as public.
 */
import { type Server, createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fetchHlsWindow } from "../src/hls-window.js";
import { ipBlocked, openChecked, safeFetch, sameSite, siteOf, startRelay, withoutCredentials } from "../src/safe-net.js";

const policy = { lookup: async () => [{ address: "127.0.0.2", family: 4 }], isBlocked: (a: string) => a !== "127.0.0.2" && ipBlocked(a) };
const seen: Array<{ host: string; path: string; cookie: string | undefined; auth: string | undefined }> = [];
let server: Server;
let port = 0;
const at = (host: string, path: string): string => `http://${host}:${port}${path}`;

beforeAll(async () => {
  server = createServer((req, res) => {
    const host = String(req.headers.host ?? "").replace(/:\d+$/, "");
    const path = req.url ?? "/";
    seen.push({ host, path, cookie: req.headers.cookie, auth: req.headers.authorization });
    if (path === "/to-other-site") return void res.writeHead(302, { location: at("cdn.other.example", "/film.mp4") }).end();
    if (path === "/to-same-site") return void res.writeHead(302, { location: at("cdn.site.example", "/film.mp4") }).end();
    if (path === "/media.m3u8") {
      const body = ["#EXTM3U", "#EXT-X-TARGETDURATION:2", "#EXTINF:2,", at("media.site.example", "/p0.ts"), "#EXTINF:2,", at("cdn.other.example", "/p1.ts"), "#EXT-X-ENDLIST", ""].join("\n");
      return void res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" }).end(body);
    }
    res.writeHead(200, { "content-type": "application/octet-stream" }).end(Buffer.alloc(188, 0x47));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.2", r));
  port = (server.address() as { port: number }).port;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

const headers = { Cookie: "session=secret", Authorization: "Bearer page-token", Referer: "https://site.example/watch" };
const last = (path: string) => [...seen].reverse().find((s) => s.path === path);

describe("the page's credentials stay with the stream's site", () => {
  it("what a site is: the registrable domain by the public suffix list; an IP is its own site", () => {
    expect(siteOf("cdn.video.example.co.uk")).toBe("example.co.uk");
    expect(sameSite("cdn.video.example.co.uk", "www.example.co.uk")).toBe(true);
    expect(sameSite("alice.github.io", "bob.github.io")).toBe(false); // a public suffix of the private section
    expect(sameSite("media.site.example", "cdn.other.example")).toBe(false);
    expect(sameSite("10.0.0.1", "10.0.0.2")).toBe(false);
    expect(withoutCredentials({ cookie: "a", AUTHORIZATION: "b", Referer: "c" })).toEqual({ Referer: "c" });
  });

  it("a redirect to another site loses Cookie and Authorization; one within the same site keeps them; Referer stays", async () => {
    for (const [path, keep] of [["/to-other-site", false], ["/to-same-site", true]] as const) {
      const { res } = await openChecked(at("media.site.example", path), { headers }, policy);
      res.resume();
      expect(last(path)).toMatchObject({ host: "media.site.example", cookie: "session=secret", auth: "Bearer page-token" });
      const hop = last("/film.mp4")!;
      expect(hop.host).toBe(keep ? "cdn.site.example" : "cdn.other.example");
      expect(hop.cookie).toBe(keep ? "session=secret" : undefined);
      expect(hop.auth).toBe(keep ? "Bearer page-token" : undefined);
    }
  });

  it("HLS pieces: the one on the stream's own site gets them, the one on another site does not", async () => {
    const credentialHost = "media.site.example";
    await fetchHlsWindow(at("media.site.example", "/media.m3u8"), 0, 4, { headers, signal: AbortSignal.timeout(10_000), fetchImpl: (u, init) => safeFetch(u, { ...init, credentialHost }, policy) });
    expect(last("/p0.ts")).toMatchObject({ host: "media.site.example", cookie: "session=secret" });
    expect(last("/p1.ts")).toMatchObject({ host: "cdn.other.example", cookie: undefined, auth: undefined });
  });

  it("the relay ffmpeg reads: a file on another site than the stream's gets no credentials", async () => {
    const relay = await startRelay(at("cdn.other.example", "/audio.m4a"), headers, policy, "media.site.example");
    try {
      const r = await fetch(relay.url);
      await r.arrayBuffer();
      expect(last("/audio.m4a")).toMatchObject({ host: "cdn.other.example", cookie: undefined, auth: undefined });
    } finally {
      await relay.close();
    }
  });
});
