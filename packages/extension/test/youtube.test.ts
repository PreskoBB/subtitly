/**
 * YouTube's own captions are free page tracks, but YouTube now hands most of them out only with a token its player makes
 * ("exp=xpe" in the track address; without the token the answer is empty, checked 2026-11-20 on a real CC-licensed film).
 * The extension reuses the token of a caption request the page's own player made (same video only); the rest is the
 * app's yt-dlp (helper page-tracks). These are the pure parts; no YouTube page is opened by any test.
 */
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript modules
import { parseJson3, parseYoutubeCaptionTracks, withParam, withTokenOf } from "../src/lib/parse.js";

const track = "https://www.youtube.com/api/timedtext?v=R6MlUcmOul8&ei=x&caps=asr&opi=1&exp=xpe&xoaf=4&hl=en&ip=0.0.0.0&sparams=ip,ipbits,expire,v,ei,caps,opi,exp,xoaf&signature=AB&key=yt8&lang=de";
const player =
  "https://www.youtube.com/api/timedtext?v=R6MlUcmOul8&ei=x&caps=asr&opi=1&exp=xpe&xoaf=4&hl=en&ip=0.0.0.0&sparams=ip&signature=AB&key=yt8&lang=en&fmt=json3&xorb=2&xobt=3&xovt=3&cbr=Chrome&cbrver=140&c=WEB&cver=2.2026&cplayer=UNIPLAYER&cos=Windows&cosver=10.0&cplatform=DESKTOP&pot=MnQTOKEN";

describe("YouTube captions: the player's token serves every track of the same video", () => {
  it("adds the token and the client fields, keeps the track's own language and signature", () => {
    const u = new URL(withTokenOf(track, player));
    expect(u.searchParams.get("pot")).toBe("MnQTOKEN");
    expect(u.searchParams.get("c")).toBe("WEB");
    expect(u.searchParams.get("lang")).toBe("de");
    expect(u.searchParams.get("signature")).toBe("AB");
    expect(u.searchParams.get("fmt")).toBeNull();
  });

  it("never for another video, another site or a request without a token", () => {
    expect(withTokenOf(track, player.replace("v=R6MlUcmOul8", "v=other"))).toBe("");
    expect(withTokenOf(track, player.replace("www.youtube.com", "evil.example"))).toBe("");
    expect(withTokenOf(track, player.replace("&pot=MnQTOKEN", ""))).toBe("");
    expect(withTokenOf("not a url", player)).toBe("");
  });

  it("sets a parameter once", () => {
    expect(new URL(withParam(`${track}&fmt=vtt`, "fmt", "json3")).searchParams.getAll("fmt")).toEqual(["json3"]);
  });

  it("automatic (rolling) captions: append events are skipped and a line ends where the next one begins", () => {
    const cues = parseJson3({
      events: [
        { tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: "hello" }, { utf8: " there" }] },
        { tStartMs: 1900, dDurationMs: 10, aAppend: 1, segs: [{ utf8: "\n" }] },
        { tStartMs: 2000, dDurationMs: 4000, segs: [{ utf8: "general" }] },
      ],
    });
    expect(cues.map((c: { start: number; end: number; text: string }) => [c.start, c.end, c.text])).toEqual([
      [0, 2000, "hello there"],
      [2000, 6000, "general"],
    ]);
  });

  it("the watch page's track list: human-written and automatic tracks told apart", () => {
    const resp = { captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: track, languageCode: "de", name: { simpleText: "German" } }, { baseUrl: track.replace("lang=de", "lang=en"), languageCode: "en", kind: "asr", name: { simpleText: "English (auto-generated)" } }] } } };
    const html = `<script>var ytInitialPlayerResponse = ${JSON.stringify(resp)};var meta = {};</script>`;
    expect(parseYoutubeCaptionTracks(html)).toEqual([
      { lang: "de", name: "German", baseUrl: track, auto: false },
      { lang: "en", name: "English (auto-generated)", baseUrl: track.replace("lang=de", "lang=en"), auto: true },
    ]);
  });
});
