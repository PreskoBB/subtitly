const isAsciiLetter = (b: number): boolean => (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);

/**
 * Is an old 8-bit file Cyrillic (windows-1251) or Western (windows-1252)? Both keep their letters at 0xC0..0xFF, so how
 * many such bytes there are says nothing. Where they stand does: Cyrillic letters stand next to each other, and the
 * accented letters of French, German or Spanish stand between plain ones. Names in Latin letters and <font> tags in a
 * Cyrillic film change nothing, because they do not touch the Cyrillic words.
 */
function looksCyrillic(bytes: Uint8Array): boolean {
  let together = 0;
  let mixed = 0;
  let high = 0;
  let plain = 0;
  for (let i = 0; i < bytes.length; i++) {
    const a = bytes[i] as number;
    const b = bytes[i + 1] ?? 0;
    if (a >= 0xc0) high += 1;
    else if (isAsciiLetter(a)) plain += 1;
    if (a >= 0xc0 && b >= 0xc0) together += 1;
    else if ((a >= 0xc0 && isAsciiLetter(b)) || (isAsciiLetter(a) && b >= 0xc0)) mixed += 1;
  }
  // only letters that stand alone ("À ..."): the kind there is more of
  return together === mixed ? high > plain : together > mixed;
}

/**
 * Decode the bytes of a subtitle file. Handles UTF-8 (with or without BOM),
 * UTF-16 LE/BE (BOM), and for files that are not valid UTF-8 windows-1251 when
 * they are Cyrillic (the common case for Bulgarian subtitle sites), else
 * windows-1252. Other old encodings (Greek, Polish, Turkish...) are not told apart.
 */
export function decodeSubtitleBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    /* not UTF-8 */
  }
  const label = looksCyrillic(bytes) ? "windows-1251" : "windows-1252";
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}
