import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { nowIso, type Db } from "@mediarr/database";
import { HOLD_GRABS_SETTING } from "@mediarr/acquisition";
import { FAMILY_AUDIO_SETTING, parseFamilyAudioScore } from "@mediarr/release-engine";
import { FOREIGN_AUDIO_SETTING, TAG_PROFILE_SETTING, parseTagProfileSetting } from "@mediarr/subtitles";
import { getLibraryTagCatalog } from "./library-tags.js";
import { z } from "zod";
import { REVISION_PREFERENCES, type RevisionPreference } from "@mediarr/release-engine";
import { parseRevisionPreference, REVISION_PREFERENCE_SETTING } from "./policy.js";
import { DEFAULT_IMPORT_MIN_FREE_BYTES, IMPORT_MIN_FREE_SETTING, MAX_IMPORT_MIN_FREE_BYTES, parseImportMinFree } from "./importFloor.js";

/**
 * Opt-in acquisition rules (FE014, FE021, FE022, FE082). Every rule is OFF until an
 * administrator switches it on; with every key absent Mediarr behaves exactly as before. Writes
 * go through the mutation guard and a DB_MUTATE grant inside the same transaction, so Observe /
 * deny-all refuses them like any other settings change.
 */
export const FOREIGN_AUDIO_SUBTITLE_SETTING = FOREIGN_AUDIO_SETTING;
export const UPGRADE_STOP_SETTING = "upgrades.stopRules";

export const upgradeStopRuleSchema = z
  .object({
    /** stop looking for upgrades once a media server reported the item played */
    watched: z.boolean(),
    /** stop looking for upgrades for items whose file has been in the library this many years */
    afterYears: z.number().int().min(1).max(50).nullable(),
  })
  .strict();
export type UpgradeStopRule = z.infer<typeof upgradeStopRuleSchema>;
const upgradeStopRulesSchema = z.record(z.string().min(1).max(128), upgradeStopRuleSchema);

export const optInUpdateSchema = z.discriminatedUnion("key", [
  z.object({
    key: z.literal("tagSubtitleProfile"),
    rule: z.object({
      tagId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      profileId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
    }).strict().nullable(),
  }).strict(),
  z.object({ key: z.literal("holdGrabs"), enabled: z.boolean() }).strict(),
  z.object({ key: z.literal("foreignAudioSubtitleProfile"), profileId: z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/).nullable() }).strict(),
  z.object({ key: z.literal("familyDutchAudioScore"), score: z.number().int().min(1).max(10_000).nullable() }).strict(),
  // The import free-space floor is a safety floor, not an opt-in: unset means the *arr default.
  z.object({ key: z.literal("importMinFreeSpace"), bytes: z.number().int().min(0).max(MAX_IMPORT_MIN_FREE_BYTES).nullable() }).strict(),
  // Propers and repacks per library, as in Radarr/Sonarr; null restores the default (prefer and upgrade).
  z.object({ key: z.literal("revisionPreference"), library: z.enum(["movie", "series"]),
    value: z.enum(REVISION_PREFERENCES as [RevisionPreference, ...RevisionPreference[]]).nullable() }).strict(),
  z.object({ key: z.literal("upgradeStop"), qualityProfileId: z.string().min(1).max(128), rule: upgradeStopRuleSchema.nullable() }).strict(),
]);
export type OptInUpdate = z.infer<typeof optInUpdateSchema>;

async function setting(db: Db, key: string): Promise<string | null> {
  const row = await db.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirst();
  return row?.value ?? null;
}

