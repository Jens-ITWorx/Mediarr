import { nowIso, type Db } from "@mediarr/database";
import { cachedSetting, invalidateCachedSetting } from "./settingCache.js";

/**
 * ST124: the address notification links point at, set in the UI. It is used for links in
 * messages only: sign-in, passkeys and OIDC keep MEDIARR_PUBLIC_URL. Empty means "not set", and
 * then MEDIARR_PUBLIC_URL (if any) is used, as before; Mediarr exposes nothing by itself.
 */
export const NOTIFICATION_PUBLIC_URL_KEY = "notifications.publicUrl";

/** An http(s) origin plus optional path, without credentials, query or fragment; null if invalid. */
export function normalizeNotificationPublicUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export async function readNotificationPublicUrl(db: Db): Promise<string | null> {
  const value = await cachedSetting(db, NOTIFICATION_PUBLIC_URL_KEY);
  return value ? normalizeNotificationPublicUrl(value) : null;
}

/** The base for links in messages: the UI setting first, then the deployment's public URL. */
export async function notificationLinkBase(db: Db, deploymentPublicUrl: string | null | undefined): Promise<string | null> {
  return (await readNotificationPublicUrl(db)) ?? deploymentPublicUrl ?? null;
}

export async function writeNotificationPublicUrl(db: Db, value: string | null): Promise<void> {
  if (value === null) {
    await db.deleteFrom("app_settings").where("key", "=", NOTIFICATION_PUBLIC_URL_KEY).execute();
  } else {
    const now = nowIso();
    await db
      .insertInto("app_settings")
      .values({ key: NOTIFICATION_PUBLIC_URL_KEY, value, updated_at: now })
      .onConflict((conflict) => conflict.column("key").doUpdateSet({ value, updated_at: now }))
      .execute();
  }
  invalidateCachedSetting(NOTIFICATION_PUBLIC_URL_KEY);
}
