/**
 * Audit D2b — the reviewed DENY_ALL maintenance allowlist (job half of the Observe exemption
 * inventory; the route half lives in plugins/effectGuard.ts).
 *
 * Under Observe/deny-all every non-read effect is denied. That also starved Mediarr's own
 * bookkeeping: expired sessions and aged job/event/lease history were never pruned, so the database
 * grew without bound for exactly as long as the operator was observing. The `MAINTENANCE` effect
 * class exists for that bookkeeping only, and it is still default-closed under DENY_ALL: an op is
 * granted there ONLY when it appears below with a reviewed rationale. An unlisted MAINTENANCE op is
 * denied under DENY_ALL exactly like DB_MUTATE.
 *
 * Admission criteria for an entry (reviewed): the work deletes or rewrites Mediarr's OWN database
 * rows that are already inert (expired, released, terminal and aged past a retention window); it
 * touches no media file, no filesystem path, no download client, indexer or other external system;
 * and it never changes library truth, monitoring, acquisition state or configuration.
 *
 * Owner-approved data-protection exception (DECISION_LOG 2026-11-11): the daily database backup writes
 * one snapshot file under Mediarr's own `<dataDir>/backups` and removes that directory's older
 * snapshots by the backup retention rule. It touches no media file and no library or download path;
 * its offsite upload is authorized separately as EXTERNAL_MUTATION and stays denied under DENY_ALL.
 *
 * Owner-approved telemetry exception (DECISION_LOG 2026-11-11, "Internal telemetry under Observe"):
 * the free-space sampler reads filesystem capacity (statfs, no file content) of the registered
 * library roots and inserts one row per root into Mediarr's own `storage_capacity_samples` table.
 *
 * Owner-approved library observation (DECISION_LOG 2026-11-12): the library integrity scan reads the
 * registered library folders and records only what it observed in Mediarr's own database: a file's
 * recorded device number (for a provably unchanged file), missing-file markers, library ownership
 * records and its own report. It opens no download, moves, renames or deletes no file and contacts
 * no external system. Its optional "unmonitor deleted" step asks for DB_MUTATE separately and so
 * stays denied under DENY_ALL: monitoring is never changed while observing.
 */
export interface DenyAllMaintenanceExemption {
  /** The exact guard op (`job:<type>`, `enqueue:<type>` or `route:<name>`). */
  op: string;
  rationale: string;
}

const SESSIONS =
  "deletes expired session rows only (expires_at <= now); no media, filesystem or external effect";
const RETENTION =
  "bounded deletion of Mediarr's own aged bookkeeping rows (events, decision snapshots, search attempts, delivered/dead outbox, terminal jobs, released leases, lapsed lockouts, expired challenges, already-purged recycle rows); never deletes a file";

const BACKUP =
  "owner-approved data protection: one database snapshot written under Mediarr's own data directory, older snapshots there pruned by the backup retention rule; no media, library or download path; the offsite upload is authorized separately and stays denied under DENY_ALL";

const STORAGE_SAMPLE =
  "owner-approved telemetry: statfs of each registered library root (capacity only, no file content or listing) and one row per root in Mediarr's own storage_capacity_samples table; no media, download or external effect";

const LIBRARY_SCAN =
  "owner-approved library observation: reads the registered library folders and records observed truth in Mediarr's own database only (device numbers of provably unchanged files and of folders proven renumbered, the recorded identity of a file rewritten in place, missing markers, ownership records, its report); no media file, download client or external system is touched, and its unmonitor step stays separately denied";

export const DENY_ALL_MAINTENANCE_INVENTORY: readonly DenyAllMaintenanceExemption[] = [
  { op: "enqueue:storage.sample", rationale: STORAGE_SAMPLE },
  { op: "job:storage.sample", rationale: STORAGE_SAMPLE },
  { op: "enqueue:library.integrity", rationale: LIBRARY_SCAN },
  { op: "job:library.integrity", rationale: LIBRARY_SCAN },
  { op: "enqueue:backup.create", rationale: BACKUP },
  { op: "job:backup.create", rationale: BACKUP },
  { op: "enqueue:sessions.cleanup", rationale: SESSIONS },
  { op: "job:sessions.cleanup", rationale: SESSIONS },
  { op: "enqueue:retention.prune", rationale: RETENTION },
  { op: "job:retention.prune", rationale: RETENTION },
  { op: "route:system.retention.prune", rationale: RETENTION },
];

const REVIEWED = new Set(DENY_ALL_MAINTENANCE_INVENTORY.map((entry) => entry.op));

/** True only for an op on the reviewed maintenance allowlist. */
export function isReviewedMaintenanceOp(op: string): boolean {
  return REVIEWED.has(op);
}
