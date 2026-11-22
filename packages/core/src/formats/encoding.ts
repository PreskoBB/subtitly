/**
 * Decode the bytes of a subtitle file. Handles UTF-8 (with or without BOM),
 * UTF-16 LE/BE (BOM), and falls back to windows-1251 for files that are not
 * valid UTF-8 and look Cyrillic (the common case for Bulgarian subtitle sites),
 * else windows-1252.
 */
export function decodeSubtitleBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    /* not UTF-8 */
  }
  // Legacy 8-bit file. In windows-1251 Cyrillic letters sit at 0xC0..0xFF; count them against other high bytes.
  let cyr = 0;
  let high = 0;
  for (const b of bytes) {
    if (b >= 0x80) {
      high += 1;
      if (b >= 0xc0) cyr += 1;
    }
  }
  const label = high > 0 && cyr / high > 0.7 ? "windows-1251" : "windows-1252";
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}
