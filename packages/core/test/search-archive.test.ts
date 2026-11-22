import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { parseAss, parseMicroDvd, parseReleaseName, parseSubtitleFile, pickEntry, readZip, sniffArchive, unpackSubtitleFiles } from "../src/index.js";
import { makeZip } from "./helpers-zip.js";

const SRT = "1\n00:00:01,000 --> 00:00:02,500\nHello there.\n\n2\n00:00:03,000 --> 00:00:04,000\nSecond line.\n";

describe("archives", () => {
  it("reads stored and deflated ZIP entries and skips junk", async () => {
    const zip = makeZip([
      { name: "movie.srt", data: SRT },
      { name: "readme.txt", data: "hi", deflate: false },
      { name: "__MACOSX/._movie.srt", data: "junk" },
      { name: "extras/movie.ass", data: "[Script Info]\n", deflate: false },
    ]);
    expect(sniffArchive(zip)).toBe("zip");
    const all = await readZip(zip);
    expect(all.map((e) => e.name)).toEqual(["movie.srt", "readme.txt", "__MACOSX/._movie.srt", "extras/movie.ass"]);
    expect(new TextDecoder().decode(all[0]!.data)).toBe(SRT);
    const subs = await unpackSubtitleFiles({ bytes: zip, fileName: "x.zip" });
    expect(subs.map((e) => e.name)).toEqual(["movie.srt", "extras/movie.ass"]);
  });

  it("unpacks gzip (OpenSubtitles legacy downloads) and plain text", async () => {
    const gz = new Uint8Array(gzipSync(Buffer.from(SRT)));
    const [e] = await unpackSubtitleFiles({ bytes: gz, fileName: "Some.Film.srt.gz" });
    expect(e!.name).toBe("Some.Film.srt");
    expect(parseSubtitleFile(e!).cues).toHaveLength(2);
    const [p] = await unpackSubtitleFiles({ bytes: new TextEncoder().encode(SRT), fileName: "plain" });
    expect(p!.name).toBe("plain.srt");
  });

  it("hands RAR and 7z to the host extractor and refuses politely without one", async () => {
    const rar = new Uint8Array([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00, 1, 2, 3]);
    expect(sniffArchive(rar)).toBe("rar");
    await expect(unpackSubtitleFiles({ bytes: rar })).rejects.toThrow(/RAR archive/);
    const out = await unpackSubtitleFiles({ bytes: rar }, async (_b, kind) => [
      { name: `a.${kind}.txt`, data: new Uint8Array() },
      { name: "film.srt", data: new TextEncoder().encode(SRT) },
    ]);
    expect(out.map((e) => e.name)).toEqual(["film.srt"]);
  });

  it("chooses the right episode inside a season pack", () => {
    const e = (name: string) => ({ name, data: new TextEncoder().encode(SRT) });
    const pack = [e("Show.S02E04.720p.srt"), e("Show.S02E05.720p.srt"), e("Show.S02E06.720p.srt")];
    expect(pickEntry(pack, { season: 2, episode: 5 })?.name).toBe("Show.S02E05.720p.srt");
    const rel = [e("Film.2010.1080p.BluRay.x264-AAA.srt"), e("Film.2010.1080p.BluRay.x264-BBB.srt")];
    expect(pickEntry(rel, { release: parseReleaseName("Film.2010.1080p.BluRay.x264-BBB.mkv") })?.name).toContain("BBB");
    const langs = [e("Film.en.srt"), e("Film.es.srt")];
    expect(pickEntry(langs, { lang: "es" })?.name).toBe("Film.es.srt");
  });
});

describe("other subtitle formats", () => {
  it("reads ASS dialogue", () => {
    const ass = "[Script Info]\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.50,Default,,0,0,0,,{\\i1}Hello{\\i0}\\Nthere, friend\nDialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,Second\n";
    const cues = parseAss(ass);
    expect(cues).toHaveLength(2);
    expect(cues[0]).toMatchObject({ start: 1000, end: 2500 });
    expect(cues[0]!.text).toBe("Hello\nthere, friend");
  });

  it("reads MicroDVD with and without an fps header", () => {
    const withHeader = "{1}{1}25\n{25}{75}Hello|there\n{100}{125}Bye\n";
    const c = parseMicroDvd(withHeader);
    expect(c).toHaveLength(2);
    expect(c[0]).toMatchObject({ start: 1000, end: 3000, text: "Hello\nthere" });
    expect(parseMicroDvd("{24}{48}Hi", 24)[0]).toMatchObject({ start: 1000, end: 2000 });
  });
});
