import { describe, expect, it } from "vitest";
import { type Cue, type Word, buildCues, cleanCues, decodeSubtitleBytes, detectLanguage, endsSentence, joinWords, languageAgrees, normalizeTiming, postProcessCues } from "../src/index.js";

const cue = (id: number, start: number, end: number, text: string): Cue => ({ id, start, end, text });

describe("two subtitles at the same time (issue 16)", () => {
  const times = (cues: Cue[]): Array<[number, number]> => cues.map((c) => [c.start, c.end]);

  it("a sign stays while someone talks", () => {
    const out = postProcessCues([cue(1, 10_000, 14_000, "NO ENTRY: military area"), cue(2, 10_000, 13_000, "We should not be here, let's go back.")], { lang: "en" });
    expect(times(out)).toEqual([[10_000, 14_000], [10_000, 13_000]]);
  });

  it("a long line stays when a short one starts in the middle of it", () => {
    const out = postProcessCues([cue(1, 10_000, 16_000, "I have been waiting here for hours and nobody told me anything."), cue(2, 10_500, 11_500, "Stop it!"), cue(3, 17_000, 18_000, "Fine.")], { lang: "en" });
    expect(times(out).slice(0, 2)).toEqual([[10_000, 16_000], [10_500, 11_500]]);
  });

  it("an overlap of a few frames is still careless timing: the first one ends before the next one starts", () => {
    const out = postProcessCues([cue(1, 0, 3100, "One line of the film"), cue(2, 3000, 6000, "And the next one")], { lang: "en" });
    expect(out[0]?.end).toBe(2920);
  });

  it("captions that roll (every line stays up while the next is typed) are not two people talking: each ends where the next starts", () => {
    const rolling = Array.from({ length: 30 }, (_, i) => cue(i + 1, i * 2000, i * 2000 + 4000, `Typed line ${i}`));
    const out = postProcessCues(rolling, { lang: "en" });
    for (let i = 0; i + 1 < out.length; i++) expect(out[i]?.end).toBeLessThanOrEqual((out[i + 1] as Cue).start);
  });

  it("subtitles made from the sound never overlap: normalizeTiming keeps them apart unless it is told to", () => {
    const out = normalizeTiming([cue(1, 0, 4000, "One line of the film"), cue(2, 2000, 6000, "And the next one")]);
    expect(out[0]?.end).toBe(1920);
  });
});

describe("sentences in Japanese, Chinese, Hindi, Arabic and Urdu (issue 20)", () => {
  const speak = (words: string[]): Word[] => words.map((text, i) => ({ text, start: i * 400, end: i * 400 + 380 }));

  it("knows where they end", () => {
    for (const t of ["帰るよ。", "本当！", "何？", "「はい。」", "है।", "ماذا؟", "ہو۔"]) expect(endsSentence(t), t).toBe(true);
    for (const t of ["待って、", "है", "نعم،"]) expect(endsSentence(t), t).toBe(false);
  });

  it("cuts Japanese at its full stops, with the mark in the word or as a word of its own", () => {
    const want = ["もう帰るよ。待って、話がある。", "明日にしてくれ。", "今じゃないとだめなの。"];
    expect(buildCues(speak(["もう", "帰るよ。", "待って、", "話が", "ある。", "明日", "にして", "くれ。", "今じゃ", "ないと", "だめなの。"]), { lang: "ja" }).map((c) => c.text)).toEqual(want);
    const apart = buildCues(speak(["もう", "帰るよ", "。", "待って", "、", "話が", "ある", "。", "明日", "にして", "くれ", "。"]), { lang: "ja" }).map((c) => c.text);
    expect(apart.join("")).not.toContain(" ");
    expect(apart.at(-1)?.endsWith("くれ。")).toBe(true);
  });

  it("cuts Hindi at its full stops", () => {
    expect(buildCues(speak(["मुझे", "नहीं", "पता।", "तुम", "कहाँ", "जा", "रहे", "हो।", "कल", "मिलते", "हैं।"]), { lang: "hi" }).map((c) => c.text)).toEqual(["मुझे नहीं पता।", "तुम कहाँ जा रहे हो।", "कल मिलते हैं।"]);
  });

  it("puts no space after a Japanese mark, and keeps the one Hindi and Arabic have", () => {
    expect(joinWords(["帰るよ", "。", "OK", "、", "「", "はい", "」"])).toBe("帰るよ。OK、「はい」");
    expect(joinWords(["पता", "।", "तुम"])).toBe("पता। तुम");
    expect(joinWords(["نعم", "،", "ماذا", "؟"])).toBe("نعم، ماذا؟");
  });
});

