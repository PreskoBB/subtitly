/**
 * One string table for every user-facing string (helper, extension, VLC
 * extension, CLI). English is the default; Bulgarian is complete (the type
 * system forces both tables to have the same keys). `{name}` placeholders are
 * filled by t().
 *
 * The subtitle TARGET language is a separate setting from the UI language.
 */

/** The product name. It is never translated: every language shows exactly this, so it is no key in any table. */
export const BRAND = "Subtitly";

const en = {
  "app.tagline": "Subtitles for any video, in your language",

  "action.makeSubtitles": "Make subtitles",
  "action.subtitles": "Subtitles",
  "action.details": "Details",
  "action.hideDetails": "Hide details",
  "action.downloadSrt": "Download .srt",
  "action.searchElsewhere": "Search elsewhere",
  "action.cancel": "Cancel",
  "action.retry": "Try again",
  "action.close": "Close",
  "action.save": "Save",
  "action.connectOpenRouter": "Connect OpenRouter",
  "action.disconnect": "Disconnect",
  "action.playOnTv": "Play on TV",
  "action.earlier": "Earlier",
  "action.later": "Later",
  "action.chooseFile": "Choose a video file",
  "action.dropFile": "Drop a video file here",

  "menu.makeSubtitles": "Make subtitles",
  "menu.openWindow": "Open Subtitly",
  "menu.settings": "Settings",
  "menu.quit": "Quit",

  "settings.title": "Settings",
  "settings.uiLanguage": "Language",
  "settings.subtitleLanguage": "Subtitle language",
  "settings.transcriptionModel": "Speech recognition model",
  "settings.translationModel": "Translation model",
  "settings.spendLimit": "Spending limit",
  "settings.costPerFilm": "about {cost} per film",
  "settings.account": "OpenRouter account",
  "settings.connected": "Connected",
  "settings.notConnected": "Not connected",

  "step.findingSubtitles": "Looking for existing subtitles",
  "step.extractingAudio": "Preparing the audio",
  "step.transcribing": "Listening to the speech",
  "step.readingStory": "Reading the story",
  "step.translating": "Translating",
  "step.polishing": "Polishing the text",
  "step.saving": "Saving the subtitles",
  "step.done": "Done",

  "status.starting": "Starting",
  "status.firstMinutesReady": "The first minutes are ready, you can start watching",
  "status.progress": "{done} of {total}",
  "status.loaded": "Subtitles loaded",
  "status.cached": "Reused subtitles from an earlier run",

  "path.existing": "Found subtitles in your language",
  "path.translateExisting": "Found subtitles in {from}, translating",
  "path.transcribe": "No subtitles found, transcribing the audio",
  "path.search": "Nothing usable on this page",

  "msg.cost": "Cost: {cost}",
  "msg.time": "Took {time}",
  "msg.saved": "Saved to {path}",
  "msg.cues": "{n} subtitles",

  "error.noKey": "No OpenRouter key found. Connect your OpenRouter account first.",
  "error.noCredits": "Your OpenRouter credit has run out. Add credit and try again.",
  "error.rateLimited": "OpenRouter is busy right now. Try again in a minute.",
  "error.network": "Cannot reach OpenRouter. Check your internet connection.",
  "error.noAudio": "This video has no audio track to listen to.",
  "error.noVideo": "No video was found.",
  "error.ffmpegMissing": "ffmpeg was not found. Install it or set FFMPEG_PATH.",
  "error.badModelReply": "The translation model returned an unusable answer ({detail}).",
  "error.fileNotFound": "File not found: {path}",
  "error.generic": "Something went wrong: {detail}",

  "cli.translating": "Translating {n} cues into {lang}",
  "cli.transcribing": "Transcribing {n} audio chunks",
  "cli.wrote": "Wrote {path}",
  "cli.total": "Total",
  "cli.costUnknown": "n/a",
} as const;

export type StringKey = keyof typeof en;

