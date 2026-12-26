/**
 * Fetching addresses that came from a web page (through the browser extension) without letting the page aim this PC at
 * itself or at the person's network (SSRF). Three layers:
 *   1. the address alone (urlOk): http(s), no credentials, no IP literal of this PC / the LAN / another special range (IPv4-
 *      mapped, NAT64 and 6to4 forms unpacked), no single-label or local name (.local .lan .internal .localhost .home.arpa);
 *   2. its name (hostOk): every address it resolves to must be public;
 *   3. the connection itself (lookupFor): the socket resolves the name again, refuses any blocked address and connects
 *      only to an address it vetted, for every request, every redirect hop (at most 5) and every HLS playlist and piece.
 *      That closes DNS rebinding (a name that answers public first and 127.0.0.1 next) and redirects to the LAN.
 * ffmpeg never opens a network address itself: an HLS window is fetched here piece by piece (and decrypted here) and handed
 * to ffmpeg as a local file read with the file protocol only; a direct media file is read through a local relay
 * (startRelay) that fetches exactly the checked address, with ffmpeg limited to http/tcp and plain containers.
 *
 * One exception, for a person's own media server: when the top-level page they are on is itself on a private or local
 * address, media from that SAME origin (scheme, host, port) may be fetched (mediaPolicy / privateHostAllowed). Any other
 * private target is refused, and this app's own port on 127.0.0.1 / ::1 always.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { type LookupFunction, type Socket, isIP } from "node:net";
import psl from "psl";

/** Resolve a name to all its addresses (replaceable in tests). */
export type Lookup = (host: string) => Promise<{ address: string; family: number }[]>;
export const realLookup: Lookup = (host) => dnsLookup(host, { all: true, verbatim: true });

// ---------------------------------------------------------------- what counts as a public address

const v4 = (s: string): number[] | undefined => {
  const p = s.split(".");
  if (p.length !== 4 || p.some((x) => !/^\d{1,3}$/.test(x) || Number(x) > 255)) return undefined;
  return p.map(Number);
};

/** Loopback, private, link-local, CGNAT, unspecified, multicast, broadcast and the other special IPv4 ranges. */
function v4Blocked(b: number[]): boolean {
  const [a, c] = [b[0]!, b[1]!];
  return (
    a === 0 || // "this network", 0.0.0.0
    a === 10 ||
    a === 127 ||
    (a === 100 && c >= 64 && c <= 127) || // CGNAT 100.64.0.0/10
    (a === 169 && c === 254) || // link-local
    (a === 172 && c >= 16 && c <= 31) ||
    (a === 192 && c === 168) ||
    (a === 192 && c === 0 && b[2] === 0) || // IETF protocol assignments 192.0.0.0/24
    (a === 192 && c === 0 && b[2] === 2) || // documentation
    (a === 198 && (c === 18 || c === 19)) || // benchmarking 198.18.0.0/15
    (a === 198 && c === 51 && b[2] === 100) ||
    (a === 203 && c === 0 && b[2] === 113) ||
    a >= 224 // multicast 224/4, reserved 240/4, broadcast 255.255.255.255
  );
}

/** An IPv6 address as eight 16-bit groups (an embedded dotted IPv4 tail included), or undefined. */
function v6Groups(s: string): number[] | undefined {
  let t = s.replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(t);
  if (tail) {
    const b = v4(tail[1]!);
    if (!b) return undefined;
    t = `${t.slice(0, -tail[1]!.length)}${((b[0]! << 8) | b[1]!).toString(16)}:${((b[2]! << 8) | b[3]!).toString(16)}`;
  }
  const halves = t.split("::");
  if (halves.length > 2) return undefined;
  const part = (x: string): number[] => (x ? x.split(":").map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN)) : []);
  const head = part(halves[0]!);
  const rest = halves.length === 2 ? part(halves[1]!) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  const all = [...head, ...Array(Math.max(0, fill)).fill(0), ...rest];
  return all.length === 8 && all.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) && fill >= 0 ? all : undefined;
}

function v6Blocked(g: number[]): boolean {
  const embedded = (hi: number, lo: number): boolean => v4Blocked([hi >> 8, hi & 255, lo >> 8, lo & 255]);
  if (g.every((x) => x === 0)) return true; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return embedded(g[6]!, g[7]!) || g[5] === 0; // ::ffff:a.b.c.d, ::a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return embedded(g[6]!, g[7]!); // NAT64 64:ff9b::/96
  if (g[0] === 0x2002) return embedded(g[1]!, g[2]!); // 6to4 carries an IPv4 address
  if ((g[0]! & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0) return true; // link-local fe80::/10, old site-local fec0::/10
  if ((g[0]! & 0xff00) === 0xff00) return true; // multicast
  if (g[0] === 0x100 && g.slice(1, 4).every((x) => x === 0)) return true; // discard 100::/64
  if (g[0] === 0x2001 && g[1] === 0xdb8) return true; // documentation
  return false;
}

/** Is this IP address (v4 or v6, IPv4-mapped forms unpacked) one of this PC, the local network or another special range? */
export function ipBlocked(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, "").split("%")[0]!;
  const kind = isIP(bare);
  if (kind === 4) return v4Blocked(v4(bare)!);
  if (kind === 6) {
    const g = v6Groups(bare);
    return !g || v6Blocked(g);
  }
  return true; // not an address at all: nothing to trust
}