describe("languages that were taken for another one (issue 17)", () => {
  const TEXT: Record<string, string> = {
    fa: "من نمی‌دانم درباره چه چیزی حرف می‌زنی. ما باید امروز صبح می‌رفتیم، اما تو نمی‌خواستی به من گوش بدهی. حالا از من چه می‌خواهی؟ این چیزی نیست که آنها گفتند.",
    ar: "لا أعرف عما تتحدث. كان يجب أن نغادر هذا الصباح، لكنك لم ترد أن تستمع إلي. ماذا تريد مني الآن؟ هذا ليس ما قالوه، وأنت تعرف ذلك جيدا.",
    vi: "Tôi không biết anh đang nói về cái gì. Chúng ta nên đi sáng nay, nhưng anh không chịu nghe tôi. Bây giờ anh muốn gì ở tôi? Đó không phải là điều họ đã nói.",
    et: "Ma ei tea, millest sa räägid. Me oleksime pidanud täna hommikul lahkuma, aga sa ei tahtnud mind kuulata. Mida sa nüüd minust tahad? See ei ole see, mida nad ütlesid.",
    sq: "Nuk e di për çfarë po flet. Duhet të ishim nisur këtë mëngjes, por ti nuk doje të më dëgjoje. Çfarë do nga unë tani? Kjo nuk është ajo që ata thanë, dhe ti e di shumë mirë.",
    lt: "Aš nežinau, apie ką tu kalbi. Mes turėjome išvykti šį rytą, bet tu nenorėjai manęs klausyti. Ko tu dabar iš manęs nori? Tai ne tai, ką jie sakė, ir tu tai labai gerai žinai.",
    lv: "Es nezinu, par ko tu runā. Mums vajadzēja doties prom šorīt, bet tu negribēji manī klausīties. Ko tu tagad no manis gribi? Tas nav tas, ko viņi teica, un tu to ļoti labi zini.",
  };
  const guess = (t: string) => detectLanguage(`${t} ${t}`);

  for (const [lang, text] of Object.entries(TEXT)) {
    it(`${lang} is read as ${lang}, and is not taken for English`, () => {
      expect(guess(text)?.lang).toBe(lang);
      expect(languageAgrees(lang, guess(text))).toBe(true);
      expect(languageAgrees("en", guess(text))).toBe(false);
    });
  }

  it("Persian and Arabic are told apart whichever ye and kaf the file was typed with (#21)", () => {
    expect(guess((TEXT.fa as string).replace(/ی/g, "ي").replace(/ک/g, "ك"))?.lang).toBe("fa");
    expect(guess((TEXT.ar as string).replace(/ي/g, "ی").replace(/ك/g, "ک"))?.lang).toBe("ar");
  });

  it("Serbian in Latin letters is Serbian to whoever asked for it", () => {
    expect(languageAgrees("sr", guess("Ne znam o čemu pričaš. Trebalo je da krenemo jutros, ali ti nisi hteo da me slušaš. Šta hoćeš od mene sada? To nije ono što su rekli, i ti to vrlo dobro znaš."))).toBe(true);
  });

  it("a language without a word list is accepted, unless the text is plainly in another one", () => {
    const catalan = "No sé de què estàs parlant. Hauríem d'haver marxat aquest matí, però tu no em vas voler escoltar. Què vols de mi ara? Això no és el que van dir, i tu ho saps molt bé.";
    const english = "I don't know what you are talking about. We should have left this morning, but you would not listen to me. What do you want from me now? That is not what they said, and you know it.";
    expect(languageAgrees("ca", guess(catalan))).toBe(true);
    expect(languageAgrees("ca", guess(english))).toBe(false);
  });
});

