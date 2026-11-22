#!/usr/bin/env node
/**
 * Headless helper: node dist/main.js. Same server and engine as the Electron app, without a window or tray.
 * For development, tests and the e2e script. Port 47123 (SUBTITLY_PORT overrides); SUBTITLY_HOME moves the data.
 */
import { fileURLToPath } from "node:url";
import { startHelper } from "./app.js";
import { pingHelper } from "./ping.js";
import { resolvePort } from "./paths.js";

const port = resolvePort();
if (await pingHelper(port)) {
  console.log(`Subtitly is already running on ${port}.`);
} else {
  const handle = await startHelper({
    launch: { file: process.execPath, args: [fileURLToPath(import.meta.url)] },
    onQuit: () => void shutdown(),
  }).catch((e: Error) => {
    console.error(`cannot start: ${e.message}`);
    process.exit(2);
  });
  const shutdown = async (): Promise<void> => {
    await handle.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  process.on("uncaughtException", (e) => handle.log(`uncaught: ${String(e?.stack ?? e)}`));
  process.on("unhandledRejection", (e) => handle.log(`unhandled: ${String((e as Error)?.stack ?? e)}`));
  console.log(`Subtitly helper listening on ${handle.url}`);
}