/** Unreadable stored rules are treated as "no rule" (the default), never as a guess. */
export function parseUpgradeStopRules(raw: string | null): Record<string, UpgradeStopRule> {
  if (!raw) return {};
  try {
    const parsed = upgradeStopRulesSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

export async function readUpgradeStopRules(db: Db): Promise<Record<string, UpgradeStopRule>> {
  return parseUpgradeStopRules(await setting(db, UPGRADE_STOP_SETTING));
}

export async function readAcquisitionOptIns(db: Db) {
  const [hold, foreign, family, stop, floor, revision, rawRule, catalog] = await Promise.all([
    setting(db, HOLD_GRABS_SETTING),
    setting(db, FOREIGN_AUDIO_SUBTITLE_SETTING),
    setting(db, FAMILY_AUDIO_SETTING),
    setting(db, UPGRADE_STOP_SETTING),
    setting(db, IMPORT_MIN_FREE_SETTING),
    setting(db, REVISION_PREFERENCE_SETTING),
    setting(db, TAG_PROFILE_SETTING),
    getLibraryTagCatalog(db).catch((error: unknown) => {
      // An unusable tag catalogue must not lock the administrator out of unrelated opt-ins.
      if (error instanceof AppError && error.code === ErrorCode.CONFLICT) return null;
      throw error;
    }),
  ]);
  const rule = rawRule === null ? null : parseTagProfileSetting(rawRule);
  const subtitleTags = catalog?.catalog ?? [];
  const taggedProfile = rule
    ? await db.selectFrom("language_profiles").select(["id", "name"]).where("id", "=", rule.profileId).executeTakeFirst()
    : undefined;
  const missing = rule !== null && (!subtitleTags.some(tag => tag.id === rule.tagId) || !taggedProfile);
  const profile = foreign
    ? await db.selectFrom("language_profiles").select(["id", "name"]).where("id", "=", foreign).executeTakeFirst()
    : undefined;
  const languageProfiles = await db.selectFrom("language_profiles").select(["id", "name"]).orderBy("name").limit(200).execute();
  // Keep active rules visible even if the bounded picker no longer includes their profiles.
  for (const active of [profile, taggedProfile]) {
    if (active && !languageProfiles.some(row => row.id === active.id)) languageProfiles.push(active);
  }
  const qualityProfiles = await db.selectFrom("quality_profiles").select(["id", "name"]).orderBy("name").limit(200).execute();
  return {
    holdGrabs: hold === "1",
    subtitleTags,
    tagSubtitleProfile: rule ? { ...rule, missing } : null,
    tagSubtitleProfileInvalid: rawRule !== null && (!rule || missing),
    foreignAudioSubtitleProfile: foreign
      ? { id: foreign, name: profile?.name ?? null, missing: !profile }
      : null,
    familyDutchAudioScore: parseFamilyAudioScore(family),
    upgradeStop: parseUpgradeStopRules(stop),
    importMinFreeSpace: {
      bytes: parseImportMinFree(floor),
      defaultBytes: DEFAULT_IMPORT_MIN_FREE_BYTES,
      donors: await donorImportFloors(db),
    },
    revisionPreference: { ...parseRevisionPreference(revision), donors: await donorRevisionPreferences(db) },
    languageProfiles,
    qualityProfiles,
  };
}

export async function writeAcquisitionOptIn(
  db: Db,
  update: OptInUpdate,
  authorize: (trx: Db) => Promise<boolean>
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    if (!(await authorize(trx)))
      throw new AppError(ErrorCode.EFFECT_DENIED, "Settings changes are disabled in the current runtime mode", 503);
    const put = async (key: string, value: string | null) => {
      if (value === null) {
        await trx.deleteFrom("app_settings").where("key", "=", key).execute();
        return;
      }
      await trx
        .insertInto("app_settings")
        .values({ key, value, updated_at: nowIso() })
        .onConflict((c) => c.column("key").doUpdateSet({ value, updated_at: nowIso() }))
        .execute();
    };
    if (update.key === "holdGrabs") return put(HOLD_GRABS_SETTING, update.enabled ? "1" : null);
    if (update.key === "importMinFreeSpace") return put(IMPORT_MIN_FREE_SETTING, update.bytes === null ? null : String(update.bytes));
    if (update.key === "revisionPreference") {
      const current = parseRevisionPreference(
        (await trx.selectFrom("app_settings").select("value").where("key", "=", REVISION_PREFERENCE_SETTING).executeTakeFirst())?.value
      );
      if (update.value === null || update.value === "preferAndUpgrade") delete current[update.library];
      else current[update.library] = update.value;
      return put(REVISION_PREFERENCE_SETTING, Object.keys(current).length ? JSON.stringify(current) : null);
    }
    if (update.key === "familyDutchAudioScore") return put(FAMILY_AUDIO_SETTING, update.score === null ? null : String(update.score));
    if (update.key === "tagSubtitleProfile") {
      const { rule } = update;
      if (!rule) return put(TAG_PROFILE_SETTING, null);
      const { catalog } = await getLibraryTagCatalog(trx);
      if (!catalog.some(tag => tag.id === rule.tagId))
        throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.tag_not_found_ae7d1afaba"), 404);
      const profile = await trx.selectFrom("language_profiles").select("id").where("id", "=", rule.profileId).executeTakeFirst();
      if (!profile)
        throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.subtitle_language_profile_not_found_f06905201f"), 404);
      return put(TAG_PROFILE_SETTING, JSON.stringify(rule));
    }
    if (update.key === "foreignAudioSubtitleProfile") {
      if (update.profileId !== null) {
        const exists = await trx.selectFrom("language_profiles").select("id").where("id", "=", update.profileId).executeTakeFirst();
        if (!exists) throw new AppError(ErrorCode.NOT_FOUND, "Subtitle language profile not found", 404);
      }
      return put(FOREIGN_AUDIO_SUBTITLE_SETTING, update.profileId);
    }
    const exists = await trx.selectFrom("quality_profiles").select("id").where("id", "=", update.qualityProfileId).executeTakeFirst();
    if (!exists && update.rule !== null) throw new AppError(ErrorCode.NOT_FOUND, "Quality profile not found", 404);
    const rules = parseUpgradeStopRules(
      (await trx.selectFrom("app_settings").select("value").where("key", "=", UPGRADE_STOP_SETTING).executeTakeFirst())?.value ?? null
    );
    if (update.rule === null || (!update.rule.watched && update.rule.afterYears === null)) delete rules[update.qualityProfileId];
    else rules[update.qualityProfileId] = update.rule;
    return put(UPGRADE_STOP_SETTING, Object.keys(rules).length ? JSON.stringify(rules) : null);
  });
}

