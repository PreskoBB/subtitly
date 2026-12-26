import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  cleanTags,
  decodeSubtitleBytes,
  detectFormat,
  formatSrtTimecode,
  formatVttTimecode,
  parseSrt,
  parseSubtitles,
  parseTimecode,
  parseVtt,
  writeSrt,
  writeVtt,
} from "../src/index.js";
import type { Cue } from "../src/index.js";

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

describe("timecodes", () => {
  it("parses SRT and VTT forms", () => {
    expect(parseTimecode("00:00:03,360")).toBe(3360);
    expect(parseTimecode("01:02:03.456")).toBe(3_723_456);
    expect(parseTimecode("02:03.5")).toBe(123_500); // MM:SS.f, fraction is decimal
    expect(parseTimecode("00:00:01,05")).toBe(1050);
    expect(parseTimecode("garbage")).toBeNaN();
  });

  it("formats with the right separator", () => {
    expect(formatSrtTimecode(3_723_456)).toBe("01:02:03,456");
    expect(formatVttTimecode(3_723_456)).toBe("01:02:03.456");
    expect(formatSrtTimecode(-5)).toBe("00:00:00,000");
  });
});

describe("parseSrt tolerance", () => {
  it("handles BOM and CRLF", () => {
    const src = "﻿1\r\n00:00:01,000 --> 00:00:02,500\r\nHello\r\nthere\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nBye\r\n";
    const cues = parseSrt(src);
    expect(cues).toEqual([
      { id: 1, start: 1000, end: 2500, text: "Hello\nthere" },
      { id: 2, start: 3000, end: 4000, text: "Bye" },
    ]);
  });

  it("handles missing blank lines between cues", () => {
    const src = "1\n00:00:01,000 --> 00:00:02,000\nOne\n2\n00:00:03,000 --> 00:00:04,000\nTwo\n3\n00:00:05,000 --> 00:00:06,000\nThree";
    expect(parseSrt(src).map((c) => c.text)).toEqual(["One", "Two", "Three"]);
  });

  it("keeps a numeric text line that is not an index", () => {
    const src = "1\n00:00:01,000 --> 00:00:02,000\n1984\n\n2\n00:00:03,000 --> 00:00:04,000\nBye";
    expect(parseSrt(src).map((c) => c.text)).toEqual(["1984", "Bye"]);
  });

  it("works without index numbers and with dots in timecodes", () => {
    const src = "00:00:01.000 --> 00:00:02.000\nNo index\n\n00:00:03.000 --> 00:00:04.000\nStill fine";
    expect(parseSrt(src)).toHaveLength(2);
  });

  it("strips ASS tags and unknown HTML but keeps i/b/u", () => {
    const src = '1\n00:00:01,000 --> 00:00:02,000\n{\\an8}<font color="#ff0000">Red</font> and <i>italic</i> <b>bold</b>\n';
    expect(parseSrt(src)[0]?.text).toBe("Red and <i>italic</i> <b>bold</b>");
  });

  it("repairs unbalanced tags", () => {
    expect(cleanTags("<i>open only")).toBe("<i>open only</i>");
    expect(cleanTags("stray</i> close")).toBe("stray close");
    expect(cleanTags("<i>line one\nline two</i>")).toBe("<i>line one</i>\n<i>line two</i>");
  });

  it("drops empty cues and fixes inverted times", () => {
    const src = "1\n00:00:01,000 --> 00:00:02,000\n\n\n2\n00:00:05,000 --> 00:00:04,000\nBackwards\n";
    const cues = parseSrt(src);
    expect(cues).toHaveLength(1);
    expect(cues[0]).toMatchObject({ id: 1, start: 5000, end: 5000, text: "Backwards" });
  });

  it("collapses blank lines inside a cue and trims spaces", () => {
    const src = "1\n00:00:01,000 --> 00:00:02,000\n  Line one  \n\nLine two\n";
    expect(parseSrt(src)[0]?.text).toBe("Line one\nLine two");
  });
});

describe("WebVTT", () => {
  const vtt = [
    "WEBVTT - some title",
    "",
    "NOTE this is a comment",
    "that spans two lines",
    "",
    "STYLE",
    "::cue { color: red }",
    "",
    "intro",
    "00:00:01.000 --> 00:00:02.500 align:start position:10%",
    "<v Anna>Hello &amp; welcome</v>",
    "",
    "00:02.500 --> 00:04.000",
    "<c.yellow>Second</c> <00:00:03.000>cue",
    "",
  ].join("\n");

  it("parses header, notes, identifiers, settings, voice tags and entities", () => {
    const cues = parseVtt(vtt);
    expect(cues).toEqual([
      { id: 1, start: 1000, end: 2500, text: "Hello & welcome", speaker: "Anna" },
      { id: 2, start: 2500, end: 4000, text: "Second cue" },
    ]);
  });

  it("detects the format from content and from the file name", () => {
    expect(detectFormat(vtt)).toBe("vtt");
    expect(detectFormat("1\n00:00:01,000 --> 00:00:02,000\nx")).toBe("srt");
    expect(parseSubtitles(vtt, "x.dat")).toHaveLength(2);
  });

  it("escapes &, < when writing and round-trips", () => {
    const cues: Cue[] = [{ id: 1, start: 0, end: 1000, text: "a & b < c <i>ok</i>" }];
    const out = writeVtt(cues);
    expect(out.startsWith("WEBVTT\n\n")).toBe(true);
    expect(out).toContain("a &amp; b &lt; c <i>ok</i>");
    expect(parseVtt(out)[0]?.text).toBe("a & b < c <i>ok</i>");
  });
});

