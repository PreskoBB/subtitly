/**
 * Reported by SmallyBoii (issues 9 to 12): another episode's subtitles from a Subs folder, titles cut at a language word,
 * a title word read as the subtitle's language, and lines broken inside a word.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { formatCueText } from "../src/index.js";
import { findSidecarSubtitles } from "../src/node/index.js";
import { parseReleaseName } from "../src/search/filename.js";

const made: string[] = [];
afterAll(async () => {
  for (const d of made) await rm(d, { recursive: true, force: true });
});

/** The subtitles found for a video in a folder with these files: "file > language", best first. */
async function found(video: string, files: string[]): Promise<string[]> {
  const dir = await mkdtemp(join(tmpdir(), "subtitly-names-"));
  made.push(dir);
  for (const f of [video, ...files]) {
    await mkdir(dirname(join(dir, f)), { recursive: true });
    await writeFile(join(dir, f), "");
  }
  return (await findSidecarSubtitles(join(dir, video))).map((s) => `${basename(s.path)} > ${s.lang ?? "?"}${s.forced ? " forced" : ""}${s.sdh ? " sdh" : ""}`);
}

describe("whose subtitles are in the folder (issue 9)", () => {
  it("a season in one Subs folder: only this episode's", async () => {
    expect(await found("Show.S01E02.mkv", ["Subs/Show.S01E01.en.srt", "Subs/Show.S01E02.en.srt", "Subs/Show.S02E02.en.srt"])).toEqual(["Show.S01E02.en.srt > en"]);
    expect(await found("Show.S01E02.mkv", ["Subs/Show.S01E01.en.srt"])).toEqual([]);
  });
  it("the same episode under another release's name counts, before a file that names nothing", async () => {
    expect(await found("Show.S01E02.1080p.WEB.x264-AAA.mkv", ["Subs/2_English.srt", "Subs/show.1x02.720p.hdtv.en.srt", "Subs/show.1x03.720p.hdtv.en.srt"])).toEqual(["show.1x02.720p.hdtv.en.srt > en", "2_English.srt > en"]);
  });
  it("a file of two episodes belongs to both", async () => {
    expect(await found("Show.S01E02.mkv", ["Subs/Show.S01E01E02.en.srt"])).toEqual(["Show.S01E01E02.en.srt > en"]);
    expect(await found("Show.S01E03.mkv", ["Subs/Show.S01E01E02.en.srt"])).toEqual([]);
  });
  it.each(["Show.S01E01-E02.en.srt", "Show.S01E01-02.en.srt", "Show.S01E01-S01E02.en.srt", "show 1x01-02 en.srt"])("so does %s", async (sub) => {
    expect(await found("Show.S01E01.1080p.mkv", [`Subs/${sub}`])).toEqual([`${sub} > en`]);
    expect(await found("Show.S01E02.1080p.mkv", [`Subs/${sub}`])).toEqual([`${sub} > en`]);
    expect(await found("Show.S01E03.1080p.mkv", [`Subs/${sub}`])).toEqual([]);
  });
  it("a second file of one episode is not a file of two", async () => {
    expect(await found("Show.S01E05.1080p.mkv", ["Subs/Show.S01E05-2.en.srt"])).toEqual(["Show.S01E05-2.en.srt > en"]);
  });
  it("the file next to the video comes before the ones in a folder, whatever the film is called", async () => {
    // "Zodiac" sorts after "Subs"; the languages only tell the two apart
    expect(await found("Zodiac.2007.mkv", ["Subs/Zodiac.2007.en.srt", "Zodiac.2007.en-GB.srt"])).toEqual(["Zodiac.2007.en-GB.srt > en", "Zodiac.2007.en.srt > en"]);
  });
  it("a longer title that begins the same is another film", async () => {
    expect(await found("Alien.mkv", ["Alien 3.en.srt", "Alien Resurrection.srt", "Alien.en.srt"])).toEqual(["Alien.en.srt > en"]);
    expect(await found("Alien.mkv", ["Alien.3.mkv", "Alien.3.en.srt"])).toEqual([]);
    expect(await found("Alien.3.mkv", ["Alien.mkv", "Alien.3.en.srt", "Alien.en.srt"])).toEqual(["Alien.3.en.srt > en"]);
  });
  it("tags after a space are still tags", async () => {
    expect(await found("Alien 1979.mkv", ["Alien 1979 English.srt", "Alien 1979 (forced) en.srt", "Alien 1979 - bg.srt"])).toEqual(["Alien 1979 - bg.srt > bg", "Alien 1979 English.srt > en", "Alien 1979 (forced) en.srt > en forced"]);
  });
});

