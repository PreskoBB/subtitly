import { languageName } from "../lang.js";
import { ModelReplyError } from "../errors.js";
import { plainText } from "../formats/text.js";
import type { Cue } from "../types.js";
import { type ChatClient, type ChatMessage, reasoningAllowance, resolveEffort } from "./chat.js";
import { extractJson } from "./json.js";

/** 1 = original; 2 = round-1 rules; 3 = the same rules without examples taken from the test clips, plus a stronger profanity rule. */
export type PromptVersion = 1 | 2 | 3;

export type Gender = "male" | "female" | "plural" | "neutral" | "unknown";

export interface BibleCharacter {
  /** Name as in the source ("Anna", "the narrator"). */
  name: string;
  gender: Gender;
  /** The name written in the target language's script ("Ана"). Equals `name` when no change is needed. */
  target: string;
  /** Diarization speaker ids that belong to this character (hints, may be wrong). */
  speakerIds: string[];
  notes?: string;
}

export interface BibleRelationship {
  from: string;
  to: string;
  /** "informal" = ти/tu/du; "formal" = Вие/vous/Sie; "varies" when it changes. */
  address: "informal" | "formal" | "varies";
  mutual?: boolean;
  note?: string;
}

export interface BibleGlossaryEntry {
  source: string;
  target: string;
  note?: string;
}

/**
 * The "bible": one pass over the whole source text that every translation
 * batch then receives, so gender, ти/Вие, names and terms stay consistent
 * across parallel batches.
 */
export interface Bible {
  summary: string;
  genre?: string;
  tone?: string;
  sourceLanguage?: string;
  characters: BibleCharacter[];
  /** speaker id (e.g. "c0:speaker_1") -> character name. */
  speakerMap: Record<string, string>;
  relationships: BibleRelationship[];
  glossary: BibleGlossaryEntry[];
}

export class BibleParseError extends ModelReplyError {
  constructor(problems: string[]) {
    super(`bible reply invalid: ${problems.join("; ")}`, problems);
    this.name = "BibleParseError";
  }
}

// ---------------------------------------------------------------------------
// transcript for the bible pass

export interface TranscriptOptions {
  /** Cap on characters sent. Longer transcripts are sampled evenly in blocks. Default 300000. */
  maxChars?: number;
  /** Include cue ids. Default false (the bible does not need them). */
  withIds?: boolean;
}

/** Plain-text transcript with speaker labels, for the bible prompt. */
export function buildTranscript(cues: readonly Cue[], opts: TranscriptOptions = {}): string {
  const maxChars = opts.maxChars ?? 300_000;
  const lines: string[] = [];
  let lastSpeaker: string | undefined;
  for (const c of cues) {
    const text = plainText(c.text).replace(/\s*\n\s*/g, " ").trim();
    if (!text) continue;
    const sp = c.speakers?.join(" / ") ?? c.speaker;
    const label = sp && sp !== lastSpeaker ? `[${sp}] ` : "";
    lastSpeaker = sp;
    lines.push(`${opts.withIds ? `${c.id}: ` : ""}${label}${text}`);
  }
  const full = lines.join("\n");
  if (full.length <= maxChars) return full;
  // Sample evenly: keep blocks of 40 lines, evenly spaced, until the budget is met.
  const block = 40;
  const blocks: string[][] = [];
  for (let i = 0; i < lines.length; i += block) blocks.push(lines.slice(i, i + block));
  const avgBlockChars = full.length / blocks.length;
  const keep = Math.max(1, Math.floor(maxChars / avgBlockChars));
  const picked: string[] = [];
  for (let k = 0; k < keep; k++) {
    const idx = Math.floor((k * blocks.length) / keep);
    picked.push((blocks[idx] as string[]).join("\n"));
  }
  return picked.join("\n[...]\n");
}

export interface SpeakerSheetOptions {
  /** Labels with fewer cues than this are left out as noise (unless that would leave none). Default 3. */
  minCues?: number;
  /** At most this many labels. Default 45. */
  maxLabels?: number;
  /** Sample lines per label. Default 3. */
  samples?: number;
}

function clock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * What the story-notes step needs to tell the speaker labels apart: for every label how many cues it has,
 * where it first speaks, and a few sample lines (the longest, and two from other parts of its speech). Labels
 * are automatic and namespaced per audio chunk ("c1:speaker_0"), so the same person can have a different label
 * in each part of the film; the model maps them all to characters, and the genders then come from the story.
 * Empty string when the cues carry no speaker labels.
 */
