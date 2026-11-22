/** Small formatting helpers for step timings and cost lines (CLI, popup "Details"). */

/** "12.3 s", "2 min 05 s" */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return "n/a";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  const m = Math.floor(s / 60);
  const rest = Math.round(s - m * 60);
  return `${m} min ${String(rest).padStart(2, "0")} s`;
}

/** "$0.0042" (4 decimals under a cent-ish scale, 2 above $1). undefined cost -> "n/a". */
export function formatUsd(usd: number | undefined): string {
  if (usd === undefined || !Number.isFinite(usd)) return "n/a";
  if (usd === 0) return "$0";
  return usd >= 1 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(4)}`;
}

export function formatCount(n: number): string {
  return n.toLocaleString("en-US");
}
