import { describe, expect, it } from "vitest";
import { cleanCues, detectLanguage, languageAgrees } from "../src/index.js";
import type { Cue } from "../src/index.js";

const mk = (texts: string[]): Cue[] => texts.map((text, i) => ({ id: i + 1, start: i * 3000, end: i * 3000 + 2000, text }));

describe("cleanCues", () => {
  it("drops advert and credit cues at the edges, including the line under a credit", () => {
    const body = Array.from({ length: 30 }, (_, i) => `Line number ${i} of the film`);
    const cues = mk([
      "Tired of searching for subtitles?\nRay makes them instantly: getray.app",
      "Cубтитpи:\nSDl Media Grоup",
      ...body,
      "Subtitles by John\nand friends",
      "[BULGARlAN]",
      "Downloaded from www.example-subs.net",
    ]);
    const { cues: out, stats } = cleanCues(cues);
    expect(out.map((c) => c.text)).toEqual(body);
    expect(stats.droppedCues).toBe(5);
    expect(out[0]!.id).toBe(1);
  });

  it("removes only the URL line in the middle of the file and keeps real dialogue", () => {
    const body = Array.from({ length: 40 }, (_, i) => `Dialogue ${i}`);
    body[20] = "Support us and become VIP member\nHe said: stop. Then he left.";
    const { cues: out } = cleanCues(mk(body));
    expect(out[20]!.text).toBe("He said: stop. Then he left.");
    expect(out).toHaveLength(40);
  });

  it("does not mistake dialogue for a credit away from the edges", () => {
    const body = Array.from({ length: 40 }, (_, i) => `Dialogue ${i}`);
    body[20] = "Translated by hand, it reads differently.";
    expect(cleanCues(mk(body)).cues[20]!.text).toContain("Translated by hand");
  });

  it("strips hearing-impaired text only when asked", () => {
    const base = Array.from({ length: 30 }, (_, i) => `Plain ${i}`);
    base[10] = "[door creaks]\nJOHN: Who is there?";
    base[11] = "(sighs) I know.";
    base[12] = "It was (1999) when it began.";
    const kept = cleanCues(mk(base)).cues;
    expect(kept[10]!.text).toContain("[door creaks]");
    const { cues, stats } = cleanCues(mk(base), { stripHearingImpaired: true });
    expect(cues[10]!.text).toBe("Who is there?");
    expect(cues[11]!.text).toBe("I know.");
    expect(cues[12]!.text).toBe("It was (1999) when it began.");
    expect(stats.hearingImpairedLines).toBeGreaterThanOrEqual(3);
  });
});

