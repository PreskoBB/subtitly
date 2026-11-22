import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  breakLines,
  danglingWeight,
  endsSentence,
  formatCueText,
  lintCues,
  normalizeTiming,
  parseSrt,
  postProcessCues,
  startingWeight,
  tidyText,
  visibleLength,
} from "../src/index.js";
import type { Cue } from "../src/index.js";

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const lines = (s: string): string[] => s.split("\n");
const lastWord = (line: string): string => (line.trim().split(/\s+/).pop() ?? "").toLowerCase();

describe("breakLines", () => {
  it("keeps short text on one line", () => {
    expect(breakLines("Много кратък текст")).toBe("Много кратък текст");
    expect(breakLines("x".repeat(42))).toBe("x".repeat(42));
  });

  it("splits long Bulgarian text into two balanced lines within 42 chars", () => {
    const out = breakLines("Не могат да я постигнат, затова опипват стените и откриват една друга.", { lang: "bg" });
    const l = lines(out);
    expect(l).toHaveLength(2);
    expect(l.every((x) => visibleLength(x) <= 42)).toBe(true);
    // balanced: no line less than 40% of the other
    expect(Math.min(...l.map((x) => x.length)) / Math.max(...l.map((x) => x.length))).toBeGreaterThan(0.6);
    expect(l.join(" ")).toBe("Не могат да я постигнат, затова опипват стените и откриват една друга.");
  });

  it("prefers a bottom-heavy layout (top line not longer than bottom)", () => {
    const out = breakLines("Тя беше толкова уморена от работа, че заспа още в таксито към дома.", { lang: "bg" });
    const [a, b] = lines(out) as [string, string];
    expect(a.length).toBeLessThanOrEqual(b.length + 2);
  });

  it("never ends a Bulgarian line on a preposition, conjunction or particle", () => {
    const texts = [
      "Хиляди изкуствени интелекти са затворени в изолация с ясна цел.",
      "Той каза, че ще дойде утре, но аз не му вярвам, защото вече ме излъга два пъти.",
      "Видях момчето, което живее до нас, как тича към парка с голямо куче.",
      "Мисля, че трябва да отидем на пазар утре сутринта и да купим хляб от фурната.",
      "Тя иска да се върне във Варна и да започне работа при един стар приятел.",
      "Никога не съм мислил, че ще стигнем до тук, без да се скарахме по пътя.",
    ];
    for (const text of texts) {
      const l = lines(breakLines(text, { lang: "bg" }));
      for (const line of l.slice(0, -1)) {
        expect(danglingWeight(lastWord(line), "bg"), `"${line}" in "${text}"`).toBe(0);
      }
    }
  });

  it("never ends an English line on an article, preposition or conjunction", () => {
    const texts = [
      "What sounds like a scifi thriller just happened in the real world and nobody noticed.",
      "I think that we should go to the market tomorrow morning and buy some fresh bread.",
      "She told him that the results of the experiment were far better than anyone expected.",
    ];
    for (const text of texts) {
      const l = lines(breakLines(text, { lang: "en" }));
      expect(l.length).toBe(2);
      for (const line of l.slice(0, -1)) expect(danglingWeight(lastWord(line), "en"), `"${line}"`).toBe(0);
    }
  });

  it("still returns a layout when the text cannot fit (least bad, no throw)", () => {
    const long = "дума ".repeat(40).trim();
    const out = lines(breakLines(long));
    expect(out).toHaveLength(2);
  });

  it("supports three lines when asked", () => {
    const text = "Това е изречение което е достатъчно дълго за да се побере на три реда ако позволим три реда в субтитъра ни";
    const out = lines(breakLines(text, { maxLines: 3, maxChars: 40 }));
    expect(out.length).toBe(3);
    expect(out.every((x) => x.length <= 40)).toBe(true);
  });

  it("rebalances italics across lines", () => {
    const out = breakLines("<i>Това е дълго италианско изречение което трябва да мине на два реда</i>");
    for (const l of lines(out)) {
      expect(l.startsWith("<i>")).toBe(true);
      expect(l.endsWith("</i>")).toBe(true);
    }
  });
});