describe("the advert clean-up and dialogue (issue 18)", () => {
  /** What is left of `text` in a film of 60 cues, at cue `at`. */
  const left = (text: string, at: number): string | undefined => {
    const body = Array.from({ length: 60 }, (_, i) => cue(i + 1, i * 3000, i * 3000 + 2000, i === at ? text : `Plain talk ${i}`));
    return cleanCues(body).cues.find((c) => !c.text.startsWith("Plain talk"))?.text;
  };
  const DIALOGUE = [
    "The file was downloaded from his laptop.",
    "I bought it on Amazon.com last week.",
    "It's called Facemash.com.",
    "It's called\nFacemash.com.",
    "Support us and we'll win this war.",
    "He looked at me.To be honest, I ran.",
    "Give it to me.Am I clear?",
    "GIVE IT TO ME.AM I CLEAR?",
    "Release Andy right now!",
    "Release and reload!",
    "- English?\n- No, I'm Dutch.",
    "Fixed by tomorrow, you said.",
    "It was translated by monks.",
    "Created by accident",
    "Ripped from the headlines",
    "Sync: three, two, one.",
    "Превод - ужасен",
    "Synced and ready, sir.",
    // issue 26: a sentence with the same words in it
    "It was created by Walt Disney.",
    "The car was fixed by Uncle Bob.",
    "The film was edited by Thelma Schoonmaker.",
    "The photos were uploaded by Jenny Marsh.",
    "Bad timing - John",
    "Edited, corrected and ready.",
    "The sub by the dock is gone.",
    "The subs by the dock are gone.",
    "Sub by the dock!",
    "Тегли от цигарата и мълчи.",
    "Имам нужда от превод за утре.",
    "Перевод отличный, спасибо.",
  ];
  it.each(DIALOGUE)("keeps %j in the middle of the film and near its start", (line) => {
    expect(left(line, 30)).toBe(line);
    expect(left(line, 3)).toBe(line);
  });

  it.each([
    "www.example-subs.net",
    "Downloaded from www.example-subs.net",
    "Watch movies free at coolsite.to",
    "Play now at 1xbet.com",
    "Sign up at 1xbet.com and win big!",
    "Support us and become VIP member\nto remove all ads from www.OpenSubtitles.org",
    "Advertise your product or brand here\ncontact www.OpenSubtitles.org today",
  ])("removes the advert %j wherever it is", (line) => {
    expect(left(line, 30)).toBeUndefined();
    expect(left(line, 3)).toBeUndefined();
  });

  it.each([
    "Subtitles by John",
    "Synced and corrected by bozxphd",
    "Fixed & Synced by bozxphd. Enjoy The Flick",
    "Translated, edited and synced by GRP",
    "English subtitles by SDI Media",
    "Synced and corrected",
    "Ripped by mstoll",
    "Subtitle by: Someone",
    "Translated by: ana_petrova",
    "Преведено от: Мария",
    "Traducción: Juan Pérez",
    "Sync by honeybunny",
    "Translation: John Smith",
    "Edited by GRP",
    "Субтитри: Иван",
    "Превод и субтитри: Иван Петров",
    "Превод от Иван Петров",
    "Subtítulos por María",
    "[ENGLISH]",
    "- English -",
    "Official movies site:\nYTS.MX",
    "Tired of searching for subtitles?\nRay makes them instantly: getray.app",
  ])("removes the credit %j near the start", (line) => {
    expect(left(line, 3)).toBeUndefined();
  });
});