describe("the language of a subtitle file in a folder (issue 11)", () => {
  it.each([
    ["No.Time.to.Die.2021.mkv", "No.Time.to.Die.2021.en.srt", "en"],
    ["It.2017.mkv", "It.2017.en.srt", "en"],
    ["It.2017.1080p.mkv", "It.2017.BluRay.en.srt", "en"],
    ["Film.mkv", "2_English.srt", "en"],
    ["Film.mkv", "English.srt", "en"],
    ["Film.mkv", "Other.Release.pt-BR.srt", "pt"],
    ["Film.mkv", "bul.srt", "bg"],
  ])("%s: %s is %s", async (video, sub, lang) => {
    expect(await found(video, [`Subs/${sub}`])).toEqual([`${sub} > ${lang}`]);
  });
  it("forced and hearing-impaired marks after the language are kept, and are not words of a title", async () => {
    expect(await found("Film.mkv", ["Subs/3_English.forced.srt", "Subs/Hi.Honey.en.sdh.srt", "Subs/Hi.Honey.en.srt"])).toEqual(["Hi.Honey.en.srt > en", "Hi.Honey.en.sdh.srt > en sdh", "3_English.forced.srt > en forced"]);
  });
  it("the marks may also stand before the language, or have the site's name behind them", async () => {
    expect(await found("Film.mkv", ["Subs/2_forced_eng.srt", "Subs/3_eng.srt"])).toEqual(["3_eng.srt > en", "2_forced_eng.srt > en forced"]);
    // HI is "hearing impaired" here, not Hindi
    const addic7ed = "Show - 01x02 - Title.LOL.English.HI.C.orig.Addic7ed.com.srt";
    expect(await found("Show.S01E02.1080p.mkv", [`Subs/${addic7ed}`])).toEqual([`${addic7ed} > en sdh`]);
  });
  it.each([
    ["No.Time.to.Die.2021.1080p.mkv", "No Time to Die (2021).srt", "?"],
    ["No.Time.to.Die.2021.1080p.mkv", "English - No Time to Die (2021).srt", "en"],
    ["It.2017.1080p.mkv", "It (2017).srt", "?"],
    ["It.2017.1080p.mkv", "It_en.srt", "en"],
    ["It.2017.1080p.mkv", "2_it.srt", "it"],
  ])("%s: the title in %s is not a language, so it is %s", async (video, sub, lang) => {
    expect(await found(video, [`Subs/${sub}`])).toEqual([`${sub} > ${lang}`]);
  });
});

describe("words of a title that are also tags (issue 10)", () => {
  it.each([
    ["The.Italian.Job.2003.1080p.BluRay.x264-GRP.mkv", "The Italian Job", 2003],
    ["The.French.Dispatch.2021.1080p.WEB-DL.mkv", "The French Dispatch", 2021],
    ["The.Danish.Girl.2015.720p.mkv", "The Danish Girl", 2015],
    ["The.Good.German.2006.1080p.mkv", "The Good German", 2006],
    ["My.Big.Fat.Greek.Wedding.2002.1080p.mkv", "My Big Fat Greek Wedding", 2002],
    ["A.Complete.Unknown.2024.1080p.WEB-DL.mkv", "A Complete Unknown", 2024],
    ["Dual.2022.1080p.mkv", "Dual", 2022],
    ["the italian job (1969).mkv", "the italian job", 1969],
    ["THE.ITALIAN.JOB.2003.1080P.mkv", "THE ITALIAN JOB", 2003],
  ])("%s", (name, title, year) => {
    expect(parseReleaseName(name)).toMatchObject({ title, year, reliable: true, langTags: [], edition: [] });
  });
  it("after the year they are tags, and so is a shouted one before it", () => {
    expect(parseReleaseName("Some.Film.2019.FRENCH.1080p.mkv")).toMatchObject({ title: "Some Film", langTags: ["fr"] });
    expect(parseReleaseName("The.Italian.Job.2003.German.1080p.mkv")).toMatchObject({ title: "The Italian Job", langTags: ["de"] });
    expect(parseReleaseName("Some.Film.EXTENDED.2012.1080p.mkv")).toMatchObject({ title: "Some Film", edition: ["extended"] });
  });
  it("a name without a year is read as before", () => {
    expect(parseReleaseName("Some.Film.FRENCH.1080p.mkv")).toMatchObject({ title: "Some Film", langTags: ["fr"] });
    expect(parseReleaseName("Some.Show.S01E02.German.720p.mkv")).toMatchObject({ title: "Some Show", season: 1, episode: 2, langTags: ["de"] });
  });
});

describe("where a line breaks in Chinese, Japanese and Thai (issue 12)", () => {
  const words = (s: string): string[] => s.split(/\s+/);
  it.each([
    "We met Mr. 田中 yesterday and everyone was extraordinarily uncomfortable about the whole thing",
    "The professor 李 explained the extraordinarily complicated misunderstanding",
  ])("Latin words stay whole: %s", (text) => {
    const out = formatCueText(text);
    expect(out.split("\n")).toHaveLength(2);
    expect(words(out)).toEqual(words(text));
  });
  it("Thai: no line begins with a mark that belongs to the letter before it", () => {
    const text = "ฉันไม่รู้ว่าคุณกำลังพูดถึงอะไรอยู่แต่ฉันคิดว่าเราควรไปที่นั่นด้วยกันพรุ่งนี้เช้า";
    const out = formatCueText(text);
    expect(out.split("\n")).toHaveLength(2);
    expect(out.replace("\n", "")).toBe(text);
    expect(out.split("\n")[1]).not.toMatch(/^\p{M}/u);
  });
  it("Chinese and Japanese: nothing is lost, no line begins with a closing mark or ends with an opening one", () => {
    for (const text of ["我不知道你在说什么，但是我觉得我们明天早上应该一起去那里看一看，然后再决定要不要告诉他们这件事情。", "彼は「明日の朝、一緒に行きましょう」と言ったけれど、私は何の話をしているのか全然わからなかったので黙っていた。"]) {
      const out = formatCueText(text);
      const lines = out.split("\n");
      expect(lines).toHaveLength(2);
      expect(lines.join("")).toBe(text);
      expect(lines[1]).not.toMatch(/^[、。，」！？]/u);
      expect(lines[0]).not.toMatch(/「$/u);
    }
  });
  it("a tag is never cut in two", () => {
    const text = "<i>我不知道你在说什么，但是我觉得我们明天早上应该一起去那里看一看</i>，然后再决定要不要告诉他们。";
    expect(formatCueText(text).replace("\n", "").replace(/<\/?i>/g, "")).toBe(text.replace(/<\/?i>/g, ""));
    for (const line of formatCueText(text).split("\n")) expect(line.replace(/<\/?i>/g, "")).not.toMatch(/[<>]/);
  });
});
