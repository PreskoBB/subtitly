import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // no test may reach the Subtitly app that runs on this PC (tools/test-guard.mjs)
    setupFiles: ["../../tools/test-guard.mjs"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
