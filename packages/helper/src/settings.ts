import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Locale, isLocale } from "./i18n.js";
import { DEFAULT_TRANSCRIPTION_MODEL, DEFAULT_TRANSLATION_MODEL, isKnownTranscriptionModel, isKnownTranslationModel } from "./models.js";

/** What we know about the browser extension: whether it ever talked to the app, and whether to keep asking. */
export interface ExtensionState {
  /** "ask": remind the user to get it; "never": the user said no, stop asking. */
  ask: "ask" | "never";
  /** Epoch ms of the last ping from the extension; 0 = never seen. */
  lastSeen: number;
  version: string;
  browser: string;
  /** Do not remind before this time (epoch ms): "remind me later". */
  snoozeUntil: number;
}

export interface Settings {
  /** The language of the app's own screens. English until the person picks another one; never taken from the system. */
  uiLang: Locale;
  /** The person picked uiLang themselves (an older settings file without this flag is treated as "not chosen"). */
  uiLangChosen: boolean;
  /** ISO 639-1 code the subtitles are made in. */
  subtitleLang: string;
  translationModel: string;
  transcriptionModel: string;
  /** Chromecast / Google TV address, e.g. 192.168.1.10. */
  tvIp: string;
  /** Cast textTrackStyle.fontScale. 2.0 reads comfortably on a living-room TV at 1080p. */
  tvFontScale: number;
  ytdlpPath: string;
  outputDir: string;
  workDir: string;
  /** The first-run wizard has been shown and finished. */
  setupDone: boolean;
  /** Monthly spending limit in euros; 0 = no limit. Jobs that would pass it stop before spending. */
  monthlyCapEur: number;
  /** Warn when the OpenRouter credit left buys fewer hours of video than this. */
  lowCreditHours: number;
  /** Hidden advanced switch: a second reading of every batch that fixes real errors. No measurable gain, about 1.7x the cost. */
  reviewPass: boolean;
  /** "VLC uses your subtitle language": VLC prefers the subtitle language chosen here (on by default). */
  vlcUseLang: boolean;
  /** "Bigger subtitles in VLC": a readability option written into VLC's settings (off by default). */
  vlcBigText: boolean;
  /** Show the small "Need subtitles?" bubble over VLC when a film opens (on by default; once per film). */
  vlcOffer: boolean;
  extension: ExtensionState;
  /** Browser extension ids allowed to talk to the app (chrome-extension://<id>), besides the built-in dev id. */
  extensionIds: string[];
  /** Settings > Updates > "Update automatically": new versions download in the background and install on quit (on by default). */
  autoUpdate: boolean;
  /** "Subtitles over any player" (Windows): a window of Subtitly shows the subtitles over what a browser or app plays, timed from Windows' media session (off by default). */
  overlay: boolean;
  /** Size of the subtitles in that window, set with its own A-/A+ (1 = the normal size). */
  overlayScale: number;
  /**
   * The card comes by itself only for a video at least this long (minutes; 20 by default). A video whose length the
   * player does not report (a live stream, or a player without a timeline) never gets it by itself: every browser in
   * the spike reported the length of a normal video. Tray and Home "Get subtitles" ignore this.
   */
  overlayMinMinutes: number;
  /** "Also offer on video sites like YouTube": pages whose tab title ends in a video site's name get the card by themselves too (off by default). */
  overlayVideoSites: boolean;
  /** "Don't offer for ...": video sites (by the tab title's suffix) and apps the person said no to, by name; cleared in Settings. */
  overlayMuted: string[];
  /**
   * Kept only so settings files of 0.2.5 and earlier still load: the Firefox add-ons that asked to talk to the app then.
   * Nothing reads it any more: there is no Firefox add-on and the app refuses every moz-extension:// origin.
   */
  firefoxAddons: FirefoxAddon[];
  /**
   * "Translate found subtitles without asking" (off by default): when subtitles in another language are found next to
   * the film, inside it or online, a right-click, VLC or window request translates them without the price card, as long
   * as the estimate is at most autoTranslateMaxEur. Never for listening to the sound; the monthly limit still applies.
   */
  autoTranslateFound: boolean;
  /** The ceiling for that, in euros per film. */
  autoTranslateMaxEur: number;
}

export interface FirefoxAddon {
  /** The uuid of moz-extension://<uuid>. */
  id: string;
  firstSeen: number;
  state: "pending" | "allowed" | "blocked";
}

/** First-run SUBTITLE language: the Windows (browser/Node) language when we know it, else English. The wizard asks to confirm it. */
export function systemLanguage(): string {
  const tag = process.env.SUBTITLY_SYSTEM_LANG || Intl.DateTimeFormat().resolvedOptions().locale || process.env.LANG || "en";
  const base = tag.toLowerCase().split(/[-_.]/)[0] ?? "en";
  return /^[a-z]{2}$/.test(base) ? base : "en";
}

export const defaultExtensionState = (): ExtensionState => ({ ask: "ask", lastSeen: 0, version: "", browser: "", snoozeUntil: 0 });

