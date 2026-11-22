// Machine-translates Subtitly's English string tables (the app/helper and the browser extension) into the other
// interface languages through OpenRouter, the same provider the app uses (a maintainer tool; it spends the
// maintainer's own OpenRouter credit, a few cents for all languages).
//
//   node tools/translate-locales.mjs                          all languages, both tables
//   node tools/translate-locales.mjs --only=de,fr             some languages
//   node tools/translate-locales.mjs --model=<openrouter id>  another model (default below)
//   node tools/translate-locales.mjs --check                  validate the tables on disk (no calls, no cost)
//
// Reads  packages/helper/src/locales/en.json and packages/extension/src/locales/en.js
// Writes packages/helper/src/locales/<code>.json, packages/extension/src/locales/<code>.js and the notes
//        MACHINE-TRANSLATED.json / .txt next to them.
// Needs the core package built (npm run build -w @subtitly/core) and an OpenRouter key (OPENROUTER_API_KEY, or the
// key file the app's command line also reads).
// Rules the model is given and that are checked here: the same keys, the same {placeholders}, the product name and the
// names of other products unchanged, nothing empty, no right-to-left language (not supported yet).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const HELPER = join(repo, "packages", "helper", "src", "locales");
const EXT = join(repo, "packages", "extension", "src", "locales");

/** The languages that are machine-translated (Bulgarian was written by hand, English is the source). */
export const TARGETS = {
  es: "Spanish",
  fr: "French",
  de: "German",
  it: "Italian",
  pt: "Portuguese (Brazilian and European speakers should both understand it; write neutral Portuguese)",
  pl: "Polish",
  ro: "Romanian",
  ru: "Russian",
  uk: "Ukrainian",
  tr: "Turkish",
  kk: "Kazakh (Cyrillic script)",
  cs: "Czech",
  nl: "Dutch",
  el: "Greek",
};

const MODEL = (process.argv.find((a) => a.startsWith("--model=")) || "").split("=")[1] || "openai/gpt-6-luna";
const DATE = new Date().toISOString().slice(0, 10);

/** Names that must come out exactly as they went in. */
const KEEP = ["Subtitly", "OpenRouter", "VLC", "yt-dlp", "ffmpeg", "Windows", "Chrome", "Edge", "Opera", "Firefox", "Chromecast", "Google TV", "Mozilla", "Gemini", "F9", ".srt", "manifest.json", "about:debugging", "chrome://extensions", "edge://extensions", "opera://extensions", "sk-or-..."];

const placeholders = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");

/** Everything wrong with one translated string, as a list of reasons (empty = fine). */
export function problemsOf(key, en, tr) {
  const out = [];
  if (typeof tr !== "string" || !tr.trim()) return ["empty"];
  if (placeholders(en) !== placeholders(tr)) out.push(`placeholders ${placeholders(en)} -> ${placeholders(tr)}`);
  for (const name of KEEP) if (en.includes(name) && !tr.includes(name)) out.push(`lost "${name}"`);
  if (/[\u0590-\u08ff]/.test(tr)) out.push("right-to-left script");
  if (tr.length > en.length * 4 + 40) out.push("far too long");
  return out;
}

export function validateTable(code, en, tr) {
  const errors = [];
  for (const k of Object.keys(en)) {
    if (!(k in tr)) errors.push(`${code}: missing ${k}`);
    else for (const p of problemsOf(k, en[k], tr[k])) errors.push(`${code}: ${k}: ${p}`);
  }
  for (const k of Object.keys(tr)) if (!(k in en)) errors.push(`${code}: extra key ${k}`);
  return errors;
}

async function loadExt(code) {
  return (await import(`${pathToFileURL(join(EXT, `${code}.js`)).href}?t=${Date.now()}`)).default;
}
const loadHelper = (code) => JSON.parse(readFileSync(join(HELPER, `${code}.json`), "utf8"));

