import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Candidate, type SubtitleProvider, parseSrt, transformCues, writeSrt } from "../src/index.js";
import { archiveExtractor, describeVideo, findSubtitles, openSubtitlesHash, pickBest } from "../src/node/index.js";
import type { FoundSubtitle } from "../src/node/index.js";
import { makeZip } from "./helpers-zip.js";

const TMP = fileURLToPath(new URL("../.tmp/find/", import.meta.url));
const BAKEOFF = fileURLToPath(new URL("../../../bakeoff/", import.meta.url));
const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status === 0;
const clip = `${BAKEOFF}media/02-reservoir-dogs-argument/clip.mp4`;
const clipSrt = `${BAKEOFF}scenes/02-reservoir-dogs-argument/source.srt`;

beforeAll(async () => {
  await mkdir(TMP, { recursive: true });
});
afterAll(async () => {
  await rm(TMP, { recursive: true, force: true });
});

const cinemetaOnly = (async (input: string | URL | Request) => {
  const url = String(input);
  const body = /\/catalog\//.test(url) ? { metas: [{ id: "tt0133093", name: "The Matrix", releaseInfo: "1999" }] } : { meta: { country: "United States" } };
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
}) as typeof fetch;

function provider(files: Record<string, { lang: string; srt: string }>, extra: Partial<Candidate> = {}): SubtitleProvider {
  return {
    id: "fake",
    name: "Fake source",
    homepage: "https://example.test",
    canSearch: () => true,
    search: async () =>
      Object.entries(files).map(([id, f]): Candidate => ({
        provider: "fake",
        providerName: "Fake source",
        id,
        lang: f.lang,
        name: `The.Matrix.1999.1080p.BluRay.x264-GROUP.${f.lang}.srt`,
        pageUrl: `https://example.test/${id}`,
        downloadUrl: `https://example.test/dl/${id}`,
        fingerprintMatch: false,
        idMatch: true,
        hearingImpaired: false,
        machineTranslated: false,
        ...extra,
      })),
    download: async (c) => ({ bytes: new TextEncoder().encode(files[c.id]!.srt), fileName: `${c.id}.srt` }),
  };
}

const english = Array.from({ length: 30 }, (_, i) => `${i + 1}\n00:00:${String(i * 3).padStart(2, "0")},000 --> 00:00:${String(i * 3 + 2).padStart(2, "0")},000\nI do not know what you are talking about, we should have left this morning ${i}\n`).join("\n");
const spanish = Array.from({ length: 30 }, (_, i) => `${i + 1}\n00:00:${String(i * 3).padStart(2, "0")},000 --> 00:00:${String(i * 3 + 2).padStart(2, "0")},000\nNo sé de qué estás hablando, deberíamos habernos ido esta mañana ${i}\n`).join("\n");

