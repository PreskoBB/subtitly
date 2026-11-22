/**
 * The helper's own fetches of addresses that came from a web page (safe-net.ts): the exception for a person's own media
 * server bound to the page's ORIGIN, this app's own port always refused, DNS rebinding refused when the socket opens,
 * redirects to the LAN refused, at most five redirects, the relay ffmpeg reads direct files through, and a hostile HLS
 * playlist whose lines name httpproxy://, tcp://, file:// and LAN addresses: no connection leaves the checked path.
 * Real sockets on this PC; the "public" server is 127.0.0.2 by the tests' own rule (isBlocked below).
 */
import { type Server, createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { createCipheriv } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fetchHlsWindow } from "../src/hls-window.js";
import { RefusedAddressError, ipBlocked, mediaPolicy, originOf, privateHostAllowed, safeFetch, startRelay, urlOk } from "../src/safe-net.js";

// 127.0.0.2 stands for a public server here; everything else follows the real rule
const isBlocked = (a: string): boolean => a !== "127.0.0.2" && ipBlocked(a);
const pubLookup = async (h: string): Promise<{ address: string; family: number }[]> => (h.endsWith(".example") && !h.startsWith("lan") && !h.startsWith("rebind") ? [{ address: "127.0.0.2", family: 4 }] : h.startsWith("lan") ? [{ address: "10.0.0.5", family: 4 }] : [{ address: "127.0.0.1", family: 4 }]);

let pub: Server;
let canary: Server;
let port = 0;
const KEY = Buffer.from("0123456789abcdef0123456789abcdef", "hex");
let canaryHits = 0;
let rawHits = 0;
const publicHits: string[] = [];

beforeAll(async () => {
  pub = createServer((req, res) => {
    publicHits.push(req.url ?? "");
    if (req.url === "/to-lan-literal") return void res.writeHead(302, { location: "http://192.168.1.50/x" }).end();
    if (req.url === "/to-lan-name") return void res.writeHead(302, { location: `http://lan.example:${port}/x` }).end();
    if (req.url === "/to-rebind") return void res.writeHead(302, { location: `http://rebind2.example:${port}/x` }).end();
    if (req.url === "/to-httpproxy") return void res.writeHead(302, { location: `httpproxy://127.0.0.1:${port}/x` }).end();
    const loop = /^\/loop\/(\d+)$/.exec(req.url ?? "");
    if (loop) return void res.writeHead(302, { location: `/loop/${Number(loop[1]) + 1}` }).end();
    if (req.url === "/hop") return void res.writeHead(301, { location: "/ok" }).end();
    if (req.url === "/hostile.m3u8")
      return void res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" }).end(
        [
          "#EXTM3U",
          "#EXT-X-TARGETDURATION:6",
          "#EXTINF:6.0,",
          `httpproxy://127.0.0.1:${port}/a.ts`,
          "#EXTINF:6.0,",
          `tcp://127.0.0.1:${port}`,
          "#EXTINF:6.0,",
          "file:///C:/Windows/win.ini",
          "#EXTINF:6.0,",
          "http://192.168.77.1/b.ts",
          "#EXTINF:6.0,",
          `http://127.0.0.1:${port}/c.ts`,
          "#EXT-X-ENDLIST",
          "",
        ].join("\n"),
      );
    if (req.url === "/aes.m3u8") return void res.writeHead(200).end('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:7\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:6.0,\np7.ts\n#EXTINF:6.0,\np8.ts\n#EXT-X-ENDLIST\n');
    if (req.url === "/key.bin") return void res.writeHead(200).end(KEY);
    const piece = /^\/p(\d+)\.ts$/.exec(req.url ?? "");
    if (piece) {
      const iv = Buffer.alloc(16);
      iv.writeBigUInt64BE(BigInt(piece[1]!), 8);
      const c = createCipheriv("aes-128-cbc", KEY, iv);
      return void res.writeHead(200).end(Buffer.concat([c.update(`piece ${piece[1]};`), c.final()]));
    }
    if (req.url === "/ranges.m3u8") return void res.writeHead(200).end("#EXTM3U\n#EXTINF:6.0,\n#EXT-X-BYTERANGE:4@2\nrange.bin\n#EXTINF:6.0,\n#EXT-X-BYTERANGE:3\nrange.bin\n#EXT-X-ENDLIST\n");
    if (req.url === "/bom.m3u8") return void res.writeHead(200).end(`\uFEFF#EXTM3U\n#EXTINF:6.0,\nhttp://127.0.0.1:${port}/x.ts\n#EXT-X-ENDLIST\n`);
    if (req.url === "/range.bin") {
      const body = Buffer.from("0123456789abcdef");
      const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? "");
      if (m) return void res.writeHead(206, { "content-range": `bytes ${m[1]}-${m[2]}/16`, "content-length": Number(m[2]) - Number(m[1]) + 1 }).end(body.subarray(Number(m[1]), Number(m[2]) + 1));
      return void res.writeHead(200, { "content-length": 16 }).end(body);
    }
    res.writeHead(200, { "content-type": "text/plain" }).end(`public ${req.url}`);
  });
  await new Promise<void>((r) => pub.listen(0, "127.0.0.2", r));
  port = (pub.address() as AddressInfo).port;
  // this PC's own address on the same port: nothing may ever reach it (an HTTP and a raw TCP listener count every touch)
  canary = createServer((_req, res) => {
    canaryHits += 1;
    res.writeHead(200).end("this PC");
  });
  canary.on("connection", () => (rawHits += 1));
  await new Promise<void>((r) => canary.listen(port, "127.0.0.1", r));
});
afterAll(async () => {
  await new Promise<void>((r) => pub.close(() => r()));
  await new Promise<void>((r) => canary.close(() => r()));
});

