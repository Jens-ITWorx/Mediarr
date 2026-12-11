import {
  resolveProfile,
  profileFingerprint,
  readArrProfileTarget,
  ArrProfileAssignmentError,
  type ArrProfileTarget,
  type ProfilePayload,
  type ArrProfileReference,
} from "./arr-profile-policy.js";
import { fillSeriesPolicy, sonarrSeriesType, type SonarrSeriesType } from "./series-type.js";
import { NAMING_COLON_KEYS, NAMING_MULTI_EPISODE_KEY, parseColonPolicy, parseMultiEpisodeStyle } from "@mediarr/naming";
import { createHash, randomUUID } from "node:crypto";
import type { Db, DelayProfilesTable, Selectable } from "@mediarr/database";
import {
  isSubtitleDefaultDomain,
  lockQualityProfileReferences,
  nowIso,
  subtitleDefaultSettingKey,
  SubtitleDefaultError,
  writeSubtitleDomainDefault,
} from "@mediarr/database";
import type { SubtitleDefaultPayload } from "./bazarr-subtitle-defaults.js";
import {
  QUALITIES,
  validateQualityGroups,
  validateCustomFormatSpec,
  validateDesiredFormats,
  lockCustomFormats,
  recordCustomFormatRevision,
  ReleaseRestrictionRepository,
  withReleaseRestrictionWrite,
  parseTagProfileRules,
  TAG_PROFILE_RULE_LIMIT,
  TAG_PROFILE_RULES_SETTING,
} from "@mediarr/release-engine";
import {
  normalizeRepresentationSlot,
  MetadataRepository,
  RepresentationProfileRepository,
  BookRepository,
  IdentityRepository,
  MovieRepository,
  MusicRepository,
  SeriesRepository,
  withRepresentationWrite,
} from "@mediarr/domain";
import { ComicRepository } from "@mediarr/comics";
import type { ComicSeriesPayload } from "./mylar.js";

/** P1C — Lidarr artist with its albums and tracks (MusicBrainz ids are aliases, never identity). */
export interface ArtistPayload {
  name: string;
  musicbrainzId: string | null;
  monitored: boolean;
  albums?: {
    title: string;
    musicbrainzId: string | null;
    releaseYear: number | null;
    albumType: "album" | "ep" | "single" | "compilation" | "live";
    monitored: boolean;
    tracks: {
      disc: number;
      track: number;
      title: string;
      recordingId: string | null;
      trackId: string | null;
      durationSeconds: number | null;
      monitored: boolean;
    }[];
  }[];
}
import type { ApplyResult, MigrationPlan, PlanItem } from "./types.js";
import { planHash, redactPlan } from "./types.js";
import { customFormatSemanticKey } from "./mapping.js";
import { validateArrRestrictionPayload } from "./arr-release-restrictions.js";
import { indexerEndpointKey, isHiddenSecret } from "./plan.js";
import { assertArrAssignmentIdentity, readArrDefaultSetup } from "./arr-policy-repair.js";
import { arrProfileRootRepairKey, matchesRepairedArrProfileRoot, type ArrProfileRootRepair } from "./arr-profile-root-repair.js";

/** Structural view of the encryption-at-rest box (R6) — imported credentials are sealed on insert. */
export interface ApplyCipher {
  encrypt(value: string): string;
}

/**
 * Executes a MigrationPlan. Only "create"/"merge" items run; each item is individually
 * re-checked (idempotent under retries and concurrent runs) and individual failures never
 * abort the batch — they land in the report. NO filesystem operations happen here, ever.
 *
 * `cipher` (R6): when provided, imported indexer/download-client credentials are encrypted at rest
 * exactly as they would be if entered through the app (parity with the live write paths).
 */
export interface ApplyOptions {
  /** Server-owned configuration evidence captured inside the exact owning write transaction. */
  beforeConfigurationMutation?: (
    trx: Db,
    items: readonly PlanItem[]
  ) => Promise<() => Promise<unknown>>;
  /** Optional current actor/mode proof held in each owning configuration write transaction. */
  authorizeMutation?: (trx: Db) => Promise<void>;
  /** The server must enforce its normal existing-title representation compatibility checks. */
  assignExistingArrProfile?: (
    trx: Db, kind: "movie" | "series", id: string, profileId: string
  ) => Promise<void>;
  /**
   * ST072 — the guarded settings path (`runtime.authorizeDatabaseMutation`) for settings items such
   * as `subtitle-default`. It runs inside the write transaction; a falsy result refuses the item.
   * Without it, settings items fail closed.
   */
  authorizeSettingsMutation?: (trx: Db) => Promise<unknown>;
}