const LOCAL_SUFFIX = /(^|\.)(localhost|local|lan|internal|intranet|home\.arpa|localdomain|home|corp|private)\.?$/i;
const bareHost = (u: URL): string => u.hostname.replace(/^\[|\]$/g, "").toLowerCase();

/** A host of this PC or the local network by its name or address alone (no DNS): a private IP literal, a single label, a local suffix. */
export function localHost(host: string, isBlocked: (a: string) => boolean = ipBlocked): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(h)) return isBlocked(h);
  return !h.includes(".") || LOCAL_SUFFIX.test(h);
}

export interface NetPolicy {
  /**
   * The one exception, an ORIGIN ("http://192.168.1.20:8096"): the top-level page the person is on is on their own private
   * server, and media from exactly that scheme + host + port may be fetched. Nothing else private, ever.
   */
  allowOrigin?: string;
  /** Ports of this app (the helper's own server): 127.0.0.1 / ::1 on them are refused, exception or not. */
  selfPorts?: number[];
  lookup?: Lookup;
  isBlocked?: (address: string) => boolean;
}

/**
 * A policy for automated tests only (the desktop app reads it from SUBTITLY_TEST_NET, and only in a test run): the
 * given names resolve to the given addresses, and exactly the listed addresses count as public. So a test site on a
 * loopback address of its own (127.42.42.1) stands in for the internet, while 127.0.0.1, localhost and the LAN stay
 * refused as always. Undefined for anything that is not such a description.
 */
export function testNetPolicy(json: string | undefined): Omit<NetPolicy, "allowOrigin" | "selfPorts"> | undefined {
  if (!json) return undefined;
  try {
    const v = JSON.parse(json) as { hosts?: Record<string, string>; public?: string[] };
    const hosts = new Map(Object.entries(v.hosts ?? {}).filter(([k, a]) => typeof a === "string" && isIP(a) !== 0 && !!k).map(([k, a]) => [k.toLowerCase(), a]));
    const pub = new Set((v.public ?? []).filter((a) => typeof a === "string" && isIP(a) !== 0));
    return {
      lookup: async (host) => {
        const a = hosts.get(host.toLowerCase());
        return a ? [{ address: a, family: isIP(a) }] : realLookup(host);
      },
      isBlocked: (address) => !pub.has(address.replace(/^\[|\]$/g, "")) && ipBlocked(address),
    };
  } catch {
    return undefined;
  }
}

const DEFAULT_PORT: Record<string, number> = { "http:": 80, "https:": 443 };

/** scheme://host:port with the effective port (80 / 443 when the address says none), IPv6 hosts bracketed. */
export function originOf(u: string | URL): string | undefined {
  try {
    const url = typeof u === "string" ? new URL(u) : u;
    if (!(url.protocol in DEFAULT_PORT)) return undefined;
    const host = bareHost(url);
    const port = url.port ? Number(url.port) : DEFAULT_PORT[url.protocol]!;
    return `${url.protocol}//${host.includes(":") ? `[${host}]` : host}:${port}`;
  } catch {
    return undefined;
  }
}

const effectivePort = (url: URL): number => (url.port ? Number(url.port) : DEFAULT_PORT[url.protocol] ?? 0);
const isLoopback = (a: string): boolean => {
  const h = a.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "::1" || /^127\./.test(h) || /^::ffff:127\./.test(h) || /^::ffff:7f[0-9a-f]{2}:/.test(h) || h === "localhost";
};
/** 127.0.0.1 / ::1 / localhost on one of this app's own ports: always refused (a page must never reach the app's API). */
const selfTarget = (host: string, port: number, policy: NetPolicy): boolean => isLoopback(host) && (policy.selfPorts ?? []).includes(port);

/**
 * The exception for a person's own media server, as a pure rule: the media's ORIGIN (scheme, host, effective port) is the
 * very origin of the top-level page they are on, and that page's host is private or local itself.
 */
