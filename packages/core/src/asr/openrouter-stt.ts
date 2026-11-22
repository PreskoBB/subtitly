import { ProviderError } from "../errors.js";
import { OpenRouterHttp, type OpenRouterConfig } from "../openrouter.js";
import type { Usage } from "../types.js";
import type { AsrSegment, AsrWord, TranscribeRequest, Transcriber, Transcript } from "./types.js";

export interface OpenRouterTranscriberConfig extends OpenRouterConfig {
  /**
   * How the audio travels:
   *  - "multipart" (default): `file` part, no base64 inflation, 25 MB cap.
   *  - "json": base64 `input_audio`, same cap on most providers.
   */
  transport?: "multipart" | "json";
  /** Extra fields merged into the request (e.g. `{ provider: { options: {...} } }`). */
  extraBody?: Record<string, unknown>;
}

const MIME: Record<string, string> = {
  ogg: "audio/ogg",
  opus: "audio/ogg",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  flac: "audio/flac",
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  aac: "audio/aac",
  webm: "audio/webm",
};

/** Base64 of raw bytes without Node's Buffer (works in service workers). */
export function toBase64(bytes: Uint8Array): string {
  let bin = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

async function toBytes(audio: Uint8Array | Blob): Promise<Uint8Array> {
  return audio instanceof Uint8Array ? audio : new Uint8Array(await audio.arrayBuffer());
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function strOrNum(v: unknown): string | number | undefined {
  return typeof v === "string" || typeof v === "number" ? v : undefined;
}

/**
 * Normalise an OpenRouter `verbose_json` transcription response. Word times
 * may be top-level `words` or nested in `segments[].words` (OpenAI style);
 * word text may be `word` or `text`; speakers come as `speaker_label` and/or
 * `speaker`.
 */
export function parseTranscriptionResponse(json: unknown, model?: string): Transcript {
  if (json === null || typeof json !== "object") throw new ProviderError("transcription reply is not an object", { retryable: false });
  const j = json as Record<string, unknown>;
  const text = typeof j.text === "string" ? j.text : undefined;
  if (text === undefined) throw new ProviderError("transcription reply has no text field", { retryable: false, body: JSON.stringify(j).slice(0, 200) });

  const segments: AsrSegment[] = [];
  const nestedWords: AsrWord[] = [];
  const rawSegments = Array.isArray(j.segments) ? (j.segments as unknown[]) : [];
  rawSegments.forEach((s, i) => {
    if (s === null || typeof s !== "object") return;
    const seg = s as Record<string, unknown>;
    const start = num(seg.start);
    const end = num(seg.end);
    if (start === undefined || end === undefined) return;
    const out: AsrSegment = { id: num(seg.id) ?? i, start, end, text: typeof seg.text === "string" ? seg.text : "" };
    const sp = strOrNum(seg.speaker);
    if (sp !== undefined) out.speaker = sp;
    if (typeof seg.speaker_label === "string") out.speakerLabel = seg.speaker_label;
    segments.push(out);
    if (Array.isArray(seg.words)) nestedWords.push(...parseWords(seg.words));
  });

  const topWords = Array.isArray(j.words) ? parseWords(j.words) : [];
  const words = topWords.length > 0 ? topWords : nestedWords;

  const transcript: Transcript = { text, words, segments };
  if (typeof j.language === "string") transcript.language = j.language;
  const duration = num(j.duration);
  if (duration !== undefined) transcript.durationSec = duration;
  if (model) transcript.model = model;

  const u = j.usage && typeof j.usage === "object" ? (j.usage as Record<string, unknown>) : undefined;
  if (u) {
    const usage: Usage = {
      promptTokens: num(u.input_tokens) ?? 0,
      completionTokens: num(u.output_tokens) ?? 0,
      totalTokens: num(u.total_tokens) ?? (num(u.input_tokens) ?? 0) + (num(u.output_tokens) ?? 0),
    };
    const cost = num(u.cost);
    if (cost !== undefined) usage.costUsd = cost;
    const secs = num(u.seconds);
    if (secs !== undefined) usage.audioSeconds = secs;
    transcript.usage = usage;
  }
  return transcript;
}

function parseWords(raw: unknown[]): AsrWord[] {
  const out: AsrWord[] = [];
  for (const w of raw) {
    if (w === null || typeof w !== "object") continue;
    const o = w as Record<string, unknown>;
    const word = typeof o.word === "string" ? o.word : typeof o.text === "string" ? o.text : undefined;
    const start = num(o.start);
    const end = num(o.end);
    if (word === undefined || start === undefined || end === undefined) continue;
    const aw: AsrWord = { word, start, end };
    const sp = strOrNum(o.speaker);
    if (sp !== undefined) aw.speaker = sp;
    if (typeof o.speaker_label === "string") aw.speakerLabel = o.speaker_label;
    const conf = num(o.confidence);
    if (conf !== undefined) aw.confidence = conf;
    if (o.type === "audio_event") aw.type = "audio_event";
    out.push(aw);
  }
  return out;
}

/**
 * Speech-to-text through OpenRouter:
 * POST /audio/transcriptions with response_format=verbose_json and
 * timestamp_granularities [word, segment]; `diarize` optional.
 * https://openrouter.ai/docs/api/api-reference/stt/create-transcription
 */
export class OpenRouterTranscriber implements Transcriber {
  private readonly http: OpenRouterHttp;

  constructor(private readonly config: OpenRouterTranscriberConfig) {
    // transcription of a 30-minute chunk can take a while; give it more room than a chat call
    this.http = new OpenRouterHttp({ timeoutMs: 180_000, ...config });
  }

  /** JSON-transport body (base64 audio). Exposed for tests. */
  buildJsonBody(req: TranscribeRequest, bytes: Uint8Array): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: req.model,
      input_audio: { data: toBase64(bytes), format: req.format },
      response_format: "verbose_json",
      timestamp_granularities: ["word", "segment"],
    };
    if (req.language) body.language = req.language;
    if (req.diarize) body.diarize = true;
    if (req.keyterms?.length) body.keyterms = req.keyterms;
    if (req.temperature !== undefined) body.temperature = req.temperature;
    return this.config.extraBody ? { ...body, ...this.config.extraBody } : body;
  }

  /** Multipart-transport form. Exposed for tests. */
  buildForm(req: TranscribeRequest, bytes: Uint8Array): FormData {
    const form = new FormData();
    form.append("model", req.model);
    const mime = MIME[req.format.toLowerCase()] ?? "application/octet-stream";
    form.append("file", new Blob([bytes as BlobPart], { type: mime }), `audio.${req.format}`);
    form.append("response_format", "verbose_json");
    form.append("timestamp_granularities[]", "word");
    form.append("timestamp_granularities[]", "segment");
    if (req.language) form.append("language", req.language);
    if (req.diarize) form.append("diarize", "true");
    for (const k of req.keyterms ?? []) form.append("keyterms[]", k);
    if (req.temperature !== undefined) form.append("temperature", String(req.temperature));
    for (const [k, v] of Object.entries(this.config.extraBody ?? {})) {
      form.append(k, typeof v === "string" ? v : JSON.stringify(v));
    }
    return form;
  }

  async transcribe(req: TranscribeRequest): Promise<Transcript> {
    const bytes = await toBytes(req.audio);
    const transport = this.config.transport ?? "multipart";
    // the time limit grows with the audio: a 90-minute request is one long call, not a hung one
    // audio lengths are fractional (2787.4 s): AbortSignal.timeout only takes whole milliseconds
    const timeoutMs = Math.round(Math.max(this.config.timeoutMs ?? 180_000, req.durationSec ? 120_000 + req.durationSec * 400 : 0));
    const json = await this.http.postJson(
      "/audio/transcriptions",
      transport === "json" ? { json: this.buildJsonBody(req, bytes) } : { form: this.buildForm(req, bytes) },
      req.signal,
      timeoutMs,
    );
    return parseTranscriptionResponse(json, req.model);
  }
}