function systemPrompt(code, name, kind) {
  return `You translate the user interface texts of "Subtitly", a Windows desktop app and browser extension that makes subtitles for videos, from English into ${name} (language code ${code}).

Rules:
- Return ONE JSON object with exactly the same keys as the input and the translated text as each value. No comments, no markdown.
- Keep every {placeholder} exactly as written (for example {n}, {lang}, {price}, {cost}, {key}, {hours}); move it where the grammar of ${name} needs it, but never translate, rename or drop it.
- These names and technical strings stay exactly as in English, letter for letter: ${KEEP.join(", ")}.
- Never translate or alter the product name "Subtitly".
- This is ${kind}. Keep the register of an everyday app: clear, short, friendly, addressing the user in the normal polite-but-plain form of ${name} (no slang, no stiff officialese). Keep each string about as short as the English one; buttons stay short.
- Windows and browser menu names (for example "Show more options", "View", "Developer mode", "Load unpacked", "Load Temporary Add-on", "Authorize", "Permissions") should use the wording ${name} users see in the real Windows 11 / browser interface when you know it; otherwise translate naturally.
- Keep punctuation style (colons, ellipses, quotes), digits and units such as "min", "s", "h" adapted to the usual abbreviation in ${name}.
- A string that is only a technical placeholder or a code (for example "sk-or-...", "0.9") stays unchanged.
- Do not add or remove sentences. Do not explain.`;
}

/** A rate limit (429) when many calls arrive at once: wait it out. */
async function chatWithPatience(client, req) {
  for (let n = 0; ; n++) {
    try {
      return await client.chat(req);
    } catch (e) {
      if (e?.status !== 429 || n >= 6) throw e;
      const wait = 30_000 * (n + 1);
      console.log(`  ${req.tag} waiting ${wait / 1000} s (rate limit)`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

async function translateBatch(client, code, name, kind, batch, attempt = 0) {
  const res = await chatWithPatience(client, {
    model: MODEL,
    messages: [
      { role: "system", content: systemPrompt(code, name, kind) },
      { role: "user", content: JSON.stringify(batch, null, 1) },
    ],
    json: true,
    temperature: 0.2,
    reasoningEffort: "low",
    maxTokens: 16000,
    tag: `${code}`,
  });
  let obj;
  try {
    obj = JSON.parse(res.text);
  } catch {
    if (attempt < 2) return translateBatch(client, code, name, kind, batch, attempt + 1);
    throw new Error(`${code}: the model did not return JSON`);
  }
  return { obj, cost: res.usage?.costUsd ?? 0, tokens: res.usage?.totalTokens ?? 0 };
}

async function translateTable(client, code, name, kind, en) {
  const keys = Object.keys(en);
  const out = {};
  let cost = 0;
  const size = 40;
  const parts = [];
  for (let i = 0; i < keys.length; i += size) parts.push(Object.fromEntries(keys.slice(i, i + size).map((k) => [k, en[k]])));
  // the parts of one table go out three at a time
  const queue = [...parts.entries()];
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        let todo = next[1];
        for (let round = 0; round < 4 && Object.keys(todo).length; round++) {
          const { obj, cost: c } = await translateBatch(client, code, name, kind, todo);
          cost += c;
          const redo = {};
          for (const k of Object.keys(todo)) {
            const probs = k in obj ? problemsOf(k, todo[k], obj[k]) : ["missing"];
            if (probs.length) {
              console.log(`  ${code} retry ${k}: ${probs.join("; ")}`);
              redo[k] = todo[k];
              if (round === 3) throw new Error(`${code}: ${k}: ${probs.join("; ")} -> ${JSON.stringify(obj[k])}`);
            } else out[k] = String(obj[k]).replace(/\r?\n/g, " ").trim();
          }
          todo = redo;
        }
        console.log(`  ${code} part ${next[0] + 1}/${parts.length} done`);
      }
    }),
  );
  // the same order as the English table
  return { table: Object.fromEntries(keys.map((k) => [k, out[k]])), cost };
}

