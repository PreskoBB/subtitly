/**
 * Time limits that cannot throw. `AbortSignal.timeout(ms)` only accepts a whole number of milliseconds: a fraction
 * (a limit worked out from the length of a film, 2787.4 s x 400) throws "RangeError ... ERR_OUT_OF_RANGE" at the moment
 * of the call, and Node's timers turn anything over 2^31-1 ms into 1 ms. Every limit that is computed goes through here.
 */
export const MAX_TIMER_MS = 2_147_483_647;

/** A whole number of milliseconds in 1..MAX_TIMER_MS; `fallback` (also made whole) when `ms` is not a usable number. */
export function wholeMs(ms: unknown, fallback = 120_000): number {
  const n = typeof ms === "number" && Number.isFinite(ms) ? ms : fallback;
  return Math.min(MAX_TIMER_MS, Math.max(1, Math.round(n)));
}

/** `AbortSignal.timeout` for any number (fractional, NaN, Infinity, negative, too large). */
export function timeoutSignal(ms: unknown, fallback = 120_000): AbortSignal {
  return AbortSignal.timeout(wholeMs(ms, fallback));
}