describe("round trips", () => {
  const cues: Cue[] = [
    { id: 1, start: 480, end: 3360, text: "July 2026." },
    { id: 2, start: 3360, end: 8240, text: "Two lines\nof text, <i>italic</i>" },
    { id: 3, start: 3_723_456, end: 3_725_000, text: "- Dash one\n- Dash two" },
  ];

  it("SRT write -> parse is lossless", () => {
    expect(parseSrt(writeSrt(cues))).toEqual(cues);
  });

  it("VTT write -> parse is lossless", () => {
    expect(parseVtt(writeVtt(cues))).toEqual(cues);
  });

  it("SRT write is deterministic and skips empty cues, renumbering", () => {
    const withEmpty: Cue[] = [...cues.slice(0, 1), { id: 9, start: 5000, end: 6000, text: "   " }, ...cues.slice(1)];
    const out = writeSrt(withEmpty);
    expect(out.startsWith("1\n00:00:00,480 --> 00:00:03,360\nJuly 2026.\n\n2\n")).toBe(true);
    expect(parseSrt(out)).toHaveLength(3);
    expect(writeSrt(cues, { eol: "\r\n" })).toContain("\r\n");
  });

  it("converts SRT <-> VTT", () => {
    const fromVtt = parseVtt(writeVtt(cues));
    expect(parseSrt(writeSrt(fromVtt))).toEqual(cues);
  });
});

describe("the long-talk fixtures (real caption timing, made-up words)", () => {
  it("parses the English captions", () => {
    const cues = parseSrt(fixture("synthetic-talk.en.srt"));
    expect(cues).toHaveLength(301);
    expect(cues[0]).toMatchObject({ id: 1, start: 480, end: 3360, text: "Firm 2026." });
    expect(cues[1]?.text).toBe("Mipavinop of AIs are steady in\ntuminono tulokavidek test a scope jury.");
    expect(cues.every((c) => c.end >= c.start && c.text.length > 0)).toBe(true);
    expect(cues.filter((c) => c.end - c.start < 1000).length).toBeGreaterThanOrEqual(3);
  });

  it("parses the Bulgarian file and round-trips both", () => {
    const bg = parseSrt(fixture("synthetic-talk.bg.srt"));
    expect(bg).toHaveLength(314);
    expect(bg[0]?.text).toBe("Юли 2026 г.");
    expect(parseSrt(writeSrt(bg))).toEqual(bg);
    const en = parseSrt(fixture("synthetic-talk.en.srt"));
    expect(parseSrt(writeSrt(en))).toEqual(en);
  });
});

describe("decodeSubtitleBytes", () => {
  /** The bytes of a text in an old 8-bit encoding (TextEncoder only writes UTF-8). */
  const bytesIn = (label: string, text: string): Uint8Array => {
    const one = new TextDecoder(label);
    const table = new Map(Array.from({ length: 256 }, (_, b) => [one.decode(Uint8Array.of(b)), b] as const));
    return Uint8Array.from([...text].map((c) => {
      const b = table.get(c);
      if (b === undefined) throw new Error(`${c} is not in ${label}`);
      return b;
    }));
  };

  it.each([
    ["French", "Où étais-tu ? Ça va, garçon."],
    ["French, accents next to each other", "Elle a été créée là-bas."],
    ["French, capitals", "À BIENTÔT, CHÈRE ÉLÈVE"],
    ["German", "Schöne Grüße! Das ist für dich"],
    ["Spanish", "¿Dónde está el niño?"],
    ["Swedish", "Var är du? Jag går hem på lördag."],
    ["Portuguese", "Não, você não está só."],
    ["one short line", "À toi."],
  ])("reads windows-1252: %s", (_name, text) => {
    expect(decodeSubtitleBytes(bytesIn("windows-1252", text))).toBe(text);
  });

  it.each([
    ["Bulgarian", "Къде беше? Чаках те цял ден."],
    ["one word in font tags", '<font color="#ffffff" face="Arial"><i>Не!</i></font>'],
    ["Latin names around it", "John McClane, Los Angeles Police Department и Holly Gennero са тук."],
    ["Russian", "Где ты был? Я ждала."],
    ["Ukrainian", "Де ти був? Я чекала їх."],
  ])("reads windows-1251: %s", (_name, text) => {
    expect(decodeSubtitleBytes(bytesIn("windows-1251", text))).toBe(text);
  });

  it("reads UTF-8, UTF-16 and windows-1251", () => {
    expect(decodeSubtitleBytes(new TextEncoder().encode("Здравей"))).toBe("Здравей");
    const utf16 = new Uint8Array([0xff, 0xfe, 0x48, 0x00, 0x69, 0x00]);
    expect(decodeSubtitleBytes(utf16)).toBe("Hi");
    // "Здравей" in windows-1251
    const cp1251 = new Uint8Array([0xc7, 0xe4, 0xf0, 0xe0, 0xe2, 0xe5, 0xe9]);
    expect(decodeSubtitleBytes(cp1251)).toBe("Здравей");
  });
});