describe("a subtitle file made to be slow to read", () => {
  it.each(["A", "A ", "subtitles and ", "synced by ", "<", "<i>", "foo.com ", " ", "[(", "превод от "])("lines of %j repeated 20 000 times are cleaned at once", (s) => {
    const long = s.repeat(20_000);
    const started = Date.now();
    cleanCues([cue(1, 0, 1000, long), cue(2, 1000, 2000, `X.TO ${long}\nfoo.com\n${long}x`)]);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("subtitle files in old encodings (issue 13)", () => {
  const encode = (label: string, text: string): Uint8Array => {
    const table = new Map(Array.from({ length: 256 }, (_, i) => [new TextDecoder(label).decode(new Uint8Array([i])), i]));
    return new Uint8Array([...text].map((c) => table.get(c) ?? c.charCodeAt(0)));
  };
  const FILES: Array<[string, string, string]> = [
    ["Greek", "windows-1253", "Δεν ξέρω για τι μιλάς. Τι θέλεις από μένα τώρα;"],
    ["Polish", "windows-1250", "Nie wiem, o czym mówisz. Powinniśmy byli wyjść dziś rano, żeby zdążyć."],
    ["Czech", "windows-1250", "Nevím, o čem mluvíš. Měli jsme odejít dnes ráno, ale ty jsi nechtěl."],
    ["Hungarian", "windows-1250", "Nem tudom, miről beszélsz. Mit akarsz most tőlem? Ezt te is jól tudod."],
    ["Romanian", "windows-1250", "Nu ştiu despre ce vorbeşti. Trebuia să plecăm azi dimineaţă."],
    ["Croatian", "windows-1250", "Ne znam o čemu govoriš. Što sada želiš od mene?"],
    ["Turkish", "windows-1254", "Bu sabah gitmemiz gerekiyordu ama beni dinlemek istemedin. Bu değil ve sen bunu çok iyi biliyorsun."],
    ["Lithuanian", "windows-1257", "Aš nežinau, apie ką tu kalbi. Ko tu dabar iš manęs nori?"],
    ["Hebrew", "windows-1255", "אני לא יודע על מה אתה מדבר. זה לא מה שהם אמרו."],
    ["Arabic", "windows-1256", "لا أعرف عما تتحدث. هذا ليس ما قالوه، وأنت تعرف ذلك."],
    ["Bulgarian", "windows-1251", "Не знам за какво говориш. Какво искаш от мен?"],
    ["German", "windows-1252", "Ich weiß nicht, wovon du redest. Wir hätten gehen sollen."],
  ];
  it.each(FILES)("reads %s (%s) from the words alone", (_name, label, text) => {
    expect(decodeSubtitleBytes(encode(label, text))).toBe(text);
  });

  it.each([
    ["Bulgarian and English", "windows-1251", "Не знам за какво говориш.\nI don't know what you are talking about."],
    ["Russian with mostly English", "windows-1251", "I don't know what you are talking about.\nWhat do you want from me now?\nЧто ты хочешь?\nThat is not what they said, and you know it."],
    ["Bulgarian and English in one line", "windows-1251", "Не знам - I don't know what you want from me and you know that"],
    ["Greek and English", "windows-1253", "Δεν ξέρω για τι μιλάς.\nI don't know what you are talking about."],
    ["Polish and English", "windows-1250", "Nie wiem, o czym mówisz, żeby zdążyć.\nI don't know what you are talking about and what they want."],
    ["Turkish and English", "windows-1254", "Bu değil ve sen bunu çok iyi biliyorsun.\nThat is not what they said, and you know it very well."],
    ["Icelandic", "windows-1252", "Þú hefðir getað hringt í mig.\nÉg veit það ekki, en við förum að þessu."],
  ])("%s in one file (issue 25)", (_name, label, text) => {
    const film = Array.from({ length: 10 }, (_, i) => `${i + 1}\n00:00:${10 + i},000 --> 00:00:${10 + i},900\n${text}\n`).join("\n");
    expect(decodeSubtitleBytes(encode(label, film))).toBe(film);
  });

  it("a line without one known word is read by the language or the encoding the source names", () => {
    const text = "Şimdi konuştuğunu";
    expect(decodeSubtitleBytes(encode("windows-1254", text), { lang: "tr" })).toBe(text);
    expect(decodeSubtitleBytes(encode("windows-1254", text), { encoding: "CP1254" })).toBe(text);
  });

  it("the words are believed over a wrong label", () => {
    const text = "Не знам за какво говориш. Какво искаш от мен?";
    expect(decodeSubtitleBytes(encode("windows-1251", text), { lang: "pl", encoding: "CP1252" })).toBe(text);
  });
});
