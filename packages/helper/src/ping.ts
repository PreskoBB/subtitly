/** Is a Subtitly helper already answering on this port? */
export async function pingHelper(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(1500) });
    const j = (await res.json()) as { app?: string };
    return j.app === "subtitly";
  } catch {
    return false;
  }
}
