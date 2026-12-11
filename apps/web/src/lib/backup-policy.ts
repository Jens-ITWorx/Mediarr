/**
 * ST104: the daily backup's time and retention as an editable setting. Without a stored policy the
 * server keeps its historic rule (the newest 14 backups, every 24 hours from the last run).
 */
export interface BackupPolicy {
  time: string | null;
  keepDaily: number;
  keepWeekly: number;
}

export interface BackupPolicyView {
  policy: BackupPolicy | null;
  legacyKeep: number;
  schedule: { nextRunAt: string | null; enabled: boolean } | null;
}

export interface BackupPolicyDraft {
  time: string;
  keepDaily: string;
  keepWeekly: string;
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const isPolicy = (value: unknown): value is BackupPolicy => {
  if (!value || typeof value !== "object") return false;
  const raw = value as Record<string, unknown>;
  return (
    (raw.time === null || (typeof raw.time === "string" && TIME.test(raw.time))) &&
    Number.isInteger(raw.keepDaily) &&
    Number.isInteger(raw.keepWeekly)
  );
};

export function parseBackupPolicyView(value: unknown): BackupPolicyView | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (raw.policy !== null && !isPolicy(raw.policy)) return null;
  if (typeof raw.legacyKeep !== "number") return null;
  const schedule = raw.schedule as Record<string, unknown> | null;
  if (
    schedule !== null &&
    (!schedule || typeof schedule.enabled !== "boolean" || (schedule.nextRunAt !== null && typeof schedule.nextRunAt !== "string"))
  )
    return null;
  return {
    policy: raw.policy as BackupPolicy | null,
    legacyKeep: raw.legacyKeep,
    schedule: schedule ? { nextRunAt: schedule.nextRunAt as string | null, enabled: schedule.enabled as boolean } : null,
  };
}

export function draftFromPolicy(view: BackupPolicyView): BackupPolicyDraft {
  return view.policy
    ? { time: view.policy.time ?? "", keepDaily: String(view.policy.keepDaily), keepWeekly: String(view.policy.keepWeekly) }
    : { time: "", keepDaily: String(view.legacyKeep), keepWeekly: "0" };
}

/** The policy to save, or the message-key suffix of the first problem. */
export function policyFromDraft(draft: BackupPolicyDraft): { ok: true; policy: BackupPolicy } | { ok: false; problem: "time" | "daily" | "weekly" } {
  const time = draft.time.trim();
  if (time && !TIME.test(time)) return { ok: false, problem: "time" };
  const daily = Number(draft.keepDaily.trim());
  if (!/^\d+$/.test(draft.keepDaily.trim()) || daily < 1 || daily > 365) return { ok: false, problem: "daily" };
  const weekly = Number(draft.keepWeekly.trim());
  if (!/^\d+$/.test(draft.keepWeekly.trim()) || weekly > 104) return { ok: false, problem: "weekly" };
  return { ok: true, policy: { time: time || null, keepDaily: daily, keepWeekly: weekly } };
}