describe("the exception for a person's own media server is bound to the page's origin", () => {
  it("same scheme, host and effective port of a private top-level page only", () => {
    expect(privateHostAllowed("http://192.168.1.20:8096/videos/1/master.m3u8", "http://192.168.1.20:8096/web/index.html")).toBe(true);
    expect(privateHostAllowed("http://nas.local:32400/video.mp4", "http://nas.local:32400/web")).toBe(true);
    expect(privateHostAllowed("http://nas.local/video.mp4", "http://nas.local:80/web")).toBe(true); // the effective port
    expect(privateHostAllowed("http://192.168.1.20:8097/a.mp4", "http://192.168.1.20:8096/web")).toBe(false); // another port
    expect(privateHostAllowed("https://192.168.1.20:8096/a.mp4", "http://192.168.1.20:8096/web")).toBe(false); // another scheme
    expect(privateHostAllowed("http://192.168.1.21:8096/a.mp4", "http://192.168.1.20:8096/web")).toBe(false); // another host
    expect(privateHostAllowed("http://192.168.1.20/a.mp4", "https://films.example/watch")).toBe(false); // a public page
    expect(privateHostAllowed("http://192.168.1.20/a.mp4", undefined)).toBe(false);
    expect(originOf("http://[::1]/x")).toBe("http://[::1]:80");
    const p = mediaPolicy("http://192.168.1.20:8096/web");
    expect(p.allowOrigin).toBe("http://192.168.1.20:8096");
    expect(urlOk("http://192.168.1.20:8096/a.mp4", p)).toBe(true);
    expect(urlOk("http://192.168.1.20:22/", p)).toBe(false);
    expect(urlOk("http://192.168.1.21:8096/a.mp4", p)).toBe(false);
    expect(mediaPolicy("https://films.example/watch").allowOrigin).toBeUndefined();
  });

  it("this app's own port on 127.0.0.1 / ::1 / localhost is refused, even when the page is on the very same origin", () => {
    const p = mediaPolicy("http://127.0.0.1:47123/", { selfPorts: [47123] });
    expect(p.allowOrigin).toBe("http://127.0.0.1:47123");
    for (const u of ["http://127.0.0.1:47123/api/ping", "http://[::1]:47123/api/ping", "http://localhost:47123/", "http://[::ffff:127.0.0.1]:47123/"]) expect(urlOk(u, p), u).toBe(false);
    expect(urlOk("http://127.0.0.1:47123/x", mediaPolicy("http://localhost:47123/", { selfPorts: [47123] }))).toBe(false);
  });
});

describe("fetches checked when the socket opens", () => {
  it("a public server is fetched (a redirect within it followed)", async () => {
    const r = await safeFetch(`http://pub.example:${port}/hop`, {}, { isBlocked, lookup: pubLookup });
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("public /ok");
  });

  it("DNS rebinding: the name answers public for the check and 127.0.0.1 for the connection: refused at connect time", async () => {
    let n = 0;
    const lookup = async () => (n++ === 0 ? [{ address: "127.0.0.2", family: 4 }] : [{ address: "127.0.0.1", family: 4 }]);
    await expect(safeFetch(`http://rebind.example:${port}/secret`, {}, { isBlocked, lookup })).rejects.toBeInstanceOf(RefusedAddressError);
    expect(n).toBe(2);
    expect(canaryHits).toBe(0);
  });

  it("a redirect to a LAN address (literal, a name that resolves there, a rebinding name, another scheme) is refused", async () => {
    for (const path of ["/to-lan-literal", "/to-lan-name", "/to-rebind", "/to-httpproxy"]) await expect(safeFetch(`http://pub.example:${port}${path}`, {}, { isBlocked, lookup: pubLookup }), path).rejects.toBeInstanceOf(RefusedAddressError);
    expect(canaryHits).toBe(0);
  });

  it("at most five redirects", async () => {
    await expect(safeFetch(`http://pub.example:${port}/loop/0`, {}, { isBlocked, lookup: pubLookup })).rejects.toThrow(/too many redirects/);
  });

  it("without an exception this PC is refused, even by its IP literal", async () => {
    await expect(safeFetch(`http://127.0.0.1:${port}/x`, {}, {})).rejects.toBeInstanceOf(RefusedAddressError);
    await expect(safeFetch(`http://[::ffff:127.0.0.1]:${port}/x`, {}, {})).rejects.toBeInstanceOf(RefusedAddressError);
    expect(canaryHits).toBe(0);
  });
});

