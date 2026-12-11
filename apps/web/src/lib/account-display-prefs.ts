import type { UiDensity } from "./density.js";
import type { UiLocale } from "../i18n/locale.js";

/**
 * ST103: interface language and density follow the account across devices. Three copies exist:
 * the account's saved value (server), this browser's value (local) and the value this browser last
 * agreed with the server on (synced). A three-way merge decides per preference:
 * - the server changed since the last agreement (another device) → this browser takes it;
 * - otherwise this browser changed it (or never saved one) → it is uploaded;
 * so a save refused under Observe is retried later instead of being overwritten.
 */
export interface DisplayPrefs {
  locale?: UiLocale;
  density?: UiDensity;
}

export interface DisplayMerge {
  /** values this browser must adopt */
  apply: DisplayPrefs;
  /** values to save for the account, or null when nothing needs saving */
  upload: DisplayPrefs | null;
}

const FIELDS = ["locale", "density"] as const;
const DEFAULTS: Required<DisplayPrefs> = { locale: "en", density: "comfortable" };

export function mergeDisplayPrefs(input: {
  server: DisplayPrefs | null | undefined;
  local: Required<DisplayPrefs>;
  synced: DisplayPrefs | null;
}): DisplayMerge {
  const server = input.server ?? {};
  const synced = input.synced ?? {};
  const apply: DisplayPrefs = {};
  const upload: DisplayPrefs = {};
  for (const field of FIELDS) {
    const remote = server[field];
    const local = input.local[field];
    if (remote !== undefined && remote !== synced[field]) {
      if (remote !== local) Object.assign(apply, { [field]: remote });
    } else if (remote === undefined) {
      // nothing saved yet: only a deliberate (non-default) browser choice is worth keeping
      if (local !== DEFAULTS[field]) Object.assign(upload, { [field]: local });
    } else if (local !== remote) {
      Object.assign(upload, { [field]: local });
    }
  }
  return { apply, upload: Object.keys(upload).length > 0 ? upload : null };
}

/** The agreement after a merge: what the server has once the upload (if any) succeeded. */
export function nextSynced(server: DisplayPrefs | null | undefined, merge: DisplayMerge, uploaded: boolean): DisplayPrefs {
  return { ...(server ?? {}), ...(uploaded && merge.upload ? merge.upload : {}) };
}

const syncedKey = (userId: string) => `mediarr.display.synced.${userId}`;

export function readSynced(userId: string): DisplayPrefs | null {
  try {
    const raw = localStorage.getItem(syncedKey(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as DisplayPrefs;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function writeSynced(userId: string, value: DisplayPrefs): void {
  try {
    localStorage.setItem(syncedKey(userId), JSON.stringify(value));
  } catch {
    /* private mode: the next load merges again */
  }
}

/**
 * Observe refuses account writes. Without a pause the browser tried to save the same preference on
 * every page load and every attempt failed with 503, so a refusal pauses the automatic upload for a
 * while. A deliberate change (the density picker) still tries right away.
 */
export const REFUSED_UPLOAD_PAUSE_MS = 30 * 60 * 1000;
const refusedKey = (userId: string) => `mediarr.display.refused.${userId}`;

export function uploadPaused(userId: string, now: number = Date.now()): boolean {
  try {
    const until = Number(sessionStorage.getItem(refusedKey(userId)));
    return Number.isFinite(until) && until > now;
  } catch {
    return false;
  }
}

export function pauseUpload(userId: string, now: number = Date.now()): void {
  try {
    sessionStorage.setItem(refusedKey(userId), String(now + REFUSED_UPLOAD_PAUSE_MS));
  } catch {
    /* private mode: the next load tries again */
  }
}

export function resumeUpload(userId: string): void {
  try {
    sessionStorage.removeItem(refusedKey(userId));
  } catch {
    /* nothing stored */
  }
}
