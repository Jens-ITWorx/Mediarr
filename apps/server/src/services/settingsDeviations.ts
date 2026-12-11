import type { Db } from "@mediarr/database";
import { DEFAULT_TEMPLATES } from "@mediarr/naming";
import { LEGACY_KEEP, readBackupPolicy } from "./backupPolicy.js";
import { readBandwidthSchedule } from "./bandwidthSchedule.js";
import { MfaPolicyService } from "./mfaPolicy.js";
import { MfaRemotePolicyService } from "./mfaRemotePolicy.js";

/**
 * ST007/ST008 — settings that differ from what Mediarr ships with. Only settings with a real,
 * shipped default are compared; a section without one is not "unchanged", it is simply not
 * covered, and the response says which sections are covered so the UI never implies otherwise.
 */
export interface SettingDeviation {
  section: "media-management" | "users-security" | "backup-restore" | "download-clients";
  /** stable field key, e.g. "naming.movieFile" */
  key: string;
  current: string;
  standard: string;
}

export const DEVIATION_SECTIONS: readonly SettingDeviation["section"][] = [
  "media-management",
  "users-security",
  "backup-restore",
  "download-clients",
];

export async function readSettingsDeviations(db: Db): Promise<{ deviations: SettingDeviation[]; covered: readonly string[] }> {
  const deviations: SettingDeviation[] = [];

  // media management: naming templates with a stored value other than the shipped template
  const overrides = await db.selectFrom("app_settings").select(["key", "value"]).where("key", "like", "naming.%").execute();
  const defaults = DEFAULT_TEMPLATES as Readonly<Record<string, string>>;
  for (const row of overrides) {
    const name = row.key.slice("naming.".length);
    if (!Object.hasOwn(defaults, name) || row.value === defaults[name]) continue;
    deviations.push({ section: "media-management", key: row.key, current: row.value, standard: defaults[name]! });
  }

  // users & security: MFA enforcement (shipped: optional) and the outside-LAN rule (shipped: on since ST096)
  const mfa = await new MfaPolicyService(db).get();
  if (mfa !== "optional") deviations.push({ section: "users-security", key: "auth.mfaEnforcement", current: mfa, standard: "optional" });
  if (!(await new MfaRemotePolicyService(db).get()))
    deviations.push({ section: "users-security", key: "auth.mfaRequiredOutsideLan", current: "false", standard: "true" });

  // backups: shipped behaviour keeps the last 14 backups, no fixed time, no weekly copies
  const backup = await readBackupPolicy(db);
  if (backup) {
    if (backup.time !== null) deviations.push({ section: "backup-restore", key: "backup.time", current: backup.time, standard: "" });
    if (backup.keepDaily !== LEGACY_KEEP)
      deviations.push({ section: "backup-restore", key: "backup.keepDaily", current: String(backup.keepDaily), standard: String(LEGACY_KEEP) });
    if (backup.keepWeekly !== 0)
      deviations.push({ section: "backup-restore", key: "backup.keepWeekly", current: String(backup.keepWeekly), standard: "0" });
  }

  // download clients: a bandwidth schedule (shipped: none, the client runs unlimited)
  const clients = await db.selectFrom("download_clients").select(["id", "name"]).orderBy("name").execute();
  for (const client of clients) {
    const schedule = await readBandwidthSchedule(db, client.id);
    if (schedule.windows.length > 0)
      deviations.push({
        section: "download-clients",
        key: `bandwidth.${client.id}`,
        current: client.name,
        standard: "",
      });
  }
  return { deviations, covered: DEVIATION_SECTIONS };
}
