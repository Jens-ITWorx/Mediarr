import { applicationMessage } from "@mediarr/contracts/api-messages";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import type { TransferLimits } from "@mediarr/download-clients";
import type { MediaServerLiveSession } from "@mediarr/integrations";
import { MAX_KIBPS } from "./bandwidthSchedule.js";

/**
 * FE010 — slow downloads while someone streams from outside the home. Opt-in and off by default.
 * The `clients.remote-stream` job only READS the media servers' live sessions and records what it
 * saw here; the lower limit itself is pushed by the existing `clients.bandwidth` job through the
 * EXTERNAL_MUTATION gate, so Observe/deny-all withhold it like every other client change. When the
 * remote stream ends, the next bandwidth pass falls back to the regular schedule (unlimited outside
 * its windows), which restores the client.
 */
const kib = z.number().int().min(1).max(MAX_KIBPS).nullable();
export const remoteStreamSettingsSchema = z
  .object({
    version: z.literal(1),
    enabled: z.boolean(),
    downloadKiBps: kib,
    uploadKiBps: kib,
  })
  .strict()
  .refine(
    (value) => !value.enabled || value.downloadKiBps !== null || value.uploadKiBps !== null,
    "an enabled rule needs at least one limit"
  );
export type RemoteStreamSettings = z.infer<typeof remoteStreamSettingsSchema>;

export const DEFAULT_REMOTE_STREAM_SETTINGS: RemoteStreamSettings = {
  version: 1,
  enabled: false,
  downloadKiBps: null,
  uploadKiBps: null,
};

export type RemoteStreamReason =
  | "disabled"
  | "no-media-server"
  | "remote-stream"
  | "no-remote-stream"
  | "location-unknown"
  | "check-failed";

export interface RemoteStreamState {
  checkedAt: string;
  /** true when a remote stream was seen and the rule is on: the lower limit is wanted */
  active: boolean;
  reason: RemoteStreamReason;
  remoteSessions: number;
  lanSessions: number;
  unknownSessions: number;
  serversChecked: number;
  serversFailed: number;
  /** whether the current runtime mode lets the limit reach the download clients */
  externalChanges: "allowed" | "suppressed";
  /** what the last bandwidth pass pushed for this rule (null before the first pass) */
  applied: { active: boolean; at: string } | null;
}

const SETTINGS_KEY = "bandwidth.remoteStream";
const STATE_KEY = "bandwidth.remoteStream.state";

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

export async function readRemoteStreamSettings(db: Db): Promise<RemoteStreamSettings> {
  const parsed = remoteStreamSettingsSchema.safeParse(await readSetting(db, SETTINGS_KEY));
  return parsed.success ? parsed.data : DEFAULT_REMOTE_STREAM_SETTINGS;
}

export async function saveRemoteStreamSettings(
  db: Db,
  raw: unknown,
  authorize: (transaction: Db) => Promise<void>
): Promise<RemoteStreamSettings> {
  const parsed = remoteStreamSettingsSchema.safeParse(raw);
  if (!parsed.success)
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.remote_stream_rule_needs_limit"),
      400
    );
  await db.transaction().execute(async (trx) => {
    await authorize(trx);
    await writeSetting(trx, SETTINGS_KEY, parsed.data);
  });
  return parsed.data;
}

export async function readRemoteStreamState(db: Db): Promise<RemoteStreamState | null> {
  const value = (await readSetting(db, STATE_KEY)) as RemoteStreamState | null;
  return value && typeof value === "object" && typeof value.checkedAt === "string" ? value : null;
}

async function writeRemoteStreamState(db: Db, state: RemoteStreamState) {
  await writeSetting(db, STATE_KEY, state);
}

/** Pure: what the sessions say. Only a session the server reports as WAN counts as remote. */
export function assessRemoteStreams(
  settings: RemoteStreamSettings,
  servers: { sessions: MediaServerLiveSession[] | null }[]
): Pick<
  RemoteStreamState,
  "active" | "reason" | "remoteSessions" | "lanSessions" | "unknownSessions" | "serversChecked" | "serversFailed"
