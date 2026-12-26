import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // no test may reach the Subtitly app that runs on this PC (tools/test-guard.mjs)
    setupFiles: ["../../tools/test-guard.mjs"],
    testTimeout: 30_000,
    // the tests expect an English system, whatever language this computer uses
    env: { SUBTITLY_SYSTEM_LANG: "en", SUBTITLY_NO_ONLINE_SEARCH: "1" },
  },
});
