export const BIN_DIR: string;
export const ASSETS: Record<string, { asset: string; out: string }>;
export function releaseBase(version?: string): string;
export function parseSums(text: string): Map<string, string>;
export function sha256File(path: string): Promise<string>;
export function fetchYtdlp(o?: { platform?: string; version?: string; dir?: string; log?: (line: string) => void; verifySums?: (sums: Uint8Array, signature: Uint8Array) => Promise<boolean> }): Promise<{ file: string; sha256: string; bytes: number; downloaded: boolean }>;
