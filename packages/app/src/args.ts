/**
 * What the command line asks of the app. Windows hands the right-click entry's command to the running app (a second
 * start) as an argv array, and Chromium puts switches of its own into that array: on a second start it inserts
 * "--allow-file-access-from-files" right after the flags we passed, so with the old "--job <file>" the "file" was
 * that switch ("Subtitles for --allow-file-access-from-files", "I cannot find that file"). So:
 *   - the registry command is   Subtitly.exe --make-subtitles "%1"   (the old --job is still understood);
 *   - the value is the first following argument that is not a switch, or the "--make-subtitles=<path>" form;
 *   - anything starting with "-" is never a file;
 *   - failing that, the last argument that is an existing file counts.
 * Paths with spaces and Cyrillic arrive as single, already-decoded arguments and are kept as they are.
 */
import { existsSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

export interface ParsedArgs {
  /** The video the person right-clicked, when the command line named one. */
  file?: string;
  /** --settings */
  settings: boolean;
  /** --background: started by Windows or by VLC, stay in the tray */
  background: boolean;
  /** --updated: started again by the installer after an update */
  updated: boolean;
}

/** The flags that carry a file. "--job" is the older spelling of "--make-subtitles". */
export const FILE_FLAGS = ["--make-subtitles", "--job"] as const;

const isSwitch = (a: string): boolean => a.startsWith("-");
const unquote = (a: string): string => a.replace(/^"(.*)"$/, "$1");

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** A path has a folder separator or a video extension; the id of an app ("com.subtitly.app") has neither. */
const looksLikePath = (v: string): boolean => /[\\/]/.test(v) || /\.(mp4|mkv|avi|mov|m4v|webm|wmv|ts|m2ts|mts|mpg|mpeg|flv|ogv|3gp|vob|divx|asf|rm|rmvb)$/i.test(v);

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function parseArgs(argv: readonly string[], opts: { cwd?: string; isFile?: (p: string) => boolean; isDirectory?: (p: string) => boolean } = {}): ParsedArgs {
  const fileExists = opts.isFile ?? isFile;
  const isDir = opts.isDirectory ?? isDirectory;
  const abs = (p: string): string => (opts.cwd && !isAbsolute(p) ? resolve(opts.cwd, p) : p);
  // argv[0] is the program itself (and, when run from source, argv[1] is the app folder: a folder is never a video)
  const args = argv.slice(1).map(unquote);
  const out: ParsedArgs = { settings: args.includes("--settings"), background: args.includes("--background"), updated: args.includes("--updated") };

  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    const eq = FILE_FLAGS.find((f) => a.startsWith(`${f}=`));
    if (eq) {
      const v = a.slice(eq.length + 1);
      if (v) return { ...out, file: abs(v) };
      continue;
    }
    if (!(FILE_FLAGS as readonly string[]).includes(a)) continue;
    // The value: an argument that is not a switch. Chromium has its own say about the order: on a second start it hands over
    // the switches first and the loose arguments after them, so the value is not always the argument next to the flag
    // (run from source, the app's folder is one of the loose arguments too). An existing file wins; else the first argument
    // that looks like a path and is not a folder (a file that is gone is still the person's file: the job says so; the value of
    // Chromium's own "--source-app-id", "com.subtitly.app", is not).
    const loose = args.slice(i + 1).filter((v) => !isSwitch(v));
    const pick = loose.find((v) => fileExists(abs(v))) ?? loose.find((v) => looksLikePath(v) && !isDir(abs(v)));
    if (pick) return { ...out, file: abs(pick) };
  }
  // no flag, or no value after it: the last argument that is an existing file
  for (let i = args.length - 1; i >= 0; i--) {
    const a = args[i] as string;
    if (!isSwitch(a) && fileExists(abs(a))) return { ...out, file: abs(a) };
  }
  return out;
}

/** Exposed for tests. */
export const _internal = { existsSync };
