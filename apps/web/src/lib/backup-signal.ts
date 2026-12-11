import type { VersionResponse } from "@mediarr/contracts";
import { t } from "../i18n/messages.js";
import { formatRelative } from "./format.js";

/**
 * ST105: what the shell's health chip says about backups. Null when they are fine or the server is
 * too old to say. A failed restore drill outranks age: a fresh backup that does not restore is worse.
 */
export function backupSignal(backup: VersionResponse["backup"], now: number = Date.now()): { label: string; detail: string } | null {
  if (!backup) return null;
  if (backup.drillFailed)
    return { label: t("backupSignal.drillFailed"), detail: t("backupSignal.drillFailedDetail") };
  if (!backup.stale) return null;
  if (!backup.newestAt) return { label: t("backupSignal.none"), detail: t("backupSignal.noneDetail") };
  return {
    label: t("backupSignal.stale"),
    detail: t("backupSignal.staleDetail", { when: formatRelative(backup.newestAt, now) }),
  };
}