describe("a hostile playlist: no connection outside the checked path", () => {
  it("httpproxy://, tcp://, file:///C:/, http://192.168.x and this PC's own address in the playlist: refused, nothing touched", async () => {
    const before = { http: canaryHits, raw: rawHits, pub: publicHits.length };
    await expect(fetchHlsWindow(`http://pub.example:${port}/hostile.m3u8`, 0, 30, { signal: AbortSignal.timeout(20_000), fetchImpl: (u, init) => safeFetch(u, init, { isBlocked, lookup: pubLookup }), tries: 1 })).rejects.toBeInstanceOf(RefusedAddressError);
    expect({ http: canaryHits, raw: rawHits }).toEqual({ http: before.http, raw: before.raw });
    // only the playlist itself was fetched from the (public) server
    expect(publicHits.slice(before.pub)).toEqual(["/hostile.m3u8"]);
  });

  it("a playlist dressed as a direct file (a byte-order mark first) is still read only by this code", async () => {
    const before = rawHits;
    await expect(fetchHlsWindow(`http://pub.example:${port}/bom.m3u8`, 0, 6, { signal: AbortSignal.timeout(20_000), fetchImpl: (u, init) => safeFetch(u, init, { isBlocked, lookup: pubLookup }), tries: 1 })).rejects.toBeInstanceOf(RefusedAddressError);
    expect(rawHits).toBe(before);
  });
});

describe("HLS read by this code only: AES-128 decrypted here, byte ranges asked for here", () => {
  const fetchImpl = (u: string, init: { headers: Record<string, string>; signal: AbortSignal }) => safeFetch(u, init, { isBlocked, lookup: pubLookup });
  it("AES-128 pieces with the key from the playlist and the IV from the media sequence", async () => {
    const w = await fetchHlsWindow(`http://pub.example:${port}/aes.m3u8`, 0, 12, { signal: AbortSignal.timeout(20_000), fetchImpl });
    expect(Buffer.from(w!.bytes).toString("utf8")).toBe("piece 7;piece 8;");
    expect(w!.ext).toBe("ts");
  });
  it("byte ranges (one with an offset, one that goes on where the last one ended)", async () => {
    const w = await fetchHlsWindow(`http://pub.example:${port}/ranges.m3u8`, 0, 12, { signal: AbortSignal.timeout(20_000), fetchImpl });
    expect(Buffer.from(w!.bytes).toString("utf8")).toBe("2345678");
  });
});

describe("the relay ffmpeg reads a direct file through", () => {
  const get = (url: string, range?: string): Promise<{ status: number; body: string; headers: Record<string, unknown> }> =>
    new Promise((resolve, reject) => {
      const req = request(url, { headers: range ? { Range: range } : {} }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (d: Buffer) => chunks.push(d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
      });
      req.on("error", reject);
      req.end();
    });

  it("answers only for its one checked address, passes Range on, follows redirects itself (never hands one to ffmpeg)", async () => {
    const relay = await startRelay(`http://pub.example:${port}/range.bin`, { Referer: "https://films.example/" }, { isBlocked, lookup: pubLookup });
    try {
      expect(relay.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/s$/);
      expect(await get(relay.url, "bytes=4-7")).toMatchObject({ status: 206, body: "4567" });
      expect((await get(relay.url.replace(/\/s$/, "/other"))).status).toBe(404);
    } finally {
      await relay.close();
    }
    const hop = await startRelay(`http://pub.example:${port}/hop`, {}, { isBlocked, lookup: pubLookup });
    try {
      const r = await get(hop.url);
      expect(r).toMatchObject({ status: 200, body: "public /ok" });
      expect(r.headers.location).toBeUndefined();
    } finally {
      await hop.close();
    }
  });

  it("a target that redirects to the LAN or rebinds to this PC gets a 502, and this PC is never touched", async () => {
    for (const target of [`http://pub.example:${port}/to-lan-literal`, `http://pub.example:${port}/to-rebind`, `http://127.0.0.1:${port}/x`]) {
      const relay = await startRelay(target, {}, { isBlocked, lookup: pubLookup });
      try {
        expect((await get(relay.url)).status, target).toBe(502);
      } finally {
        await relay.close();
      }
    }
    expect(canaryHits).toBe(0);
  });
});

it("the test file's own sanity: the canary really listens (a direct connection would have been counted)", async () => {
  const before = rawHits;
  await new Promise<void>((r) => {
    const req = request(`http://127.0.0.1:${port}/direct`, () => r());
    req.on("error", () => r());
    req.end();
  });
  expect(rawHits).toBe(before + 1);
  canaryHits = 0; // this one touch was the test's own
});
