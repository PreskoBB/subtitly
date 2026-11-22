import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module
import { isOwnPage } from "../src/lib/sender.js";

const ID = "jmcpgodnnnipnkncojamkpihbiefkbkb";
const BASE = `chrome-extension://${ID}/`;

describe("F23: only the extension's own pages may ask the background for anything", () => {
  it("the popup and the options page (also open in a tab) are the extension's own", () => {
    expect(isOwnPage({ id: ID, url: `${BASE}popup.html` }, ID, BASE)).toBe(true);
    expect(isOwnPage({ id: ID, url: `${BASE}options.html`, tab: { id: 4 } }, ID, BASE)).toBe(true);
    expect(isOwnPage({ id: "5b0a3f1e", url: "moz-extension://5b0a3f1e/popup.html" }, "5b0a3f1e", "moz-extension://5b0a3f1e/")).toBe(true);
  });
  it("a content script (inside a web page), another extension or a sender without an address are not", () => {
    expect(isOwnPage({ id: ID, url: "https://video.example/watch", tab: { id: 4 }, frameId: 0 }, ID, BASE)).toBe(false);
    expect(isOwnPage({ id: ID, url: `https://evil.example/?${BASE}`, tab: { id: 4 } }, ID, BASE)).toBe(false);
    expect(isOwnPage({ id: "otherextension", url: "chrome-extension://otherextension/popup.html" }, ID, BASE)).toBe(false);
    expect(isOwnPage({ id: ID }, ID, BASE)).toBe(false);
    expect(isOwnPage(undefined, ID, BASE)).toBe(false);
  });
});
