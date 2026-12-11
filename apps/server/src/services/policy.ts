import { comicArchivePolicySchema } from "@mediarr/contracts/requests/comic-archive-policy";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { randomUUID } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db, QualityProfilesTable } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import {
  QUALITIES,
  validateQualityGroups,
  validateCustomFormatSpec,
  validateSizeLimit,
  REVISION_PREFERENCES,
  type DecisionPolicy,
  type CustomFormatSpec,
  type RevisionPreference,
} from "@mediarr/release-engine";
import { z } from "zod";

/** Seeds the default quality/delay profiles on first boot (idempotent). */
export async function ensureDefaultPolicies(db: Db): Promise<void> {
  const profile = await db.selectFrom("quality_profiles").select("id").executeTakeFirst();
  if (!profile) {
    const allowed = QUALITIES.filter((q) => q !== "CAM" && q !== "TELESYNC");
    await db
      .insertInto("quality_profiles")
      .values({
        id: randomUUID(),
        name: "Default",
        items: JSON.stringify(allowed),
        cutoff: "WEBDL-1080p",
        upgrades_allowed: 1,
        min_format_score: 0,
        cutoff_format_score: null,
        format_scores: "{}",
        size_limits: "{}",
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
  }
  const delay = await db.selectFrom("delay_profiles").select("id").executeTakeFirst();
  if (!delay) {
    await db
      .insertInto("delay_profiles")
      .values({
        id: randomUUID(),
        name: "Default",
        preferred_protocol: "either",
        torrent_delay_minutes: 0,
        usenet_delay_minutes: 0,
        bypass_above_format_score: null,
        created_at: nowIso(),
      })
      .execute();
  }
}

/** Only an absent assignment uses the default; a broken explicit assignment must stop acquisition. */
export async function loadPolicyById(db: Db, profileId?: string | null): Promise<DecisionPolicy> {
  if (profileId == null) return loadDefaultPolicy(db);
  const specific = await db
    .selectFrom("quality_profiles")
    .selectAll()
    .where("id", "=", profileId)
    .executeTakeFirst();
  if (!specific)
    throw new AppError(
      ErrorCode.NOT_FOUND,
      applicationMessage("apiMessage.assigned_quality_profile_no_longer_f3611cc6bb", {
        apiValue0: `${profileId}`,
      }),
      404
    );
  return buildPolicy(db, specific);
}

/** Loads the default profile + custom formats + delay profile into a DecisionPolicy. */
export async function loadDefaultPolicy(db: Db): Promise<DecisionPolicy> {
  const profile = await db
    .selectFrom("quality_profiles")
    .selectAll()
    .orderBy("created_at")
    .executeTakeFirstOrThrow();
  return buildPolicy(db, profile);
}

async function buildPolicy(
  db: Db,
  profile: Omit<QualityProfilesTable, "quality_groups" | "audio_policy" | "comic_policy"> & {
    quality_groups: string | null;
    comic_policy?: string | null;
  }
): Promise<DecisionPolicy> {
  const active = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", "delay.activeProfileId")
    .executeTakeFirst();
  const query = db.selectFrom("delay_profiles").selectAll();
  const delay = await (
    active ? query.where("id", "=", active.value) : query.orderBy("created_at").orderBy("id")
  ).executeTakeFirst();
  if (!delay)
    throw new Error(
      "Active delay profile is missing; select a valid delay profile before acquisition"
    );
  const formats = await db.selectFrom("custom_formats").selectAll().execute();
  const revisionPreference = await readRevisionPreference(db);
  return {
    ...(revisionPreference ? { revisionPreference } : {}),
    profileId: profile.id,
    ...(profile.comic_policy != null
      ? { comicPolicy: comicArchivePolicySchema.parse(JSON.parse(profile.comic_policy)) }
      : {}),
    qualityGroups: validateQualityGroups(
      profile.quality_groups === null ? null : JSON.parse(profile.quality_groups)
    ),
    allowedQualities: JSON.parse(profile.items),
    cutoff: profile.cutoff as DecisionPolicy["cutoff"],
    upgradesAllowed: profile.upgrades_allowed === 1,
    minFormatScore: profile.min_format_score,
    cutoffFormatScore: profile.cutoff_format_score,
    formatScores: JSON.parse(profile.format_scores),
    sizeLimits: JSON.parse(profile.size_limits),
    minimumSeeders: 1,
    delay: {
      preferredProtocol: delay.preferred_protocol,
      torrentDelayMinutes: delay.torrent_delay_minutes,
      usenetDelayMinutes: delay.usenet_delay_minutes,
      bypassAboveFormatScore: delay.bypass_above_format_score,
      ...(delay.bypass_if_highest_quality === 1 ? { bypassIfHighestQuality: true as const } : {}),
    },
    formats: formats.map((f) => ({
      id: f.id,
      name: f.name,
      spec: parseFormatJson(f.spec) as CustomFormatSpec,
      mediaDomains:
        f.media_domains === null ? null : (parseFormatJson(f.media_domains) as string[]),
    })),
  };
}

/** Keep malformed stored formats visible to the decision validator; never silently drop a penalty. */
function parseFormatJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return { invalidStoredJson: true };
  }
}