export function buildSpeakerSheet(cues: readonly Cue[], opts: SpeakerSheetOptions = {}): string {
  const perLabel = new Map<string, { at: number; lines: { text: string; at: number }[] }>();
  for (const c of cues) {
    const ids = c.speakers && c.speakers.length ? c.speakers : c.speaker ? [c.speaker] : [];
    if (ids.length === 0) continue;
    const textLines = plainText(c.text)
      .split("\n")
      .map((l) => l.replace(/^[-‐-―]\s*/, "").trim())
      .filter(Boolean);
    ids.forEach((id, k) => {
      const e = perLabel.get(id) ?? { at: c.start, lines: [] };
      e.lines.push({ text: ids.length > 1 ? (textLines[k] ?? textLines.join(" ")) : textLines.join(" "), at: c.start });
      perLabel.set(id, e);
    });
  }
  if (perLabel.size === 0) return "";
  const minCues = opts.minCues ?? 3;
  const per = Math.max(1, opts.samples ?? 3);
  let labels = [...perLabel].sort((a, b) => b[1].lines.length - a[1].lines.length);
  const big = labels.filter(([, e]) => e.lines.length >= minCues);
  const omitted = big.length > 0 ? labels.length - Math.min(big.length, opts.maxLabels ?? 45) : 0;
  labels = (big.length > 0 ? big : labels).slice(0, opts.maxLabels ?? 45);
  const out = ["SPEAKER LABELS (automatic; the same person usually has a different label in each part of the film, c0:, c1: ... name the parts):"];
  for (const [id, e] of labels) {
    const longest = [...e.lines].sort((a, b) => b.text.length - a.text.length)[0];
    const picks = [longest, e.lines[Math.floor(e.lines.length / 3)], e.lines[Math.floor((2 * e.lines.length) / 3)], e.lines[0]].filter((x): x is { text: string; at: number } => x !== undefined);
    const seen = new Set<string>();
    const samples: string[] = [];
    for (const p of picks) {
      if (seen.has(p.text) || p.text.length < 3) continue;
      seen.add(p.text);
      samples.push(`"${p.text.length > 90 ? `${p.text.slice(0, 88)}...` : p.text}"`);
      if (samples.length >= per) break;
    }
    out.push(`- ${id} (${e.lines.length} cues, first at ${clock(e.at)}): ${samples.join(" | ")}`);
  }
  if (omitted > 0) out.push(`(${omitted} more labels with only a few cues each are left out)`);
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// prompt

/** Language-specific advice shared by the bible and the batch prompts. */
export function languageGuidance(targetLang: string): string {
  const base = targetLang.toLowerCase().split(/[-_]/)[0];
  if (base === "bg") {
    return [
      "Bulgarian specifics:",
      "- Address: use \"ти\" between friends, family, peers, children and in casual talk; \"Вие\" for strangers, officials, elders addressed with respect and formal settings. Follow the relationships in the story notes and stay consistent within a pair.",
      "- Gender agreement: Bulgarian past-tense verbs (-л/-ла), adjectives and participles after \"съм\" agree with the speaker's gender (казах/бях уморен vs бях уморена; той казал / тя казала). Take the gender from the character list; when the speaker is unknown, avoid gendered forms if a natural neutral phrasing exists.",
      "- Write names in Cyrillic exactly as in the story notes. Use natural Bulgarian word order and idioms, not word-for-word English. Keep numbers and units as in the source.",
    ].join("\n");
  }
  const name = languageName(targetLang);
  return [
    `${name} specifics:`,
    `- Use the natural informal/formal address of ${name} per the relationships in the story notes, and keep it consistent within a pair.`,
    "- Apply grammatical gender agreement wherever the language requires it, using the genders from the character list.",
  ].join("\n");
}

export interface BiblePromptOptions {
  transcript: string;
  sourceLang?: string;
  targetLang: string;
  /** Optional title / filename to help with names. */
  title?: string;
  /** 2 = the extended brief: who uses formal address to whom, pun/nickname/animal/place renderings decided once. Default 1. */
  promptVersion?: PromptVersion;
  /** The speaker labels with sample lines (buildSpeakerSheet), so the model can map labels to characters. */
  speakerSheet?: string;
  /** Notes (renderBible) that the first minutes were already translated with: keep their renderings. */
  priorNotes?: string;
}

export function buildBibleMessages(o: BiblePromptOptions): ChatMessage[] {
  const v2 = (o.promptVersion ?? 1) >= 2;
  const v3 = o.promptVersion === 3;
  const target = languageName(o.targetLang);
  const source = o.sourceLang && o.sourceLang !== "auto" ? languageName(o.sourceLang) : "the source language (detect it)";
  const system = [
    `You prepare a translation brief ("story bible") for subtitles that will be translated from ${source} into ${target}.`,
    "You receive the complete source text of a video or film in order, with speaker labels in [brackets] when known (labels like c0:speaker_1 are automatic and may be unreliable).",
    "Read all of it, then answer with ONE JSON object and nothing else (no markdown), with exactly these keys:",
    "{",
    '  "summary": "3-6 sentences in English: what this is, who is in it, what happens, the setting",',
    '  "genre": "short phrase",',
    '  "tone": "register and style in one sentence (formal/casual, comedy, documentary, slang, profanity level)",',
    '  "sourceLanguage": "ISO 639-1 code of the spoken language",',
    '  "characters": [ { "name": "as in the source", "gender": "male|female|plural|neutral|unknown", "target": "the name in the target language and script", "speakerIds": ["speaker labels that belong to this character"], "notes": "role, age, relation" } ],',
    '  "speakerMap": { "speaker label": "character name" },',
    '  "relationships": [ { "from": "name", "to": "name", "address": "informal|formal|varies", "mutual": true, "note": "why" } ],',
    '  "glossary": [ { "source": "recurring term, name of a place/organisation/product, running joke or idiom", "target": "how to render it in the target language", "note": "" } ]',
    "}",
    "Rules:",
    "- Characters: every named or recurring speaker including a narrator (gender \"neutral\" if unknown). Infer gender from names, pronouns used about them, and context; use \"unknown\" only when there is no evidence.",
    o.speakerSheet
      ? "- speakerMap: under SPEAKER LABELS every automatic label has sample lines. Map EVERY label you can identify to a character name, using the sample lines, who is addressed by name and the story: the same person has a different label in each part of the film (c0:, c1:, c2: ...), so map all of them to the same character, and list them in that character's speakerIds. Two different people never share a label within one part. Leave out labels you cannot identify (noise labels with a few cues). Each character's gender must come from the story (pronouns, names, how others speak about them), not from the label."
      : "- speakerMap: map each speaker label you can identify to a character name; leave out labels you cannot identify. It is a hint, not proof.",
    ...(v2
      ? [
          "- relationships: for EVERY pair that talks to each other say who uses formal address (Вие / vous / Sie / usted) to whom, direction by direction: boss and employee, customer and staff, strangers, elders, officials, captor and hostage. One side can be formal while the other is informal (then list both directions). If a pair changes during the film use \"varies\" and say when in the note. Otherwise one entry with \"mutual\": true. Only include pairs that talk to each other.",
          "- glossary: at most 50 entries. Include nicknames and made-up joke names, animals" + (v3 ? "" : " (e.g. racehorses)") + ", places, brands, recurring jargon, and every pun, mishearing or scrambled-word gag and running joke. For each, decide NOW the exact wording to use in the target language every time (names are transliterated, not translated, unless the joke needs the meaning); for a scrambled-word gag give both the normal and the scrambled target-language word.",
        ]
      : [
          "- relationships: how each important pair addresses the other (informal = ти-type, formal = Вие-type). If the direction matters (child to teacher vs teacher to child) list both directions, otherwise one entry with \"mutual\": true. Only include pairs that talk to each other.",
          "- glossary: at most 40 entries, only terms where a consistent translation matters.",
        ]),
    "- Do not translate the dialogue itself. Keep the summary under 120 words.",
    "",
    languageGuidance(o.targetLang),
  ].join("\n");
  const user = [
    o.title ? `Title / file name: ${o.title}` : "",
    "SOURCE TEXT:",
    o.transcript,
    "",
    ...(o.speakerSheet ? [o.speakerSheet, ""] : []),
    ...(o.priorNotes
      ? [
          "NOTES ALREADY IN USE (the first minutes of this film were already translated with these quick notes, so their wording is on screen): keep every rendering of a name, nickname or term that appears here exactly as written, and the same formal or informal address for the same pairs, unless it is plainly wrong.",
          o.priorNotes,
          "",
        ]
      : []),
    "Return the JSON object now.",
  ]
    .filter((l) => l !== "")
    .join("\n");
  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

// ---------------------------------------------------------------------------
// strict parser

const GENDERS: Record<string, Gender> = {
  male: "male",
  m: "male",
  man: "male",
  female: "female",
  f: "female",
  woman: "female",
  plural: "plural",
  group: "plural",
  neutral: "neutral",
  nonbinary: "neutral",
  "non-binary": "neutral",
  unknown: "unknown",
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

/**
 * Validate and normalise the bible reply. Strict about shape (must be an
 * object, `summary` must be a non-empty string, list fields must be arrays),
 * lenient about enum spellings (gender, address). Throws BibleParseError.
 */
export function parseBible(text: string): Bible {
  let raw: unknown;
  try {
    raw = extractJson(text);
  } catch (e) {
    throw new BibleParseError([e instanceof Error ? e.message : "not JSON"]);
  }
  const problems: string[] = [];
  if (!isRecord(raw)) throw new BibleParseError(["top level is not a JSON object"]);

  const summary = str(raw.summary);
  if (!summary) problems.push('"summary" missing or empty');

  const charactersRaw = raw.characters ?? [];
  if (!Array.isArray(charactersRaw)) problems.push('"characters" is not an array');
  const relationshipsRaw = raw.relationships ?? [];
  if (!Array.isArray(relationshipsRaw)) problems.push('"relationships" is not an array');
  const glossaryRaw = raw.glossary ?? [];
  if (!Array.isArray(glossaryRaw)) problems.push('"glossary" is not an array');
  const speakerMapRaw = raw.speakerMap ?? {};
  if (!isRecord(speakerMapRaw)) problems.push('"speakerMap" is not an object');
  if (problems.length) throw new BibleParseError(problems);

  const characters: BibleCharacter[] = [];
  for (const c of charactersRaw as unknown[]) {
    if (!isRecord(c)) continue;
    const name = str(c.name);
    if (!name) continue;
    const g = typeof c.gender === "string" ? GENDERS[c.gender.trim().toLowerCase()] : undefined;
    const ids = Array.isArray(c.speakerIds) ? c.speakerIds.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
    const ch: BibleCharacter = { name, gender: g ?? "unknown", target: str(c.target) ?? name, speakerIds: ids };
    const notes = str(c.notes);
    if (notes) ch.notes = notes;
    characters.push(ch);
  }

  const speakerMap: Record<string, string> = {};
  for (const [k, v] of Object.entries(speakerMapRaw as Record<string, unknown>)) {
    const name = str(v);
    if (name) speakerMap[k] = name;
  }
  for (const ch of characters) for (const id of ch.speakerIds) if (!(id in speakerMap)) speakerMap[id] = ch.name;

  const relationships: BibleRelationship[] = [];
  for (const r of relationshipsRaw as unknown[]) {
    if (!isRecord(r)) continue;
    const from = str(r.from);
    const to = str(r.to);
    if (!from || !to) continue;
    const a = typeof r.address === "string" ? r.address.trim().toLowerCase() : "";
    const address: BibleRelationship["address"] = a.startsWith("form") ? "formal" : a.startsWith("var") ? "varies" : "informal";
    const rel: BibleRelationship = { from, to, address };
    if (r.mutual === true) rel.mutual = true;
    const note = str(r.note);
    if (note) rel.note = note;
    relationships.push(rel);
  }

  const glossary: BibleGlossaryEntry[] = [];
  for (const g of glossaryRaw as unknown[]) {
    if (!isRecord(g)) continue;
    const source = str(g.source);
    const target = str(g.target);
    if (!source || !target) continue;
    const entry: BibleGlossaryEntry = { source, target };
    const note = str(g.note);
    if (note) entry.note = note;
    glossary.push(entry);
  }

  const bible: Bible = { summary: summary as string, characters, speakerMap, relationships, glossary };
  const genre = str(raw.genre);
  if (genre) bible.genre = genre;
  const tone = str(raw.tone);
  if (tone) bible.tone = tone;
  const sl = str(raw.sourceLanguage);
  if (sl) bible.sourceLanguage = sl;
  return bible;
}

// ---------------------------------------------------------------------------
// rendering into the batch prompt

const GENDER_LABEL: Record<Gender, string> = { male: "male", female: "female", plural: "plural", neutral: "neutral", unknown: "gender unknown" };

/** Compact text form of the bible for the system prompt of each batch. */
export function renderBible(bible: Bible, targetLang: string, opts: { promptVersion?: PromptVersion } = {}): string {
  const v2 = (opts.promptVersion ?? 1) >= 2;
  const bg = targetLang.toLowerCase().startsWith("bg");
  const addr = (a: BibleRelationship["address"]): string =>
    a === "formal" ? (bg ? "formal (Вие)" : "formal") : a === "varies" ? "varies" : bg ? "informal (ти)" : "informal";
  const out: string[] = [];
  out.push(`Summary: ${bible.summary}`);
  if (bible.genre) out.push(`Genre: ${bible.genre}`);
  if (bible.tone) out.push(`Tone: ${bible.tone}`);
  if (bible.characters.length) {
    out.push("Characters (use these spellings; gender drives grammatical agreement):");
    for (const c of bible.characters) {
      const ids = c.speakerIds.length ? `; speaker labels: ${c.speakerIds.join(", ")}` : "";
      const same = c.target === c.name ? c.name : `${c.name} -> ${c.target}`;
      out.push(`- ${same} (${GENDER_LABEL[c.gender]}${ids})${c.notes ? `: ${c.notes}` : ""}`);
    }
  }
  const unmapped = Object.entries(bible.speakerMap).filter(([id, name]) => !bible.characters.some((c) => c.name === name && c.speakerIds.includes(id)));
  if (unmapped.length) {
    out.push("Speaker label hints:");
    for (const [id, name] of unmapped) out.push(`- ${id} = ${name}`);
  }
  if (bible.relationships.length) {
    out.push(
      v2
        ? `Formal or informal address (${bg ? "ти / Вие" : "informal / formal"}) for each pair. Follow it exactly and never switch inside a pair unless its note says it changes. Pairs not listed: strangers, officials, elders and superiors are formal; friends, family and peers are informal.`
        : "How people address each other:",
    );
    for (const r of bible.relationships) {
      out.push(`- ${r.from} ${r.mutual ? "<->" : "->"} ${r.to}: ${addr(r.address)}${r.note ? ` (${r.note})` : ""}`);
    }
  }
  if (bible.glossary.length) {
    out.push("Glossary (always render like this):");
    for (const g of bible.glossary) out.push(`- ${g.source} => ${g.target}${g.note ? ` (${g.note})` : ""}`);
  }
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// the call

export interface BuildBibleOptions {
  client: ChatClient;
  model: string;
  cues: readonly Cue[];
  targetLang: string;
  sourceLang?: string;
  title?: string;
  /** Extra attempts after a bad reply. Default 2. */
  maxRetries?: number;
  /** Default "minimal"; null sends no reasoning parameter. */
  reasoningEffort?: import("./chat.js").ReasoningEffort | null;
  maxTranscriptChars?: number;
  /** 2 = the extended brief (formal-address pairs, joke/name renderings decided once). Default 1. */
  promptVersion?: PromptVersion;
  /** Notes the first minutes were already translated with (renderBible); their name renderings are kept. */
  priorNotes?: string;
  signal?: AbortSignal;
}

export async function buildBible(o: BuildBibleOptions): Promise<Bible> {
  const transcript = buildTranscript(o.cues, { maxChars: o.maxTranscriptChars });
  if (transcript.trim() === "") {
    return { summary: "(no speech)", characters: [], speakerMap: {}, relationships: [], glossary: [] };
  }
  const speakerSheet = buildSpeakerSheet(o.cues);
  const messages = buildBibleMessages({ transcript, sourceLang: o.sourceLang, targetLang: o.targetLang, title: o.title, promptVersion: o.promptVersion, ...(speakerSheet ? { speakerSheet } : {}), ...(o.priorNotes ? { priorNotes: o.priorNotes } : {}) });
  const retries = o.maxRetries ?? 2;
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const msgs: ChatMessage[] =
      attempt === 0 || !(lastError instanceof BibleParseError)
        ? messages
        : [...messages.slice(0, -1), { role: "user", content: `${(messages[messages.length - 1] as ChatMessage).content}\n\nYour previous answer was rejected: ${lastError.problems.join("; ")}. Return valid JSON only.` }];
    const res = await o.client.chat({
      model: o.model,
      messages: msgs,
      json: true,
      temperature: 0.2,
      maxTokens: 8000 + reasoningAllowance(resolveEffort(o.reasoningEffort)),
      reasoningEffort: resolveEffort(o.reasoningEffort),
      signal: o.signal,
      tag: attempt === 0 ? "bible" : `bible:retry${attempt}`,
    });
    try {
      return parseBible(res.text);
    } catch (e) {
      lastError = e;
      if (!(e instanceof BibleParseError)) throw e;
    }
  }
  throw lastError instanceof Error ? lastError : new BibleParseError(["unknown error"]);
}
