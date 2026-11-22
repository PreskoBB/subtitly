/**
 * F17: a suite that needs a tool this machine lacks says so in one plain line, "SKIPPED: <suite> (missing <tool>)",
 * instead of passing silently; on CI (CI=true) a missing tool is a failure, so a green CI run means the suite ran.
 */
import { it } from "vitest";

export function needTools(suite: string, checks: Array<[ok: boolean, tool: string]>): boolean {
  const missing = checks.filter(([ok]) => !ok).map(([, tool]) => tool);
  if (missing.length === 0) return true;
  const line = `SKIPPED: ${suite} (missing ${missing.join(", ")})`;
  process.stderr.write(`${line}\n`); // straight to the terminal: vitest keeps console output of a file it skips to itself
  if (process.env.CI === "true" || process.env.CI === "1") it(`${suite}: its tools are here`, () => {
    throw new Error(line);
  });
  return false;
}