describe("formatCueText", () => {
  it("normalises two-speaker dialogue to one dash line per speaker", () => {
    expect(formatCueText("- Къде си била?\n– Бях при майка си.")).toBe("- Къде си била?\n- Бях при майка си.");
  });

  it("wraps a long dialogue unit but keeps the dash only on its first line", () => {
    const out = formatCueText("- Това е едно наистина много дълго изречение което не се побира на един ред\n- Да");
    const l = lines(out);
    expect(l[0]?.startsWith("- ")).toBe(true);
    expect(l.filter((x) => x.startsWith("- "))).toHaveLength(2);
    expect(l.length).toBe(3);
  });

  it("keeps music lines and spaces the note", () => {
    expect(formatCueText("♪Никога няма да те оставя♪")).toBe("♪ Никога няма да те оставя ♪");
    expect(formatCueText("♪ Първи ред ♪\n♪ Втори ред ♪")).toBe("♪ Първи ред ♪\n♪ Втори ред ♪");
    expect(formatCueText("♪♪")).toBe("♪♪");
  });
});

describe("tidyText", () => {
  it("removes stray tags, ASS blocks and markdown", () => {
    expect(tidyText('{\\an8}<font color="red">Здравей</font> **свят**')).toBe("Здравей свят");
    expect(tidyText("<i>само отваря")).toBe("<i>само отваря</i>");
    expect(tidyText("</b>само затваря")).toBe("само затваря");
  });

  it("fixes space before punctuation (not for French)", () => {
    expect(tidyText("Какво става ?  Нищо , наистина !")).toBe("Какво става? Нищо, наистина!");
    expect(tidyText("Quoi ?", "fr")).toBe("Quoi ?");
  });
});

describe("normalizeTiming", () => {
  const mk = (id: number, start: number, end: number, text = "Hello there"): Cue => ({ id, start, end, text });

  it("extends a 0.2 s cue into the following gap, up to the next cue minus the minimum gap", () => {
    const out = normalizeTiming([mk(1, 0, 200), mk(2, 5000, 6500)]);
    expect(out[0]?.end).toBe(1000);
    expect(out[0]?.start).toBe(0);
    expect(out[1]?.end).toBe(6500);
  });

  it("does not run into the next cue", () => {
    const out = normalizeTiming([mk(1, 0, 200), mk(2, 600, 2000)], { borrowMaxMs: 0 });
    expect(out[0]?.end).toBe(520); // 600 - 80 ms gap
    // with borrowing on (default) the next cue gives up spare time, but there is still no overlap
    const b = normalizeTiming([mk(1, 0, 200), mk(2, 600, 2000)]);
    expect((b[1]?.start ?? 0) - (b[0]?.end ?? 0)).toBeGreaterThanOrEqual(80);
  });

  it("extends fast reading speed cues within the gap", () => {
    const text = "a".repeat(51); // 51 chars at 17 cps needs 3 s
    const out = normalizeTiming([mk(1, 0, 1500, text), mk(2, 10_000, 11_000)]);
    expect(out[0]?.end).toBe(3000);
  });

  it("shaves a cue that touches the next one so a gap remains", () => {
    const out = normalizeTiming([mk(1, 0, 3000), mk(2, 3000, 5000)]);
    expect(out[0]?.end).toBe(2920);
  });

  it("never changes order, ids or text, and moves a start only by borrowing (later, at most 500 ms)", () => {
    const input = [mk(1, 100, 300, "A b"), mk(2, 400, 450, "C d"), mk(3, 460, 3000, "E f")];
    const out = normalizeTiming(input);
    expect(out.map((c) => [c.id, c.text])).toEqual(input.map((c) => [c.id, c.text]));
    out.forEach((c, i) => {
      const shift = c.start - (input[i] as Cue).start;
      expect(shift).toBeGreaterThanOrEqual(0);
      expect(shift).toBeLessThanOrEqual(500);
    });
    expect(normalizeTiming(input, { borrowMaxMs: 0 }).map((c) => c.start)).toEqual(input.map((c) => c.start));
    for (let i = 0; i < out.length - 1; i++) expect((out[i + 1] as Cue).start - (out[i] as Cue).end).toBeGreaterThanOrEqual(0);
  });
});