describe("detectLanguage", () => {
  const sample: Record<string, string> = {
    en: "I don't know what you are talking about. We should have left this morning, but you would not listen to me. What do you want from me now? It is not what they said, and you know that.",
    bg: "Не знам за какво говориш. Трябваше да тръгнем тази сутрин, но ти не искаше да ме чуеш. Какво искаш от мен сега? Това не е това, което казаха, и ти го знаеш много добре.",
    ru: "Я не знаю, о чём ты говоришь. Нам нужно было уехать сегодня утром, но ты не хотел меня слушать. Что ты хочешь от меня теперь? Это не то, что они сказали, и ты это знаешь.",
    de: "Ich weiß nicht, wovon du redest. Wir hätten heute Morgen gehen sollen, aber du wolltest nicht auf mich hören. Was willst du jetzt von mir? Das ist nicht, was sie gesagt haben, und das weißt du.",
    es: "No sé de qué estás hablando. Deberíamos habernos ido esta mañana, pero tú no quisiste escucharme. ¿Qué quieres de mí ahora? Eso no es lo que dijeron, y tú lo sabes muy bien.",
    fr: "Je ne sais pas de quoi tu parles. Nous aurions dû partir ce matin, mais tu n'as pas voulu m'écouter. Que veux-tu de moi maintenant? Ce n'est pas ce qu'ils ont dit, et tu le sais très bien.",
    tr: "Ne hakkında konuştuğunu bilmiyorum. Bu sabah gitmemiz gerekiyordu ama beni dinlemek istemedin. Şimdi benden ne istiyorsun? Onların söylediği bu değil ve sen bunu çok iyi biliyorsun.",
    el: "Δεν ξέρω για τι μιλάς. Έπρεπε να φύγουμε σήμερα το πρωί, αλλά εσύ δεν ήθελες να με ακούσεις. Τι θέλεις από μένα τώρα; Δεν είναι αυτό που είπαν, και το ξέρεις πολύ καλά.",
    ar: "لا أعرف عما تتحدث. كان يجب أن نغادر هذا الصباح، لكنك لم ترد أن تستمع إلي. ماذا تريد مني الآن؟ هذا ليس ما قالوه، وأنت تعرف ذلك جيدا.",
    fa: "نمی‌دانم درباره چه چیزی حرف می‌زنی. باید امروز صبح می‌رفتیم، ولی تو نخواستی به من گوش کنی. حالا از من چه می‌خواهی؟ این چیزی نیست که آنها گفتند، و تو این را خوب می‌دانی.",
    ur: "مجھے نہیں معلوم تم کس بارے میں بات کر رہے ہو۔ ہمیں آج صبح جانا چاہیے تھا، لیکن تم نے میری بات نہیں سنی۔ اب تم مجھ سے کیا چاہتے ہو؟ انہوں نے یہ نہیں کہا تھا، اور تم یہ اچھی طرح جانتے ہو۔",
    vi: "Tôi không biết bạn đang nói về cái gì. Đáng lẽ sáng nay chúng ta phải đi, nhưng bạn không muốn nghe tôi. Bây giờ bạn muốn gì ở tôi? Đó không phải là điều họ đã nói, và bạn biết rõ điều đó.",
    et: "Ma ei tea, millest sa räägid. Me oleksime pidanud täna hommikul minema, aga sa ei tahtnud mind kuulata. Mida sa nüüd minult tahad? See ei ole see, mida nad ütlesid, ja sa tead seda väga hästi.",
  };
  for (const [lang, text] of Object.entries(sample)) {
    it(`recognises ${lang}`, () => {
      expect(detectLanguage(`${text} ${text}`)?.lang).toBe(lang);
    });
  }
  it("tells Persian from Arabic by the letters Arabic does not have, whichever ye and kaf the file was typed with", () => {
    expect(detectLanguage(sample.fa!.repeat(2).replace(/ی/g, "ي").replace(/ک/g, "ك"))?.lang).toBe("fa");
    expect(detectLanguage(sample.ar!.repeat(2).replace(/ي/g, "ی").replace(/ك/g, "ک"))?.lang).toBe("ar");
  });
  it("says nothing about a very short text", () => {
    expect(detectLanguage("Hello there")).toBeUndefined();
  });
});

/** The same few lines of dialogue in each Cyrillic language: the check has to tell them apart from the text alone. */
const CYRILLIC_DIALOGUE: Record<string, string> = {
  bg: "Къде отиваш толкова късно? Просто се разхождам. Няма какво да правя вкъщи. Защо не си починеш малко? Не мога, трябва да довърша това тази вечер, а ти върви да спиш.",
  sr: "Где идеш у ово доба? Само шетам. Нема шта да радим код куће. Зашто не одмориш мало? Не могу, морам ово да завршим вечерас, није ми свеједно, а ти иди да спаваш.",
  mk: "Каде одиш толку доцна? Само шетам. Немам што да правам дома. Зошто не се одморуваш малку? Не можам, мора да го завршам ова вечерва, јас сум многу зафатен, а ти оди спиј.",
  ru: "Куда ты идёшь так поздно? Просто гуляю. Мне нечего делать дома. Почему ты не отдохнёшь немного? Не могу, мне нужно закончить это сегодня вечером, а ты иди спать.",
  uk: "Куди ти йдеш так пізно? Просто гуляю. Мені нічого робити вдома. Чому ти не відпочинеш трохи? Не можу, мені треба закінчити це сьогодні ввечері, а ти йди спати.",
};

