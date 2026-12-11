import type { SessionResponse } from "@mediarr/contracts";
import { api, ApiRequestError } from "./api.js";
import { readUiDensity, storeUiDensity } from "./density.js";
import { readUiLocale, setUiLocale } from "../i18n/locale.js";
import {
  mergeDisplayPrefs,
  nextSynced,
  pauseUpload,
  readSynced,
  resumeUpload,
  uploadPaused,
  writeSynced,
  type DisplayPrefs,
} from "./account-display-prefs.js";

/**
 * ST103: applies the account's saved language and density to this browser and saves this
 * browser's own changes for the account. Runs once per distinct session value; failures (Observe,
 * offline) leave the browser choice in place and are retried on a later session read.
 */
let lastHandled = "";
let lastUserId: string | null = null;
let lastServer: DisplayPrefs | null = null;

const refusedByObserve = (error: unknown) =>
  error instanceof ApiRequestError && error.status === 503 && error.apiError.code === "EFFECT_DENIED";

const save = async (userId: string, patch: DisplayPrefs) => {
  try {
    const saved = await api<{ display: DisplayPrefs }>("/account/display-preferences", {
      method: "PUT",
      body: JSON.stringify(patch),
    });
    resumeUpload(userId);
    return saved;
  } catch (error) {
    if (refusedByObserve(error)) pauseUpload(userId);
    throw error;
  }
};

export async function syncDisplayPrefs(session: SessionResponse | null | undefined): Promise<void> {
  const userId = session?.user?.id;
  // an older server without the field: nothing to follow, nothing to save
  if (!userId || !session?.preferences || !("display" in session.preferences)) return;
  const server = (session.preferences.display ?? null) as DisplayPrefs | null;
  const key = JSON.stringify([userId, server]);
  if (key === lastHandled) return;
  lastHandled = key;
  lastUserId = userId;
  lastServer = server;
  const merge = mergeDisplayPrefs({
    server,
    local: { locale: readUiLocale(), density: readUiDensity() },
    synced: readSynced(userId),
  });
  let uploaded = false;
  if (merge.upload && !uploadPaused(userId)) {
    try {
      const saved = await save(userId, merge.upload);
      lastServer = saved.display;
      uploaded = true;
    } catch {
      /* kept in this browser; retried on a later session read */
    }
  }
  writeSynced(userId, nextSynced(server, merge, uploaded));
  if (merge.apply.density) storeUiDensity(merge.apply.density);
  // last: a language change reloads the page
  if (merge.apply.locale && merge.apply.locale !== readUiLocale()) setUiLocale(merge.apply.locale);
}

/** Saves one changed preference right away (the density picker), best effort. */
export async function pushDisplayPref(patch: DisplayPrefs): Promise<void> {
  const userId = lastUserId;
  if (!userId) return;
  try {
    const saved = await save(userId, patch);
    lastServer = saved.display;
    writeSynced(userId, { ...(lastServer ?? {}) });
    lastHandled = JSON.stringify([userId, lastServer]);
  } catch {
    /* the next session read uploads it */
  }
}
