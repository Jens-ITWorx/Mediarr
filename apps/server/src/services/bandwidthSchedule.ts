import { applicationMessage } from "@mediarr/contracts/api-messages";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import type { DownloadClientAdapter, TransferLimits } from "@mediarr/download-clients";
import type { DownloadClientsTable } from "@mediarr/database";
import type { EffectCapability } from "@mediarr/effects";

/**
 * Bandwidth windows (master TODO 163): per download client, time windows (local server time) with
 * download/upload limits in KiB/s. Outside every window the client runs unlimited. The schedule is
 * applied by the `clients.bandwidth` job through the EXTERNAL_MUTATION gate, so Observe and
 * deny-all withhold it like any other client change.
 */
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
// qBittorrent/libtorrent keep the global limit in a 32-bit int of bytes per second.
export const MAX_KIBPS = 2_097_151;
/** ST060: 7 days × a few separate runs per day fits; the list editor still adds one at a time. */
export const MAX_BANDWIDTH_WINDOWS = 48;
const kib = z.number().int().min(1).max(MAX_KIBPS).nullable();

export const bandwidthScheduleSchema = z
  .object({
    version: z.literal(1),
    windows: z
      .array(
        z
          .object({
            start: z.string().regex(TIME),
            end: z.string().regex(TIME),
            downloadKiBps: kib,
            uploadKiBps: kib,
            // ST060: weekdays (0 = Sunday … 6 = Saturday, server time) the window starts on;
            // absent means every day, so schedules saved before the week grid keep their meaning.
            days: z
              .array(z.number().int().min(0).max(6))
              .min(1)
              .max(7)
              .refine((days) => new Set(days).size === days.length, "days must be unique")
              .optional(),
          })
          .strict()
          .refine((window) => window.start !== window.end, "a window needs a duration")
      )
      // ST060: a painted week grid needs more windows than the hand-written list did
      .max(MAX_BANDWIDTH_WINDOWS),
  })
  .strict();
export type BandwidthSchedule = z.infer<typeof bandwidthScheduleSchema>;

const scheduleKey = (clientId: string) => `bandwidth.schedule.${clientId}`;
const appliedKey = (clientId: string) => `bandwidth.applied.${clientId}`;

const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

/**
 * The limits a schedule asks for at `now` (local time). The first matching window wins. A window
 * with `days` only starts on those weekdays; the part of an overnight window after midnight
 * belongs to the day it started on.
 */
export function activeTransferLimits(schedule: BandwidthSchedule, now: Date): TransferLimits {
  const at = now.getHours() * 60 + now.getMinutes();
  const today = now.getDay();
  const yesterday = (today + 6) % 7;
  for (const window of schedule.windows) {
    const start = minutes(window.start);
    const end = minutes(window.end);
    const on = (day: number) => !window.days || window.days.includes(day);
    const inside =
      start < end
        ? on(today) && at >= start && at < end
        : (on(today) && at >= start) || (on(yesterday) && at < end);
    if (inside)
      return {
        downloadBytesPerSecond: window.downloadKiBps === null ? null : window.downloadKiBps * 1024,
        uploadBytesPerSecond: window.uploadKiBps === null ? null : window.uploadKiBps * 1024,
      };
  }
  return { downloadBytesPerSecond: null, uploadBytesPerSecond: null };
}

async function readSetting(db: Db, key: string): Promise<unknown> {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", key)
    .executeTakeFirst();
  if (!row) return null;
  try {
    return JSON.parse(row.value);
  } catch {
    return null;
  }
}

async function writeSetting(db: Db, key: string, value: unknown) {
  const text = JSON.stringify(value);
  const now = nowIso();
  await db
    .insertInto("app_settings")
    .values({ key, value: text, updated_at: now })
    .onConflict((conflict) => conflict.column("key").doUpdateSet({ value: text, updated_at: now }))
    .execute();
}

