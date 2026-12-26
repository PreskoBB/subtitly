/**
 * What the browser extension uses of core, and nothing else. The add-on is built from this entry (packages/extension/
 * scripts/build.mjs copies only the modules it reaches):
 * the parsers, the cue cleaner, the timing comparison of two tracks and the translation pipeline. Never the subtitle-site
 * search (providers, release names): that runs in the desktop app.
 */
export { OpenRouterChatClient } from "./translate/openrouter-chat.js";
export { cleanCues, detectLanguage } from "./search/clean.js";
export { decodeSubtitleBytes } from "./formats/encoding.js";
export { parseSubtitles } from "./formats/index.js";
export { translateCues } from "./translate/pipeline.js";
export { usableReference } from "./search/ref-align.js";
export { verifyTrack } from "./search/verify-track.js";
