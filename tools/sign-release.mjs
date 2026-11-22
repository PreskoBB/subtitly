// Signs the app's update feed: a detached Ed25519 signature over the exact bytes of latest.yml / latest-linux.yml,
// written next to it as latest.yml.sig (base64, one line). The app (packages/app/src/updater.ts) refuses any update whose
// feed is not signed by the key pinned there: a checksum in latest.yml proves only that the installer matches that file,
// and anyone who could write to the GitHub release could change both.
//
// The private key lives ONLY on the owner's PC, in secrets/update-signing-key.pem (gitignored, never in CI, never printed).
// Back it up off this PC: without it, no installed copy can update itself again (docs/RELEASING.md).
//
//   node tools/sign-release.mjs --new-key [--key <pem>]       create the key pair (refuses to overwrite); prints the PUBLIC key
//   node tools/sign-release.mjs --public [--key <pem>]        print the public key of a private key (to paste into updater.ts)
//   node tools/sign-release.mjs <file.yml> ... [--key <pem>]  write <file.yml>.sig
//   node tools/sign-release.mjs --verify <file.yml> ... [--pub <base64 SPKI>]   check <file.yml>.sig (default: the app's key)
//   node tools/sign-release.mjs --release v0.2.5 [--repo PreskoBB/subtitly] [--key <pem>] [--keep-draft]
//        the release workflow leaves a DRAFT release; this downloads its latest.yml and latest-linux.yml, signs them, checks
//        the signatures with the key the app pins, uploads the .sig files, adds their lines to SHA256SUMS.txt, then
//        publishes the release (drafts are invisible to the app's update check, so no installed copy ever sees it
//        unsigned). A release needs nothing else from this PC: there is no Firefox add-on (every browser goes through the
//        overlay; the optional Chromium extension zip is built by the workflow)
import { spawnSync } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const keyFile = opt("--key") ?? join(repo, "secrets", "update-signing-key.pem");
const positional = args.filter((a, i) => !a.startsWith("--") && !["--key", "--pub", "--release", "--repo"].includes(args[i - 1]));

/** The public key the app pins (UPDATE_PUBLIC_KEY in packages/app/src/updater.ts), read from the source. */
export function pinnedPublicKey() {
  const src = readFileSync(join(repo, "packages", "app", "src", "updater.ts"), "utf8");
  const m = /export const UPDATE_PUBLIC_KEY = "([A-Za-z0-9+/=]+)"/.exec(src);
  if (!m) throw new Error("UPDATE_PUBLIC_KEY not found in packages/app/src/updater.ts");
  return m[1];
}

export const publicKeyBase64 = (privatePem) => createPublicKey(createPrivateKey(privatePem)).export({ type: "spki", format: "der" }).toString("base64");

export function signBytes(bytes, privatePem) {
  return sign(null, bytes, createPrivateKey(privatePem)).toString("base64");
}

export function verifyBytes(bytes, sigBase64, publicBase64) {
  try {
    const key = createPublicKey({ key: Buffer.from(publicBase64, "base64"), format: "der", type: "spki" });
    return verify(null, bytes, key, Buffer.from(String(sigBase64).trim(), "base64"));
  } catch {
    return false;
  }
}

function readPrivate() {
  if (!existsSync(keyFile)) throw new Error(`no signing key at ${keyFile} (node tools/sign-release.mjs --new-key creates one)`);
  return readFileSync(keyFile, "utf8");
}

function signFile(file, pem) {
  const sig = signBytes(readFileSync(file), pem);
  writeFileSync(`${file}.sig`, `${sig}\n`, "utf8");
  console.log(`signed ${file} -> ${basename(file)}.sig`);
  return `${file}.sig`;
}

const gh = (...a) => {
  const r = spawnSync("gh", a, { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`gh ${a.join(" ")}: ${r.stderr || r.stdout}`);
  return r.stdout;
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (args.includes("--new-key")) {
    if (existsSync(keyFile)) throw new Error(`${keyFile} exists: refusing to replace a signing key (installed copies trust it)`);
    mkdirSync(dirname(keyFile), { recursive: true });
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { encoding: "utf8", mode: 0o600 });
    console.log(`private key written to ${keyFile} (keep it secret, back it up off this PC)`);
    console.log(`public key (UPDATE_PUBLIC_KEY / SUBTITLY_UPDATE_PUBKEY): ${publicKeyBase64(readPrivate())}`);
  } else if (args.includes("--public")) {
    console.log(publicKeyBase64(readPrivate()));
  } else if (args.includes("--verify")) {
    const pub = opt("--pub") ?? pinnedPublicKey();
    let bad = 0;
    for (const f of positional) {
      const ok = existsSync(`${f}.sig`) && verifyBytes(readFileSync(f), readFileSync(`${f}.sig`, "utf8"), pub);
      console.log(`${ok ? "OK " : "BAD"} ${f}`);
      if (!ok) bad++;
    }
    process.exit(bad ? 1 : 0);
  } else if (opt("--release")) {
    const tag = opt("--release");
    const target = opt("--repo") ?? "PreskoBB/subtitly";
    const pem = readPrivate();
    if (publicKeyBase64(pem) !== pinnedPublicKey()) throw new Error("this private key is not the one the app pins (UPDATE_PUBLIC_KEY): nothing signed");
    const dir = mkdtempSync(join(tmpdir(), "subtitly-sign-"));
    try {
      gh("release", "download", tag, "--repo", target, "--dir", dir, "--pattern", "latest*.yml", "--pattern", "SHA256SUMS.txt", "--clobber");
      const feeds = ["latest.yml", "latest-linux.yml"].map((f) => join(dir, f)).filter((f) => existsSync(f));
      if (feeds.length === 0) throw new Error(`${tag} has no latest.yml / latest-linux.yml`);
      const sigs = feeds.map((f) => signFile(f, pem));
      for (const f of feeds) if (!verifyBytes(readFileSync(f), readFileSync(`${f}.sig`, "utf8"), pinnedPublicKey())) throw new Error(`${f}: the new signature does not verify`);
      const sums = join(dir, "SHA256SUMS.txt");
      if (existsSync(sums)) {
        const lines = readFileSync(sums, "utf8").split(/\r?\n/).filter((l) => l && !/\.sig$/.test(l));
        for (const s of sigs) lines.push(`${createHash("sha256").update(readFileSync(s)).digest("hex")}  ${basename(s)}`);
        writeFileSync(sums, `${lines.join("\n")}\n`, "utf8");
      }
      gh("release", "upload", tag, "--repo", target, "--clobber", ...sigs, ...(existsSync(sums) ? [sums] : []));
      console.log(`uploaded ${sigs.map((s) => basename(s)).join(", ")} to ${target} ${tag}`);
      if (!args.includes("--keep-draft")) {
        gh("release", "edit", tag, "--repo", target, "--draft=false", "--latest");
        console.log(`${tag} is published`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } else if (positional.length) {
    const pem = readPrivate();
    for (const f of positional) signFile(f, pem);
  } else {
    console.error("usage: node tools/sign-release.mjs --new-key | --public | <file.yml>... | --verify <file.yml>... | --release <tag> [--repo owner/name] [--key <pem>] [--keep-draft]");
    process.exit(2);
  }
}
