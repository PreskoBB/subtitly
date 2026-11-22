// js-yaml 4 ships no types; the app uses only load() (the same parser electron-updater reads latest.yml with).
declare module "js-yaml" {
  export function load(text: string, options?: Record<string, unknown>): unknown;
}