export async function applyPlan(
  db: Db,
  plan: MigrationPlan,
  cipher?: ApplyCipher,
  options: ApplyOptions = {}
): Promise<ApplyResult> {
  // Validate the entire naming payload before applying ANY item. Config bundles use this same
  // boundary: a forged naming map must never overwrite runtime, security or takeover controls.
  const namingKeys = new Set([
    "naming.movieFile",
    "naming.movieFolder",
    "naming.episodeFile",
    "naming.dailyEpisodeFile",
    "naming.animeEpisodeFile",
    "naming.seriesFolder",
    "naming.seasonFolder",
    "naming.specialsFolder",
    NAMING_COLON_KEYS.movie,
    NAMING_COLON_KEYS.episode,
    NAMING_MULTI_EPISODE_KEY,
  ]);
  for (const item of plan.items) {
    if (item.kind !== "naming" || item.action === "skip-exists") continue;
    const settings = (item.payload as { settings?: unknown } | null)?.settings;
    if (
      !settings ||
      typeof settings !== "object" ||
      Array.isArray(settings) ||
      (item.action === "create" && Object.keys(settings).length !== 1) ||
      Object.entries(settings).some(
        ([key, value]) =>
          !namingKeys.has(key) ||
          typeof value !== "string" ||
          ((key === NAMING_COLON_KEYS.movie || key === NAMING_COLON_KEYS.episode) && !parseColonPolicy(value)) ||
          (key === NAMING_MULTI_EPISODE_KEY && !parseMultiEpisodeStyle(value))
      )
    ) {
      throw new Error(
        "Migration naming settings must contain only supported naming template keys and string values"
      );
    }
  }
  const movies = new MovieRepository(db);
  const series = new SeriesRepository(db);
  const music = new MusicRepository(db);
  const books = new BookRepository(db);
  const identities = new IdentityRepository(db);
  const comics = new ComicRepository(db);

  const result: ApplyResult = { created: 0, merged: 0, skipped: 0, failed: [], counts: {} };
  const bump = (kind: string, applied: boolean): void => {
    const entry = (result.counts[kind] ??= { planned: 0, applied: 0 });
    entry.planned += 1;
    if (applied) entry.applied += 1;
  };

  // Formats and their scored profiles are one unit: no dependent profile may survive a
  // skipped/failed format import, and every writer uses the shared policy lock/history.
  const importedProfiles = new Map<string, ProfilePayload>();
  const policyItems = plan.items.filter(
    (item) => item.kind === "custom-format" || item.kind === "quality-profile"
  );
  if (policyItems.length) {
    try {
      const outcomes = await db.transaction().execute(async (tx) => {
        await options.authorizeMutation?.(tx);
        await lockCustomFormats(tx);
        const finishConfiguration = await options.beforeConfigurationMutation?.(tx, policyItems);
        const rows: { item: PlanItem; applied: "created" | "merged" | "skipped" }[] = [];
        for (const item of [...policyItems].sort(
          (a, b) => Number(a.kind === "quality-profile") - Number(b.kind === "quality-profile")
        )) {
          let applied = await applyItem(
            tx,
            item,
            { movies, series, music, books, identities, comics },
            cipher
          );
          if (plan.options?.arrPolicyRepair && item.kind === "quality-profile") {
            const profile = item.payload as ProfilePayload;
            if (await repairLegacyArrScores(tx, profile) && applied === "skipped") applied = "merged";
          }
          rows.push({ item, applied });
        }
        if (rows.some((row) => row.applied !== "skipped"))
          await recordCustomFormatRevision(tx, {
            source: "import",
            comment: "Migration format and profile batch",
          });
        await finishConfiguration?.();
        return rows;
      });
      for (const { item } of outcomes) {
        if (item.kind === "quality-profile") {
          const payload = item.payload as ProfilePayload;
          if (payload.sourceProfile) importedProfiles.set(payload.sourceProfile.key, payload);
        }
      }
      for (const { item, applied } of outcomes) {
        if (applied === "created") result.created += 1;
        else if (applied === "merged") result.merged += 1;
        else result.skipped += 1;
        bump(item.kind, applied !== "skipped");
      }
    } catch (error) {
      for (const item of policyItems) {
        result.failed.push({
          kind: item.kind,
          name: item.name,
          error: `Policy batch rolled back: ${error instanceof Error ? error.message : String(error)}`,
        });
        bump(item.kind, false);
      }
    }
  }
  const restrictionItems = plan.items.filter((item) => item.kind === "release-restriction");
  let restrictionsFailed = false;
  if (restrictionItems.length) {
    try {
      const outcomes = await withReleaseRestrictionWrite(db, async (trx) => {
        await options.authorizeMutation?.(trx);
        const finishConfiguration = await options.beforeConfigurationMutation?.(
          trx,
          restrictionItems
        );
        const repo = new ReleaseRestrictionRepository(trx);
        // A Require/Reject pair and all donor restrictions are one configuration unit.
        // A capacity, invalid payload or provenance conflict rolls back the whole set.
        const inputs = restrictionItems.map((item) => ({
          item,
          payload: validateArrRestrictionPayload(plan.source, item.payload),
        }));
        const existing = await trx
          .selectFrom("release_restrictions")
          .selectAll()
          .limit(257)
          .execute();
        if (existing.length > 256)
          throw new Error("Existing restriction overflow must be repaired before import");
        const source = `arr:${plan.source.app}`;
        const results: { item: PlanItem; applied: "created" | "skipped" }[] = [];
        for (const { item, payload } of inputs) {
          const matches = existing.filter((row) => {
            try {
              if (!row.provenance || row.provenance.length > 4096) return false;
              const provenance = JSON.parse(row.provenance) as {
                source?: unknown;
                sourceId?: unknown;
              };
              return provenance?.source === source && provenance.sourceId === payload.sourceId;
            } catch {
              return false;
            }
          });
          if (matches.length > 1)
            throw new Error(
              "Ambiguous imported restriction provenance; review current configuration"
            );
          if (matches[0]) {
            const current = await repo.get(matches[0].id);
            if (!current?.spec || JSON.stringify(current.spec) !== JSON.stringify(payload.spec))
              throw new Error(
                "Imported restriction changed since its reviewed plan; current configuration is preserved"
              );
            results.push({ item, applied: "skipped" });
          } else {
            const created = await repo.create(payload.spec, {
              source,
              sourceId: payload.sourceId,
              planId: planHash(plan),
            });
            // Include writes from this transaction in replay/duplicate provenance checks.
            existing.push(
              await trx
                .selectFrom("release_restrictions")
                .selectAll()
                .where("id", "=", created.id)
                .executeTakeFirstOrThrow()
            );
            results.push({ item, applied: "created" });
          }
        }
        const created = results.filter((result) => result.applied === "created").length;
        if (created)
          await trx
            .insertInto("events")
            .values({
              id: randomUUID(),
              type: "release.restriction.imported",
              occurred_at: nowIso(),
              correlation_id: null,
              resource_ref: null,
              job_id: null,
              payload: JSON.stringify({
                sourceApp: plan.source.app,
                planHash: planHash(plan),
                created,
              }),
            })
            .execute();
        await finishConfiguration?.();
        return results;
      });
      for (const { item, applied } of outcomes) {
        if (applied === "created") result.created++;
        else result.skipped++;
        bump(item.kind, applied === "created");
      }
    } catch (error) {
      restrictionsFailed = true;
      for (const item of restrictionItems) {
        result.failed.push({
          kind: item.kind,
          name: item.name,
          error: `Restriction batch rolled back: ${error instanceof Error ? error.message : "invalid donor restrictions"}`,
        });
        bump(item.kind, false);
      }
    }
  }
  for (const item of plan.items) {
    if (
      item.kind === "custom-format" ||
      item.kind === "quality-profile" ||
      item.kind === "release-restriction"
    )
      continue;
    if (item.action === "skip-exists") {
      result.skipped += 1;
      bump(item.kind, false);
      continue;
    }
    try {
      if (restrictionsFailed && (item.kind === "movie" || item.kind === "series"))
        throw new Error("Media import withheld because donor release restrictions did not commit");
      const ref = (item.payload as { sourceProfile?: ArrProfileReference }).sourceProfile;
      const applyMedia = async (tx: Db) => {
        await options.authorizeMutation?.(tx);
        return withRepresentationWrite(tx, async (trx) => {
          await lockCustomFormats(trx);
          const finishConfiguration = await options.beforeConfigurationMutation?.(trx, [item]);
          if (ref) {
            const profile = importedProfiles.get(ref.key);
            if (!profile || profileFingerprint(profile) !== ref.fingerprint)
              throw new Error(
                "Dependent donor quality profile did not commit or changed since preview"
              );
            const selectedId = profile.targetProfile?.id ?? (await resolveProfile(trx, profile));
            if (!selectedId)
              throw new Error(
                "Dependent donor quality profile did not commit or changed since preview"
              );
            // Admit even reused representation configurations, then revalidate before identity writes.
            await lockQualityProfileReferences(trx, [selectedId]);
            if ((await resolveProfile(trx, profile)) !== selectedId)
              throw new Error("Dependent donor quality profile changed; review again");
          }
          const profile = ref ? importedProfiles.get(ref.key) : undefined;
          if (plan.options?.arrPolicyRepair && !item.existingIdentityId)
            await assertArrAssignmentIdentity(trx, item);
          const applied = plan.options?.arrPolicyRepair && item.existingIdentityId
            ? await applyExistingArrAssignment(trx, item, profile, plan.arrDefaultSetupRevision, options.assignExistingArrProfile)
            : await applyItem(
            trx,
            item,
            {
              movies: new MovieRepository(trx),
              series: new SeriesRepository(trx),
              music: new MusicRepository(trx),
              books: new BookRepository(trx),
              identities: new IdentityRepository(trx),
              comics: new ComicRepository(trx),
            },
            cipher,
            profile,
            plan.arrDefaultSetupRevision
          );
          await finishConfiguration?.();
          return applied;
        });
      };
      const applied =
        item.kind === "subtitle-default"
          ? await applySubtitleDefault(db, item, options)
          : item.kind === "movie" || item.kind === "series" || item.kind === "tag-rule"
            ? await db.transaction().execute(applyMedia)
            : options.authorizeMutation || options.beforeConfigurationMutation
              ? await db.transaction().execute(async (trx) => {
                  await options.authorizeMutation?.(trx);
                  const finishConfiguration = await options.beforeConfigurationMutation?.(trx, [
                    item,
                  ]);
                  const applied = await applyItem(
                    trx,
                    item,
                    { movies, series, music, books, identities, comics },
                    cipher
                  );
                  await finishConfiguration?.();
                  return applied;
                })
              : await applyItem(
                  db,
                  item,
                  { movies, series, music, books, identities, comics },
                  cipher
                );
      if (applied === "created") result.created += 1;
      else if (applied === "merged") result.merged += 1;
      else result.skipped += 1;
      bump(item.kind, applied !== "skipped");
    } catch (err) {
      result.failed.push({
        kind: item.kind,
        name: item.name,
        error: err instanceof Error ? err.message : String(err),
      });
      bump(item.kind, false);
    }
  }
  return result;
}

