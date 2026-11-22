/**
 * The media-session reader (native/media-session: subtitly-media-session.exe) as a child process: started hidden (no
 * console window), its JSON lines handed on as events, restarted with a growing pause if it ends, stopped with the app.
 * It only reads what Windows says is playing; it never touches audio.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type ReaderEvent, type WindowInfo, parseReaderLine } from "@subtitly/helper";

export const READER_EXE = "subtitly-media-session.exe";

/** Where the reader is: next to yt-dlp in the installed app, or the repository's build when running from source. */
export function findReader(candidates: string[]): string | undefined {
  return candidates.find((p) => existsSync(p));
}

export function readerCandidates(o: { resourcesPath?: string; appDir: string; packaged: boolean; env?: NodeJS.ProcessEnv }): string[] {
  const env = o.env ?? process.env;
  const list: string[] = [];
  if (env.SUBTITLY_MEDIA_SESSION_EXE) list.push(env.SUBTITLY_MEDIA_SESSION_EXE);
  if (o.packaged && o.resourcesPath) list.push(join(o.resourcesPath, "bin", READER_EXE));
  list.push(join(o.appDir, "..", "..", "native", "media-session", "bin", READER_EXE));
  return list;
}

export interface ReaderOptions {
  exe: string;
  onEvent(e: ReaderEvent): void;
  log?(line: string): void;
  /** How often the reader looks again on its own (ms), for players that publish without raising events. */
  pollMs?: number;
  spawnImpl?: typeof spawn;
}

export class MediaSessionReader {
  private child: ChildProcess | undefined;
  private buf = "";
  private stopped = true;
  private restarts = 0;
  private restartTimer: NodeJS.Timeout | undefined;
  private urlWaiters = new Map<number, Array<(url: string) => void>>();
  private windowWaiters: Array<(list: WindowInfo[]) => void> = [];
  unsupported = false;

  constructor(private readonly o: ReaderOptions) {}

  running(): boolean {
    return !!this.child && !this.stopped;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.launch();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.restartTimer);
    const c = this.child;
    this.child = undefined;
    if (c) {
      try {
        c.stdin?.end("quit\n");
      } catch {
        /* gone */
      }
      setTimeout(() => {
        if (c.exitCode === null) c.kill();
      }, 1500).unref();
    }
    for (const [, ws] of this.urlWaiters) for (const w of ws) w("");
    this.urlWaiters.clear();
    for (const w of this.windowWaiters.splice(0)) w([]);
  }

  private launch(): void {
    const sp = this.o.spawnImpl ?? spawn;
    let child: ChildProcess;
    try {
      child = sp(this.o.exe, ["--poll", String(this.o.pollMs ?? 500)], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    } catch (e) {
      this.o.log?.(`media session reader did not start: ${(e as Error).message}`);
      this.scheduleRestart();
      return;
    }
    this.child = child;
    this.buf = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => this.onData(d));
    child.on("error", (e) => this.o.log?.(`media session reader: ${e.message}`));
    child.on("exit", (code) => {
      if (this.child === child) this.child = undefined;
      if (this.stopped) return;
      // 2: Windows older than 10 1809 (no media sessions): never retried
      if (code === 2) {
        this.unsupported = true;
        this.stopped = true;
        this.o.log?.("media sessions are not available on this Windows version");
        return;
      }
      this.o.log?.(`media session reader ended (${code}); starting it again`);
      this.scheduleRestart();
    });
  }

  private scheduleRestart(): void {
    if (this.stopped) return;
    const wait = Math.min(60_000, 1000 * 2 ** Math.min(6, this.restarts++));
    this.restartTimer = setTimeout(() => !this.stopped && this.launch(), wait);
    this.restartTimer.unref?.();
  }

  private onData(d: string): void {
    this.buf += d;
    if (this.buf.length > 4_000_000) this.buf = this.buf.slice(-1_000_000);
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      const e = parseReaderLine(line);
      if (!e) continue;
      if (e.ev === "state") this.restarts = 0;
      if (e.ev === "url") {
        const ws = this.urlWaiters.get(e.hwnd) ?? [];
        this.urlWaiters.delete(e.hwnd);
        for (const w of ws) w(e.url);
      } else if (e.ev === "windows") {
        for (const w of this.windowWaiters.splice(0)) w(e.list);
      }
      this.o.onEvent(e);
    }
  }

  private send(cmd: string): boolean {
    const c = this.child;
    if (!c?.stdin || c.stdin.destroyed) return false;
    try {
      c.stdin.write(`${cmd}\n`);
      return true;
    } catch {
      return false;
    }
  }

  /** The visible top-level windows (for placing the overlay over the player). */
  windows(timeoutMs = 2000): Promise<WindowInfo[]> {
    return new Promise((resolve) => {
      if (!this.send("windows")) return resolve([]);
      const done = (l: WindowInfo[]): void => {
        clearTimeout(t);
        resolve(l);
      };
      const t = setTimeout(() => {
        this.windowWaiters = this.windowWaiters.filter((w) => w !== done);
        resolve([]);
      }, timeoutMs);
      this.windowWaiters.push(done);
    });
  }

  /** The address in that browser window's address bar ("" when it has none or it cannot be read). */
  url(hwnd: number, timeoutMs = 4000): Promise<string> {
    return new Promise((resolve) => {
      if (!this.send(`url ${hwnd}`)) return resolve("");
      const done = (u: string): void => {
        clearTimeout(t);
        resolve(u);
      };
      const t = setTimeout(() => {
        const ws = (this.urlWaiters.get(hwnd) ?? []).filter((w) => w !== done);
        this.urlWaiters.set(hwnd, ws);
        resolve("");
      }, timeoutMs);
      this.urlWaiters.set(hwnd, [...(this.urlWaiters.get(hwnd) ?? []), done]);
    });
  }
}
