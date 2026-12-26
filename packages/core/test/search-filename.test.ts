import { describe, expect, it } from "vitest";
import { normalizeTitle, parseReleaseName } from "../src/index.js";

describe("parseReleaseName", () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["The.Matrix.1999.1080p.BluRay.x264-GROUP.mkv", { title: "The Matrix", year: 1999, resolution: "1080p", source: "BluRay", codec: "x264", group: "GROUP", kind: "movie" }],
    ["Breaking.Bad.S02E05.720p.WEB-DL.mkv", { title: "Breaking Bad", season: 2, episode: 5, resolution: "720p", source: "WEB-DL", kind: "episode" }],
    ["Breaking Bad - 2x05 - Breakage.HDTV.XviD-FQM.avi", { title: "Breaking Bad", season: 2, episode: 5, source: "HDTV", codec: "XviD", group: "FQM", episodeTitle: "Breakage" }],
    ["Spider-Man.No.Way.Home.2021.2160p.UHD.BluRay.x265-TERMINAL.mkv", { title: "Spider-Man No Way Home", year: 2021, resolution: "2160p", codec: "x265", group: "TERMINAL" }],
    ["[SubsPlease] Sousou no Frieren - 05 (1080p) [A1B2C3D4].mkv", { title: "Sousou no Frieren", episode: 5, resolution: "1080p", group: "SubsPlease", kind: "episode" }],
    ["Матрицата.1999.BDRip.x264.BG.AUDIO.mkv", { title: "Матрицата", year: 1999, source: "BluRay", codec: "x264", langTags: ["bg"] }],
    ["Игра на тронове С08Е06 1080p WEB-DL.mkv", { title: "Игра на тронове", season: 8, episode: 6, resolution: "1080p", source: "WEB-DL" }],
    ["www.example.com - Oppenheimer.2023.1080p.WEBRip.x264-RARBG.mp4", { title: "Oppenheimer", year: 2023, source: "WEBRip", group: "RARBG" }],
    ["2001.A.Space.Odyssey.1968.1080p.BluRay.mkv", { title: "2001 A Space Odyssey", year: 1968 }],
    ["1917.2019.1080p.BluRay.x264.mkv", { title: "1917", year: 2019, resolution: "1080p" }],
    ["Blade.Runner.2049.2017.2160p.WEB-DL.mkv", { title: "Blade Runner 2049", year: 2017 }],
    ["Dune (2021) [1080p] [BluRay] [5.1] [YTS.MX].mp4", { title: "Dune", year: 2021, group: "YTS.MX" }],
    ["Friends.S10E17.E18.The.Last.One.720p.mkv", { title: "Friends", season: 10, episode: 17, episodeEnd: 18, episodeTitle: "The Last One" }],
    ["Show.S01E01-E02.720p.HDTV.x264-GRP.mkv", { title: "Show", season: 1, episode: 1, episodeEnd: 2, group: "GRP" }],
    ["Show.S01E01-S01E02.mkv", { title: "Show", season: 1, episode: 1, episodeEnd: 2 }],
    ["Show.S01E01-02.en.srt", { title: "Show", season: 1, episode: 1, episodeEnd: 2, langTags: ["en"] }],
    ["Show 1x01-02 HDTV.avi", { title: "Show", season: 1, episode: 1, episodeEnd: 2 }],
    ["the_office_us_s03e12_720p_bluray.mkv", { title: "the office us", season: 3, episode: 12, source: "BluRay" }],
    ["Stranger Things Season 4 Episode 9.mkv", { title: "Stranger Things", season: 4, episode: 9 }],
    ["Chernobyl.2019.S01E03.Open.Wide.O.Earth.1080p.AMZN.WEB-DL.DDP5.1.H.264-NTb.mkv", { title: "Chernobyl", year: 2019, season: 1, episode: 3, service: "AMZN", group: "NTb", codec: "x264", episodeTitle: "Open Wide O Earth" }],
    ["Lord.of.the.Rings.The.Fellowship.of.the.Ring.2001.EXTENDED.1080p.BluRay.x264-AMIABLE.mkv", { title: "Lord of the Rings The Fellowship of the Ring", year: 2001, edition: ["extended"], group: "AMIABLE" }],
    ["Wednesday.2022.S01E01.1080p.NF.WEB-DL.DDP5.1.Atmos.x264-APEX.mkv", { title: "Wednesday", season: 1, episode: 1, service: "NF", group: "APEX" }],
    ["Monty.Python.and.the.Holy.Grail.1975.REMASTERED.720p.BRRip.XviD.AC3-PLAYNOW.avi", { title: "Monty Python and the Holy Grail", year: 1975, source: "BluRay", codec: "XviD", group: "PLAYNOW" }],
    ["Daily.Show.2024.03.15.Guest.Name.720p.WEB.h264-EDITH.mkv", { title: "Daily Show", airDate: "2024-03-15", kind: "episode", group: "EDITH" }],
    ["Inception (2010) 720p BrRip x264 - YIFY.mp4", { title: "Inception", year: 2010, group: "YIFY", source: "BluRay" }],
    ["Parasite.2019.KOREAN.1080p.BluRay.x264.DTS-HD.MA.5.1-FGT.mkv", { title: "Parasite", year: 2019, group: "FGT", langTags: ["ko"] }],
    ["Shrek 2 (2004).avi", { title: "Shrek 2", year: 2004 }],
    ["Ocean's.Eleven.2001.mkv", { title: "Ocean's Eleven", year: 2001 }],
    ["Matrix Reloaded 2003 BG AUDIO 720p.mkv", { title: "Matrix Reloaded", year: 2003, langTags: ["bg"] }],
    ["Матрицата / The Matrix (1999) 1080p BluRay.mkv", { title: "The Matrix", altTitle: "Матрицата", year: 1999 }],
    ["Charlotte's Web 2006 720p BluRay.mkv", { title: "Charlotte's Web", year: 2006 }],
    ["Spider-Man", { title: "Spider-Man" }],
    ["C:\\Videos\\Films\\The.Godfather.1972.REMASTERED.1080p.BluRay.x264-SPARKS.mkv", { title: "The Godfather", year: 1972, group: "SPARKS" }],
    ["The.Matrix.Reloaded.2003.720p.BluRay.x264-CtrlHD.bul.srt", { title: "The Matrix Reloaded", year: 2003, group: "CtrlHD", langTags: ["bg"] }],
    ["Breaking.Bad.S02E05.Breakage.HDTV.XviD-FQM.en.sdh.srt", { title: "Breaking Bad", season: 2, episode: 5, group: "FQM", langTags: ["en"] }],
  ];
  for (const [name, expected] of cases) {
    it(name, () => {
      expect(parseReleaseName(name)).toMatchObject(expected);
    });
  }

  it("a number behind the episode is a second episode only when it can be one", () => {
    expect(parseReleaseName("Show.S01E01-E02.mkv").group).toBeUndefined();
    for (const name of ["Show.S01E05-2.en.srt", "Show.S01E05-720p.WEB.mkv", "Show.1x05-720p.WEB.mkv", "Show.S01E05-1080p.WEB.mkv", "Show.S01E05-LOL.mkv"]) {
      expect(parseReleaseName(name)).toMatchObject({ season: 1, episode: 5 });
      expect(parseReleaseName(name).episodeEnd).toBeUndefined();
    }
  });

  it("flags names that carry no information as unreliable", () => {
    expect(parseReleaseName("video123.mp4").reliable).toBe(false);
    expect(parseReleaseName("IMG_2034.MOV").reliable).toBe(false);
    expect(parseReleaseName("The.Matrix.1999.mkv").reliable).toBe(true);
  });

  it("normalizeTitle ignores case, accents, punctuation and a leading article", () => {
    expect(normalizeTitle("The Matrix")).toBe(normalizeTitle("matrix"));
    expect(normalizeTitle("Amélie")).toBe("amelie");
    expect(normalizeTitle("Ocean's Eleven")).toBe(normalizeTitle("Oceans.Eleven"));
  });
});