> {
  const sessions = servers.flatMap((server) => server.sessions ?? []);
  // a paused stream still holds the viewer's upload; only a stopped session releases it
  const counted = sessions.filter((session) => session.state !== null || session.decision !== null);
  const remoteSessions = counted.filter((session) => session.location === "wan").length;
  const lanSessions = counted.filter((session) => session.location === "lan").length;
  const unknownSessions = counted.length - remoteSessions - lanSessions;
  const serversFailed = servers.filter((server) => server.sessions === null).length;
  const base = { remoteSessions, lanSessions, unknownSessions, serversChecked: servers.length, serversFailed };
  if (!settings.enabled) return { ...base, active: false, reason: "disabled" };
  if (servers.length === 0) return { ...base, active: false, reason: "no-media-server" };
  if (remoteSessions > 0) return { ...base, active: true, reason: "remote-stream" };
  // every server failed: we cannot know, so the regular schedule applies (never guess a throttle)
  if (serversFailed === servers.length) return { ...base, active: false, reason: "check-failed" };
  if (unknownSessions > 0) return { ...base, active: false, reason: "location-unknown" };
  return { ...base, active: false, reason: "no-remote-stream" };
}

/** The override the bandwidth pass should apply now, or null when the rule is off or idle. */
export async function remoteStreamOverride(db: Db): Promise<TransferLimits | null> {
  const settings = await readRemoteStreamSettings(db);
  if (!settings.enabled) return null;
  const state = await readRemoteStreamState(db);
  if (!state?.active) return null;
  return {
    downloadBytesPerSecond: settings.downloadKiBps === null ? null : settings.downloadKiBps * 1024,
    uploadBytesPerSecond: settings.uploadKiBps === null ? null : settings.uploadKiBps * 1024,
  };
}

/** Records what the bandwidth pass pushed for this rule, so the page can say it took effect. */
export async function recordRemoteStreamApplied(db: Db, active: boolean) {
  const state = await readRemoteStreamState(db);
  if (!state) return;
  await writeRemoteStreamState(db, { ...state, applied: { active, at: nowIso() } });
}

export interface RemoteStreamCheckDeps {
  db: Db;
  /** enabled media servers; `sessions` rejects when one cannot be reached */
  servers: () => Promise<{ sessions: () => Promise<MediaServerLiveSession[]> }[]>;
  /** whether the runtime mode currently lets EXTERNAL_MUTATION reach download clients */
  externalChangesAllowed: () => Promise<boolean>;
  /** asks the guarded bandwidth pass to run (it is admission-guarded itself) */
  requestBandwidthPass: () => Promise<void>;
}

/**
 * One check: read live sessions, record the verdict, and ask for a bandwidth pass when the wanted
 * state differs from what was last pushed. Changes nothing outside Mediarr itself.
 */
export async function runRemoteStreamCheck(deps: RemoteStreamCheckDeps): Promise<RemoteStreamState> {
  const settings = await readRemoteStreamSettings(deps.db);
  const previous = await readRemoteStreamState(deps.db);
  const results: { sessions: MediaServerLiveSession[] | null }[] = [];
  if (settings.enabled || previous?.applied?.active) {
    for (const server of await deps.servers()) {
      try {
        results.push({ sessions: await server.sessions() });
      } catch {
        results.push({ sessions: null });
      }
    }
  }
  const verdict = assessRemoteStreams(settings, results);
  const state: RemoteStreamState = {
    checkedAt: nowIso(),
    ...verdict,
    externalChanges: (await deps.externalChangesAllowed()) ? "allowed" : "suppressed",
    applied: previous?.applied ?? null,
  };
  await writeRemoteStreamState(deps.db, state);
  const pushed = state.applied?.active ?? false;
  if (state.active !== pushed && state.externalChanges === "allowed") await deps.requestBandwidthPass();
  return state;
}
