import type { Cue } from "@subtitly/core";

/** Deterministic "episodes" for the tests: when people speak and which words they use, the same on every run. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

export const BG_WORDS = ["камера", "сървър", "огледало", "компания", "приятел", "сигурност", "програма", "телефон", "терапия", "хакерите", "паролата", "корпорация", "мониторът", "разговор", "миналото", "свобода", "кошмари", "системата"];
export const EN_WORDS = ["camera", "server", "mirror", "company", "friend", "security", "program", "phone", "therapy", "hackers", "password", "corporation", "monitor", "conversation", "past", "freedom", "nightmares", "system"];

interface Turn {
  start: number;
  end: number;
  words: number[];
}

function turns(episode: number): Turn[] {
  const r = rng(episode * 7919);
  const out: Turn[] = [];
  let t = 4000 + Math.floor(r() * 3000);
  while (t < 40 * 60_000) {
    const len = 1200 + Math.floor(r() * 3200);
    out.push({ start: t, end: t + len, words: Array.from({ length: 3 + Math.floor(r() * 5) }, () => Math.floor(r() * 18)) });
    t += len + 400 + Math.floor(r() * (r() < 0.2 ? 14_000 : 2500));
  }
  return out;
}

/** Forty minutes of subtitles for an episode in one "language" (a vocabulary), optionally shifted (another release). */
export function speechCues(episode: number, vocab: readonly string[], shiftMs = 0): Cue[] {
  return turns(episode).map((t, i) => ({ id: i + 1, start: t.start + shiftMs, end: t.end + shiftMs, text: t.words.map((w) => vocab[w]).join(" ") }));
}
