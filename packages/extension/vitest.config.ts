import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // no test may reach the Subtitly app that runs on this PC (tools/test-guard.mjs; the browser's side of it is
    // scripts/safe-copy.mjs: the extension is loaded from a copy that does not know the app's port)
    setupFiles: ["../../tools/test-guard.mjs"],
  },
});
