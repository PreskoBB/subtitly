import { endsSentence } from "../postprocess/stopwords.js";
import type { Word } from "../types.js";

/**
 * Diarization noise: a speaker label that flips for a word or two and flips back ("A A A b A A") is almost
 * never a real speaker change, and acting on it splits one sentence into several flashing cues.
 *
 *  - a run of at most two words between two runs of the same other speaker is relabelled;
 *  - so is a run of at most five words when the run before it did not finish its sentence (a flip in the
 *    middle of a sentence);
 *  - but a short run that starts a new sentence and ends it ("Yes." after "Where were you?") is a reply of
 *    its own and stays.
 *
 * A short run between two DIFFERENT speakers is left alone: that can be a real reply, and the cue builder
 * puts it in a two-speaker dash cue when it is too short to stand alone.
 * Words are expected sorted by start time. Returns new word objects; the input is not touched.
 */
export function smoothSpeakers(words: readonly Word[]): Word[] {
  const out = words.map((w) => ({ ...w }));
  if (out.length < 3 || out.every((w) => w.speaker === undefined)) return out;
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    const runs = speakerRuns(out);
    for (let k = 1; k < runs.length - 1; k++) {
      const prev = runs[k - 1] as Run;
      const run = runs[k] as Run;
      const next = runs[k + 1] as Run;
      if (prev.speaker !== next.speaker || run.speaker === prev.speaker) continue;
      const count = run.to - run.from;
      const midSentence = !endsSentence((out[run.from - 1] as Word).text);
      // a short run that starts a new sentence and finishes it ("Yes." / "What?") is a reply of its own, not noise
      const wholeReply = !midSentence && endsSentence((out[run.to - 1] as Word).text);
      if (!wholeReply && (count <= 2 || (count <= 5 && midSentence))) {
        for (let i = run.from; i < run.to; i++) {
          const w = out[i] as Word;
          if (prev.speaker === undefined) delete w.speaker;
          else w.speaker = prev.speaker;
        }
        changed = true;
      }
    }
    if (!changed) break;
  }
  return out;
}

interface Run {
  speaker: string | undefined;
  from: number;
  to: number;
}

function speakerRuns(words: readonly Word[]): Run[] {
  const runs: Run[] = [];
  for (let i = 0; i < words.length; i++) {
    const sp = (words[i] as Word).speaker;
    const last = runs[runs.length - 1];
    if (last && last.speaker === sp) last.to = i + 1;
    else runs.push({ speaker: sp, from: i, to: i + 1 });
  }
  return runs;
}
