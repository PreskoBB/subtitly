import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript modules
import { cuesAt, unrollCues, guessLangFromUrl, isAutoCaptionName, isPictureTrack, isHlsMaster, parseHlsMaster, parseHlsMedia, parseJson3, parseMpdText, parseTtml, parseYoutubeCaptionTracks, candidateId, pickById, pickSource, previewOf } from "../src/lib/parse.js";
import { extensionIdFromKey } from "../../helper/src/extension-info.js";

const here = dirname(fileURLToPath(import.meta.url));

const MASTER = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio/en.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,FORCED=NO,URI="subs/en.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Español",LANGUAGE="es",DEFAULT=NO,FORCED=NO,URI="https://cdn.example/subs/es.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Forced",LANGUAGE="en",FORCED=YES,URI="subs/en-forced.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=2000000,AUDIO="aud",SUBTITLES="subs",RESOLUTION=1280x720

video/720.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=800000,AUDIO="aud",SUBTITLES="subs"
video/360.m3u8
`;

describe("HLS", () => {
  it("reads subtitle and audio renditions of a master playlist, with absolute urls", () => {
    expect(isHlsMaster(MASTER)).toBe(true);
    const m = parseHlsMaster(MASTER, "https://cdn.example/path/master.m3u8");
    const subs = m.media.filter((x: any) => x.type === "SUBTITLES");
    expect(subs.map((x: any) => [x.lang, x.uri, x.forced])).toEqual([
      ["en", "https://cdn.example/path/subs/en.m3u8", false],
      ["es", "https://cdn.example/subs/es.m3u8", false],
      ["en", "https://cdn.example/path/subs/en-forced.m3u8", true],
    ]);
    expect(m.variants).toHaveLength(2);
    expect(m.variants[0]).toMatchObject({ bandwidth: 2000000, subs: "subs", uri: "https://cdn.example/path/video/720.m3u8" });
  });

  it("lists the segments of a media playlist with their start times", () => {
    const text = "#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:9.5,\nseg0.vtt\n#EXTINF:10.0,\nseg1.vtt\n#EXTINF:4.25,\nhttps://x.example/seg2.vtt\n#EXT-X-ENDLIST\n";
    const r = parseHlsMedia(text, "https://cdn.example/subs/en.m3u8");
    expect(r.endlist).toBe(true);
    expect(r.segments).toEqual([
      { uri: "https://cdn.example/subs/seg0.vtt", duration: 9.5, start: 0 },
      { uri: "https://cdn.example/subs/seg1.vtt", duration: 10, start: 9.5 },
      { uri: "https://x.example/seg2.vtt", duration: 4.25, start: 19.5 },
    ]);
    expect(isHlsMaster(text)).toBe(false);
  });
});

describe("DASH", () => {
  const MPD = `<?xml version="1.0"?><MPD mediaPresentationDuration="PT0H0M30S" xmlns="urn:mpeg:dash:schema:mpd:2011"><Period>
  <AdaptationSet contentType="video" mimeType="video/mp4"><Representation id="v1"><BaseURL>video.mp4</BaseURL></Representation></AdaptationSet>
  <AdaptationSet contentType="text" lang="en" mimeType="text/vtt"><Representation id="t-en"><BaseURL>subs/en.vtt</BaseURL></Representation></AdaptationSet>
  <AdaptationSet contentType="text" lang="bg" mimeType="application/ttml+xml"><SegmentTemplate media="text/$RepresentationID$/$Number$.ttml" duration="10" timescale="1" startNumber="1"/><Representation id="t-bg"/></AdaptationSet>
  </Period></MPD>`;

  it("finds text adaptation sets with a BaseURL or a numbered segment template", () => {
    const sets = parseMpdText(MPD, "https://cdn.example/v/manifest.mpd");
    expect(sets).toHaveLength(2);
    expect(sets[0]).toMatchObject({ lang: "en", mime: "text/vtt", urls: ["https://cdn.example/v/subs/en.vtt"] });
    expect(sets[1]?.lang).toBe("bg");
    expect(sets[1]?.urls).toEqual(["https://cdn.example/v/text/t-bg/1.ttml", "https://cdn.example/v/text/t-bg/2.ttml", "https://cdn.example/v/text/t-bg/3.ttml"]);
  });
});

describe("TTML, YouTube and file names", () => {
  it("TTML paragraphs become cues (clock times, offsets, line breaks, entities)", () => {
    const cues = parseTtml(`<tt><body><div>
      <p begin="00:00:01.500" end="00:00:03.000">Hello<br/>there &amp; welcome</p>
      <p begin="12.5s" end="15s"><span>Second</span></p>
      <p begin="00:00:20.000" dur="2s">Third</p>
      <p begin="00:00:30.000" end="00:00:29.000">Backwards</p></div></body></tt>`);
    expect(cues).toEqual([
      { id: 1, start: 1500, end: 3000, text: "Hello\nthere & welcome" },
      { id: 2, start: 12500, end: 15000, text: "Second" },
      { id: 3, start: 20000, end: 22000, text: "Third" },
    ]);
  });

  it("reads the caption tracks out of a YouTube watch page and json3 captions into cues", () => {
    const html = `<html><script>var ytInitialPlayerResponse = {"captions":{"playerCaptionsTracklistRenderer":{"captionTracks":[{"baseUrl":"https://www.youtube.com/api/timedtext?v=abc&lang=en","name":{"simpleText":"English"},"languageCode":"en"},{"baseUrl":"https://www.youtube.com/api/timedtext?v=abc&lang=en&kind=asr","name":{"runs":[{"text":"English (auto-generated)"}]},"languageCode":"en","kind":"asr"}]}},"other":"} {"};</script></html>`;
    const tracks = parseYoutubeCaptionTracks(html);
    expect(tracks.map((x: any) => [x.lang, x.auto, x.name])).toEqual([
      ["en", false, "English"],
      ["en", true, "English (auto-generated)"],
    ]);
    expect(parseYoutubeCaptionTracks("<html>nothing</html>")).toEqual([]);
    const cues = parseJson3({ events: [{ tStartMs: 1000, dDurationMs: 2000, segs: [{ utf8: "Hello " }, { utf8: "world" }] }, { tStartMs: 5000, segs: [{ utf8: "\n" }] }, { tStartMs: 6000, dDurationMs: 1500, segs: [{ utf8: "Bye" }] }] });
    expect(cues).toEqual([
      { id: 1, start: 1000, end: 3000, text: "Hello world" },
      { id: 2, start: 6000, end: 7500, text: "Bye" },
    ]);
  });

  it("guesses a language from a subtitle file name", () => {
    expect(guessLangFromUrl("https://x.example/a/film.en.vtt?token=1")).toBe("en");
    expect(guessLangFromUrl("https://x.example/subs_bg.srt")).toBe("bg");
    expect(guessLangFromUrl("https://x.example/captions-pt-BR.vtt")).toBe("pt-br");
    expect(guessLangFromUrl("https://x.example/subtitles.vtt")).toBe("");
    // only a real language code counts: "asr" (automatic speech recognition) names no language (BUG-211)
    expect(guessLangFromUrl("https://archive.example/download/Film1938/Film1938.asr.srt")).toBe("");
    expect(guessLangFromUrl("https://x.example/film.auto.vtt")).toBe("");
    expect(guessLangFromUrl("https://x.example/film.new.srt")).toBe("");
    expect(guessLangFromUrl("https://x.example/subtitles-eng.vtt")).toBe("eng");
    expect(isAutoCaptionName("https://archive.example/download/Film1938/Film1938.asr.srt")).toBe(true);
    expect(isAutoCaptionName("https://x.example/film.en.vtt")).toBe(false);
    // a seek bar's thumbnail strip is a WebVTT file of picture addresses: not subtitles (BUG-212)
    const cue = (text: string) => ({ start: 0, end: 1000, text });
    expect(isPictureTrack([cue("https://archive.example/download/Film1938.thumbs/Film1938_000240.jpg"), cue("Film1938_000270.jpg#xywh=0,0,160,90"), cue("thumbs/3.webp")])).toBe(true);
    expect(isPictureTrack([cue("Certainly the drill that comes from a boat ride"), cue("is one of the best. See photo.jpg")])).toBe(false);
    expect(isPictureTrack([])).toBe(false);
  });
});

describe("the version picker's pure parts", () => {
  const track = (index: number, lang: string) => ({ kind: "track", frameId: 0, videoId: "v1", index, lang, label: lang, url: `/${lang}.vtt`, auto: false });
  const hls = { kind: "hls", lang: "de", label: "Deutsch", url: "https://cdn.example/subs/de.m3u8", auto: false };

  it("names a source the same way on every look at the page, tracks by place and the rest by address", () => {
    expect(candidateId(track(1, "fr"))).toBe("track:0:v1:1");
    expect(candidateId(hls)).toBe("hls:https://cdn.example/subs/de.m3u8");
    expect(candidateId(track(0, "en"))).not.toBe(candidateId(track(1, "fr")));
  });

  it("a pick comes back with whether it must be translated for the wanted language, and null when the page dropped it", () => {
    const cands = [track(0, "en"), track(1, "bg"), hls];
    expect(pickById(cands, "track:0:v1:1", "bg")).toMatchObject({ cand: { lang: "bg" }, translate: false });
    expect(pickById(cands, "track:0:v1:0", "bg")).toMatchObject({ cand: { lang: "en" }, translate: true });
    expect(pickById(cands, candidateId(hls), "de")).toMatchObject({ translate: false });
    expect(pickById(cands, "track:0:v1:9", "bg")).toBeNull();
    expect(pickById([{ ...hls, lang: "" }], candidateId(hls), "bg")).toMatchObject({ translate: true }); // language unknown: translate
  });

  it("the preview is two lines from the middle of the subtitles, tags removed", () => {
    const cues = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, start: i * 3000, end: i * 3000 + 2000, text: `<i>Line ${i}a</i>\nLine ${i}b` }));
    expect(previewOf(cues)).toBe("Line 5a\nLine 5b");
    expect(previewOf([{ id: 1, start: 0, end: 1000, text: "Only one" }])).toBe("Only one");
    expect(previewOf([])).toBe("");
  });
});

describe("pickSource: the cheapest path first", () => {
  const c = (lang: string, auto = false, kind = "track") => ({ kind, lang, auto });
  it("target-language subtitles win, then English, then anything, then automatic captions, then nothing", () => {
    expect(pickSource([c("en"), c("bg")], "bg")).toMatchObject({ cand: { lang: "bg" }, translate: false });
    expect(pickSource([c("de"), c("en"), c("fr")], "bg")).toMatchObject({ cand: { lang: "en" }, translate: true });
    expect(pickSource([c("fr"), c("de")], "bg")).toMatchObject({ cand: { lang: "fr" }, translate: true });
    expect(pickSource([c("en", true), c("de")], "bg")).toMatchObject({ cand: { lang: "de" }, translate: true });
    expect(pickSource([c("en", true)], "bg")).toMatchObject({ cand: { auto: true }, translate: true });
    expect(pickSource([c("bg", true)], "bg")).toMatchObject({ translate: false });
    expect(pickSource([], "bg")).toBeNull();
  });
  it("regional codes match their language", () => {
    expect(pickSource([c("pt-BR")], "pt")).toMatchObject({ translate: false });
    expect(pickSource([c("EN-us"), c("fr")], "bg")).toMatchObject({ cand: { lang: "EN-us" } });
  });
});

describe("cuesAt (what the overlay shows at time t)", () => {
  const cues = [
    { start: 1000, end: 2000, text: "a" },
    { start: 2000, end: 3500, text: "b" },
    { start: 5000, end: 9000, text: "long" },
    { start: 6000, end: 7000, text: "overlap" },
    { start: 10000, end: 11000, text: "z" },
    { start: 12000, end: 15000, text: "sign" },
    { start: 12000, end: 13000, text: "speech" },
  ];
  const at = (t: number): string[] => cuesAt(cues, t).map((c: { text: string }) => c.text);
  it("finds the running cue, and none in gaps", () => {
    expect(at(500)).toEqual([]);
    expect(at(1000)).toEqual(["a"]);
    expect(at(1999)).toEqual(["a"]);
    expect(at(2000)).toEqual(["b"]);
    expect(at(4000)).toEqual([]);
    expect(at(10500)).toEqual(["z"]);
    expect(at(16000)).toEqual([]);
    expect(cuesAt([], 1)).toEqual([]);
  });
  it("captions that roll are cut to one line at a time, a film's few overlaps are not", () => {
    const rolling = Array.from({ length: 20 }, (_, i) => ({ start: i * 1000, end: i * 1000 + 3000, text: `${i}` }));
    expect(cuesAt(unrollCues(rolling), 5500).map((c: { text: string }) => c.text)).toEqual(["5"]);
    const film = Array.from({ length: 20 }, (_, i) => ({ start: i * 1000, end: i * 1000 + (i === 5 ? 3000 : 900), text: `${i}` }));
    expect(unrollCues(film)).toBe(film);
  });
  it("shows both when two run at the same time, and the longer one again when the shorter one is over", () => {
    expect(at(5500)).toEqual(["long"]);
    expect(at(6500)).toEqual(["long", "overlap"]);
    expect(at(8000)).toEqual(["long"]);
    expect(at(12500)).toEqual(["sign", "speech"]);
    expect(at(14000)).toEqual(["sign"]);
  });
});

describe("strings and manifest", () => {
  it("the manifest key gives the extension id the app trusts", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "dist", "manifest.json"), "utf8"));
    expect(manifest.manifest_version).toBe(3);
    expect(extensionIdFromKey(manifest.key)).toBe("jmcpgodnnnipnkncojamkpihbiefkbkb");
    expect(manifest.background).toEqual({ service_worker: "background.js", type: "module" });
    // the content script runs in every frame, also in about:blank ones, from the start; the page hook runs in the page's own world
    const scripts = Object.fromEntries(manifest.content_scripts.map((c: any) => [c.js[0], c]));
    expect(scripts["content.js"]).toMatchObject({ all_frames: true, match_about_blank: true, run_at: "document_start", matches: ["<all_urls>"] });
    expect(scripts["hook.js"]).toMatchObject({ world: "MAIN", all_frames: true, match_about_blank: true, run_at: "document_start", matches: ["<all_urls>"] });
    expect(manifest.name).toBe("Subtitly");
    expect(manifest.host_permissions).toContain("<all_urls>");
    expect(manifest.action.default_popup).toBe("popup.html");
  });

  it("the built folder is loadable: every file the manifest names exists and core is there without Node code", () => {
    const manifest = JSON.parse(readFileSync(join(here, "..", "dist", "manifest.json"), "utf8"));
    const files = [manifest.background.service_worker, ...manifest.content_scripts.flatMap((c: any) => c.js), manifest.action.default_popup, manifest.options_ui.page, ...Object.values(manifest.icons)] as string[];
    for (const f of files) expect(() => readFileSync(join(here, "..", "dist", f)), f).not.toThrow();
    expect(() => readFileSync(join(here, "..", "dist", "core", "index.js"))).not.toThrow();
    expect(() => readFileSync(join(here, "..", "dist", "core", "node", "cli.js"))).toThrow();
  });
});
