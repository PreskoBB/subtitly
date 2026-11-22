/**
 * The only addresses the app hands to the person's browser: a well-formed http(s) address with a host and without a
 * user name or password. Anything else (file:, javascript:, a custom protocol that would start another program) is
 * refused. Returns the normalised address, or undefined.
 */
export function outsideUrl(url: string): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password || !u.hostname) return undefined;
  return u.toString();
}