const jsHeader = (code, name) => `// ${name} (${code}). MACHINE-TRANSLATED from en.js by tools/translate-locales.mjs with ${MODEL} through OpenRouter, ${DATE}.\n// Not reviewed by a native speaker. Do not edit by hand: change en.js and run the tool again.\n// The product name "Subtitly" is no key: it is never translated (see strings.js BRAND).\n`;

async function main() {
  const only = (process.argv.find((a) => a.startsWith("--only=")) || "").split("=")[1]?.split(",").filter(Boolean);
  const codes = Object.keys(TARGETS).filter((c) => !only || only.includes(c));
  const enHelper = loadHelper("en");
  const enExt = await loadExt("en");

  if (process.argv.includes("--check")) {
    let bad = 0;
    for (const code of Object.keys(TARGETS)) {
      const errs = [...validateTable(`helper/${code}`, enHelper, loadHelper(code)), ...validateTable(`extension/${code}`, enExt, await loadExt(code))];
      for (const e of errs) console.log(e);
      bad += errs.length;
    }
    console.log(bad ? `${bad} problem(s)` : "all tables valid");
    process.exit(bad ? 1 : 0);
  }

  const { loadOpenRouterKey } = await import(pathToFileURL(join(repo, "packages", "core", "dist", "node", "index.js")).href);
  const { OpenRouterChatClient } = await import(pathToFileURL(join(repo, "packages", "core", "dist", "index.js")).href);
  const key = await loadOpenRouterKey();
  if (!key) throw new Error("no OpenRouter key: set OPENROUTER_API_KEY");
  const client = new OpenRouterChatClient({ apiKey: key.key });
  let total = 0;
  const started = Date.now();
  const run = async (code) => {
    const name = TARGETS[code];
    const h = await translateTable(client, code, name, "the window of a Windows desktop app", enHelper);
    const x = await translateTable(client, code, name, "the small popup and settings page of a browser extension", enExt);
    const errs = [...validateTable(`helper/${code}`, enHelper, h.table), ...validateTable(`extension/${code}`, enExt, x.table)];
    if (errs.length) throw new Error(errs.join("\n"));
    writeFileSync(join(HELPER, `${code}.json`), `${JSON.stringify(h.table, null, 2)}\n`);
    writeFileSync(join(EXT, `${code}.js`), `${jsHeader(code, name)}export default ${JSON.stringify(x.table, null, 2)};\n`);
    total += h.cost + x.cost;
    console.log(`${code} done: ${Object.keys(h.table).length} + ${Object.keys(x.table).length} strings, $${(h.cost + x.cost).toFixed(4)}`);
  };
  // three languages at a time (more is too much for the shared quota)
  const queue = [...codes];
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      for (let code = queue.shift(); code; code = queue.shift()) await run(code);
    }),
  );

  const note = {
    status: "machine-translated, not reviewed by a native speaker",
    model: MODEL,
    provider: "OpenRouter",
    date: DATE,
    source: "en (the English tables are the source; Bulgarian was written by hand and is not machine-translated)",
    languages: Object.keys(TARGETS),
    tool: "tools/translate-locales.mjs",
    estimatedCostUsd: Math.round(total * 10000) / 10000,
  };
  writeFileSync(join(HELPER, "MACHINE-TRANSLATED.json"), `${JSON.stringify(note, null, 2)}\n`);
  writeFileSync(join(EXT, "MACHINE-TRANSLATED.txt"), `These tables were machine-translated from en.js with ${MODEL} through OpenRouter on ${DATE}: ${Object.keys(TARGETS).join(", ")}.\nThey were not reviewed by a native speaker. English is the source; Bulgarian (bg.js) was written by hand.\nRegenerate with: node tools/translate-locales.mjs (see the top of that file).\n`);
  console.log(`done in ${Math.round((Date.now() - started) / 1000)} s, about $${total.toFixed(4)}`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
