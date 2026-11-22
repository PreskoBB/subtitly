export class JsonExtractError extends Error {
  constructor(message: string, readonly sample: string) {
    super(message);
    this.name = "JsonExtractError";
  }
}

/**
 * Pull a JSON value out of a model reply: tolerates ```json fences, leading or
 * trailing commentary and trailing commas. Throws JsonExtractError when nothing
 * parseable is found.
 */
export function extractJson(text: string): unknown {
  const src = text.trim();
  const attempts: string[] = [src];
  const fenced = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(src);
  if (fenced?.[1]) attempts.push(fenced[1].trim());
  const first = src.indexOf("{");
  const last = src.lastIndexOf("}");
  if (first !== -1 && last > first) attempts.push(src.slice(first, last + 1));
  const firstArr = src.indexOf("[");
  const lastArr = src.lastIndexOf("]");
  if (firstArr !== -1 && lastArr > firstArr && (first === -1 || firstArr < first)) attempts.push(src.slice(firstArr, lastArr + 1));
  for (const a of attempts) {
    try {
      return JSON.parse(a);
    } catch {
      /* try the next shape */
    }
    try {
      return JSON.parse(a.replace(/,\s*([}\]])/g, "$1"));
    } catch {
      /* try the next shape */
    }
  }
  throw new JsonExtractError("reply is not valid JSON", src.slice(0, 200));
}
