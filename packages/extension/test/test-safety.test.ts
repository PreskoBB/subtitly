/**
 * Tests and QA scripts run on a PC that somebody uses, where Subtitly itself may be installed and running. On
 * 2026-12-20 a test browser with the extension said hello to the owner's own app, which wrote into his settings that an
 * extension was seen in Edge. These checks keep that from coming back:
 *  - the copy of the extension that tests load does not know the app's port, and Chromium cannot connect to the one it has;
 *  - every file that loads the extension into a browser takes that copy (a new test that forgets fails here);
 *  - a test process cannot open a connection to the real app's port at all (tools/test-guard.mjs);
 *  - the helper's defaults in a test are another port and another folder.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DEAD_PORT, REAL_APP_PORT, namesRealPort, safeExtensionCopy } from "../scripts/safe-copy.mjs";

const repo = resolve(import.meta.dirname, "..", "..", "..");
const dist = join(repo, "packages", "extension", "dist");

describe("no test can reach the Subtitly app that runs on this PC", () => {
  it.skipIf(!existsSync(dist))("the extension that tests load does not know the app's port", () => {
    // the shipped build looks for the app on its port from the moment it starts
    expect(namesRealPort(dist).length).toBeGreaterThan(0);
    const copy = safeExtensionCopy(dist);
    expect(copy).not.toBe(dist);
    expect(namesRealPort(copy)).toEqual([]);
    expect(readFileSync(join(copy, "background.js"), "utf8")).toContain(`appPort: ${DEAD_PORT}`);
    // dist itself was not touched
    expect(readFileSync(join(dist, "background.js"), "utf8")).toContain(`appPort: ${REAL_APP_PORT}`);
  });

  it("every file that loads the extension into a browser takes the copy", () => {
    const roots = ["packages/extension/test", "packages/extension/scripts", "packages/app/test", "packages/helper/test", "qa/sound", "qa/walk", "qa/v2/harness", "qa/harness", "tools"];
    const files: string[] = [];
    const walk = (dir: string): void => {
      if (!existsSync(dir)) return;
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === "legacy") continue;
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.(ts|mjs|js)$/.test(name)) files.push(full);
      }
    };
    for (const r of roots) walk(join(repo, r));
    const loaders = files.filter((f) => /--load-extension=|Extensions\.loadUnpacked|loadUnpacked\(/.test(readFileSync(f, "utf8")) && !f.endsWith("test-safety.test.ts") && !f.endsWith("cdp-pipe.mjs"));
    expect(loaders.length).toBeGreaterThan(3);
    const unsafe = loaders.filter((f) => !/safe-copy\.mjs/.test(readFileSync(f, "utf8")));
    expect(unsafe.map((f) => f.slice(repo.length + 1).replace(/\\/g, "/"))).toEqual([]);
  });

  it("a test process cannot connect to the real app's port: the attempt fails at once and says why", async () => {
    const err = await new Promise<Error | undefined>((done) => {
      const s = net.connect({ host: "127.0.0.1", port: REAL_APP_PORT });
      s.once("connect", () => {
        s.destroy();
        done(undefined);
      });
      s.once("error", (e) => done(e));
    });
    expect((err as { code?: string } | undefined)?.code).toBe("ESUBTITLYREALAPP");
    // the same through fetch, which is how the app's clients talk to it
    const viaFetch = await fetch(`http://127.0.0.1:${REAL_APP_PORT}/api/ping`).then(
      () => "answered",
      (e: Error & { cause?: { code?: string } }) => e.cause?.code ?? e.message,
    );
    expect(viaFetch).toBe("ESUBTITLYREALAPP");
  });
});
