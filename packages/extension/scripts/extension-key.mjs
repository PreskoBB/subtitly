// Generates the key that gives the unpacked extension the same id on every PC (manifest.json "key"), prints the
// public key and the id. The private key goes to secrets/extension-key.pem (never committed).
//   node scripts/extension-key.mjs
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const pem = join(root, "secrets", "extension-key.pem");
if (existsSync(pem)) {
  console.error(`${pem} exists already; refusing to overwrite it.`);
  process.exit(1);
}
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
mkdirSync(dirname(pem), { recursive: true });
writeFileSync(pem, privateKey.export({ type: "pkcs8", format: "pem" }));
const der = publicKey.export({ type: "spki", format: "der" });
const id = [...createHash("sha256").update(der).digest("hex").slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
console.log(JSON.stringify({ key: der.toString("base64"), id }));
