/**
 * The VLC interface script in a REAL VLC 3, headless (dummy interface, dummy video and audio output: no window, no sound),
 * in a temporary data folder and a temporary Subtitly home, so neither the person's VLC settings nor their Subtitly files are
 * touched. A small local server plays the app. What it proves:
 *   - a film opens: the script tells the app (with the app's token) so it can show its "Need subtitles?" bubble, once;
 *   - when the app is off or the person switched the offer off: no request; and with the app not running the script falls back
 *     to a line of on-screen text that names the key;
 *   - F9 starts the subtitles for the film (the key goes the way VLC's own interfaces send it); another key does nothing;
 *   - a finished job's subtitle file is loaded into the running film.
 * Skipped without VLC (Windows) or without the sample film.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findVlc } from "../src/desktop.js";
import { labelLines } from "../src/vlc-bridge.js";

const repo = join(__dirname, "..", "..", "..");
const vlcDir = join(repo, "packages", "vlc");
const clip = join(repo, "bakeoff", "media", "03-fawlty-towers-wordplay", "clip.mp4");
const VLC = findVlc();
const TOKEN = "ab".repeat(32);

interface Seen {
  method: string;
  path: string;
  token: string | undefined;
  body: string;
}

describe.runIf(process.platform === "win32" && !!VLC && existsSync(clip))("the VLC interface script in a real VLC (headless)", () => {
  let dir: string;
  let server: Server;
  let port = 0;
  const seen: Seen[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "subtitly-vlc-"));
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push({ method: req.method ?? "", path: req.url ?? "", token: req.headers["x-subtitly-token"] as string | undefined, body: Buffer.concat(chunks).toString("utf8") });
        const body = req.url === "/api/vlc/offer" ? '{"shown":true,"id":"o1"}' : '{"job":{"id":"j1"}}';
        res.writeHead(req.url === "/api/jobs" ? 201 : 200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }).end(body);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as { port: number }).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  /** One VLC run. `appPort` is what the script finds in <home>\port (a port nobody listens on = the app is not running). */
  async function run(name: string, o: { offer: boolean; appPort: number }): Promise<{ log: string; home: string; sub: string }> {
    const root = join(dir, name);
    const home = join(root, "home");
    const data = join(root, "data");
    await mkdir(join(home, "vlc"), { recursive: true });
    await mkdir(join(data, "lua", "intf"), { recursive: true });
    await writeFile(join(home, "token"), TOKEN);
    await writeFile(join(home, "port"), String(o.appPort));
    await writeFile(join(home, "settings.json"), JSON.stringify({ vlcOffer: o.offer, subtitleLang: "bg" }, null, 2));
    await writeFile(join(home, "vlc", "labels.txt"), `${labelLines("en").join("\n")}\n`);
    await copyFile(join(vlcDir, "subtitly_shared.lua"), join(home, "vlc", "subtitly_shared.lua"));
    await copyFile(join(vlcDir, "test", "subtitly_hotkey_test.lua"), join(data, "lua", "intf", "subtitly_hotkey_test.lua"));
    const sub = join(root, "clip.bg.srt");
    await writeFile(sub, "1\n00:00:01,000 --> 00:00:04,000\nЗдравей от Subtitly\n\n2\n00:00:05,000 --> 00:00:08,000\nВторият ред\n");
    const log = join(root, "vlc.log");
    const args = ["-I", "dummy", "--dummy-quiet", "--ignore-config", "--no-plugins-cache", "--no-media-library", "--vout=dummy", "--aout=dummy", "--no-audio", "--no-video-title-show", "--extraintf=luaintf", "--lua-intf=subtitly_hotkey_test", "--file-logging", `--logfile=${log}`, "-vv"];
    const code = await new Promise<number | null>((resolve) => {
      const child = spawn(VLC as string, args, {
        windowsHide: true,
        stdio: "ignore",
        env: { ...process.env, VLC_DATA_PATH: data, SUBTITLY_HOME: home, SUBTITLY_TEST_CLIP: pathToFileURL(clip).href, SUBTITLY_TEST_SUB: pathToFileURL(sub).href, SUBTITLY_TEST_INTF: join(vlcDir, "subtitly_intf.lua") },
      });
      const timer = setTimeout(() => child.kill(), 90_000);
      child.on("exit", (c) => {
        clearTimeout(timer);
        resolve(c);
      });
    });
    void code;
    return { log: await readFile(log, "utf8").catch(() => ""), home, sub };
  }

  it("with the app running: offers the film once with the token, F9 starts the job, a finished job's subtitles load into the film", async () => {
    seen.length = 0;
    const r = await run("app-on", { offer: true, appPort: port });
    expect(r.log, "VLC did not start the harness").toContain("SUBTITLY-TEST playing");
    const offers = seen.filter((s) => s.path === "/api/vlc/offer");
    expect(offers).toHaveLength(1); // once for the film
    expect(offers[0]?.method).toBe("POST");
    expect(offers[0]?.token).toBe(TOKEN);
    const uri = (JSON.parse(offers[0]?.body ?? "{}") as { uri: string }).uri;
    expect(uri).toMatch(/^file:\/\/\//);
    expect(decodeURIComponent(uri).toLowerCase()).toContain("clip.mp4");

    // F8 did nothing, F9 started the job for the same film, and so did a second F9 right after it (issue 15)
    const jobs = seen.filter((s) => s.path === "/api/jobs");
    expect(jobs).toHaveLength(2);
    expect(jobs[0]?.token).toBe(TOKEN);
    expect(JSON.parse(jobs[0]?.body ?? "{}")).toEqual({ uri, source: "vlc" });
    expect(r.log).toContain("SUBTITLY-TEST pressed F9");
    expect(r.log).toContain("on-screen text: Making subtitles. They will appear here by themselves when they are ready.");
    // the finished job's file is loaded into the film and said so on screen
    expect(r.log).toContain("on-screen text: Subtitles loaded");
    expect(r.log).toContain("SUBTITLY-TEST finished");
    // the app is up, so no on-screen hint is needed
    expect(r.log).not.toContain("on-screen text: Need subtitles? Press F9");
  }, 150_000);

  it("the person switched the offer off: the app is not asked", async () => {
    seen.length = 0;
    const r = await run("offer-off", { offer: false, appPort: port });
    expect(r.log).toContain("SUBTITLY-TEST finished");
    expect(seen.filter((s) => s.path === "/api/vlc/offer")).toHaveLength(0);
    expect(r.log).not.toContain("Need subtitles? Press F9");
    // F9 still works: it is the person's own request
    expect(seen.filter((s) => s.path === "/api/jobs")).toHaveLength(2);
  }, 150_000);

  it("the app is not running: the only thing left is a line of on-screen text that names the key", async () => {
    seen.length = 0;
    const r = await run("app-off", { offer: true, appPort: 9 });
    expect(r.log).toContain("SUBTITLY-TEST playing");
    expect(seen).toHaveLength(0);
    expect(r.log).toContain("on-screen text: Need subtitles? Press F9");
    expect(r.log).toContain("on-screen text: Starting Subtitly"); // F9 with the app down tries to start it
  }, 150_000);
});