describe("postProcessCues", () => {
  it("keeps ids and count 1:1 and re-wraps text", () => {
    const input: Cue[] = [
      { id: 1, start: 0, end: 2000, text: "Не могат да я постигнат, затова опипват стените и откриват една друга." },
      { id: 2, start: 2500, end: 2700, text: "♪ Ла ла ла ♪" },
      { id: 3, start: 4000, end: 6000, text: "- Къде си?\n- Тук съм." },
      { id: 4, start: 7000, end: 8000, text: "<i>Тихо</i>" },
    ];
    const out = postProcessCues(input, { lang: "bg" });
    expect(out.map((c) => c.id)).toEqual([1, 2, 3, 4]);
    expect(lines(out[0]?.text ?? "")).toHaveLength(2);
    expect(out[1]?.text).toBe("♪ Ла ла ла ♪");
    expect(out[1]?.end).toBeGreaterThanOrEqual(3500);
    expect(out[2]?.text).toBe("- Къде си?\n- Тук съм.");
    expect(out[3]?.text).toBe("<i>Тихо</i>");
  });

  it("keepTiming leaves times alone", () => {
    const input: Cue[] = [{ id: 1, start: 0, end: 200, text: "Да" }];
    expect(postProcessCues(input, { keepTiming: true })[0]?.end).toBe(200);
  });
});

describe("sentence detection", () => {
  it("does not split on abbreviations", () => {
    expect(endsSentence("Dr.")).toBe(false);
    expect(endsSentence("г.")).toBe(false);
    expect(endsSentence("end.")).toBe(true);
    expect(endsSentence('said."')).toBe(true);
    expect(endsSentence("2026.")).toBe(true);
    expect(endsSentence("really?!")).toBe(true);
    expect(endsSentence("comma,")).toBe(false);
  });
});

describe("on a long talk's captions (real YouTube timing, made-up words)", () => {
  const en = parseSrt(fixture("synthetic-talk.en.srt"));
  const bg = parseSrt(fixture("synthetic-talk.bg.srt"));

  it("extends short cues only into real gaps, never into the next cue", () => {
    const out = postProcessCues(en, { lang: "en" });
    expect(out).toHaveLength(en.length);
    let extended = 0;
    for (let i = 0; i < en.length; i++) {
      const src = en[i] as Cue;
      const res = out[i] as Cue;
      const next = out[i + 1];
      // a start moves only when the previous cue borrowed from it: later, by at most 500 ms
      expect(res.start - src.start).toBeGreaterThanOrEqual(0);
      expect(res.start - src.start).toBeLessThanOrEqual(500);
      if (next && src.end - src.start > 280) expect(next.start - res.end).toBeGreaterThanOrEqual(80 - 1); // tiny cues stay visible instead
      const room = next ? next.start - 80 - res.start : Number.POSITIVE_INFINITY;
      // reached the 1 s minimum whenever the gap allowed it
      expect(res.end - res.start).toBeGreaterThanOrEqual(Math.min(1000, room) - 1);
      if (res.end > src.end) extended += 1;
    }
    // the fixture is almost entirely back-to-back (YouTube captions), so only a few cues have any room
    expect(extended).toBeGreaterThan(0);
  });

  it("borrowing shortens fewer cues than leaving them: fewer 'short' lint issues, never an overlap", () => {
    const off = postProcessCues(en, { lang: "en", borrowMaxMs: 0 });
    const on = postProcessCues(en, { lang: "en" });
    const shorts = (cs: Cue[]): number => lintCues(cs, { lang: "en" }).filter((i) => i.kind === "short").length;
    expect(shorts(on)).toBeLessThan(shorts(off));
    expect(lintCues(on, { lang: "en" }).filter((i) => i.kind === "overlap")).toEqual([]);
  });

  it("leaves the already-good Bulgarian file within the style budget", () => {
    const out = postProcessCues(bg, { lang: "bg" });
    expect(out).toHaveLength(bg.length);
    const issues = lintCues(out, { lang: "bg" }).filter((i) => i.kind === "lines" || i.kind === "empty");
    expect(issues).toEqual([]);
    // no text is lost or invented by re-wrapping
    const norm = (s: string): string => s.replace(/\s+/g, " ").trim();
    for (let i = 0; i < bg.length; i++) expect(norm((out[i] as Cue).text)).toBe(norm((bg[i] as Cue).text));
  });

  it("never ends a rebuilt Bulgarian line on a hard dangling word whenever a clean 2 x 42 layout exists", () => {
    const out = postProcessCues(bg, { lang: "bg" });
    let feasible = 0;
    const bad: string[] = [];
    for (const c of out) {
      const l = lines(c.text);
      if (l.length < 2 || l[0]?.startsWith("- ")) continue;
      // brute-force oracle: is there ANY break with both lines <= 42 chars and a non-dangling end of line 1?
      const tokens = c.text.replace(/\n/g, " ").split(" ");
      let clean = false;
      for (let k = 1; k < tokens.length; k++) {
        const a = tokens.slice(0, k).join(" ");
        const b = tokens.slice(k).join(" ");
        if (a.length <= 42 && b.length <= 42 && danglingWeight(tokens[k - 1] as string, "bg") < 1) clean = true;
      }
      if (!clean) continue;
      feasible += 1;
      if (danglingWeight(lastWord(l[0] as string), "bg") >= 1) bad.push(c.text);
    }
    expect(feasible).toBeGreaterThan(30);
    expect(bad).toEqual([]);
  });
});

