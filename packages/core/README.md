# @subtitly/core

The subtitle engine behind Subtitly. TypeScript, ESM, strict mode. The package root is a **pure pipeline with
no Node APIs**, so it runs in a browser-extension service worker and in Node; everything that needs files,
ffmpeg or a terminal lives under `src/node/` and is exported separately as `@subtitly/core/node`. The
build checks this: `tsconfig.pure.json` compiles everything outside `src/node/` with no Node typings, so
an accidental `import "node:fs"` fails `npm run build`.

```
npm install            # at the repo root (npm cache is on F: via .npmrc)
npm run build          # pure-type-check + tsc -> packages/core/dist
npm test               # vitest, no network (it spawns local ffmpeg and the built CLI)
npx subtitly --help   # dev CLI (needs the build)
```

## Modules

**Formats** (`formats/`). `parseSrt` / `parseVtt` / `parseSubtitles` are tolerant: BOM, CRLF or CR, missing
blank lines between cues, missing or wrong index numbers, `.` or `,` in timecodes, WebVTT headers / `NOTE` /
`STYLE` blocks / cue identifiers / settings, `<v Name>` voice tags (become `cue.speaker`), entities, ASS
override tags such as `{\an8}`, and arbitrary HTML-ish tags (only balanced `<i> <b> <u>` survive). `writeSrt` /
`writeVtt` round-trip. `decodeSubtitleBytes` handles UTF-8, UTF-16 and windows-1251 (Bulgarian sites).
A `Cue` is `{ id, start, end, text, speaker? }` in milliseconds; two-speaker dash cues also carry `speakers[]`.

**Cue builder** (`cues/`). `buildCues(words, opts)` turns word timestamps (+ optional speaker labels) into cues:
speaker turns, then sentences (terminal punctuation or a pause), then a dynamic programme that cuts sentences
that do not fit one cue (2 lines x 42 chars, 1-7 s, 17 cps) at the cheapest places: after punctuation, at
pauses, before conjunctions, never after a dangling preposition/article. A second dynamic program then groups those
sentences into cues: a sentence stays whole when it can be read in the time it is spoken; one that is too short or too
fast is joined to its neighbour (same speaker), or to the other speaker's reply as a two-speaker dash cue (`- A\n- B`),
whichever reads better; a last pass joins neighbours that are still over the reading speed when the result fits 2 x 42
characters and 7 s. Speaker labels that flip for a word or two inside a sentence are ignored (diarization noise); a short
reply that is a whole sentence ("Yes.") is kept. Stray punctuation tokens ride on the word before them, and no cue is ever
zero-length. Text is wrapped by the same line breaker the post-processor uses (strict mode: never over 42), then timing is
normalised. On the 92-minute test film this is 2,378 cues with a median of 1.9 s (the first version: 3,550 cues, median
1.06 s, 41% under one second, 51 of zero length).

**Post-processor** (`postprocess/`). For translated cues, ids and count stay 1:1. `postProcessCues` strips stray
tags, lays text out with `formatCueText` (balanced, slightly bottom-heavy lines; never ends a line on a Bulgarian
or English preposition, conjunction, article or particle where a clean layout exists; dialogue dashes and `♪`
lines kept), and `normalizeTiming` extends too-short / too-fast cues into the gap that follows them without
touching the next cue and keeps an 80 ms minimum gap. It cannot invent time that is not there: back-to-back
cues (most YouTube captions) stay back-to-back. `lintCues` hard-checks lines, length, cps, overlaps (used by tests
and the bake-off).

**Translation** (`translate/`). Model-agnostic: anything with `chat(req) -> {text, usage}` is a `ChatClient`;
`OpenRouterChatClient` is the real one (retries 5xx, hands every 429 straight to the scheduler with its Retry-After,
scrubs the key from errors, asks for `usage.include` so `usage.cost` is the real cost). `translateCues` runs the
**bible** ("story notes") pass (one call over the full text, low thinking: summary, characters with gender and
target-script names, **every automatic speaker label of every audio chunk mapped to a character** from sample lines,
ти/Вие relationships, glossary; strict parser), then **batches** of about 120 cues with 10 read-only context cues per
side and the bible in the system prompt. A batch must return JSON with exactly the requested ids; a bad reply is
retried with the reason in the prompt, then the batch is halved. Every cue carries a **character budget** (`max`: the
time it can be on screen x the reading speed, default 17 cps, at most 2 x 42) and the prompt asks to condense to fit;
a cue that comes back more than 30% over gets one **shorten** call of its own. Every call is recorded in a `UsageTracker`
(tag, model, ms, tokens, cost).

