import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
    // the tests expect an English system, whatever language this computer uses
    env: { SUBTITLY_SYSTEM_LANG: "en", SUBTITLY_NO_ONLINE_SEARCH: "1" },
  },
});