export function defaultSettings(): Settings {
  return {
    // the interface is English until the person picks a language in the globe menu (only the subtitle language follows Windows)
    uiLang: "en",
    uiLangChosen: false,
    subtitleLang: systemLanguage(),
    translationModel: DEFAULT_TRANSLATION_MODEL,
    transcriptionModel: DEFAULT_TRANSCRIPTION_MODEL,
    tvIp: "",
    tvFontScale: 2.0,
    ytdlpPath: "",
    outputDir: "",
    workDir: "",
    setupDone: false,
    // a new install starts with a monthly limit of 5 euros (shown in the setup and in Settings); 0 means no limit
    monthlyCapEur: 5,
    lowCreditHours: 5,
    vlcUseLang: true,
    vlcBigText: false,
    vlcOffer: true,
    reviewPass: false,
    extension: defaultExtensionState(),
    extensionIds: [],
    autoUpdate: true,
    overlay: false,
    overlayScale: 1,
    overlayMinMinutes: 20,
    overlayVideoSites: false,
    overlayMuted: [],
    firefoxAddons: [],
    autoTranslateFound: false,
    autoTranslateMaxEur: 0.1,
  };
}

const EXT_ID = /^[a-p]{32}$/;
const FIREFOX_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Keep only fields we know, with the right types. Unknown or wrong-typed fields fall back to the current value. */
export function sanitizeSettings(input: unknown, base: Settings): Settings {
  const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const str = (k: keyof Settings, max = 400): string => (typeof o[k] === "string" ? (o[k] as string).trim().slice(0, max) : (base[k] as string));
  const lang = typeof o.subtitleLang === "string" && /^[a-z]{2,3}$/i.test(o.subtitleLang.trim()) ? o.subtitleLang.trim().toLowerCase() : base.subtitleLang;
  const scale = typeof o.tvFontScale === "number" && o.tvFontScale >= 0.5 && o.tvFontScale <= 4 ? o.tvFontScale : base.tvFontScale;
  const tvIp = typeof o.tvIp === "string" ? o.tvIp.trim() : base.tvIp;
  const translation = typeof o.translationModel === "string" ? o.translationModel.trim() : base.translationModel;
  const transcription = typeof o.transcriptionModel === "string" ? o.transcriptionModel.trim() : base.transcriptionModel;

  const e = (o.extension && typeof o.extension === "object" ? o.extension : {}) as Record<string, unknown>;
  const be = base.extension;
  const num = (v: unknown, fallback: number): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback);
  const extension: ExtensionState = {
    ask: e.ask === "never" || e.ask === "ask" ? e.ask : be.ask,
    lastSeen: num(e.lastSeen, be.lastSeen),
    version: typeof e.version === "string" ? e.version.slice(0, 40) : be.version,
    browser: typeof e.browser === "string" ? e.browser.slice(0, 40) : be.browser,
    snoozeUntil: num(e.snoozeUntil, be.snoozeUntil),
  };
  const ids = Array.isArray(o.extensionIds) ? (o.extensionIds as unknown[]).filter((x): x is string => typeof x === "string" && EXT_ID.test(x)) : base.extensionIds;

  return {
    uiLang: isLocale(o.uiLang) ? o.uiLang : base.uiLang,
    uiLangChosen: typeof o.uiLangChosen === "boolean" ? o.uiLangChosen : base.uiLangChosen,
    subtitleLang: lang,
    translationModel: isKnownTranslationModel(translation) ? translation : DEFAULT_TRANSLATION_MODEL,
    transcriptionModel: isKnownTranscriptionModel(transcription) ? transcription : DEFAULT_TRANSCRIPTION_MODEL,
    tvIp: tvIp === "" || /^[0-9a-zA-Z.\-:]{3,100}$/.test(tvIp) ? tvIp : base.tvIp,
    tvFontScale: scale,
    ytdlpPath: str("ytdlpPath"),
    outputDir: str("outputDir"),
    workDir: str("workDir"),
    setupDone: typeof o.setupDone === "boolean" ? o.setupDone : base.setupDone,
    monthlyCapEur: typeof o.monthlyCapEur === "number" && o.monthlyCapEur >= 0 && o.monthlyCapEur <= 100000 ? Math.round(o.monthlyCapEur * 100) / 100 : base.monthlyCapEur,
    lowCreditHours: typeof o.lowCreditHours === "number" && o.lowCreditHours >= 0 && o.lowCreditHours <= 1000 ? o.lowCreditHours : base.lowCreditHours,
    vlcUseLang: typeof o.vlcUseLang === "boolean" ? o.vlcUseLang : base.vlcUseLang,
    vlcBigText: typeof o.vlcBigText === "boolean" ? o.vlcBigText : base.vlcBigText,
    vlcOffer: typeof o.vlcOffer === "boolean" ? o.vlcOffer : base.vlcOffer,
    reviewPass: typeof o.reviewPass === "boolean" ? o.reviewPass : base.reviewPass,
    extension,
    extensionIds: [...new Set(ids)].slice(0, 10),
    autoUpdate: typeof o.autoUpdate === "boolean" ? o.autoUpdate : base.autoUpdate,
    overlay: typeof o.overlay === "boolean" ? o.overlay : base.overlay,
    overlayScale: typeof o.overlayScale === "number" && o.overlayScale >= 0.5 && o.overlayScale <= 3 ? Math.round(o.overlayScale * 100) / 100 : base.overlayScale,
    overlayMinMinutes: typeof o.overlayMinMinutes === "number" && Number.isFinite(o.overlayMinMinutes) && o.overlayMinMinutes >= 0 && o.overlayMinMinutes <= 600 ? Math.round(o.overlayMinMinutes) : base.overlayMinMinutes,
    overlayVideoSites: typeof o.overlayVideoSites === "boolean" ? o.overlayVideoSites : base.overlayVideoSites,
    overlayMuted: Array.isArray(o.overlayMuted)
      ? [...new Set((o.overlayMuted as unknown[]).filter((x): x is string => typeof x === "string").map((x) => x.replace(/\p{Cc}/gu, "").trim().slice(0, 60)).filter(Boolean))].slice(0, 50)
      : base.overlayMuted,
    firefoxAddons: Array.isArray(o.firefoxAddons)
      ? (o.firefoxAddons as unknown[])
          .filter((x): x is FirefoxAddon => !!x && typeof x === "object" && typeof (x as FirefoxAddon).id === "string" && FIREFOX_UUID.test((x as FirefoxAddon).id) && ["pending", "allowed", "blocked"].includes((x as FirefoxAddon).state))
          .map((x) => ({ id: x.id, firstSeen: typeof x.firstSeen === "number" ? x.firstSeen : 0, state: x.state }))
          .slice(-12)
      : base.firefoxAddons,
    autoTranslateFound: typeof o.autoTranslateFound === "boolean" ? o.autoTranslateFound : base.autoTranslateFound,
    autoTranslateMaxEur: typeof o.autoTranslateMaxEur === "number" && Number.isFinite(o.autoTranslateMaxEur) && o.autoTranslateMaxEur >= 0 && o.autoTranslateMaxEur <= 100 ? Math.round(o.autoTranslateMaxEur * 100) / 100 : base.autoTranslateMaxEur,
  };
}