const bg: Record<StringKey, string> = {
  "app.tagline": "Субтитри за всяко видео, на твоя език",

  "action.makeSubtitles": "Направи субтитри",
  "action.subtitles": "Субтитри",
  "action.details": "Подробности",
  "action.hideDetails": "Скрий подробностите",
  "action.downloadSrt": "Свали .srt",
  "action.searchElsewhere": "Търси другаде",
  "action.cancel": "Отказ",
  "action.retry": "Опитай пак",
  "action.close": "Затвори",
  "action.save": "Запази",
  "action.connectOpenRouter": "Свържи OpenRouter",
  "action.disconnect": "Прекъсни връзката",
  "action.playOnTv": "Пусни на телевизора",
  "action.earlier": "По-рано",
  "action.later": "По-късно",
  "action.chooseFile": "Избери видео файл",
  "action.dropFile": "Пусни видео файл тук",

  "menu.makeSubtitles": "Направи субтитри",
  "menu.openWindow": "Отвори Subtitly",
  "menu.settings": "Настройки",
  "menu.quit": "Изход",

  "settings.title": "Настройки",
  "settings.uiLanguage": "Език",
  "settings.subtitleLanguage": "Език на субтитрите",
  "settings.transcriptionModel": "Модел за разпознаване на реч",
  "settings.translationModel": "Модел за превод",
  "settings.spendLimit": "Лимит на разходите",
  "settings.costPerFilm": "около {cost} на филм",
  "settings.account": "Профил в OpenRouter",
  "settings.connected": "Свързан",
  "settings.notConnected": "Не е свързан",

  "step.findingSubtitles": "Търся налични субтитри",
  "step.extractingAudio": "Подготвям звука",
  "step.transcribing": "Слушам речта",
  "step.readingStory": "Чета историята",
  "step.translating": "Превеждам",
  "step.polishing": "Изглаждам текста",
  "step.saving": "Запазвам субтитрите",
  "step.done": "Готово",

  "status.starting": "Започвам",
  "status.firstMinutesReady": "Първите минути са готови, може да започнеш да гледаш",
  "status.progress": "{done} от {total}",
  "status.loaded": "Субтитрите са заредени",
  "status.cached": "Използвах субтитри от предишно пускане",

  "path.existing": "Намерих субтитри на твоя език",
  "path.translateExisting": "Намерих субтитри на {from}, превеждам",
  "path.transcribe": "Няма субтитри, разпознавам речта от звука",
  "path.search": "Тук няма нищо използваемо",

  "msg.cost": "Цена: {cost}",
  "msg.time": "Отне {time}",
  "msg.saved": "Запазено в {path}",
  "msg.cues": "{n} субтитъра",

  "error.noKey": "Не е намерен ключ за OpenRouter. Първо свържи профила си в OpenRouter.",
  "error.noCredits": "Кредитът ти в OpenRouter свърши. Добави кредит и опитай пак.",
  "error.rateLimited": "OpenRouter е претоварен в момента. Опитай пак след минута.",
  "error.network": "Няма връзка с OpenRouter. Провери интернет връзката си.",
  "error.noAudio": "Това видео няма звукова пътека, която да изслушам.",
  "error.noVideo": "Не е намерено видео.",
  "error.ffmpegMissing": "ffmpeg не е намерен. Инсталирай го или задай FFMPEG_PATH.",
  "error.badModelReply": "Моделът за превод върна неизползваем отговор ({detail}).",
  "error.fileNotFound": "Файлът не е намерен: {path}",
  "error.generic": "Нещо се обърка: {detail}",

  "cli.translating": "Превеждам {n} субтитъра на {lang}",
  "cli.transcribing": "Разпознавам речта в {n} аудио части",
  "cli.wrote": "Записано: {path}",
  "cli.total": "Общо",
  "cli.costUnknown": "няма данни",
};

export type Locale = "en" | "bg";

const TABLES: Record<Locale, Record<StringKey, string>> = { en, bg };

export const LOCALES: readonly Locale[] = ["en", "bg"];

let current: Locale = "en";

export function setLocale(locale: Locale): void {
  current = locale;
}

export function getLocale(): Locale {
  return current;
}

/** Map any language tag ("bg-BG", "BG", "en_US") to a supported UI locale; English when unsupported. */
export function resolveLocale(tag: string | undefined | null): Locale {
  const base = (tag ?? "").toLowerCase().split(/[-_]/)[0];
  return base === "bg" ? "bg" : "en";
}

/** Translate a UI string. Falls back to English, then to the key itself. */
export function t(key: StringKey, params?: Record<string, string | number>, locale: Locale = current): string {
  const raw = TABLES[locale]?.[key] ?? en[key] ?? key;
  if (!params) return raw;
  return raw.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m));
}

/** Every key, for tests and tooling. */
export function allStringKeys(): StringKey[] {
  return Object.keys(en) as StringKey[];
}

export function getTable(locale: Locale): Readonly<Record<StringKey, string>> {
  return TABLES[locale];
}
