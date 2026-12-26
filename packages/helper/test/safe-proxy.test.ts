/**
 * The checked proxy of the app's hidden page window (safe-proxy.ts): whatever a page opened there asks for, the proxy
 * connects only to public addresses. Real sockets on loopback: one address (127.42.42.1) stands in for the internet,
 * 127.0.0.1 is "this PC", and names resolve as the test says.
 */
import { type IncomingMessage, type Server, createServer, request } from "node:http";
import { type AddressInfo, type Server as NetServer, type Socket, createServer as createTcp } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type NetPolicy, ipBlocked, testNetPolicy } from "../src/safe-net.js";
import { type SafeProxy, parseAuthority, startSafeProxy } from "../src/safe-proxy.js";

const PUBLIC = "127.42.42.1";

describe("the page window's proxy connects only to public addresses", () => {
  let site: Server;
  let pc: Server;
  let echo: NetServer;
  let proxy: SafeProxy;
  let policy: NetPolicy;
  const refused: string[] = [];
  const pcHits: string[] = [];
  let sitePort = 0;
  let pcPort = 0;
  let echoPort = 0;

  beforeAll(async () => {
    site = createServer((req, res) => {
      if (req.url === "/to-this-pc") return void res.writeHead(302, { location: `http://127.0.0.1:${pcPort}/secret` }).end();
      if (req.url === "/echo-headers") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(req.headers));
      res.writeHead(200, { "content-type": "text/plain" }).end(`public ${req.url}`);
    });
    await new Promise<void>((r) => site.listen(0, PUBLIC, r));
    sitePort = (site.address() as AddressInfo).port;
    pc = createServer((req, res) => {
      pcHits.push(req.url ?? "");
      res.writeHead(200).end("secret of this PC");
    });
    await new Promise<void>((r) => pc.listen(0, "127.0.0.1", r));
    pcPort = (pc.address() as AddressInfo).port;
    echo = createTcp((s: Socket) => s.on("data", (d) => s.write(`echo:${d.toString()}`)));
    await new Promise<void>((r) => echo.listen(0, PUBLIC, r));
    echoPort = (echo.address() as AddressInfo).port;
    policy = {
      ...testNetPolicy(JSON.stringify({ hosts: { "films.example.test": PUBLIC, "rebind.example.test": "127.0.0.1", "lan.example.test": "192.168.1.50", "mixed.example.test": PUBLIC }, public: [PUBLIC] })),
      selfPorts: [echoPort],
    };
    proxy = await startSafeProxy(policy, { onRefused: (h) => refused.push(h) });
  });

  afterAll(async () => {
    await proxy?.close();
    for (const s of [site, pc]) await new Promise<void>((r) => (s ? (s.closeAllConnections(), s.close(() => r())) : r()));
    await new Promise<void>((r) => (echo ? echo.close(() => r()) : r()));
  });

  /** GET through the proxy, as a browser sends it: the whole address on the request line. */
  const get = (url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; headers: IncomingMessage["headers"] }> =>
    new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: proxy.port, method: "GET", path: url, headers: { host: new URL(url).host, ...headers }, agent: false }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (d: string) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      });
      req.on("error", reject);
      req.end();
    });
  /** CONNECT through the proxy (https, WebSockets): the status line, and the tunnel when it opened. */
  const connect = (authority: string): Promise<{ status: number; socket: Socket }> =>
    new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: proxy.port, method: "CONNECT", path: authority, agent: false });
      req.on("connect", (res, socket) => resolve({ status: res.statusCode ?? 0, socket }));
      req.on("error", reject);
      req.end();
    });

  it("a public page goes through, by its name", async () => {
    const r = await get(`http://films.example.test:${sitePort}/watch/7`);
    expect(r).toMatchObject({ status: 200, body: "public /watch/7" });
    expect(proxy.counts().passed).toBeGreaterThan(0);
  });

  it("the browser's own hop headers stay with the proxy; the page's headers go on", async () => {
    const r = await get(`http://films.example.test:${sitePort}/echo-headers`, { "proxy-connection": "keep-alive", "proxy-authorization": "Basic eDp5", referer: "http://films.example.test/", cookie: "a=1" });
    const seen = JSON.parse(r.body) as Record<string, string>;
    expect(seen["proxy-connection"]).toBeUndefined();
    expect(seen["proxy-authorization"]).toBeUndefined();
    expect(seen.referer).toBe("http://films.example.test/");
    expect(seen.cookie).toBe("a=1");
  });

  it("this PC is refused: by its address, by its names, and the server there sees nothing", async () => {
    for (const url of [`http://127.0.0.1:${pcPort}/secret`, `http://localhost:${pcPort}/secret`, `http://[::1]:${pcPort}/secret`, `http://127.0.0.5:${pcPort}/secret`, `http://0.0.0.0:${pcPort}/secret`]) {
      const r = await get(url);
      expect(r.status, url).toBe(403);
    }
    expect(pcHits).toEqual([]);
    expect(refused).toContain("127.0.0.1");
    expect(refused).toContain("localhost");
  });

  it("the local network is refused: a private address, and a public-looking name that resolves to one", async () => {
    for (const url of ["http://192.168.1.1/", "http://10.0.0.7:8096/web", "http://169.254.169.254/latest/meta-data", "http://lan.example.test/", "http://printer/", "http://nas.local/"]) {
      const r = await get(url);
      expect(r.status, url).toBe(403);
    }
  });

  it("a name that resolves to this PC is refused (DNS), whatever it looks like", async () => {
    const r = await get(`http://rebind.example.test:${pcPort}/secret`);
    expect(r.status).toBe(403);
    expect(pcHits).toEqual([]);
    expect(refused).toContain("rebind.example.test");
  });

  it("a redirect to this PC is handed back as it is, and the request it leads to is refused", async () => {
    const r = await get(`http://films.example.test:${sitePort}/to-this-pc`);
    expect(r.status).toBe(302);
    const next = await get(String(r.headers.location));
    expect(next.status).toBe(403);
    expect(pcHits).toEqual([]);
  });

  it("only http addresses are fetched; anything else on the request line is refused", async () => {
    const withLogin = new URL("http://films.example.test/");
    withLogin.username = "user";
    withLogin.password = "pw";
    for (const path of ["ftp://films.example.test/x", "file:///C:/Windows/win.ini", "/relative", withLogin.href]) {
      const r = await new Promise<number>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port: proxy.port, method: "GET", path, agent: false }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });
      expect(r, path).toBe(403);
    }
  });

  it("a tunnel (https, WebSocket) opens to a public address and carries bytes both ways", async () => {
    const other = createTcp((s: Socket) => s.on("data", (d) => s.write(`echo:${d.toString()}`)));
    await new Promise<void>((r) => other.listen(0, PUBLIC, r));
    try {
      const { status, socket } = await connect(`films.example.test:${(other.address() as AddressInfo).port}`);
      expect(status).toBe(200);
      const answer = await new Promise<string>((resolve) => {
        socket.once("data", (d: Buffer) => resolve(d.toString()));
        socket.write("hello");
      });
      expect(answer).toBe("echo:hello");
      socket.destroy();
    } finally {
      await new Promise<void>((r) => other.close(() => r()));
    }
  });

  it("no tunnel to this PC, to the local network, or to a name that resolves there", async () => {
    for (const authority of [`127.0.0.1:${pcPort}`, `localhost:${pcPort}`, `[::1]:${pcPort}`, "192.168.1.1:443", `rebind.example.test:${pcPort}`, "lan.example.test:443", "no-port.example.test"]) {
      const { status, socket } = await connect(authority);
      socket.destroy();
      expect(status, authority).toBe(403);
    }
    expect(pcHits).toEqual([]);
  });

  it("the app's own port is refused on loopback even where the address counts as public", async () => {
    // echoPort is named as one of the app's own ports: 127.0.0.1 and localhost on it are never reached
    const { status, socket } = await connect(`127.0.0.1:${echoPort}`);
    socket.destroy();
    expect(status).toBe(403);
  });

  it("an authority is a host and a port, nothing else", () => {
    expect(parseAuthority("example.com:443")).toEqual({ host: "example.com", port: 443 });
    expect(parseAuthority("[2001:db8::1]:8443")).toEqual({ host: "2001:db8::1", port: 8443 });
    for (const bad of ["example.com", "example.com:0", "example.com:70000", "user@example.com:443", "http://example.com:443", "a b:80", ""]) expect(parseAuthority(bad), bad).toBeUndefined();
  });

  it("the test policy keeps every other address as it is: only the listed one counts as public", () => {
    const p = testNetPolicy(JSON.stringify({ hosts: {}, public: [PUBLIC] }));
    expect(p?.isBlocked?.(PUBLIC)).toBe(false);
    expect(p?.isBlocked?.("127.0.0.1")).toBe(true);
    expect(p?.isBlocked?.("192.168.1.1")).toBe(true);
    expect(p?.isBlocked?.("93.184.216.34")).toBe(ipBlocked("93.184.216.34"));
    expect(testNetPolicy(undefined)).toBeUndefined();
    expect(testNetPolicy("{broken")).toBeUndefined();
  });
});