export function privateHostAllowed(mediaUrl: string, pageUrl: string | undefined, isBlocked: (a: string) => boolean = ipBlocked): boolean {
  if (!pageUrl) return false;
  const m = originOf(mediaUrl);
  const p = originOf(pageUrl);
  if (!m || !p || m !== p) return false;
  return localHost(bareHost(new URL(pageUrl)), isBlocked);
}

/** The policy for media a page plays: the exception's origin when the page is on the person's own (private) server. */
export function mediaPolicy(pageUrl: string | undefined, base: Omit<NetPolicy, "allowOrigin"> = {}): NetPolicy {
  const origin = pageUrl ? originOf(pageUrl) : undefined;
  const allow = origin && localHost(bareHost(new URL(pageUrl!)), base.isBlocked) ? origin : undefined;
  return { ...base, ...(allow ? { allowOrigin: allow } : {}) };
}

/** Layer 1: the address alone (scheme, credentials, IP literal, local name, the app's own port). */
export function urlOk(u: string, policy: NetPolicy = {}): boolean {
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return false;
  }
  if (!(url.protocol in DEFAULT_PORT)) return false;
  if (url.username || url.password) return false;
  const host = bareHost(url);
  if (!host) return false;
  if (selfTarget(host, effectivePort(url), policy)) return false;
  if (policy.allowOrigin && originOf(url) === policy.allowOrigin) return true;
  return !localHost(host, policy.isBlocked);
}

/** Layer 2: every address the name resolves to is public (a name that points at this PC or the LAN is refused). */
export async function hostOk(u: string, policy: NetPolicy = {}): Promise<boolean> {
  if (!urlOk(u, policy)) return false;
  const url = new URL(u);
  const host = bareHost(url);
  if (isIP(host)) return true; // judged by urlOk
  const allowed = !!policy.allowOrigin && originOf(url) === policy.allowOrigin;
  try {
    const all = await (policy.lookup ?? realLookup)(host);
    const blocked = policy.isBlocked ?? ipBlocked;
    return all.length > 0 && all.every((a) => !selfTarget(a.address, effectivePort(url), policy) && (allowed || !blocked(a.address)));
  } catch {
    return false;
  }
}

export class RefusedAddressError extends Error {
  constructor(what: string) {
    super(`refused: ${what} is on this computer or the local network`);
    this.name = "RefusedAddressError";
  }
}

/**
 * Layer 3, for one request: the lookup its socket uses. It resolves the name when the socket opens, refuses it when any
 * answer is blocked (unless the request's origin is the allowed one) or is this app's own port on loopback, and hands the
 * socket only the vetted addresses.
 */
export function lookupFor(target: URL, policy: NetPolicy = {}): LookupFunction {
  const blocked = policy.isBlocked ?? ipBlocked;
  const port = effectivePort(target);
  const allowed = !!policy.allowOrigin && originOf(target) === policy.allowOrigin;
  return ((hostname: string, options: { all?: boolean } | number | undefined, cb: (err: Error | null, address?: unknown, family?: number) => void) => {
    const all = typeof options === "object" && !!options?.all;
    const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
    void (policy.lookup ?? realLookup)(host).then(
      (answers) => {
        if (!answers.length) return cb(Object.assign(new Error(`${host} did not resolve`), { code: "ENOTFOUND" }));
        if (answers.some((a) => selfTarget(a.address, port, policy) || (!allowed && blocked(a.address)))) return cb(new RefusedAddressError(host));
        if (all) return cb(null, answers.map((a) => ({ address: a.address, family: a.family })));
        cb(null, answers[0]!.address, answers[0]!.family);
      },
      (e: Error) => cb(e),
    );
  }) as unknown as LookupFunction;
}

export interface SafeResponse {
  ok: boolean;
  status: number;
  url: string;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}

const MAX_REDIRECTS = 5;
const MAX_BYTES = 256 * 1024 * 1024;

/**
 * The site a host belongs to: its registrable domain by the public suffix list ("cdn.video.example.co.uk" ->
 * "example.co.uk"); an IP address or a name without a known suffix is its own site.
 */
export function siteOf(host: string): string {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  if (isIP(h)) return h;
  return psl.get(h) ?? h;
}

/** May the page's Cookie / Authorization go to `host`? Only to the stream's own host or a host of the same site (F16). */
export const sameSite = (host: string, credentialHost: string): boolean => {
  const a = host.replace(/^\[|\]$/g, "").toLowerCase();
  const b = credentialHost.replace(/^\[|\]$/g, "").toLowerCase();
  return a === b || siteOf(a) === siteOf(b);
};

/** The headers without the page's credentials (Cookie, Authorization), whatever their case. */
export function withoutCredentials(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([k]) => !/^(cookie|authorization)$/i.test(k)));
}