*Rate limits never fail a job.* Calls go through `RateLimitedChatClient` (`translate/scheduler.ts`): six at a time to
start, on a 429 the parallel calls are halved, **every** call pauses for the Retry-After (or an exponential back-off with
jitter), the same call is sent again, the requests-per-minute ceiling is learned from the provider's own words ("limited
to 20 requests per minute") and kept, and the calls creep back up after a streak of good ones. (`GET /api/v1/key` reports
`rate_limit: -1, deprecated`, so there is nothing to read the limit from up front; `fetchKeyRateLimit` uses it when a
key does state one.)

*Finished work is never lost.* The story notes and every finished batch are saved to a `TranslateCheckpoint` (the Node
side keeps them as files, `FileCheckpoint`), each with a fingerprint of what produced it; `resume` reuses them without
paying again (`--resume` in the CLI; the desktop app does it automatically, per video, language and model). If a batch
fails for good, the batches already running finish and are saved first.

*Listening and translating at once* (`film.ts`, `translateSpeech`): the first audio chunk (about 5 minutes) is heard
first; the moment its words exist, quick story notes and its translation start while the rest is still being heard, and
the full pass then sends only the cues that are left (`reuseEarly`), with the quick notes' name renderings kept.

**ASR plumbing** (`asr/`). `planChunks` makes a ~5-minute first chunk, then the fewest chunks that fit the length and
size limits (at 24 kbps Opus 2 hours are about 22 MB: the rest of a film is normally ONE request, so every speaker keeps
one label), every cut snapped to a silence. A request's time limit grows with its audio length. `OpenRouterTranscriber` posts to `/audio/transcriptions` with
`response_format: verbose_json`, `timestamp_granularities: [word, segment]`, optional `diarize`/`keyterms`
(multipart by default, base64 JSON optional). `transcribeChunks` runs chunks in parallel, drops `diarize` if the model
answers 400 about it, and `mergeTranscripts` offsets timestamps and namespaces speaker labels per chunk
(`c0:speaker_1`), which is why the bible maps speaker ids to characters.

**Node layer** (`node/`). `prepareAudio` is one ffmpeg pass: mono 16 kHz Opus (24 kbps for speech recognition) plus `silencedetect`;
`cutAudioChunk` slices the Opus without re-encoding. `probeMedia`, `listSubtitleTracks`, `extractSubtitleTrack`
(ffprobe/ffmpeg; bitmap tracks are flagged, not extracted), `findSidecarSubtitles` (`name.bg.srt`, `Subs/`
folders, language from the file name), `contentHash` (size + 3 x 1 MiB samples), `openSubtitlesHash`,
`cacheKey`, `FileCache` (explicit directory, no hidden default), `loadOpenRouterKey` (`--key-file`, then
`OPENROUTER_API_KEY`, then `secrets/openrouter-key.txt` found upwards; it reports where the key came from, never the
key) and `transcribeMedia` (the whole media -> cues path).

**i18n** (`i18n.ts`). One string table, `en` and `bg`, `t(key, params)`; English by default, the type system
forces both tables to stay complete. The subtitle target language is a separate setting.

## CLI

```
subtitly translate film.en.srt --to bg --model openai/gpt-6-luna      # writes film.bg.srt (add --resume to continue a stopped run)
subtitly transcribe film.mkv --asr-model elevenlabs/scribe-v2 --to bg --model openai/gpt-6-luna
subtitly translate film.en.srt --dry-run --show-prompt                # plan + first prompt, no key, no cost
subtitly tracks film.mkv | convert a.srt a.vtt | fix a.srt --lang bg
```

Each run prints per-step wall time, tokens and the **real cost** OpenRouter reports, and `--report run.json` saves
everything (calls, bible, lint issues, warnings) for the bake-off. `transcribe --words-json w.json` stores the timed
words and `--from-words w.json` re-runs cue building and translation without paying for ASR again.

Environment: `OPENROUTER_API_KEY`, `FFMPEG_PATH` / `FFPROBE_PATH`, `SUBTITLY_WORK_DIR` (temporary audio, about 30 MB for a 2 h film;
defaults to `./.subtitly-work` and is emptied after each run), `SUBTITLY_LANG` (`bg` for Bulgarian CLI messages).

## Known limits

- Nothing here has been run against the real OpenRouter API yet (no key during the build). The request shapes follow
  the published reference and are unit-tested against mocked `fetch`; Phase 0 must confirm `verbose_json` + `diarize`
  on Scribe v2 and the per-request time limit (see PROGRESS.md).
- The line breaker may exceed 42 characters by up to 2 on translated text when that is the only way to avoid ending
  a line on a preposition; the cue builder never does.
- Italics are not sent to the translator (tags are stripped from the prompt), so `<i>` from the source is not restored.