async function repairLegacyArrScores(db: Db, profile: ProfilePayload): Promise<boolean> {
  const repair = profile.legacyScoreRepair;
  if (!repair) return false;
  const canonicalId = await resolveProfile(db, profile);
  if (!canonicalId || canonicalId === repair.id)
    throw new Error("The scoped donor policy is unavailable for score repair");
  await lockQualityProfileReferences(db, [repair.id]);
  const canonical = await db.selectFrom("quality_profiles").select("format_scores")
    .where("id", "=", canonicalId).executeTakeFirstOrThrow();
  const retainedZeros = Object.fromEntries(
    Object.entries(JSON.parse(repair.previousScores) as Record<string, number>).filter(([, score]) => score === 0)
  );
  const changed = await db.updateTable("quality_profiles").set({
    format_scores: JSON.stringify({ ...retainedZeros, ...JSON.parse(canonical.format_scores) }),
    updated_at: nowIso(),
  }).where("id", "=", repair.id).where("format_scores", "=", repair.previousScores)
    .executeTakeFirst();
  if (Number(changed.numUpdatedRows) !== 1)
    throw new Error("The existing score map changed since preview");
  return true;
}

async function applyExistingArrAssignment(
  db: Db,
  item: PlanItem,
  profile: ProfilePayload | undefined,
  defaultSetupRevision: string | undefined,
  assign: ApplyOptions["assignExistingArrProfile"]
): Promise<"merged" | "skipped"> {
  if ((item.kind !== "movie" && item.kind !== "series") || !profile?.sourceProfile || !assign || !defaultSetupRevision)
    throw new Error("Existing Arr assignment requires the server's compatibility checks");
  const current = await assertArrAssignmentIdentity(db, item);
  if (!current)
    throw new Error("The destination identity changed since preview");
  const qualityId = await resolveProfile(db, profile);
  if (!qualityId) throw new Error("The selected Arr policy changed since preview");
  const representationId = await importRepresentation(
    db, profile, qualityId, item.kind, defaultSetupRevision,
    current.representation_profile_id
      ? { profileId: current.representation_profile_id, identityId: current.identity_id }
      : undefined
  );
  if (current.representation_profile_id && current.representation_profile_id !== representationId)
    throw new Error("An existing representation profile requires manual review");
  if (current.representation_profile_id === representationId) return "skipped";
  await assign(db, item.kind, current.identity_id, representationId);
  await new MetadataRepository(db).setField(current.identity_id, "arrProfileImport", profile.sourceProfile, {
    provider: "arr-migration", sourceId: profile.sourceProfile.key,
  });
  return "merged";
}

async function importRepresentation(
  db: Db,
  profile: ProfilePayload,
  qualityId: string,
  domain: "movie" | "series",
  defaultSetupRevision?: string,
  assignment?: { profileId: string; identityId: string }
): Promise<string> {
  const source = profile.sourceProfile!;
  const identity = profile.targetProfile
    ? JSON.stringify([source.key, profile.targetProfile.id, profile.targetProfile.fingerprint])
    : source.key;
  const setup = defaultSetupRevision ? await readArrDefaultSetup(db, domain) : undefined;
  if (setup && setup.revision !== defaultSetupRevision)
    throw new Error("The default representation layout changed since preview");
  const suffix = createHash("sha256")
    .update(setup ? JSON.stringify([identity, setup.layoutRevision]) : identity).digest("hex").slice(0, 20);
  const name = `Arr ${source.app} ${source.sourceId} ${domain} · ${suffix}`;
  const slots = [
    normalizeRepresentationSlot({
      ...(setup?.slot ?? {
        key: "default", label: "Default", rootFolderId: null, clientTag: null, required: true,
      }),
      qualityProfileId: qualityId,
    }),
  ];
  if (assignment) {
    // Both roots can have moved since this assignment's deterministic name was calculated.
    // Keep an existing assignment only when its reviewed root, policy and provenance agree.
    const repaired = await db.selectFrom("representation_profiles as p")
      .innerJoin("app_settings as s", (join) => join.on("s.key", "=", arrProfileRootRepairKey(assignment.profileId)))
      .select(["p.slots", "s.value"])
      .where("p.id", "=", assignment.profileId)
      .where("p.domain", "=", domain)
      .where("p.is_default", "=", 0)
      .executeTakeFirst();
    if (repaired) {
      const receipt = JSON.parse(repaired.value) as Partial<ArrProfileRootRepair> | null;
      const origin = await new MetadataRepository(db)
        .getField<ArrProfileReference>(assignment.identityId, "arrProfileImport");
      if (
        receipt?.sourceKey === source.key &&
        typeof receipt.previousRootFolderId === "string" &&
        typeof receipt.rootFolderId === "string" &&
        receipt.previousRootFolderId !== receipt.rootFolderId &&
        receipt.rootFolderId === slots[0]!.rootFolderId &&
        origin?.sourceProvider === "arr-migration" &&
        origin.sourceId === source.key &&
        origin.value?.key === source.key &&
        origin.value.fingerprint === source.fingerprint &&
        JSON.stringify(JSON.parse(repaired.slots).map(normalizeRepresentationSlot)) === JSON.stringify(slots)
      ) return assignment.profileId;
    }
  }
  const existing = await db
    .selectFrom("representation_profiles")
    .selectAll()
    .where("name", "=", name)
    .execute();
  if (existing.length) {
    const row = existing[0]!;
    const current = JSON.parse(row.slots).map(normalizeRepresentationSlot);
    if (
      existing.length !== 1 ||
      row.domain !== domain ||
      row.is_default !== 0 ||
      (JSON.stringify(current) !== JSON.stringify(slots) &&
        !await matchesRepairedArrProfileRoot(db, row.id, source.key, slots, current))
    )
      throw new Error(
        "Existing imported representation profile differs; reconcile it before importing media"
      );
    return row.id;
  }
  return new RepresentationProfileRepository(db).create({ name, domain, isDefault: false, slots });
}

interface Repos {
  movies: MovieRepository;
  series: SeriesRepository;
  music: MusicRepository;
  books: BookRepository;
  identities: IdentityRepository;
  comics: ComicRepository;
}

/**
 * ST072 — a Bazarr-derived domain default goes through the same guarded settings write as the
 * Subtitles settings route: authorization in the transaction, then the shared writer. The profile
 * is bound by name to the language profile this plan created or found. A default set meanwhile
 * to the same profile is skipped; any other value is preserved and the item refused.
 */
async function applySubtitleDefault(
  db: Db,
  item: PlanItem,
  options: ApplyOptions
): Promise<"created" | "skipped"> {
  const payload = item.payload as Partial<SubtitleDefaultPayload> | null;
  if (
    !payload ||
    !isSubtitleDefaultDomain(payload.domain) ||
    typeof payload.profileName !== "string" ||
    !payload.profileName
  )
    throw new Error("Subtitle default item is malformed; preview the migration again");
  const { domain, profileName } = payload;
  if (!options.authorizeSettingsMutation)
    throw new Error("Subtitle defaults need the guarded settings path; nothing was changed");
  const authorize = options.authorizeSettingsMutation;
  return db.transaction().execute(async (trx) => {
    if (!(await authorize(trx)))
      throw new Error("Settings changes are disabled in the current mode; nothing was changed");
    const profiles = await trx
      .selectFrom("language_profiles")
      .select("id")
      .where("name", "=", profileName)
      .limit(2)
      .execute();
    if (profiles.length !== 1)
      throw new Error(
        profiles.length === 0
          ? `Language profile "${profileName}" did not commit; the subtitle default was not set`
          : `More than one language profile is named "${profileName}"; choose the default in Subtitles settings`
      );
    const profileId = profiles[0]!.id;
    const current = await trx
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", subtitleDefaultSettingKey(domain))
      .executeTakeFirst();
    if (current?.value === profileId) return "skipped" as const;
    const finishConfiguration = await options.beforeConfigurationMutation?.(trx, [item]);
    try {
      await writeSubtitleDomainDefault(trx, domain, profileId, { expected: null });
    } catch (error) {
      if (error instanceof SubtitleDefaultError && error.code === "changed")
        throw new Error(
          "A different subtitle default was set since the preview; it is kept. Preview the migration again"
        );
      throw error;
    }
    await finishConfiguration?.();
    return "created" as const;
  });
}

