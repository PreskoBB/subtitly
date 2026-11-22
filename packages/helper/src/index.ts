/** Public entry of @subtitly/helper: what the Electron app (packages/app) uses. */
export { startHelper, type HelperHandle, type HelperOptions } from "./app.js";
export { createRealDeps } from "./deps.js";
export { type TitleSearchDeps } from "./title-search.js";
export { type BrowserInfo, type BrowserId } from "./browsers.js";
export type { EngineDeps } from "./jobs.js";
export { type Desktop, realDesktop } from "./desktop.js";
export { type Locale, BRAND, UI_LOCALES, MACHINE_TRANSLATED, ht, isLocale, stringTable } from "./i18n.js";
export { BUILT_AT, CHANGES, VERSION } from "./version.js";
export { type UpdateState, type UpdateStatus, type UpdatesControl, noUpdates } from "./updates.js";
export { type LaunchCommand } from "./setup.js";
export * from "./media-session.js";
export type { Alternative, FindOutcome, FoundSubs, MediaSessionService, OverlayPanel, OverlayVideo, PaidOption, TitleGuess } from "./media-session-service.js";
export { maxUsdFor, setLivePrices } from "./estimate.js";
