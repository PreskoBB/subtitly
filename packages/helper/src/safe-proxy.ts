/**
 * The way out for the app's hidden page window (the page reader, packages/app/src/overlay/page-reader.ts). That window
 * opens a web page the person is watching, a second time, to find the video's stream; the page is untrusted. Every
 * request it makes (the page, its frames, scripts, redirects, WebSockets) goes through this small proxy on 127.0.0.1,
 * and the proxy connects only where safe-net.ts allows: never this PC, never the local network, never this app's own
 * port. The browser engine in that window does no name lookups of its own (a proxied request hands the NAME to the
 * proxy), so the address that was checked is the address that is connected to: a name that answers "public" first and
 * 127.0.0.1 next (DNS rebinding) gets nowhere, and a redirect to the LAN is one more refused request.
 *
 *   CONNECT host:port   (https, wss)  -> hostOk + a socket whose lookup is safe-net's lookupFor, then a plain tunnel
 *   GET http://host/... (plain http)  -> the same checks, the request passed on as it is, the answer passed back
 *
 * It keeps nothing and logs nothing about where a page went: only a count of refused requests (the tests read it).
 */
import { type IncomingMessage, type Server, type ServerResponse, createServer, request as httpRequest } from "node:http";
import { type Socket, connect as netConnect } from "node:net";
import { type NetPolicy, hostOk, lookupFor } from "./safe-net.js";

export interface SafeProxy {
  port: number;
  /** "127.0.0.1:<port>", as a browser's proxy setting wants it. */
  address: string;
  /** How many requests were refused (an address on this PC or the local network), and how many went through. */
  counts(): { refused: number; passed: number };
  close(): Promise<void>;
}

/** Headers that belong to one hop (the browser and this proxy), never passed on. */
const HOP = /^(proxy-connection|proxy-authorization|proxy-authenticate|connection|keep-alive|te|trailer|upgrade)$/i;
const IDLE_MS = 120_000;

/** "example.com:443", "[2001:db8::1]:8443" -> host and port; undefined for anything else. */
export function parseAuthority(a: string): { host: string; port: number } | undefined {
  const m = /^\[([0-9a-f:.]+)\]:(\d{1,5})$/i.exec(a) ?? /^([^\s:/@\[\]]+):(\d{1,5})$/.exec(a);
  if (!m) return undefined;
  const port = Number(m[2]);
  if (!(port > 0 && port < 65536)) return undefined;
  return { host: m[1] as string, port };
}

const authorityUrl = (host: string, port: number): string => `http://${host.includes(":") ? `[${host}]` : host}:${port}/`;

/** onRefused: told the host of every refused request (the page reader tells "the page itself was refused" by it). */
export async function startSafeProxy(policy: NetPolicy = {}, o: { onRefused?(host: string): void } = {}): Promise<SafeProxy> {
  const sockets = new Set<Socket>();
  let refused = 0;
  let passed = 0;
  const noteRefused = (host: string): void => {
    refused += 1;
    try {
      o.onRefused?.(host.replace(/^\[|\]$/g, "").toLowerCase());
    } catch {
      /* a listener's problem is not the proxy's */
    }
  };
  const track = (s: Socket): void => {
    sockets.add(s);
    s.setTimeout(IDLE_MS, () => s.destroy());
    s.on("close", () => sockets.delete(s));
    s.on("error", () => s.destroy());
  };

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => void forward(req, res));
  server.on("connection", track);

  // https and WebSockets: a tunnel to the checked address
  server.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
    client.on("error", () => client.destroy());
    const target = parseAuthority(req.url ?? "");
    const refuse = (): void => {
      noteRefused(target?.host ?? "");
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    };
    if (!target) return refuse();
    const url = authorityUrl(target.host, target.port);
    void hostOk(url, policy).then((ok) => {
      if (!ok || client.destroyed) return refuse();
      // the socket resolves the name itself, through safe-net: it connects only to an address that was vetted
      const up = netConnect({ host: target.host, port: target.port, lookup: lookupFor(new URL(url), policy) });
      track(up);
      let open = false;
      up.once("connect", () => {
        open = true;
        passed += 1;
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) up.write(head);
        up.pipe(client);
        client.pipe(up);
      });
      up.once("error", (e: Error) => {
        if (open) return client.destroy();
        if (e.name === "RefusedAddressError") return refuse();
        client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      });
      client.once("close", () => up.destroy());
      up.once("close", () => client.destroy());
    });
  });

  // plain http: the request as the browser sent it, to the checked address
  async function forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let u: URL | undefined;
    const refuse = (): void => {
      noteRefused(u?.hostname ?? "");
      req.resume();
      res.writeHead(403, { "content-type": "text/plain", connection: "close" }).end("refused");
    };
    try {
      u = new URL(req.url ?? "");
    } catch {
      return refuse();
    }
    if (u.protocol !== "http:" || !(await hostOk(u.href, policy))) return refuse();
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !HOP.test(k)) headers[k] = v;
    const target = u;
    const up = httpRequest(target, { method: req.method ?? "GET", headers, lookup: lookupFor(target, policy), agent: false }, (answer) => {
      passed += 1;
      const out: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(answer.headers)) if (v !== undefined && !HOP.test(k)) out[k] = v;
      res.writeHead(answer.statusCode ?? 502, out);
      answer.pipe(res);
      answer.on("error", () => res.destroy());
    });
    up.on("error", (e: Error) => {
      if (res.headersSent) return res.destroy();
      if (e.name === "RefusedAddressError") return refuse();
      res.writeHead(502, { connection: "close" }).end();
    });
    res.on("close", () => up.destroy());
    req.pipe(up);
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  return {
    port,
    address: `127.0.0.1:${port}`,
    counts: () => ({ refused, passed }),
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