/**
 * One recorded value per Radarr/Sonarr donor instance, from its newest preview or import whose plan
 * carries a valid value; reports from before the value was recorded are skipped.
 */
async function latestDonorValues<T>(db: Db, field: string, accept: (value: unknown) => value is T):
  Promise<{ app: string; location: string; value: T; at: string }[]> {
  const rows = await db.selectFrom("migration_reports").select(["source_app", "source_location", "plan", "created_at"])
    .where("source_app", "in", ["radarr", "sonarr"]).where("mode", "in", ["preview", "apply"])
    .orderBy("created_at", "desc").limit(200).execute();
  const seen = new Set<string>();
  const out: { app: string; location: string; value: T; at: string }[] = [];
  for (const row of rows) {
    const key = `${row.source_app}\u0000${row.source_location}`;
    if (seen.has(key)) continue;
    let value: unknown;
    try {
      value = (JSON.parse(row.plan) as Record<string, unknown> | null)?.[field];
    } catch {
      continue;
    }
    if (!accept(value)) continue;
    seen.add(key);
    out.push({ app: row.source_app, location: row.source_location, value, at: row.created_at });
  }
  return out;
}

/** The import floor each Radarr/Sonarr donor used, so the operator can adopt it. */
export async function donorImportFloors(db: Db): Promise<{ app: string; location: string; bytes: number; at: string }[]> {
  const floors = await latestDonorValues(db, "importMinFreeBytes", (value): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_IMPORT_MIN_FREE_BYTES);
  return floors.map(({ value, ...rest }) => ({ ...rest, bytes: value }));
}

/** The propers/repacks setting each Radarr/Sonarr donor used. */
export function donorRevisionPreferences(db: Db) {
  return latestDonorValues(db, "revisionPreference", (value): value is RevisionPreference =>
    typeof value === "string" && REVISION_PREFERENCES.includes(value as RevisionPreference));
}
