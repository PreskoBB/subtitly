export const FFMPEG_DIR: string;
export const FFMPEG: { version: string; tag: string; upstream: string; archives: { win32: { name: string; sha256: string }; linux: { name: string; sha256: string } }; source: { name: string; sha256: string }; info: { name: string; sha256: string } };
export function sha256File(path: string): Promise<string>;
export function fetchPinned(file: { name: string; sha256: string }, dir: string, log?: (line: string) => void): Promise<string>;
export function bundledFfmpeg(platform?: string, dir?: string): { ffmpeg: string; ffprobe: string; version: string } | undefined;
export function fetchFfmpeg(o?: { platform?: string; dir?: string; log?: (line: string) => void }): Promise<{ dir: string; ffmpeg: string; ffprobe: string; version: string; fetched: boolean }>;
