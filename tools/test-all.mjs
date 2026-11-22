// The root `npm test`: every package's suite in turn (core, helper, extension, app), then the list of every test that
// was SKIPPED, so a suite that quietly skipped itself (ffmpeg or Edge missing) is visible.
// On CI (CI=true) a skip is a failure unless tools/test-skips.json names it as an opt-in (a paid call, the screenshot
// run, a big file that is not in the repository...): there every tool is installed, so a skip means one went missing.
//   npm test                         all four, stops at the first package that fails (the skip list still prints)
//   node tools/test-all.mjs helper   one package
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const all = ["core", "helper", "extension", "app"];
const only = process.argv.slice(2).filter((a) => all.includes(a));
const packages = only.length ? only : all;
const out = join(repo, ".tmp", "test-results");
mkdirSync(out, { recursive: true });
const CI = process.env.CI === "true";
const allowed = JSON.parse(readFileSync(join(repo, "tools", "test-skips.json"), "utf8")).optIn.map((o) => ({ ...o, file: new RegExp(o.file), test: new RegExp(o.test ?? ".") }));

let failed = "";
const skipped = [];
for (const pkg of packages) {
  const json = join(out, `${pkg}.json`);
  rmSync(json, { force: true });
  console.log(`\n=== ${pkg} ===`);
  // the app's suite launches Electron on packages/app: without its built entry Electron's own launcher shows a VISIBLE
  // "Error launching app" box on the person's screen (WRAPUP.md, "Launching Electron"). Not built: nothing is launched.
  if (pkg === "app" && !existsSync(join(repo, "packages", "app", "dist", "main.js"))) {
    console.log("app: packages/app/dist/main.js is missing, so nothing was launched; build it first (npm run build -w @subtitly/app)");
    failed ||= pkg;
    break;
  }
  const r = spawnSync(process.execPath, [join(repo, "node_modules", "vitest", "vitest.mjs"), "run", "--reporter=default", "--reporter=json", `--outputFile.json=${json}`], {
    cwd: join(repo, "packages", pkg),
    stdio: "inherit",
    env: process.env,
  });
  if (existsSync(json)) {
    const res = JSON.parse(readFileSync(json, "utf8"));
    for (const f of res.testResults ?? []) {
      const file = relative(repo, f.name).replace(/\\/g, "/");
      for (const t of f.assertionResults ?? []) {
        if (t.status === "skipped" || t.status === "pending" || t.status === "todo") skipped.push({ pkg, file, test: t.fullName || t.title });
      }
    }
  }
  if (r.status !== 0) {
    failed = pkg;
    break;
  }
}

const isAllowed = (s) => allowed.find((a) => a.file.test(s.file) && a.test.test(s.test));
console.log(`\n=== skipped tests: ${skipped.length} ===`);
for (const s of skipped) {
  const a = isAllowed(s);
  console.log(`  ${a ? "opt-in " : "SKIPPED"}  ${s.file} > ${s.test}${a ? `  (${a.why})` : ""}`);
}
const unexpected = skipped.filter((s) => !isAllowed(s));
if (failed) {
  console.error(`\n${failed}: tests failed`);
  process.exit(1);
}
if (unexpected.length && CI) {
  console.error(`\nCI: ${unexpected.length} test(s) skipped that tools/test-skips.json does not list as opt-in. On CI every tool is installed, so a tool is missing; install it or fix the test.`);
  process.exit(1);
}
if (unexpected.length) console.log(`\n${unexpected.length} test(s) above were skipped, most likely because a tool is missing on this PC (they fail on CI).`);