/**
 * Open a GET through the three layers and follow at most five redirects, each hop checked again (layer 1 and 2 before,
 * layer 3 when its socket opens). Resolves with the final response, its body not read yet. The page's Cookie and
 * Authorization go only to `credentialHost` (default: the first address's host) and hosts of the same site: never to a
 * redirect, a playlist piece or a key elsewhere, as a browser would not send them either.
 */
export async function openChecked(url: string, init: { headers?: Record<string, string>; signal?: AbortSignal; method?: "GET" | "HEAD"; credentialHost?: string }, policy: NetPolicy = {}): Promise<{ res: IncomingMessage; url: string }> {
  let current = url;
  const credentialHost = init.credentialHost ?? new URL(url).hostname;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!(await hostOk(current, policy))) throw new RefusedAddressError(new URL(current).hostname || current);
    const u = new URL(current);
    const headers = sameSite(u.hostname, credentialHost) ? (init.headers ?? {}) : withoutCredentials(init.headers ?? {});
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = (u.protocol === "https:" ? httpsRequest : httpRequest)(u, { method: init.method ?? "GET", headers, lookup: lookupFor(u, policy), agent: false, ...(init.signal ? { signal: init.signal } : {}) }, resolve);
      req.on("error", reject);
      req.end();
    });
    const loc = res.headers.location;
    if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && loc) {
      res.resume();
      current = new URL(loc, current).href;
      continue;
    }
    return { res, url: current };
  }
  throw new Error("too many redirects");
}

/** A GET through openChecked, its body read (bounded). */
export async function safeFetch(url: string, init: { headers?: Record<string, string>; signal?: AbortSignal; credentialHost?: string }, policy: NetPolicy = {}): Promise<SafeResponse> {
  const { res, url: final } = await openChecked(url, init, policy);
  const chunks: Buffer[] = [];
  let size = 0;
  await new Promise<void>((resolve, reject) => {
    res.on("data", (d: Buffer) => {
      size += d.length;
      if (size > MAX_BYTES) {
        res.destroy(new Error("too large"));
        return;
      }
      chunks.push(d);
    });
    res.on("end", () => resolve());
    res.on("error", reject);
    res.on("aborted", () => reject(new Error("aborted")));
  });
  const body = Buffer.concat(chunks);
  const status = res.statusCode ?? 0;
  return {
    ok: status >= 200 && status < 300,
    status,
    url: final,
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer,
    text: async () => body.toString("utf8"),
  };
}

/**
 * A local relay for ffmpeg reading ONE checked address: ffmpeg is given http://127.0.0.1:<port>/s and nothing else. The
 * relay fetches the target through openChecked (redirects followed here, at most five, each hop checked; never passed on),
 * forwards ffmpeg's Range requests, and answers with the bytes only. So ffmpeg never connects anywhere but here (its
 * caller also limits it to the http/tcp protocols and to plain containers that open no nested addresses).
 */
export async function startRelay(target: string, headers: Record<string, string>, policy: NetPolicy = {}, credentialHost: string = new URL(target).hostname): Promise<{ url: string; requests: string[]; close(): Promise<void> }> {
  const sockets = new Set<Socket>();
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url} ${req.headers.range ?? ""}`.trim());
    if (req.url !== "/s" || (req.method !== "GET" && req.method !== "HEAD")) {
      res.writeHead(404).end();
      return;
    }
    const h: Record<string, string> = { ...headers };
    for (const k of ["range", "if-range"] as const) if (typeof req.headers[k] === "string") h[k === "range" ? "Range" : "If-Range"] = req.headers[k] as string;
    const ac = new AbortController();
    res.on("close", () => ac.abort());
    openChecked(target, { headers: h, signal: ac.signal, method: req.method as "GET" | "HEAD", credentialHost }, policy).then(
      ({ res: up }) => {
        const out: Record<string, string> = {};
        for (const k of ["content-type", "content-length", "content-range", "accept-ranges", "last-modified", "etag"]) if (typeof up.headers[k] === "string") out[k] = up.headers[k] as string;
        // a redirect that was not followed (too many) is not handed to ffmpeg either
        const status = (up.statusCode ?? 502) >= 300 && (up.statusCode ?? 502) < 400 ? 502 : (up.statusCode ?? 502);
        res.writeHead(status, out);
        up.pipe(res);
        up.on("error", () => res.destroy());
      },
      () => (res.headersSent ? res.destroy() : res.writeHead(502).end()),
    );
  });
  server.on("connection", (s: Socket) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/s`,
    requests,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}

/** Plain containers ffmpeg may read through the relay: none of them opens a nested address (no hls, dash, concat, image2...). */
export const DIRECT_FORMATS = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mpegts,mp3,aac,ogg,wav,flac";
