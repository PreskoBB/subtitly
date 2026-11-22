// Writes build/icon.png (512), build/icon.ico (16..256), assets/tray.png (32) and assets/icon-256.png.
//   node scripts/make-icons.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ico, png } from "./icon-lib.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
mkdirSync(join(root, "build"), { recursive: true });
mkdirSync(join(root, "assets"), { recursive: true });
writeFileSync(join(root, "build", "icon.png"), png(512));
writeFileSync(join(root, "build", "icon.ico"), ico([16, 24, 32, 48, 64, 128, 256]));
writeFileSync(join(root, "assets", "tray.png"), png(32));
writeFileSync(join(root, "assets", "icon-256.png"), png(256));
console.log("icons written");