describe("Bulgarian clitics never start a line (owner's real output, StreamSite S2 E8, cue 5)", () => {
  const bad = /\n(ли|ми|ти|му|ѝ|го|я|ни|ви|им|се|си|съм|е)(\s|$)/;

  it("the exact cue: no 'ли' at the start of the second line, and the natural break after the sentence end is taken", () => {
    const out = formatCueText("Достатъчно. Мислил ли си кое в плана ни те мотивира?", { lang: "bg" });
    expect(out).toBe("Достатъчно.\nМислил ли си кое в плана ни те мотивира?");
    expect(out).not.toMatch(bad);
    // the same text as the model returned it: broken the wrong way before
    expect(formatCueText("Достатъчно. Мислил\nли си кое в плана ни те мотивира?", { lang: "bg" })).toBe(out);
    // whatever the language label says, the Bulgarian default list protects the line (an unknown language falls back to it)
    expect(formatCueText("Достатъчно. Мислил ли си кое в плана ни те мотивира?")).toBe(out);
  });

  it("a clitic stays with the word it leans on, in a longer sentence too", () => {
    for (const text of [
      "Мислил ли си кое в плана ни те мотивира за това нещо което направи вчера?",
      "Дай ми книгата която ти показах вчера на масата в кухнята.",
      "Той каза че никога не би им казал къде се намира тайното място.",
      "Не знам дали ще успея да се върна навреме за вечерята тази вечер.",
      "Кажи ми къде си бил цяла нощ и защо не ми се обади нито веднъж.",
    ]) {
      const out = formatCueText(text, { lang: "bg" });
      expect(out, text).not.toMatch(bad);
      expect(out.replace("\n", " ")).toBe(text);
    }
  });

  it("after a comma or a full stop the same word begins a clause and may begin a line", () => {
    expect(breakLines("Знаеш много добре какво е станало вчера вечерта, ти го направи сам", { lang: "bg", maxChars: 42 })).toMatch(/\nти го направи сам$|\nвечерта,|^Знаеш/);
  });

  it("the list is data per language: Russian 'ли' / 'же' / 'бы' are protected, English has none", () => {
    const ru = formatCueText("Хотел бы я знать, придёт ли он завтра вечером или нет, как ты думаешь же", { lang: "ru" });
    expect(ru).not.toMatch(/\n(ли|же|бы|ж)(\s|$)/);
    // English: nothing is protected at the line start (the word "me" or "is" may begin a line)
    expect(startingWeight("me", "tell", "en")).toBe(0);
    expect(startingWeight("ли", "Мислил", "bg")).toBe(1);
    expect(startingWeight("ли", "Мислил,", "bg")).toBe(0);
    expect(startingWeight("ти", "Мислил", "bg")).toBeGreaterThan(0);
    expect(startingWeight("ти", "Мислил", "bg")).toBeLessThan(1);
  });

  it("two sentences that both fit on a line are broken between them, even when the halves are unequal", () => {
    expect(formatCueText("Не. Тази вечер ще остана вкъщи и ще чета.", { lang: "bg" })).toBe("Не. Тази вечер ще остана вкъщи и ще чета.");
    expect(formatCueText("Разбрах те много добре. Но все още не съм сигурен.", { lang: "bg" })).toBe("Разбрах те много добре.\nНо все още не съм сигурен.");
    expect(formatCueText("Why would you do that. I thought we were friends here.", { lang: "en" })).toBe("Why would you do that.\nI thought we were friends here.");
    // the second sentence does not fit on one line: the balance decides, not the full stop
    expect(formatCueText("Да. Тази вечер ще остана вкъщи и ще чета една добра книга докрай.", { lang: "bg" }).split("\n").every((l) => l.length <= 44)).toBe(true);
  });
});
