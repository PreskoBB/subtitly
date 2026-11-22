/**
 * What the window knows about app updates. The updater itself lives in the desktop app (electron-updater, packages/app
 * src/updater.ts); the helper only shows its state in Settings > Updates and passes the person's clicks on.
 */

export type UpdateState =
  /** Nothing happened yet (the first check runs about 30 seconds after the start). */
  | "idle"
  | "checking"
  /** A newer version exists; it is downloaded when no job runs. */
  | "available"
  | "downloading"
  /** Downloaded and checked: it installs when the app quits (or now, with "Restart to update"). */
  | "ready"
  /** The last check found nothing newer. */
  | "none"
  /** The last check or download failed (no connection, the release server answered badly...). */
  | "error";

export interface UpdateStatus {
  /** False in development, in tests and where the app cannot replace itself (not installed, Linux without AppImage). */
  supported: boolean;
  /** Settings > Updates > "Update automatically". */
  auto: boolean;
  /** This app's version. */
  current: string;
  state: UpdateState;
  /** The version that is available, downloading or ready. */
  version?: string;
  /** Download progress, 0-100. */
  percent?: number;
  /** When the last check ended (epoch ms). */
  checkedAt?: number;
  /** "offline" (could not reach the release server) or "failed" (anything else); never a raw message. */
  error?: "offline" | "failed";
  /** "Restart to update" was clicked while a job ran: the update installs as soon as no job runs. */
  waitingForJob?: boolean;
  /** Set once after an update: the version before, the version now and its one-line summary from the changelog. */
  justUpdated?: { from: string; to: string; notes: string };
  /** The yt-dlp copy in use (it updates itself, see helper/src/ytdlp.ts). */
  ytdlp?: { version?: string; updated: boolean; checkedAt?: number };
}

/** The desktop app's side (packages/app): the helper's routes call these. */
export interface UpdatesControl {
  status(): UpdateStatus;
  /** Check now (Settings > "Check now"); downloads what it finds. Resolves when the check (not the download) ended. */
  check(): Promise<UpdateStatus>;
  /** "Restart to update": installs the downloaded version now, or as soon as the running job ends. */
  install(): Promise<UpdateStatus>;
  /** The "Updated to vX" note was seen: do not show it again. */
  seen(): Promise<void>;
  /** "Update automatically" was switched on or off. */
  setAuto(on: boolean): void;
}

/** What the window shows when there is no updater (development, tests, a run without the desktop app). */
export function noUpdates(current: string, auto: boolean): UpdateStatus {
  return { supported: false, auto, current, state: "idle" };
}