describe("findSubtitles without a readable video", () => {
  it("searches by name for an empty file named like a release, finds the target language and flags the timing as unchecked", async () => {
    const dummy = join(TMP, "The.Matrix.1999.1080p.BluRay.x264-GROUP.mkv");
    await writeFile(dummy, "");
    const facts = await describeVideo(dummy);
    expect(facts.hash).toBeUndefined(); // too small for a movie hash: fingerprint search fails gracefully
    expect(facts.readable).toBe(false);
    const r = await findSubtitles(dummy, { targetLang: "es", providers: [provider({ en1: { lang: "en", srt: english }, es1: { lang: "es", srt: spanish } })], fetch: cinemetaOnly });
    expect(r.outcome).toBe("found");
    expect(r.search.identity).toMatchObject({ imdbId: "tt0133093", via: "title" });
    expect(r.best?.candidate.id).toBe("es1");
    expect(r.best).toMatchObject({ lang: "es", needsTranslation: false, languageMeasured: true, timingUncertain: true });
    expect(r.best?.syncSkipped).toMatch(/could not be read/);
    expect(r.best?.srt).toContain("00:00:00,000 --> 00:00:02,000");
    expect(r.best?.source).toMatchObject({ providerName: "Fake source", pageUrl: "https://example.test/es1" });
    expect(Date.parse(r.searchedAt)).toBeGreaterThan(0);
  });

  it("falls back to the source language and says it needs translating", async () => {
    const dummy = join(TMP, "The.Matrix.1999.mkv");
    await writeFile(dummy, "");
    const r = await findSubtitles(dummy, { targetLang: "es", providers: [provider({ en1: { lang: "en", srt: english } })], fetch: cinemetaOnly });
    expect(r.best).toMatchObject({ lang: "en", needsTranslation: true });
  });

  it("skips a file that is mislabelled and takes the next one", async () => {
    const dummy = join(TMP, "The.Matrix.1999.2.mkv");
    await writeFile(dummy, "");
    const r = await findSubtitles(dummy, { targetLang: "es", providers: [provider({ a: { lang: "es", srt: english }, b: { lang: "es", srt: spanish } })], fetch: cinemetaOnly });
    expect(r.best?.candidate.id).toBe("b");
    expect(r.tried[0]).toMatchObject({ ok: false });
    expect(r.tried[0]!.reason).toMatch(/reads as en/);
  });

  it("returns a clean nothing-found result with the time of the search", async () => {
    const dummy = join(TMP, "Some.Obscure.Film.2003.mkv");
    await writeFile(dummy, "");
    const r = await findSubtitles(dummy, { targetLang: "es", providers: [provider({})], fetch: cinemetaOnly });
    expect(r.outcome).toBe("nothing-found");
    expect(r.best).toBeUndefined();
    expect(r.searchedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it("says no usable file when every download fails to read", async () => {
    const dummy = join(TMP, "The.Matrix.1999.3.mkv");
    await writeFile(dummy, "");
    const r = await findSubtitles(dummy, { targetLang: "es", providers: [provider({ junk: { lang: "es", srt: "not a subtitle" } })], fetch: cinemetaOnly });
    expect(r.outcome).toBe("no-usable-file");
    expect(r.tried[0]!.ok).toBe(false);
  });
});

describe.skipIf(!hasFfmpeg || !existsSync(clip))("findSubtitles on a real video", () => {
  it("downloads the subtitles, notices they are 3.2 s late and 4.3% slow, and fixes both from the audio", async () => {
    const truth = parseSrt(readFileSync(clipSrt, "utf8"));
    const bad = transformCues(truth, 23.976 / 25, 3200);
    const r = await findSubtitles(clip, {
      targetLang: "en",
      providers: [provider({ shifted: { lang: "en", srt: writeSrt(bad) } })],
      fetch: cinemetaOnly,
      hints: { title: "Reservoir Dogs", imdbId: "tt0105236" },
    });
    expect(r.video.hash).toMatch(/^[0-9a-f]{16}$/);
    expect(r.best?.sync?.applied).toBe(true);
    expect(r.best?.timingUncertain).toBe(false);
    const fixed = r.best!.cues;
    const worst = fixed.reduce((m, c, i) => Math.max(m, Math.abs(c.start - truth[i]!.start)), 0);
    expect(worst).toBeLessThanOrEqual(250); // the captions' own offset from the audio (up to ~0.2 s) plus the stretch's rounding
  }, 60_000);

  it("uses the file made for this exact video even though its timing cannot be confirmed, and not the other release that synced", async () => {
    const truth = parseSrt(readFileSync(clipSrt, "utf8"));
    // 40 lines crammed into the first seconds: nothing in the audio matches them, so the sync step cannot confirm them
    const noise = truth.slice(0, 40).map((c, i) => ({ ...c, start: i * 600, end: i * 600 + 500 }));
    const files: Record<string, { srt: string; exact: boolean; release: string }> = {
      exact: { srt: writeSrt(noise), exact: true, release: "Reservoir.Dogs.1992.720p.WEB.x264-OTHER" },
      synced: { srt: writeSrt(truth), exact: false, release: "Reservoir.Dogs.1992.720p.WEB.x264-OTHER" },
    };
    const p: SubtitleProvider = {
      id: "fake",
      name: "Fake source",
      homepage: "https://example.test",
      canSearch: () => true,
      search: async () =>
        Object.entries(files).map(([id, f]): Candidate => ({ provider: "fake", providerName: "Fake source", id, lang: "en", name: `${f.release}.en.srt`, downloadUrl: id, fingerprintMatch: f.exact, idMatch: true, hearingImpaired: false, machineTranslated: false })),
      download: async (c) => ({ bytes: new TextEncoder().encode(files[c.id]!.srt), fileName: `${c.id}.srt` }),
    };
    const r = await findSubtitles(clip, { targetLang: "en", providers: [p], fetch: cinemetaOnly, hints: { title: "Reservoir Dogs", imdbId: "tt0105236" } });
    expect(r.best?.candidate.id).toBe("exact");
    expect(r.best?.candidate.fingerprintMatch).toBe(true);
    expect(r.best?.timingUncertain).toBe(true); // the case that matters: it won although the sync step could not confirm it
  }, 60_000);
});

describe("pickBest: which downloaded file is used", () => {
  const found = (id: string, o: { exact?: boolean; release?: number; timing?: "ok" | "unconfirmed"; lang?: string }): FoundSubtitle =>
    ({
      candidate: { id, fingerprintMatch: o.exact ?? false, releaseMatch: o.release ?? 10 },
      needsTranslation: (o.lang ?? "bg") !== "bg",
      sync: o.timing === "ok" ? { applied: true, alreadyInSync: false } : undefined,
      timingUncertain: o.timing !== "ok",
    }) as unknown as FoundSubtitle;
  const id = (f: FoundSubtitle | undefined): string | undefined => f?.candidate.id;

  it("a file made for the exact video wins even when its timing could not be confirmed and another file synced fine", () => {
    // the order the picker screenshot got wrong: an unconfirmed OpenSubtitles file used while the exact-file one sat unused
    const list = [found("os-other", { release: 20, timing: "unconfirmed" }), found("sab-exact", { exact: true, timing: "unconfirmed" }), found("sun-synced", { release: 20, timing: "ok" })];
    expect(id(pickBest(list))).toBe("sab-exact");
  });

  it("then the same release, then a file synced with confidence, and a file whose timing is not confirmed comes last", () => {
    expect(id(pickBest([found("synced", { timing: "ok" }), found("same-release", { release: 85, timing: "unconfirmed" })]))).toBe("same-release");
    expect(id(pickBest([found("unconfirmed", {}), found("synced", { timing: "ok" })]))).toBe("synced");
    expect(id(pickBest([found("first", {}), found("second", {})]))).toBe("first"); // ties keep the search ranking
  });

  it("a file in the target language beats one that needs a translation, however well that one synced", () => {
    expect(id(pickBest([found("en-synced", { lang: "en", exact: true, timing: "ok" }), found("bg-unconfirmed", {})]))).toBe("bg-unconfirmed");
    expect(id(pickBest([found("en-synced", { lang: "en", exact: true, timing: "ok" }), found("bg-unconfirmed", {})], { languageFirst: false }))).toBe("en-synced");
  });

  it("nothing downloaded, nothing picked", () => {
    expect(pickBest([])).toBeUndefined();
  });
});

describe("archiveExtractor", () => {
  const winTar = process.platform === "win32" && existsSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"));
  const hasBsdtar = spawnSync("bsdtar", ["--version"]).status === 0;
  it.skipIf(!winTar && !hasBsdtar)("opens an archive through the system's bsdtar and cleans up after itself", async () => {
    const work = join(TMP, "work");
    const zip = makeZip([
      { name: "Film.srt", data: "1\n00:00:01,000 --> 00:00:02,000\nHi\n" },
      { name: "sub/other.srt", data: "x" },
      { name: "note.nfo", data: "ignore me" },
    ]);
    const out = await archiveExtractor(work)(zip, "rar");
    expect(out.map((e) => e.name).sort()).toEqual(["Film.srt", "sub/other.srt"]);
    expect(await readdir(work)).toEqual([]);
  });
});

describe("OpenSubtitles hash", () => {
  it("matches an independent computation on a synthetic file", async () => {
    const size = 300 * 1024 + 123;
    const buf = Buffer.alloc(size);
    let x = 12345;
    for (let i = 0; i < size; i++) {
      x = (Math.imul(x, 1103515245) + 12345) >>> 0;
      buf[i] = x >>> 24;
    }
    // Independent: 64-bit sum as two 32-bit halves.
    let lo = size >>> 0;
    let hi = Math.floor(size / 2 ** 32) >>> 0;
    const add = (b: Buffer, off: number): void => {
      for (let i = 0; i < 65536; i += 8) {
        lo += b.readUInt32LE(off + i);
        hi += b.readUInt32LE(off + i + 4);
        if (lo > 0xffffffff) {
          hi += 1;
          lo -= 2 ** 32;
        }
        hi = hi >>> 0;
      }
    };
    add(buf, 0);
    add(buf, size - 65536);
    const expected = `${(hi >>> 0).toString(16).padStart(8, "0")}${(lo >>> 0).toString(16).padStart(8, "0")}`;
    const path = join(TMP, "hash.bin");
    await writeFile(path, buf);
    expect(await openSubtitlesHash(path)).toBe(expected);
  });

  it("gives nothing for a file under 128 KiB", async () => {
    const path = join(TMP, "tiny.bin");
    await writeFile(path, Buffer.alloc(1000));
    expect(await openSubtitlesHash(path)).toBeUndefined();
  });

  // The official test vector (opensubtitles.org/addons/avi/breakdance.avi: 12909756 bytes, hash 8e245d9679d31e12).
  // The 12.9 MB file is not kept in the repo: point OPENSUBTITLES_TEST_VECTOR at a copy to run this.
  const vector = process.env.OPENSUBTITLES_TEST_VECTOR;
  it.skipIf(!vector || !existsSync(vector))("matches the official breakdance.avi test vector", async () => {
    expect(await openSubtitlesHash(vector!)).toBe("8e245d9679d31e12");
  });
});
