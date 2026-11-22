/**
 * Serves one video (HTTP Range) and its subtitles (WebVTT, CORS) to the TV on the local network.
 * The helper's API stays on 127.0.0.1; this is a separate listener that only knows the shared files, behind
 * random 128-bit paths, and only runs while something is being cast.
 */
import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import { type NetworkInterfaceInfo, networkInterfaces } from "node:os";
import { extname } from "node:path";

const TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mkv": "video/x-matroska",
  ".webm": "video/webm",
  ".avi": "video/x-msvideo",
  ".mov": "video/quicktime",
  ".ts": "video/mp2t",
  ".wmv": "video/x-ms-wmv",
};

export function contentTypeFor(path: string): string {
  return TYPES[extname(path).toLowerCase()] ?? "video/mp4";
}

/** Parse a single `Range: bytes=a-b` header. null = no/unsupported range (serve everything); "invalid" = 416. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | "invalid" {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, a, b] = m;
  let start: number;
  let end: number;
  if (a === "" && b === "") return null;
  if (a === "") {
    const n = Number(b);
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(a);
    end = b === "" ? size - 1 : Math.min(Number(b), size - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return "invalid";
  return { start, end };
}

/** The PC address the TV can reach: the IPv4 interface on the TV's subnet, else the first non-loopback one. */
export function lanAddressFor(tvIp: string, ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()): string | undefined {
  const all = Object.values(ifaces)
    .flatMap((l) => l ?? [])
    .filter((i) => i.family === "IPv4" && !i.internal);
  const toNum = (ip: string): number => ip.split(".").reduce((a, p) => (a << 8) + Number(p), 0) >>> 0;
  const tv = /^\d+\.\d+\.\d+\.\d+$/.test(tvIp) ? toNum(tvIp) : undefined;
  if (tv !== undefined) {
    for (const i of all) {
      const mask = toNum(i.netmask);
      if ((toNum(i.address) & mask) === (tv & mask)) return i.address;
    }
  }
  return all[0]?.address;
}

export interface SharedMedia {
  videoUrl: string;
  vttUrl: string;
  close(): void;
}

interface Entry {
  videoPath: string;
  videoType: string;
  vtt: string;
}

export class MediaShare {
  private server: Server | undefined;
  private readonly entries = new Map<string, Entry>();
  private port = 0;

  private async ensure(): Promise<void> {
    if (this.server) return;
    const server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "0.0.0.0", resolve);
    });
    this.server = server;
    this.port = (server.address() as { port: number }).port;
  }

  async share(videoPath: string, vtt: string, host: string): Promise<SharedMedia> {
    await this.ensure();
    const id = randomBytes(16).toString("hex");
    this.entries.set(id, { videoPath, videoType: contentTypeFor(videoPath), vtt });
    const base = `http://${host}:${this.port}/v/${id}`;
    return {
      videoUrl: `${base}/video${extname(videoPath).toLowerCase()}`,
      vttUrl: `${base}/subs.vtt`,
      close: () => {
        this.entries.delete(id);
        if (this.entries.size === 0) this.shutdown();
      },
    };
  }

  shutdown(): void {
    this.server?.close();
    this.server?.closeAllConnections?.();
    this.server = undefined;
    this.entries.clear();
  }

  private async handle(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): Promise<void> {
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Range, Content-Type",
      "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, { ...cors, "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS" }).end();
      return;
    }
    const m = /^\/v\/([0-9a-f]{32})\/(video\.[a-z0-9]+|subs\.vtt)$/.exec(req.url?.split("?")[0] ?? "");
    const entry = m ? this.entries.get(m[1] as string) : undefined;
    if (!m || !entry || (req.method !== "GET" && req.method !== "HEAD")) {
      res.writeHead(404, cors).end();
      return;
    }
    if (m[2] === "subs.vtt") {
      const body = Buffer.from(entry.vtt, "utf8");
      res.writeHead(200, { ...cors, "Content-Type": "text/vtt; charset=utf-8", "Content-Length": body.length, "Cache-Control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }
    let size: number;
    try {
      size = (await stat(entry.videoPath)).size;
    } catch {
      res.writeHead(404, cors).end();
      return;
    }
    const range = parseRange(req.headers.range, size);
    if (range === "invalid") {
      res.writeHead(416, { ...cors, "Content-Range": `bytes */${size}` }).end();
      return;
    }
    const headers = { ...cors, "Content-Type": entry.videoType, "Accept-Ranges": "bytes" };
    if (range) {
      res.writeHead(206, { ...headers, "Content-Range": `bytes ${range.start}-${range.end}/${size}`, "Content-Length": range.end - range.start + 1 });
    } else {
      res.writeHead(200, { ...headers, "Content-Length": size });
    }
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = createReadStream(entry.videoPath, range ? { start: range.start, end: range.end } : undefined);
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  }
}

/** Plain-words verdict on whether a Chromecast / Google TV will decode this file. "maybe" is shown as a soft warning. */
export function tvCompatibility(info: { formatName: string; videoCodec?: string }): "ok" | "maybe" {
  const container = /mp4|mov|matroska|webm/.test(info.formatName);
  const codec = !info.videoCodec || /^(h264|vp8|vp9)$/.test(info.videoCodec);
  return container && codec ? "ok" : "maybe";
}