describe("detectLanguage tells the Cyrillic languages apart", () => {
  for (const [lang, text] of Object.entries(CYRILLIC_DIALOGUE)) {
    it(`a few lines of ${lang} read as ${lang}, not as a neighbour`, () => {
      const g = detectLanguage(text);
      expect(g?.lang).toBe(lang);
      expect(g!.confidence).toBeGreaterThan(0.3);
    });
  }

  it("the Serbian preview that was shown as Bulgarian is Serbian, even with only the shared words", () => {
    const g = detectLanguage(Array.from({ length: 12 }, () => "Где идеш у ово доба? Само шетам.").join(" "));
    expect(g?.lang).toBe("sr");
  });

  it("the letters only one language uses decide it (ђ ћ Serbian, ѓ ќ ѕ Macedonian, ы э ё Russian, і ї є ґ Ukrainian, ѝ ъ Bulgarian)", () => {
    const filler = " да не се";
    expect(detectLanguage(("ђ ћ ђ ћ ђ ћ ђ ћ ђ ћ ђ ћ ђ ћ ђ ћ ђ ћ ђ ћ ђ ћ ђ ћ ђ ћ" + filler).repeat(8))?.lang).toBe("sr");
    expect(detectLanguage(("ѓ ќ ѕ ѓ ќ ѕ ѓ ќ ѕ ѓ ќ ѕ ѓ ќ ѕ ѓ ќ ѕ ѓ ќ ѕ" + filler).repeat(8))?.lang).toBe("mk");
    expect(detectLanguage(("ы э ё ы э ё ы э ё ы э ё ы э ё ы э ё ы э ё" + filler).repeat(8))?.lang).toBe("ru");
    expect(detectLanguage(("і ї є ґ і ї є ґ і ї є ґ і ї є ґ і ї є ґ" + filler).repeat(8))?.lang).toBe("uk");
    expect(detectLanguage(("ъ ѝ ъ ѝ ъ ѝ ъ ѝ ъ ѝ ъ ѝ ъ ѝ ъ ѝ ъ ѝ ъ ѝ ъ ѝ" + filler).repeat(8))?.lang).toBe("bg");
  });
});

describe("languageAgrees", () => {
  const guess = (lang: string, confidence: number) => ({ lang, confidence, scores: {} });
  it("accepts the label that matches, an unlabelled file and a text too short to measure", () => {
    expect(languageAgrees("bg", guess("bg", 0.9))).toBe(true);
    expect(languageAgrees(undefined, guess("sr", 0.9))).toBe(true);
    expect(languageAgrees("bg", undefined)).toBe(true);
  });
  it("rejects a clearly different language, Serbian labelled Bulgarian included", () => {
    expect(languageAgrees("bg", guess("sr", 0.6))).toBe(false);
    expect(languageAgrees("bg", guess("ru", 0.3))).toBe(false);
    expect(languageAgrees("bg", guess("en", 0.6))).toBe(false);
  });
  it("lets only a near tie through (stricter between Cyrillic languages)", () => {
    expect(languageAgrees("bg", guess("sr", 0.05))).toBe(true);
    expect(languageAgrees("bg", guess("sr", 0.15))).toBe(false);
    expect(languageAgrees("es", guess("pt", 0.15))).toBe(true);
    expect(languageAgrees("es", guess("pt", 0.4))).toBe(false);
  });
});

describe("BUG-007: the advertisement cues of the real StreamSite tracks", () => {
  it("the two-line browser-extension ad in the middle of the file goes whole, whatever the brand's spelling; the 60 s rating promo at the end too", () => {
    const body = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, start: i * 3000 + 110_000, end: i * 3000 + 112_000, text: `A real line number ${i}` }));
    const ext = { id: 0, start: 102_000, end: 106_000, text: "Гледайте онлайн с Open-SUBTITLES\nFree Browser: osdb.link/ext" };
    const ext2 = { id: 0, start: 103_000, end: 107_000, text: "Watch any video online with Open-SUBTITLES\nFree Browser: osdb.link/ext" };
    const promo = { id: 0, start: 2_752_305, end: 2_812_650, text: "Please rate this subtitle at www.osdb.link/5c39s\nHelp other users to choose the best subtitles" };
    const { cues, stats } = cleanCues([...body.slice(0, 20), ext, ext2, ...body.slice(20), promo].map((c, i) => ({ ...c, id: i + 1 })));
    expect(cues).toHaveLength(40);
    expect(cues.some((c) => /subtitles|osdb|гледайте/i.test(c.text) && !/real line/.test(c.text))).toBe(false);
    expect(stats.droppedCues).toBe(3);
    // the hyphenated / spaced brand on a line of its own
    expect(cleanCues(Array.from({ length: 12 }, (_, i) => ({ id: i + 1, start: i * 2000, end: i * 2000 + 1500, text: i === 6 ? "Watch any video online with Open-SUBTITLES" : `line ${i}` }))).cues).toHaveLength(11);
    // ordinary dialogue is untouched
    expect(cleanCues(Array.from({ length: 12 }, (_, i) => ({ id: i + 1, start: i * 2000, end: i * 2000 + 1500, text: "He said the open subtitles were wrong" }))).cues.length).toBe(12);
  });
});
