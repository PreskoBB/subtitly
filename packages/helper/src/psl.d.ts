// psl 1.15 ships its types outside its package "exports", so TypeScript does not find them: the part this app uses.
declare module "psl" {
  /** The registrable domain of a host by the public suffix list ("a.b.example.co.uk" -> "example.co.uk"), or null. */
  export function get(domain: string): string | null;
  const psl: { get: typeof get };
  export default psl;
}
