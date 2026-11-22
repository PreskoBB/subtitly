import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.js";

// The shapes Windows and Chromium really hand to the app. Chromium puts "--allow-file-access-from-files" (and friends)
// into the second start's argument list, right after the flags we passed: that is what made the right-click entry open a
// job named "--allow-file-access-from-files" with "I cannot find that file".
const EXE = "C:\\Users\\Иван\\AppData\\Local\\Programs\\Subtitly\\Subtitly.exe";
const exists = (...files: string[]) => ({ isFile: (p: string) => files.includes(p) });

describe("the command line of the right-click entry", () => {
  it("reads the file after --make-subtitles", () => {
    expect(parseArgs([EXE, "--make-subtitles", "F:\\Films\\Movie.mp4"], exists()).file).toBe("F:\\Films\\Movie.mp4");
  });

  it("ignores the Chromium switch that was put between the flag and the file (the bug)", () => {
    const argv = [EXE, "--make-subtitles", "--allow-file-access-from-files", "F:\\Films\\Movie.mp4"];
    expect(parseArgs(argv, exists()).file).toBe("F:\\Films\\Movie.mp4");
    // the older --job spelling, which the registry of an older install may still hold
    expect(parseArgs([EXE, "--job", "--allow-file-access-from-files", "F:\\Films\\Movie.mp4"], exists()).file).toBe("F:\\Films\\Movie.mp4");
    // several switches, in any order
    expect(parseArgs([EXE, "--make-subtitles", "--no-sandbox", "--allow-file-access-from-files", "--enable-features=Foo", "F:\\a.mp4"], exists()).file).toBe("F:\\a.mp4");
  });

  it("Chromium hands the switches over first and the loose arguments after them: the file is not next to the flag, and from source the app's folder is a loose argument too", () => {
    const dir = "D:\\src\\subtitly\\packages\\app";
    const file = "F:\\Films\\Мистър Робот.mkv";
    const real = { isFile: (p: string) => p === file, isDirectory: (p: string) => p === dir };
    expect(parseArgs(["electron.exe", "--make-subtitles", "--allow-file-access-from-files", dir, file], real).file).toBe(file);
    expect(parseArgs(["electron.exe", "--allow-file-access-from-files", "--make-subtitles", dir, file], real).file).toBe(file);
    // a file that is gone is still the person's file (the job then says so); a folder never is
    expect(parseArgs(["electron.exe", "--make-subtitles", dir, "F:\\gone.mp4"], real).file).toBe("F:\\gone.mp4");
    expect(parseArgs(["electron.exe", "--make-subtitles", dir], real).file).toBeUndefined();
    // exactly what a real second start forwards (captured from two real Electron processes): a switch whose value is a loose argument
    const forwarded = ["electron.exe", "--make-subtitles", "--allow-file-access-from-files", "--source-app-id", "com.subtitly.app", file];
    expect(parseArgs(forwarded, real).file).toBe(file);
    expect(parseArgs([...forwarded.slice(0, 5), "F:\\gone.mp4"], real).file).toBe("F:\\gone.mp4"); // the app id is no file
    expect(parseArgs(forwarded.slice(0, 5), real).file).toBeUndefined();
  });

  it("a switch is never taken for a file", () => {
    expect(parseArgs([EXE, "--make-subtitles", "--allow-file-access-from-files"], exists()).file).toBeUndefined();
    expect(parseArgs([EXE, "--allow-file-access-from-files"], exists()).file).toBeUndefined();
    expect(parseArgs([EXE, "--make-subtitles"], exists()).file).toBeUndefined();
    expect(parseArgs([EXE, "-psn_0_12345"], exists()).file).toBeUndefined();
  });

  it("paths with spaces and Cyrillic arrive as they are", () => {
    const p = "F:\\Филми и сериали\\Мистър Робот S02E08 - eps2.6_succ3ss0r.p12.mkv";
    expect(parseArgs([EXE, "--make-subtitles", p], exists()).file).toBe(p);
    expect(parseArgs([EXE, "--make-subtitles", "--allow-file-access-from-files", p], exists()).file).toBe(p);
    // quotes that were left on by a shell
    expect(parseArgs([EXE, "--make-subtitles", `"${p}"`], exists()).file).toBe(p);
  });

  it("the --make-subtitles=<path> form", () => {
    expect(parseArgs([EXE, "--make-subtitles=F:\\My Films\\a b.mp4", "--allow-file-access-from-files"], exists()).file).toBe("F:\\My Films\\a b.mp4");
  });

  it("without the flag, the last argument that is an existing file counts", () => {
    const p = "F:\\Films\\Movie.mp4";
    expect(parseArgs([EXE, "--allow-file-access-from-files", p], exists(p)).file).toBe(p);
    expect(parseArgs([EXE, "F:\\not-there.mp4", p, "--background"], exists(p)).file).toBe(p);
    expect(parseArgs([EXE, "F:\\not-there.mp4"], exists()).file).toBeUndefined();
  });

  it("run from source, the app folder is argument 1 and is no file", () => {
    expect(parseArgs(["electron.exe", "D:\\src\\subtitly\\packages\\app", "--make-subtitles", "F:\\a.mp4"], exists()).file).toBe("F:\\a.mp4");
    expect(parseArgs(["electron.exe", "D:\\src\\subtitly\\packages\\app", "--background"], exists()).file).toBeUndefined();
  });

  it("a relative file is made absolute from the folder the second start came from", () => {
    expect(parseArgs([EXE, "--make-subtitles", "film.mp4"], { cwd: "F:\\Videos", ...exists() }).file).toBe("F:\\Videos\\film.mp4");
  });

  it("the other flags", () => {
    expect(parseArgs([EXE, "--settings"], exists())).toMatchObject({ settings: true, background: false });
    expect(parseArgs([EXE, "--background"], exists())).toMatchObject({ settings: false, background: true });
    expect(parseArgs([EXE], exists())).toEqual({ settings: false, background: false, updated: false });
    expect(parseArgs([EXE, "--updated"], exists())).toMatchObject({ updated: true, background: false });
  });
});
