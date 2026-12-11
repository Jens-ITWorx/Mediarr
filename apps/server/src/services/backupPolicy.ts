import { nowIso, type Db } from "@mediarr/database";
import { z } from "zod";

/**
 * ST104: when the daily backup runs and how many are kept. Without a stored policy the historic
 * rule applies unchanged (the newest 14 backups). A stored policy keeps the newest backup of each
 * of the last `keepDaily` days plus the newest backup of each of the last `keepWeekly` ISO weeks.
 * The schedule stays the existing `backup-daily` job-engine schedule; only its next run is aligned
 * to the chosen local time. Offsite targets are untouched.
 */
export const BACKUP_POLICY_KEY = "backup.policy";
export const BACKUP_SCHEDULE_NAME = "backup-daily";
export const LEGACY_KEEP = 14;

export const backupPolicySchema = z.strictObject({
  /** local server time "HH:MM", or null to keep running every 24 hours from the last run */
  time: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .nullable(),
  keepDaily: z.number().int().min(1).max(365),
  keepWeekly: z.number().int().min(0).max(104),
});
export type BackupPolicy = z.infer<typeof backupPolicySchema>;

export async function readBackupPolicy(db: Db): Promise<BackupPolicy | null> {
  const row = await db.selectFrom("app_settings").select("value").where("key", "=", BACKUP_POLICY_KEY).executeTakeFirst();
  if (!row) return null;
  try {
    const parsed = backupPolicySchema.safeParse(JSON.parse(row.value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const localDay = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** ISO week key ("2026-W45") in local time. */
export function isoWeek(date: Date): string {
  // The local calendar date, computed on a UTC clock so DST never shifts the day.
  const day = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const weekday = day.getUTCDay() || 7; // Monday = 1 … Sunday = 7
  day.setUTCDate(day.getUTCDate() + 4 - weekday); // the Thursday of this week decides the year
  const yearStart = Date.UTC(day.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((day.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${day.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** Names of the backups to keep, given backups sorted newest first. */
export function backupsToKeep(backups: readonly { name: string; createdAt: string }[], policy: BackupPolicy | null): Set<string> {
  if (!policy) return new Set(backups.slice(0, LEGACY_KEEP).map((backup) => backup.name));
  const keep = new Set<string>();
  if (backups[0]) keep.add(backups[0].name);
  const days = new Set<string>();
  const weeks = new Set<string>();
  for (const backup of backups) {
    const at = new Date(backup.createdAt);
    if (Number.isNaN(at.getTime())) {
      keep.add(backup.name); // an unreadable date is never a reason to delete
      continue;
    }
    const day = localDay(at);
    if (!days.has(day) && days.size < policy.keepDaily) {
      days.add(day);
      keep.add(backup.name);
    }
    const week = isoWeek(at);
    if (!weeks.has(week) && weeks.size < policy.keepWeekly) {
      weeks.add(week);
      keep.add(backup.name);
    }
  }
  return keep;
}

/** The next local occurrence of "HH:MM" strictly after `now`. */
export function nextRunAt(time: string, now: Date = new Date()): Date {
  const [hours, minutes] = time.split(":").map(Number) as [number, number];
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hours, minutes, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next;
}

/** Point the existing daily backup schedule at the chosen time (no-op without a time). */
export async function alignBackupSchedule(db: Db, policy: BackupPolicy | null, now: Date = new Date()): Promise<string | null> {
  if (!policy?.time) return null;
  const next = nextRunAt(policy.time, now).toISOString();
  await db
    .updateTable("job_schedules")
    .set({ next_run_at: next, updated_at: nowIso() })
    .where("name", "=", BACKUP_SCHEDULE_NAME)
    .execute();
  return next;
}

export async function saveBackupPolicy(db: Db, policy: BackupPolicy, now: Date = new Date()): Promise<{ policy: BackupPolicy; nextRunAt: string | null }> {
  return db.transaction().execute(async (trx) => {
    const text = JSON.stringify(policy);
    const stamp = nowIso();
    await trx
      .insertInto("app_settings")
      .values({ key: BACKUP_POLICY_KEY, value: text, updated_at: stamp })
      .onConflict((conflict) => conflict.column("key").doUpdateSet({ value: text, updated_at: stamp }))
      .execute();
    return { policy, nextRunAt: await alignBackupSchedule(trx, policy, now) };
  });
}

export async function readBackupSchedule(db: Db): Promise<{ nextRunAt: string | null; enabled: boolean } | null> {
  const row = await db
    .selectFrom("job_schedules")
    .select(["next_run_at", "enabled"])
    .where("name", "=", BACKUP_SCHEDULE_NAME)
    .executeTakeFirst();
  return row ? { nextRunAt: row.next_run_at, enabled: row.enabled === 1 } : null;
}
