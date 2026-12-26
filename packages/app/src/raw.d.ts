/** A file as its text: `import TEXT from "./file.js?raw"` (esbuild: scripts/build.mjs; the tests: vite's own ?raw). */
declare module "*?raw" {
  const text: string;
  export default text;
}