/** Fields the window may change through PUT /api/settings; the rest is changed by dedicated endpoints. */
export const WINDOW_EDITABLE: readonly (keyof Settings)[] = ["uiLang", "subtitleLang", "translationModel", "transcriptionModel", "tvIp", "tvFontScale", "monthlyCapEur", "lowCreditHours", "vlcUseLang", "vlcBigText", "vlcOffer", "reviewPass", "autoUpdate", "overlay", "overlayScale", "overlayMinMinutes", "overlayVideoSites", "overlayMuted", "autoTranslateFound", "autoTranslateMaxEur"];

export class SettingsStore {
  private current: Settings = defaultSettings();
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly home: string) {}

  private get file(): string {
    return join(this.home, "settings.json");
  }

  async load(): Promise<Settings> {
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as unknown;
      // an install from before the default limit keeps what it had: no limit, unless the person set one
      this.current = sanitizeSettings(raw, { ...defaultSettings(), monthlyCapEur: 0 });
      // an older file filled uiLang from Windows' language: that was never the person's choice, so it goes back to English
      if (!this.current.uiLangChosen) this.current = { ...this.current, uiLang: "en" };
    } catch {
      this.current = defaultSettings();
    }
    return this.current;
  }

  get(): Settings {
    return this.current;
  }

  async update(patch: unknown): Promise<Settings> {
    this.current = sanitizeSettings({ ...this.current, ...(patch as object) }, this.current);
    const snapshot = JSON.stringify(this.current, null, 2);
    // one write after the other; a write that failed does not stop the next ones (the chain goes on after it)
    const write = this.writing.catch(() => undefined).then(async () => {
      await mkdir(this.home, { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, snapshot, "utf8");
      // Windows: a virus scanner or an indexer can hold the file for a moment (EPERM / EBUSY / EACCES): try again shortly
      for (let n = 0; ; n++) {
        try {
          await rename(tmp, this.file);
          return;
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code;
          if (n >= 5 || !(code === "EPERM" || code === "EBUSY" || code === "EACCES")) throw e;
          await new Promise((r) => setTimeout(r, 50 * (n + 1)));
        }
      }
    });
    this.writing = write;
    await write;
    return this.current;
  }

  /** Update from the window: only the fields a person edits there. */
  updateFromWindow(patch: unknown): Promise<Settings> {
    const p = (patch && typeof patch === "object" ? patch : {}) as Record<string, unknown>;
    const allowed: Record<string, unknown> = {};
    for (const k of WINDOW_EDITABLE) if (k in p) allowed[k] = p[k];
    // picking a language is a choice that sticks
    if (isLocale(p.uiLang)) allowed.uiLangChosen = true;
    return this.update(allowed);
  }
}