/** Validate an explicit Book assignment within its writer transaction, before target replacement. */
export async function validateBookProfileAssignment(db: Db, profileId: string): Promise<void> {
  try {
    const policy = await loadPolicyById(db, profileId);
    const record = (value: unknown): value is Record<string, unknown> =>
      value !== null && typeof value === "object" && !Array.isArray(value);
    const knownQualities = new Set<string>(QUALITIES);
    if (
      !Array.isArray(policy.allowedQualities) ||
      !policy.allowedQualities.every((q) => knownQualities.has(q)) ||
      !knownQualities.has(policy.cutoff) ||
      !Number.isFinite(policy.minFormatScore) ||
      (policy.cutoffFormatScore !== null && !Number.isFinite(policy.cutoffFormatScore)) ||
      !record(policy.formatScores) ||
      Object.values(policy.formatScores).some(
        (v) => typeof v !== "number" || !Number.isFinite(v)
      ) ||
      !record(policy.sizeLimits) ||
      !["torrent", "usenet", "either"].includes(policy.delay.preferredProtocol) ||
      [policy.delay.torrentDelayMinutes, policy.delay.usenetDelayMinutes].some(
        (v) => !Number.isFinite(v) || v < 0
      ) ||
      (policy.delay.bypassAboveFormatScore !== null &&
        !Number.isFinite(policy.delay.bypassAboveFormatScore))
    )
      throw Error("Invalid policy configuration");
    for (const value of Object.values(policy.sizeLimits)) validateSizeLimit(value);
    for (const id of Object.keys(policy.formatScores))
      if (!policy.formats.some((f) => f.id === id)) throw Error("Missing custom format");
    for (const format of policy.formats) {
      if (
        format.mediaDomains === null ||
        format.mediaDomains === undefined ||
        format.mediaDomains.includes("book")
      )
        validateCustomFormatSpec(format.spec);
    }
  } catch {
    throw new AppError(
      ErrorCode.CONFLICT,
      applicationMessage("apiMessage.the_selected_book_quality_profile_f8d47c3134"),
      409
    );
  }
}

/** Radarr/Sonarr "Propers and Repacks" per library; unset keeps preferAndUpgrade. */
export const REVISION_PREFERENCE_SETTING = "releases.revisionPreference";
const revisionPreferenceSchema = z.object({
  movie: z.enum(REVISION_PREFERENCES as [RevisionPreference, ...RevisionPreference[]]).optional(),
  series: z.enum(REVISION_PREFERENCES as [RevisionPreference, ...RevisionPreference[]]).optional(),
}).strict();
export type RevisionPreferenceSetting = z.infer<typeof revisionPreferenceSchema>;

/** A damaged value reads as unset (the default), never as a weaker preference. */
export function parseRevisionPreference(raw: string | null | undefined): RevisionPreferenceSetting {
  if (!raw) return {};
  try {
    const parsed = revisionPreferenceSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/** The decision-policy form: Sonarr's setting covers its anime series too. */
async function readRevisionPreference(db: Db): Promise<DecisionPolicy["revisionPreference"] | null> {
  const row = await db.selectFrom("app_settings").select("value").where("key", "=", REVISION_PREFERENCE_SETTING).executeTakeFirst();
  const setting = parseRevisionPreference(row?.value);
  const out: NonNullable<DecisionPolicy["revisionPreference"]> = {};
  if (setting.movie && setting.movie !== "preferAndUpgrade") out.movie = setting.movie;
  if (setting.series && setting.series !== "preferAndUpgrade") out.series = out.anime = setting.series;
  return Object.keys(out).length ? out : null;
}
