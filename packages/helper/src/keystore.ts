/**
 * Where the OpenRouter key lives. The app's own copy is encrypted with Windows DPAPI (current user only) through
 * PowerShell, so it never sits on disk as plain text and nothing needs installing. On other systems (the Linux
 * AppImage) the copy is stored base64 with owner-only permissions (0600), the same protection an ssh key gets.
 * Fallbacks, in order: the OPENROUTER_API_KEY variable and secrets/openrouter-key.txt (found by core; handy in dev).
 */
import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type LoadKeyOptions, type LoadedKey, loadOpenRouterKey } from "@subtitly/core/node";

export interface Protector {
  protect(plain: string): Promise<string>;
  unprotect(blob: string): Promise<string>;
}

function powershell(script: string, stdin: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(out).toString("utf8").trim());
      else reject(new Error(`powershell exited with ${code}`));
    });
    child.stdin.end(stdin, "utf8");
  });
}

/** Windows DPAPI via PowerShell. The secret travels over stdin, never on a command line. */
export const dpapi: Protector = {
  protect: (plain) => powershell("$p=[Console]::In.ReadToEnd().Trim(); ConvertTo-SecureString $p -AsPlainText -Force | ConvertFrom-SecureString", plain),
  unprotect: (blob) =>
    powershell(
      "$s=ConvertTo-SecureString ([Console]::In.ReadToEnd().Trim()); $b=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }",
      blob,
    ),
};

/** Non-Windows: base64 in a 0600 file. */
export const fileProtector: Protector = {
  protect: async (plain) => `b64:${Buffer.from(plain, "utf8").toString("base64")}`,
  unprotect: async (blob) => Buffer.from(blob.replace(/^b64:/, ""), "base64").toString("utf8"),
};

export const defaultProtector = (): Protector => (process.platform === "win32" ? dpapi : fileProtector);

export interface KeyInfo {
  key: string;
  /** "app" (connected or pasted in Subtitly), "environment" or "file" (developer fallbacks). */
  source: "app" | "environment" | "file";
}

export class KeyStore {
  private cached: KeyInfo | undefined | null = null;

  constructor(
    private readonly home: string,
    private readonly protector: Protector = defaultProtector(),
    private readonly loadOpts: LoadKeyOptions = {},
  ) {}

  private get file(): string {
    return join(this.home, "openrouter.key");
  }

  /** The key to use, or undefined. Cached in memory; save/clear refresh the cache. */
  async get(): Promise<KeyInfo | undefined> {
    if (this.cached !== null) return this.cached;
    let found: KeyInfo | undefined;
    try {
      const blob = (await readFile(this.file, "utf8")).trim();
      if (blob) {
        const key = (await this.protector.unprotect(blob)).trim();
        if (key.length >= 10) found = { key, source: "app" };
      }
    } catch {
      /* no stored key, or it cannot be decrypted on this account: fall through */
    }
    if (!found) {
      const l: LoadedKey | undefined = await loadOpenRouterKey(this.loadOpts).catch(() => undefined);
      if (l) found = { key: l.key, source: l.source.startsWith("environment") ? "environment" : "file" };
    }
    this.cached = found;
    return found;
  }

  async save(key: string): Promise<void> {
    const clean = key.trim();
    if (clean.length < 10 || /\s/.test(clean)) throw new Error("That does not look like a key.");
    const blob = await this.protector.protect(clean);
    await mkdir(this.home, { recursive: true });
    await writeFile(this.file, blob, "utf8");
    if (process.platform !== "win32") await chmod(this.file, 0o600).catch(() => undefined);
    this.cached = { key: clean, source: "app" };
  }

  async clear(): Promise<void> {
    await rm(this.file, { force: true });
    this.cached = null;
  }
}