async function applyItem(
  db: Db,
  item: PlanItem,
  repos: Repos,
  cipher?: ApplyCipher,
  assignedProfile?: ProfilePayload,
  defaultSetupRevision?: string
): Promise<"created" | "merged" | "skipped"> {
  const seal = (v: string | null): string | null => (cipher && v ? cipher.encrypt(v) : v);
  switch (item.kind) {
    case "list-exclusions": {
      const { app, entries } = item.payload as {
        app?: unknown;
        entries?: { externalKey?: unknown; title?: unknown; year?: unknown }[];
      };
      if (!Array.isArray(entries) || entries.length > 5000 || typeof app !== "string")
        throw new Error("List exclusion import refused malformed evidence");
      const valid = entries.filter(
        (entry): entry is { externalKey: string; title: string; year: number | null } =>
          typeof entry.externalKey === "string" && /^(tmdb|tvdb):[1-9]\d{0,14}$/.test(entry.externalKey) &&
          typeof entry.title === "string" && entry.title.length > 0 && entry.title.length <= 300 &&
          (entry.year === null || (typeof entry.year === "number" && Number.isInteger(entry.year)))
      );
      if (valid.length !== entries.length) throw new Error("List exclusion import refused malformed evidence");
      const run = async (trx: Db) => {
        const present = new Set<string>();
        for (let i = 0; i < valid.length; i += 500) {
          const keys = valid.slice(i, i + 500).map((entry) => entry.externalKey);
          for (const row of await trx.selectFrom("list_exclusions").select("external_key")
            .where("source_id", "is", null).where("external_key", "in", keys).execute())
            if (row.external_key) present.add(row.external_key);
        }
        const fresh = valid.filter((entry) => !present.has(entry.externalKey));
        const source = app === "radarr" ? "Radarr" : app === "sonarr" ? "Sonarr" : app;
        for (let i = 0; i < fresh.length; i += 200)
          await trx.insertInto("list_exclusions").values(fresh.slice(i, i + 200).map((entry) => ({
            id: randomUUID(),
            source_id: null,
            external_key: entry.externalKey,
            title: entry.title,
            year: entry.year,
            reason: `Excluded in ${source}`,
            created_at: nowIso(),
            created_by: null,
          }))).execute();
        return fresh.length ? ("created" as const) : ("skipped" as const);
      };
      return db.isTransaction ? run(db) : db.transaction().execute(run);
    }
    case "tag-rule": {
      if (!assignedProfile) throw new Error("Tag rule import refused: its quality profile is missing");
      const qualityProfileId = assignedProfile.targetProfile?.id ?? (await resolveProfile(db, assignedProfile));
      if (!qualityProfileId) throw new Error("Tag rule import refused: its quality profile did not commit");
      return applyTagProfileRule(db, (item.payload as { tagLabels?: unknown }).tagLabels, qualityProfileId);
    }
    case "tag": {
      const { label } = item.payload as { label: string };
      return withRepresentationWrite<"created" | "skipped">(db, async (trx) => {
        const exists = await trx
          .selectFrom("compat_tags")
          .select("id")
          .where("label", "=", label)
          .executeTakeFirst();
        if (exists) return "skipped";
        const max = await trx
          .selectFrom("compat_tags")
          .select((eb) => eb.fn.max("id").as("m"))
          .executeTakeFirst();
        await trx
          .insertInto("compat_tags")
          .values({ id: Number(max?.m ?? 0) + 1, label, created_at: nowIso() })
          .execute();
        return "created";
      });
    }

    case "quality-profile": {
      const p = item.payload as ProfilePayload;
      if (p.sourceProfile && profileFingerprint(p) !== p.sourceProfile.fingerprint)
        throw new Error("Source profile fingerprint mismatch");
      if (p.targetProfile) {
        if (!p.sourceProfile) throw new Error("Mapped policy requires a qualified source profile");
        await resolveProfile(db, p);
        return "skipped";
      }
      const qualityGroups = validateQualityGroups(p.qualityGroups);
      if (
        !Array.isArray(p.allowed) ||
        !p.allowed.length ||
        p.allowed.some((q) => !(QUALITIES as readonly string[]).includes(q)) ||
        new Set(p.allowed).size !== p.allowed.length ||
        !p.cutoff ||
        !p.allowed.includes(p.cutoff)
      ) {
        throw new Error(
          "Quality profile requires unique supported allowed qualities and an allowed cutoff"
        );
      }
      const scores: Record<string, number> = {};
      if (!p.formatScores || typeof p.formatScores !== "object" || Array.isArray(p.formatScores))
        throw new Error("Invalid format score map");
      for (const [name, score] of Object.entries(p.formatScores)) {
        if (!Number.isSafeInteger(score)) throw new Error(`Invalid score for ${name}`);
        if (score === 0) continue;
        const formats = await db
          .selectFrom("custom_formats")
          .selectAll()
          .where("name", "=", name)
          .execute();
        const format = formats[0];
        if (!format || formats.length !== 1)
          throw new Error(`Scored custom format ${name} is unavailable or ambiguous`);
        validateDesiredFormats([
          {
            name: format.name,
            spec: validateCustomFormatSpec(JSON.parse(format.spec)),
            mediaDomains: format.media_domains
              ? (JSON.parse(format.media_domains) as string[])
              : null,
          },
        ]);
        if (Object.hasOwn(scores, format.id)) throw new Error(`Duplicate score reference ${name}`);
        scores[format.id] = score;
      }
      if (await resolveProfile(db, p)) return "skipped";
      await db
        .insertInto("quality_profiles")
        .values({
          id: randomUUID(),
          name: p.name,
          items: JSON.stringify(p.allowed),
          quality_groups: qualityGroups ? JSON.stringify(qualityGroups) : null,
          cutoff: p.cutoff ?? p.allowed.at(-1) ?? "WEBDL-1080p",
          upgrades_allowed: p.upgradesAllowed ? 1 : 0,
          min_format_score: p.minFormatScore,
          cutoff_format_score: p.cutoffFormatScore,
          format_scores: JSON.stringify(scores),
          size_limits: JSON.stringify(p.sizeLimits ?? {}),
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
      return "created";
    }

    case "custom-format": {
      const p = item.payload as {
        name: string;
        spec: unknown;
        mediaDomains?: string[] | null;
        trashId?: string | null;
      };
      const spec = validateCustomFormatSpec(p.spec);
      validateDesiredFormats([
        { name: p.name, spec, mediaDomains: p.mediaDomains ?? null, trashId: p.trashId ?? null },
      ]);
      if (
        p.mediaDomains != null &&
        (!Array.isArray(p.mediaDomains) ||
          !p.mediaDomains.length ||
          p.mediaDomains.some(
            (domain) =>
              !["movie", "series", "anime", "music", "book", "comic", "other"].includes(domain)
          ))
      )
        throw new Error("Invalid custom format media domains");
      if (p.trashId != null && typeof p.trashId !== "string")
        throw new Error("Invalid custom format TRaSH id");
      const existingFormats = await db
        .selectFrom("custom_formats")
        .selectAll()
        .where("name", "=", p.name)
        .execute();
      if (existingFormats.length > 1) throw new Error(`Ambiguous custom format name ${p.name}`);
      const exists = existingFormats[0];
      if (exists) {
        if (
          customFormatSemanticKey(JSON.parse(exists.spec)) !== customFormatSemanticKey(spec) ||
          JSON.stringify(exists.media_domains ? JSON.parse(exists.media_domains) : null) !==
            JSON.stringify(p.mediaDomains ?? null)
        )
          throw new Error(`Existing custom format ${p.name} differs from reviewed import`);
        return "skipped";
      }
      await db
        .insertInto("custom_formats")
        .values({
          id: randomUUID(),
          name: p.name,
          spec: JSON.stringify(spec),
          media_domains: p.mediaDomains ? JSON.stringify(p.mediaDomains) : null,
          trash_id: p.trashId ?? null,
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
      return "created";
    }

    case "indexer": {
      const p = item.payload as {
        name: string;
        protocol: string;
        url: string;
        apiKey: string | null;
        categories: number[];
        priority: number;
        enabled: boolean;
      };
      if (item.action === "merge") {
        // Only the key of the existing indexer at exactly this endpoint is set; nothing else changes.
        if (!p.apiKey || isHiddenSecret(p.apiKey)) return "skipped";
        const target = (
          await db.selectFrom("indexers").select(["id", "url"]).where("name", "=", p.name).execute()
        ).find((row) => indexerEndpointKey(row.url) === indexerEndpointKey(p.url));
        if (!target) return "skipped";
        await db
          .updateTable("indexers")
          .set({ api_key: seal(p.apiKey), updated_at: nowIso() })
          .where("id", "=", target.id)
          .execute();
        return "merged";
      }
      const exists = await db
        .selectFrom("indexers")
        .select("id")
        .where("name", "=", p.name)
        .executeTakeFirst();
      if (exists) return "skipped";
      await db
        .insertInto("indexers")
        .values({
          id: randomUUID(),
          name: p.name,
          protocol: p.protocol as "torznab",
          enabled: p.enabled ? 1 : 0,
          priority: p.priority,
          url: p.url,
          api_key: seal(isHiddenSecret(p.apiKey) ? null : p.apiKey),
          categories: JSON.stringify(p.categories),
          definition_id: null,
          settings: "{}",
          request_delay_ms: null,
          rate_limit_per_hour: null,
          query_limit_per_day: null,
          grab_limit_per_day: null,
          minimum_seeders: null,
          seed_ratio: null,
          seed_time_minutes: null,
          pack_seed_time_minutes: null,
          proxy: null,
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
      return "created";
    }

    case "download-client": {
      const p = item.payload as {
        name: string;
        kind: string;
        host: string | null;
        port: number | null;
        useSsl: boolean;
        urlBase: string | null;
        username: string | null;
        password: string | null;
        apiKey: string | null;
        category: string | null;
        enabled: boolean;
        priority: number;
      };
      const exists = await db
        .selectFrom("download_clients")
        .select("id")
        .where("name", "=", p.name)
        .executeTakeFirst();
      if (exists) return "skipped";
      await db
        .insertInto("download_clients")
        .values({
          id: randomUUID(),
          name: p.name,
          kind: p.kind,
          enabled: p.enabled ? 1 : 0,
          priority: p.priority,
          host: p.host,
          port: p.port,
          use_ssl: p.useSsl ? 1 : 0,
          url_base: p.urlBase,
          username: p.username,
          password: seal(p.password),
          api_key: seal(p.apiKey),
          category: p.category,
          settings: "{}",
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
      return "created";
    }

    case "delay-profile": {
      const p = item.payload as {
        preferredProtocol: string;
        usenetDelayMinutes: number;
        torrentDelayMinutes: number;
        bypassIfHighestQuality?: boolean;
        expectedDelayProfile?: Selectable<DelayProfilesTable> | null;
        scoped?: true;
        name?: string;
        tagLabels?: string[];
        mediaDomains?: string[];
      };
      if (p.scoped) return applyScopedDelayProfile(db, p as ScopedDelayPayload);
      const applyDelay = async (trx: Db) => {
        // Same serialization key as the delay settings API; acquire it before reading profiles.
        const key = "delay.profiles.revision";
        await trx
          .insertInto("app_settings")
          .values({ key, value: randomUUID(), updated_at: nowIso() })
          .onConflict((oc) => oc.column("key").doNothing())
          .execute();
        const guard = await trx
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", key)
          .executeTakeFirstOrThrow();
        const locked = await trx
          .updateTable("app_settings")
          .set({ value: randomUUID(), updated_at: nowIso() })
          .where("key", "=", key)
          .where("value", "=", guard.value)
          .executeTakeFirst();
        if (Number(locked.numUpdatedRows) !== 1)
          throw new Error("Delay profiles changed; preview the migration again");
        if (
          await trx
            .selectFrom("app_settings")
            .select("key")
            .where("key", "=", "delay.activeProfileId")
            .executeTakeFirst()
        ) {
          throw new Error(
            "An explicit active delay profile is configured; review donor delay settings in Settings instead of overwriting another profile"
          );
        }
        const row = await trx
          .selectFrom("delay_profiles")
          .selectAll()
          .orderBy("created_at")
          .orderBy("id")
          .executeTakeFirst();
        const expected = p.expectedDelayProfile;
        if (
          !row ||
          !expected ||
          Object.keys(row).some(
            (column) =>
              row[column as keyof DelayProfilesTable] !==
              expected[column as keyof DelayProfilesTable]
          )
        ) {
          throw new Error(
            "Delay profile changed or preview evidence is missing; preview the migration again"
          );
        }
        const updated = await trx
          .updateTable("delay_profiles")
          .set({
            bypass_above_format_score: null,
            ...(p.bypassIfHighestQuality === undefined ? {} : { bypass_if_highest_quality: p.bypassIfHighestQuality ? 1 : 0 }),
            preferred_protocol: (["torrent", "usenet", "either"].includes(p.preferredProtocol)
              ? p.preferredProtocol
              : "either") as "either",
            usenet_delay_minutes: p.usenetDelayMinutes,
            torrent_delay_minutes: p.torrentDelayMinutes,
          })
          .where("id", "=", row.id)
          .where("name", "=", row.name)
          .where("preferred_protocol", "=", row.preferred_protocol)
          .where("torrent_delay_minutes", "=", row.torrent_delay_minutes)
          .where("usenet_delay_minutes", "=", row.usenet_delay_minutes)
          .where(
            "bypass_above_format_score",
            row.bypass_above_format_score === null ? "is" : "=",
            row.bypass_above_format_score
          )
          .where("created_at", "=", row.created_at)
          .executeTakeFirst();
        if (Number(updated.numUpdatedRows) !== 1)
          throw new Error("Delay profile changed; preview the migration again");
        await trx
          .updateTable("acquisition_delays")
          .set({
            next_at: nowIso(),
            updated_at: nowIso(),
            reason: "delay policy imported; reconsideration scheduled",
          })
          .where("state", "=", "pending")
          .execute();
        return "merged" as const;
      };
      return db.isTransaction ? applyDelay(db) : db.transaction().execute(applyDelay);
    }

    case "naming": {
      const { settings } = item.payload as { settings: Record<string, string> };
      if (item.action === "create") {
        const [key, value] = Object.entries(settings)[0]!;
        const inserted = await db
          .insertInto("app_settings")
          .values({ key, value, updated_at: nowIso() })
          .onConflict((oc) => oc.column("key").doNothing())
          .returning("key")
          .executeTakeFirst();
        if (inserted) return "created";
        const current = await db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", key)
          .executeTakeFirst();
        if (current?.value === value) return "skipped";
        throw new Error(`Naming template ${key} changed; preview the migration again`);
      }
      // Defense in depth: a naming item may only write naming template settings.
      for (const [key, value] of Object.entries(settings))
        if (!/^naming\.[a-z][A-Za-z0-9]{0,63}$/.test(key) || typeof value !== "string")
          throw new Error(`Naming import refused a non-template setting: ${key.slice(0, 80)}`);
      for (const [key, value] of Object.entries(settings)) {
        const exists = await db
          .selectFrom("app_settings")
          .select("key")
          .where("key", "=", key)
          .executeTakeFirst();
        if (exists) {
          await db
            .updateTable("app_settings")
            .set({ value, updated_at: nowIso() })
            .where("key", "=", key)
            .execute();
        } else {
          await db
            .insertInto("app_settings")
            .values({ key, value, updated_at: nowIso() })
            .execute();
        }
      }
      return "merged";
    }

    case "language-profile": {
      const p = item.payload as {
        name: string;
        requirements: { language: string; forced: string; hearingImpaired: string }[];
      };
      const exists = await db
        .selectFrom("language_profiles")
        .select("id")
        .where("name", "=", p.name)
        .executeTakeFirst();
      if (exists) return "skipped";
      await db
        .insertInto("language_profiles")
        .values({
          id: randomUUID(),
          name: p.name,
          requirements: JSON.stringify(p.requirements),
          audio_exclusions: "[]",
          equivalences: "{}",
          created_at: nowIso(),
        })
        .execute();
      return "created";
    }

    case "movie": {
      const p = item.payload as {
        title: string;
        year: number | null;
        tmdbId: string;
        imdbId: string | null;
        runtime?: number;
        runtimeSource?: { provider: string; sourceId: string };
        monitored: boolean;
        tagLabels?: string[];
      };
      const existing = await db
        .selectFrom("external_aliases")
        .select("identity_id")
        .where("provider", "=", "tmdb")
        .where("namespace", "=", "movie")
        .where("value", "=", p.tmdbId)
        .executeTakeFirst();
      if (existing) {
        // A reviewed merge only adds the donor's tags; nothing else about the movie changes.
        if (item.action !== "merge") return "skipped";
        return (await linkTagLabels(db, `movie:${existing.identity_id}`, p.tagLabels)) > 0 ? "merged" : "skipped";
      }
      const identityId = await repos.movies.create({
        title: p.title,
        ...(p.year != null ? { year: p.year } : {}),
        monitored: p.monitored,
        // migrated/taken-over movies keep the pre-0131 rule (owner decision 2026-10-28)
        minimumAvailability: "legacy_status",
      });
      await repos.identities.setExternalAlias(identityId, {
        provider: "tmdb",
        namespace: "movie",
        value: p.tmdbId,
      });
      await linkTagLabels(db, `movie:${identityId}`, p.tagLabels);
      if (p.imdbId) {
        await repos.identities.setExternalAlias(identityId, {
          provider: "imdb",
          namespace: "movie",
          value: p.imdbId,
        });
      }
      if (p.runtime != null && Number.isFinite(p.runtime) && p.runtime > 0 && p.runtimeSource)
        await new MetadataRepository(db).setField(
          identityId,
          "runtime",
          p.runtime,
          p.runtimeSource
        );
      if (assignedProfile) {
        const qualityId = await resolveProfile(db, assignedProfile);
        if (!qualityId) throw new Error("Assigned quality profile disappeared");
        const representationId = await importRepresentation(
          db,
          assignedProfile,
          qualityId,
          "movie",
          defaultSetupRevision
        );
        await db
          .updateTable("movies")
          .set({ representation_profile_id: representationId })
          .where("identity_id", "=", identityId)
          .execute();
        await new MetadataRepository(db).setField(
          identityId,
          "arrProfileImport",
          assignedProfile.sourceProfile,
          { provider: "arr-migration", sourceId: assignedProfile.sourceProfile!.key }
        );
      }
      return "created";
    }

    case "series": {
      const p = item.payload as {
        title: string;
        year: number | null;
        tvdbId: string;
        monitored: boolean;
        seriesType?: SonarrSeriesType;
        seasonFolder?: boolean;
        sceneNumbering?: boolean;
        tagLabels?: string[];
        seasons: { seasonNumber: number; monitored: boolean }[];
        episodes: {
          season: number;
          episode: number;
          title: string | null;
          runtime?: number;
          runtimeSource?: { provider: string; sourceId: string };
          airDate: string | null;
          absolute: number | null;
          monitored: boolean;
        }[];
      };
      const existing = await db
        .selectFrom("external_aliases")
        .select("identity_id")
        .where("provider", "=", "tvdb")
        .where("namespace", "=", "series")
        .where("value", "=", p.tvdbId)
        .executeTakeFirst();
      const seriesType = sonarrSeriesType(p.seriesType);
      if (existing) {
        // A reviewed merge only fills in a missing series type; episodes and monitoring stay as they are.
        if (item.action !== "merge") return "skipped";
        const row = await db.selectFrom("series").select("monitor_policy")
          .where("identity_id", "=", existing.identity_id).executeTakeFirst();
        const filled = row
          ? (fillSeriesPolicy(row.monitor_policy, seriesType, p.seasonFolder !== false, p.sceneNumbering === true)?.policy ?? null)
          : null;
        if (filled !== null)
          await db.updateTable("series").set({ monitor_policy: filled })
            .where("identity_id", "=", existing.identity_id).execute();
        const tagged = await linkTagLabels(db, `series:${existing.identity_id}`, p.tagLabels);
        return filled !== null || tagged > 0 ? "merged" : "skipped";
      }
      const identityId = await repos.series.create({
        title: p.title,
        ...(p.year != null ? { year: p.year } : {}),
        monitored: p.monitored,
      });
      await linkTagLabels(db, `series:${identityId}`, p.tagLabels);
      const typedPolicy = fillSeriesPolicy(null, seriesType, p.seasonFolder !== false, p.sceneNumbering === true)?.policy ?? null;
      if (typedPolicy !== null)
        await db.updateTable("series").set({ monitor_policy: typedPolicy })
          .where("identity_id", "=", identityId).execute();
      await repos.identities.setExternalAlias(identityId, {
        provider: "tvdb",
        namespace: "series",
        value: p.tvdbId,
      });
      const seasonNumbers = new Set(p.seasons.map((s) => s.seasonNumber));
      for (const e of p.episodes) seasonNumbers.add(e.season);
      for (const n of [...seasonNumbers].sort((a, b) => a - b)) {
        const monitored = p.seasons.find((s) => s.seasonNumber === n)?.monitored ?? true;
        await repos.series.addSeason(identityId, n, monitored);
      }
      for (const e of p.episodes) {
        const episodeId = await repos.series.addEpisode(identityId, {
          seasonNumber: e.season,
          episodeNumber: e.episode,
          ...(e.title ? { title: e.title } : {}),
          ...(e.airDate ? { airDate: e.airDate } : {}),
          ...(e.absolute != null ? { absoluteNumber: e.absolute } : {}),
          monitored: e.monitored,
        });
        if (e.runtime != null && Number.isFinite(e.runtime) && e.runtime > 0 && e.runtimeSource)
          await new MetadataRepository(db).setField(
            episodeId,
            "runtime",
            e.runtime,
            e.runtimeSource
          );
      }
      if (assignedProfile) {
        const qualityId = await resolveProfile(db, assignedProfile);
        if (!qualityId) throw new Error("Assigned quality profile disappeared");
        const representationId = await importRepresentation(
          db,
          assignedProfile,
          qualityId,
          "series",
          defaultSetupRevision
        );
        await db
          .updateTable("series")
          .set({ representation_profile_id: representationId })
          .where("identity_id", "=", identityId)
          .execute();
        await new MetadataRepository(db).setField(
          identityId,
          "arrProfileImport",
          assignedProfile.sourceProfile,
          { provider: "arr-migration", sourceId: assignedProfile.sourceProfile!.key }
        );
      }
      return "created";
    }

    case "comic-series": {
      const p = item.payload as ComicSeriesPayload;
      const existing = await db
        .selectFrom("external_aliases")
        .select("identity_id")
        .where("provider", "=", "comicvine")
        .where("namespace", "=", "comic-series")
        .where("value", "=", p.comicVineId)
        .executeTakeFirst();
      if (existing) return "skipped";
      const seriesId = await repos.comics.createSeries({
        title: p.title,
        publisher: p.publisher,
        startYear: p.startYear,
        coverUrl: p.coverUrl,
        status: p.status,
        monitored: p.monitored,
        totalIssues: p.totalIssues,
      });
      await repos.comics.addSeriesAlias(seriesId, "comicvine", "comic-series", p.comicVineId);
      for (const issue of p.issues) {
        const issueId = await repos.comics.upsertIssue(seriesId, {
          issueIdentifier: issue.identifier,
          title: issue.title,
          coverDate: issue.coverDate,
          storeDate: issue.storeDate,
          monitored: issue.monitored,
        });
        if (issue.comicVineId) {
          await repos.identities.setExternalAlias(issueId, {
            provider: "comicvine",
            namespace: "comic-issue",
            value: issue.comicVineId,
          });
        }
      }
      return "created";
    }

    case "artist": {
      const p = item.payload as ArtistPayload;
      let identityId: string | null = null;
      if (p.musicbrainzId) {
        const existing = await db
          .selectFrom("external_aliases")
          .select("identity_id")
          .where("provider", "=", "musicbrainz")
          .where("namespace", "=", "artist")
          .where("value", "=", p.musicbrainzId)
          .executeTakeFirst();
        if (existing) {
          if (item.action !== "merge") return "skipped";
          identityId = existing.identity_id;
        }
      }
      const created = identityId == null;
      if (identityId == null) {
        identityId = await repos.music.createArtist({ name: p.name, monitored: p.monitored });
        if (p.musicbrainzId) {
          await repos.identities.setExternalAlias(identityId, {
            provider: "musicbrainz",
            namespace: "artist",
            value: p.musicbrainzId,
          });
        }
      }
      // P1C: albums + tracks, keyed by MusicBrainz release-group id so a re-run adds only what is missing
      const knownAlbums = new Set(
        (
          await db
            .selectFrom("external_aliases")
            .select("value")
            .where("provider", "=", "musicbrainz")
            .where("namespace", "=", "album")
            .execute()
        ).map((a) => a.value)
      );
      let added = 0;
      for (const album of p.albums ?? []) {
        if (album.musicbrainzId && knownAlbums.has(album.musicbrainzId)) continue;
        const { albumId } = await repos.music.addAlbum(identityId, {
          title: album.title,
          ...(album.releaseYear != null ? { releaseYear: album.releaseYear } : {}),
          albumType: album.albumType,
          tracks: album.tracks.map((t) => ({
            disc: t.disc,
            track: t.track,
            title: t.title,
            ...(t.recordingId ? { recordingId: t.recordingId } : {}),
            ...(t.durationSeconds != null ? { durationSeconds: t.durationSeconds } : {}),
          })),
        });
        if (!album.monitored) {
          await db
            .updateTable("album_groups")
            .set({ monitored: 0 })
            .where("identity_id", "=", albumId)
            .execute();
        }
        if (album.musicbrainzId) {
          await repos.identities.setExternalAlias(albumId, {
            provider: "musicbrainz",
            namespace: "album",
            value: album.musicbrainzId,
          });
          knownAlbums.add(album.musicbrainzId);
        }
        added++;
      }
      return created ? "created" : added > 0 ? "merged" : "skipped";
    }

    case "author": {
      const p = item.payload as { name: string; monitored: boolean };
      const existing = await db
        .selectFrom("authors")
        .select("identity_id")
        .where("name", "=", p.name)
        .executeTakeFirst();
      if (existing) return "skipped";
      await repos.books.createAuthor({ name: p.name, monitored: p.monitored });
      return "created";
    }

    default:
      return "skipped";
  }
}

type PreviewProfileClaim = Pick<ArrProfileTarget, "id" | "revision"> & { full?: ArrProfileTarget };

function previewProfileClaims(plan: MigrationPlan): PreviewProfileClaim[] {
  const claims: PreviewProfileClaim[] = [];
  const claim = (value: unknown, full: boolean): void => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new ArrProfileAssignmentError("Invalid target profile evidence; review again");
    const target = value as Record<string, unknown>;
    if (
      typeof target.id !== "string" ||
      !target.id ||
      target.id.length > 128 ||
      typeof target.revision !== "string" ||
      !/^[a-f0-9]{64}$/.test(target.revision) ||
      Object.keys(target).length !== (full ? 5 : 2) ||
      (full &&
        (typeof target.name !== "string" ||
          typeof target.updatedAt !== "string" ||
          !Number.isFinite(Date.parse(target.updatedAt)) ||
          typeof target.fingerprint !== "string" ||
          !/^[a-f0-9]{64}$/.test(target.fingerprint)))
    )
      throw new ArrProfileAssignmentError("Invalid target profile evidence; review again");
    claims.push({
      id: target.id,
      revision: target.revision,
      ...(full ? { full: target as unknown as ArrProfileTarget } : {}),
    });
  };
  const assignments = plan.options?.arrProfileAssignments;
  if (assignments !== undefined) {
    if (!Array.isArray(assignments) || assignments.length > 128)
      throw new ArrProfileAssignmentError("Invalid target profile assignments; review again");
    for (const assignment of assignments) claim(assignment?.target, false);
  }
  for (const item of plan.items) {
    if (item.kind !== "quality-profile") continue;
    const payload = item.payload;
    if (payload && typeof payload === "object")
      for (const field of ["targetProfile", "qualityBasis"] as const)
        if (Object.hasOwn(payload, field)) claim((payload as Record<string, unknown>)[field], true);
  }
  return claims;
}

/** Persists a (REDACTED) report row; raw secrets never reach migration_reports. */
export async function storeReport(
  db: Db,
  plan: MigrationPlan,
  mode: "preview" | "apply",
  result: ApplyResult | null
): Promise<string> {
  if (mode === "preview") {
    const claims = previewProfileClaims(plan);
    if (claims.length) {
      const admit = async (trx: Db) => {
        await lockCustomFormats(trx);
        return withRepresentationWrite(trx, async (connection) => {
          await lockQualityProfileReferences(
            connection,
            claims.map((claim) => claim.id)
          );
          const current = new Map<string, ArrProfileTarget>();
          for (const id of new Set(claims.map((claim) => claim.id)))
            current.set(id, await readArrProfileTarget(connection, id));
          // Deduplicate row locks and reads, never the reviewed claims themselves.
          for (const claim of claims) {
            const target = current.get(claim.id)!;
            if (
              target.revision !== claim.revision ||
              (claim.full &&
                (target.name !== claim.full.name ||
                  target.updatedAt !== claim.full.updatedAt ||
                  target.fingerprint !== claim.full.fingerprint))
            )
              throw new ArrProfileAssignmentError("Selected target profile changed; review again");
          }
          return insertReport(connection, plan, mode, result);
        });
      };
      return db.isTransaction ? admit(db) : db.transaction().execute(admit);
    }
  }
  return insertReport(db, plan, mode, result);
}

async function insertReport(
  db: Db,
  plan: MigrationPlan,
  mode: "preview" | "apply",
  result: ApplyResult | null
): Promise<string> {
  const id = randomUUID();
  await db
    .insertInto("migration_reports")
    .values({
      id,
      source_app: plan.source.app,
      source_version: plan.source.version,
      source_location: plan.source.location,
      mode,
      plan: JSON.stringify(redactPlan(plan)),
      result: result ? JSON.stringify(result) : null,
      created_at: nowIso(),
      // R7: hash the FULL (unredacted) plan so apply can prove it matches what was previewed.
      plan_hash: planHash(plan),
    })
    .execute();
  return id;
}

interface ScopedDelayPayload {
  name: string;
  tagLabels: string[];
  mediaDomains: string[];
  preferredProtocol: string;
  usenetDelayMinutes: number;
  torrentDelayMinutes: number;
  bypassIfHighestQuality?: boolean;
}

/**
 * ST040: a tag-scoped donor delay profile becomes a new tag- and library-scoped Mediarr profile. It
 * is never the default, never replaces another profile (same name = already imported), and binds the
 * donor tags by label: the tag items of this plan run first, so a missing tag refuses the item.
 */
async function applyScopedDelayProfile(db: Db, p: ScopedDelayPayload): Promise<"created" | "skipped"> {
  const delays = [p.usenetDelayMinutes, p.torrentDelayMinutes];
  if (
    typeof p.name !== "string" || !p.name.trim() || p.name.length > 100 ||
    !Array.isArray(p.tagLabels) || p.tagLabels.length === 0 || p.tagLabels.length > 100 ||
    !Array.isArray(p.mediaDomains) || p.mediaDomains.some((d) => !["movie", "series", "anime", "music"].includes(d)) ||
    !["torrent", "usenet", "either"].includes(p.preferredProtocol) ||
    delays.some((value) => !Number.isInteger(value) || value < 0 || value > 10080)
  )
    throw new Error("Scoped delay profile import refused malformed evidence");
  const run = async (trx: Db) => {
    // Same serialization key as the delay settings API; acquire it before reading profiles.
    const key = "delay.profiles.revision";
    await trx.insertInto("app_settings").values({ key, value: randomUUID(), updated_at: nowIso() })
      .onConflict((oc) => oc.column("key").doNothing()).execute();
    const guard = await trx.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirstOrThrow();
    const locked = await trx.updateTable("app_settings").set({ value: randomUUID(), updated_at: nowIso() })
      .where("key", "=", key).where("value", "=", guard.value).executeTakeFirst();
    if (Number(locked.numUpdatedRows) !== 1) throw new Error("Delay profiles changed; preview the migration again");
    if (await trx.selectFrom("delay_profiles").select("id").where("name", "=", p.name).executeTakeFirst())
      return "skipped" as const;
    const tags = await trx.selectFrom("compat_tags").select(["id", "label"]).where("label", "in", p.tagLabels).execute();
    const ids = [...new Set(p.tagLabels.map((label) => tags.find((tag) => tag.label === label)?.id))];
    if (ids.some((id) => id === undefined))
      throw new Error("A tag of this delay profile does not exist; import the donor tags first");
    // The implicit default is the oldest profile; a scoped profile is always newer and scoped, so
    // the default stays as it is (and a later donor rerun can still update it).
    const first = await trx.selectFrom("delay_profiles").select("created_at").orderBy("created_at").orderBy("id").executeTakeFirst();
    if (!first) throw new Error("No local default delay profile exists; initialize delay settings first");
    const createdAt = nowIso();
    if (createdAt <= first.created_at) throw new Error("Delay profile clock order is ambiguous; preview the migration again");
    await trx.insertInto("delay_profiles").values({
      id: randomUUID(),
      name: p.name,
      preferred_protocol: p.preferredProtocol as "torrent" | "usenet" | "either",
      torrent_delay_minutes: p.torrentDelayMinutes,
      usenet_delay_minutes: p.usenetDelayMinutes,
      bypass_above_format_score: null,
      bypass_if_highest_quality: p.bypassIfHighestQuality ? 1 : 0,
      created_at: createdAt,
      media_domains: JSON.stringify([...new Set(p.mediaDomains)].sort()),
      tag_ids: JSON.stringify((ids as number[]).sort((a, b) => a - b)),
    }).execute();
    return "created" as const;
  };
  return db.isTransaction ? run(db) : db.transaction().execute(run);
}

/**
 * Adds the donor's tags (by label) to a library item and returns how many links were new. Existing
 * links stay; a label without a Mediarr tag is skipped (the plan's tag items create them first).
 */
async function linkTagLabels(db: Db, resourceRef: string, labels: unknown): Promise<number> {
  if (!Array.isArray(labels) || labels.length === 0) return 0;
  const wanted = [...new Set(labels.filter((label): label is string => typeof label === "string" && label.length > 0))].slice(0, 64);
  if (!wanted.length) return 0;
  const tags = await db.selectFrom("compat_tags").select("id").where("label", "in", wanted).execute();
  let added = 0;
  for (const tag of tags) {
    const inserted = await db.insertInto("resource_tags")
      .values({ resource_ref: resourceRef, tag_id: tag.id, created_at: nowIso() })
      .onConflict((oc) => oc.columns(["resource_ref", "tag_id"]).doNothing())
      .executeTakeFirst();
    added += Number(inserted.numInsertedOrUpdatedRows ?? 0);
  }
  return added;
}

/** Adds "items using this quality profile carry these tags" rules; existing rules stay. */
async function applyTagProfileRule(db: Db, labels: unknown, qualityProfileId: string): Promise<"created" | "skipped"> {
  if (!Array.isArray(labels) || !labels.length || labels.some((label) => typeof label !== "string"))
    throw new Error("Tag rule import refused malformed evidence");
  // Same serialization key as the delay settings API; acquire it before reading the rules.
  const key = "delay.profiles.revision";
  await db.insertInto("app_settings").values({ key, value: randomUUID(), updated_at: nowIso() })
    .onConflict((oc) => oc.column("key").doNothing()).execute();
  const guard = await db.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirstOrThrow();
  const locked = await db.updateTable("app_settings").set({ value: randomUUID(), updated_at: nowIso() })
    .where("key", "=", key).where("value", "=", guard.value).executeTakeFirst();
  if (Number(locked.numUpdatedRows) !== 1) throw new Error("Delay profiles changed; preview the migration again");
  const tags = await db.selectFrom("compat_tags").select(["id", "label"]).where("label", "in", labels as string[]).execute();
  const ids = [...new Set((labels as string[]).map((label) => tags.find((tag) => tag.label === label)?.id))];
  if (ids.some((id) => id === undefined))
    throw new Error("A tag of this rule does not exist; import the donor tags first");
  const row = await db.selectFrom("app_settings").select("value").where("key", "=", TAG_PROFILE_RULES_SETTING).executeTakeFirst();
  const current = parseTagProfileRules(row?.value);
  const next = parseTagProfileRules(JSON.stringify([
    ...current,
    ...(ids as number[]).map((tagId) => ({ tagId, qualityProfileId })),
  ]));
  if (next.length === current.length) return "skipped";
  if (next.length >= TAG_PROFILE_RULE_LIMIT) throw new Error("Too many tag rules; remove some before importing");
  await db.insertInto("app_settings")
    .values({ key: TAG_PROFILE_RULES_SETTING, value: JSON.stringify(next), updated_at: nowIso() })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value: JSON.stringify(next), updated_at: nowIso() }))
    .execute();
  await db.updateTable("acquisition_delays")
    .set({ next_at: nowIso(), updated_at: nowIso(), reason: "tag rules imported; reconsideration scheduled" })
    .where("state", "=", "pending").execute();
  return "created";
}
