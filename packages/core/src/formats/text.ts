/**
 * Text clean-up shared by subtitle parsers and the post-processor.
 *
 * Policy: the only inline markup that survives is <i>, <b> and <u> (balanced).
 * ASS override blocks ({\an8}), <font>, <c.xxx>, WebVTT timestamp tags, ruby
 * and anything else HTML-ish is removed.
 */

const KEEP_TAG = /^<\/?(i|b|u)>$/i;

/** Remove ASS/SSA override blocks like {\an8} or {\pos(10,20)\i1}. */
export function stripAssTags(s: string): string {
  return s.replace(/\{\\[^}]*\}/g, "").replace(/\\[Nn]/g, "\n").replace(/\\h/g, " ");
}

/** Decode the handful of HTML entities that show up in subtitle files. */
export function decodeEntities(s: string): string {
  return s.replace(/&(nbsp|amp|lt|gt|quot|apos|lrm|rlm|#\d+|#x[0-9a-f]+);/gi, (_m, e: string) => {
    const k = e.toLowerCase();
    switch (k) {
      case "nbsp":
        return " ";
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      case "lrm":
        return "‎";
      case "rlm":
        return "‏";
      default: {
        const code = k.startsWith("#x") ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : "";
      }
    }
  });
}

/**
 * Remove every HTML-ish tag except <i>/<b>/<u>, then repair tag balance:
 * stray closers are dropped and unclosed openers are closed at the end of the
 * text. Newlines are preserved; each line is balanced on its own so a line
 * break never sits inside an open tag.
 */
export function cleanTags(text: string): string {
  const stripped = text.replace(/<\/?[a-zA-Z!?][^>]*>|<\d{1,3}:\d{2}[:.\d]*>/g, (tag) =>
    KEEP_TAG.test(tag) ? tag.toLowerCase() : "",
  );
  // Tags that spanned lines are re-opened/closed per line so each line is self-contained.
  const open: string[] = [];
  const outLines: string[] = [];
  for (const line of stripped.split("\n")) {
    let prefix = open.map((t) => `<${t}>`).join("");
    let out = "";
    let lastIndex = 0;
    const re = /<(\/?)(i|b|u)>/g;
    let m: RegExpExecArray | null;
    const localOpen = [...open];
    while ((m = re.exec(line)) !== null) {
      out += line.slice(lastIndex, m.index);
      lastIndex = m.index + m[0].length;
      const closing = m[1] === "/";
      const name = (m[2] as string).toLowerCase();
      if (!closing) {
        localOpen.push(name);
        out += `<${name}>`;
      } else {
        const at = localOpen.lastIndexOf(name);
        if (at === -1) continue; // stray closer
        // close anything opened after it, then reopen those (proper nesting)
        const after = localOpen.splice(at);
        after.shift();
        out += [...after].reverse().map((t) => `</${t}>`).join("") + `</${name}>`;
        out += after.map((t) => `<${t}>`).join("");
        localOpen.push(...after);
      }
    }
    out += line.slice(lastIndex);
    // carry open tags to the next line, but close them at the end of this one
    const closers = [...localOpen].reverse().map((t) => `</${t}>`).join("");
    open.length = 0;
    open.push(...localOpen);
    // empty formatting pairs are noise
    const merged = (prefix + out + closers).replace(/<(i|b|u)>\s*<\/\1>/g, "");
    outLines.push(merged);
    prefix = "";
  }
  return outLines.join("\n");
}

/** Visible length of a line (tags do not count). */
export function visibleLength(s: string): number {
  return Array.from(s.replace(/<\/?[ibu]>/gi, "")).length;
}

/** Strip every tag including i/b/u: the plain text a translator or ASR comparison should see. */
export function plainText(s: string): string {
  return s.replace(/<[^>]*>/g, "").replace(/\{\\[^}]*\}/g, "");
}