export async function readBandwidthSchedule(db: Db, clientId: string): Promise<BandwidthSchedule> {
  const parsed = bandwidthScheduleSchema.safeParse(await readSetting(db, scheduleKey(clientId)));
  return parsed.success ? parsed.data : { version: 1, windows: [] };
}

export async function saveBandwidthSchedule(
  db: Db,
  clientId: string,
  raw: unknown,
  authorize: (transaction: Db) => Promise<void>
): Promise<BandwidthSchedule> {
  const parsed = bandwidthScheduleSchema.safeParse(raw);
  if (!parsed.success)
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.each_window_needs_hh_mm_4d0deec843"),
      400
    );
  await db.transaction().execute(async (trx) => {
    await authorize(trx);
    await writeSetting(trx, scheduleKey(clientId), parsed.data);
  });
  return parsed.data;
}

/** The last limits pushed to the client, so the job only calls it when the window changes. */
export async function readAppliedLimits(db: Db, clientId: string): Promise<TransferLimits | null> {
  const value = (await readSetting(db, appliedKey(clientId))) as TransferLimits | null;
  return value && typeof value === "object" && "downloadBytesPerSecond" in value ? value : null;
}

export async function recordAppliedLimits(db: Db, clientId: string, limits: TransferLimits) {
  await writeSetting(db, appliedKey(clientId), limits);
}

export const sameLimits = (a: TransferLimits | null, b: TransferLimits) =>
  a !== null &&
  a.downloadBytesPerSecond === b.downloadBytesPerSecond &&
  a.uploadBytesPerSecond === b.uploadBytesPerSecond;

const stricter = (a: number | null, b: number | null) =>
  a === null ? b : b === null ? a : Math.min(a, b);

export interface BandwidthApplyDeps {
  db: Db;
  /** null when the client's kind is no longer registered */
  adapterFor: (kind: string) => DownloadClientAdapter | null;
  /** the EXTERNAL_MUTATION grant, or null when the runtime mode withholds client changes */
  authorize: () => Promise<EffectCapability | null>;
  configFor: (
    client: DownloadClientsTable
  ) => Parameters<NonNullable<DownloadClientAdapter["setTransferLimits"]>>[1];
  now?: Date;
  /** FE010: a stricter limit wanted now (remote stream), combined with each schedule */
  override?: TransferLimits | null;
}

/**
 * One bandwidth pass: push each client's active limits when they differ from what was last
 * applied. A client never given a schedule is never touched; a failing client is reported and
 * never blocks the others (it is retried on the next pass).
 */
export async function applyBandwidthSchedules(deps: BandwidthApplyDeps) {
  const clients = await deps.db
    .selectFrom("download_clients")
    .selectAll()
    .where("enabled", "=", 1)
    .execute();
  const failed: string[] = [];
  let applied = 0;
  for (const client of clients) {
    try {
      const adapter = deps.adapterFor(client.kind);
      if (!adapter?.capabilities.supportsTransferLimits || !adapter.setTransferLimits) continue;
      const schedule = await readBandwidthSchedule(deps.db, client.id);
      const previous = await readAppliedLimits(deps.db, client.id);
      const override = deps.override ?? null;
      if (schedule.windows.length === 0 && previous === null && !override) continue;
      const scheduled = activeTransferLimits(schedule, deps.now ?? new Date());
      const limits = override
        ? {
            downloadBytesPerSecond: stricter(scheduled.downloadBytesPerSecond, override.downloadBytesPerSecond),
            uploadBytesPerSecond: stricter(scheduled.uploadBytesPerSecond, override.uploadBytesPerSecond),
          }
        : scheduled;
      if (sameLimits(previous, limits)) continue;
      // The grant is global: a withheld change is withheld for every client, nothing is recorded,
      // and the next pass under an allowing mode applies it.
      const capability = await deps.authorize();
      if (!capability) return { applied, failed, skipped: "external changes are suppressed" };
      await adapter.setTransferLimits(capability, deps.configFor(client), limits);
      await recordAppliedLimits(deps.db, client.id, limits);
      applied++;
    } catch {
      failed.push(client.id);
    }
  }
  return { applied, failed };
}
