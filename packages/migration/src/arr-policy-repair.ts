import { sql, type Db } from "@mediarr/database";
import { createHash } from "node:crypto";
import { normalizeRepresentationSlot } from "@mediarr/domain";
import {
  ArrProfileAssignmentError,
  type ArrProfileReference,
  type ProfilePayload,
} from "./arr-profile-policy.js";
import type { ArrSnapshot } from "./arr.js";
import type { MigrationPlan, PlanItem } from "./types.js";
import { ARR_PROFILE_ROOT_REPAIR_PREFIX } from "./arr-profile-root-repair.js";

export function arrIdentitySource(kind: "movie" | "series") {
  return kind === "movie"
    ? ({ table: "movies", provider: "tmdb", key: "tmdbId" } as const)
    : ({ table: "series", provider: "tvdb", key: "tvdbId" } as const);
}

export async function readArrOwners(
  db: Db,
  kind: "movie" | "series",
  value?: string,
  aliasProvider?: string
) {
  const { table, provider } = arrIdentitySource(kind);
  const match = value === undefined ? sql`` : sql`AND a.value = ${value}`;
  return (
    await sql<{ identity_id: string; value: string; representation_profile_id: string | null }>`
    SELECT a.identity_id, a.value, item.representation_profile_id
    FROM external_aliases a JOIN ${sql.table(table)} item ON item.identity_id = a.identity_id
    WHERE a.provider = ${aliasProvider ?? provider} AND a.namespace = ${kind} ${match}
  `.execute(db)
  ).rows;
}

export async function assertArrAssignmentIdentity(db: Db, item: PlanItem) {
  if (item.kind !== "movie" && item.kind !== "series")
    throw new Error("Only reviewed Arr video titles can carry an assignment");
  const { table, key } = arrIdentitySource(item.kind);
  const payload = item.payload as Record<string, unknown>;
  const owners = await readArrOwners(db, item.kind, String(payload[key]));
  const secondaryProvider = item.kind === "movie" ? "imdb" : "tmdb";
  const secondaryId = item.kind === "movie" ? payload.imdbId : payload.tmdbId;
  const secondary = secondaryId
    ? await readArrOwners(db, item.kind, String(secondaryId), secondaryProvider)
    : [];
  const owner = owners[0];
  if (
    item.existingIdentityId
      ? owners.length !== 1 || owner?.identity_id !== item.existingIdentityId
      : owners.length > 0
  )
    throw new Error("The destination identity changed since preview");
  if (secondary.some((alias) => alias.identity_id !== item.existingIdentityId))
    throw new Error("The secondary provider identity changed since preview");
  if (item.existingIdentityId) return owner;

  const title = item.name.normalize("NFKC").trim().toLowerCase();
  const year = typeof payload.year === "number" ? payload.year : null;
  const localTitles = await db.selectFrom(table).select(["title", "year"]).execute();
  if (
    localTitles.some(
      (row) =>
        row.title.normalize("NFKC").trim().toLowerCase() === title &&
        (year === null || row.year === null || year === row.year)
    )
  )
    throw new Error("A possibly matching title appeared since preview");
}

export async function readArrDefaultSetup(db: Db, kind: "movie" | "series") {
  const row = await db
    .selectFrom("representation_profiles")
    .select(["id", "updated_at", "slots"])
    .where("domain", "=", kind)
    .where("is_default", "=", 1)
    .executeTakeFirst();
  const slots = row
    ? (JSON.parse(row.slots).map(normalizeRepresentationSlot) as ReturnType<
        typeof normalizeRepresentationSlot
      >[])
    : [];
  if (row && (slots.length !== 1 || slots[0]?.key !== "default" || !slots[0]?.required))
    throw new ArrProfileAssignmentError("The existing default layout needs individual review.");
  const repairs = await db.selectFrom("representation_profiles as p")
    .innerJoin("app_settings as s", join => join.on("s.key", "=", sql<string>`${ARR_PROFILE_ROOT_REPAIR_PREFIX} || p.id`))
    .select(["p.id", "p.updated_at", "p.slots", "s.value"])
    .where("p.domain", "=", kind).orderBy("p.id").execute();
  const layoutRevision = createHash("sha256").update(JSON.stringify(row ?? null)).digest("hex");
  return {
    // A root repair invalidates an old preview without renaming previously imported profiles.
    revision: repairs.length
      ? createHash("sha256").update(JSON.stringify([layoutRevision, repairs])).digest("hex")
      : layoutRevision,
    layoutRevision,
    slot: slots[0],
  };
}

/** Retain only the policy needed for reviewed donor profiles and positively identified titles. */
export async function scopeArrPolicyRepair(
  db: Db,
  snapshot: ArrSnapshot,
  items: PlanItem[],
  unsupported: MigrationPlan["unsupported"],
  conflicts: MigrationPlan["conflicts"]
): Promise<PlanItem[]> {
  const { source } = snapshot;
  if (source.app !== "radarr" && source.app !== "sonarr")
    throw new ArrProfileAssignmentError("Policy repair requires Radarr or Sonarr.");
  const kind = source.app === "radarr" ? "movie" : "series";
  const { table, provider, key } = arrIdentitySource(kind);
  const profiles = items.filter((item) => {
    if (item.kind !== "quality-profile") return false;
    const profile = item.payload as ProfilePayload;
    return (
      profile.sourceProfile &&
      !profile.targetProfile &&
      Object.values(profile.formatScores).some((score) => score !== 0)
    );
  });
  const sourceKeys = new Set<string>();
  const sourceIds = new Set<number>();
  const requiredFormats = new Set<string>();
  const donorFormats = new Map(
    snapshot.customFormats.map((row) => [Number(row.id), String(row.name)])
  );
  const donorProfiles = new Map(snapshot.qualityProfiles.map((row) => [Number(row.id), row]));
  const secondaryProvider = kind === "movie" ? "imdb" : "tmdb";
  const secondaryKey = kind === "movie" ? "imdbId" : "tmdbId";
  const [formats, storedProfiles, library, aliases, secondaryAliases] = await Promise.all([
    db.selectFrom("custom_formats").select("id").execute(),
    db.selectFrom("quality_profiles").select(["id", "name", "format_scores"]).execute(),
    db.selectFrom(table).select(["identity_id", "title", "year"]).execute(),
    readArrOwners(db, kind),
    readArrOwners(db, kind, undefined, secondaryProvider),
  ]);
  const knownFormatIds = new Set(formats.map((format) => format.id));
  const legacyByName = Map.groupBy(storedProfiles, (row) => row.name);
  for (const item of profiles) {
    const profile = item.payload as ProfilePayload;
    const sourceProfile = profile.sourceProfile!;
    sourceKeys.add(sourceProfile.key);
    sourceIds.add(sourceProfile.sourceId);
    const scores = Object.entries(profile.formatScores).filter(([, score]) => score !== 0);
    for (const [name] of scores) requiredFormats.add(name);
    const donor = donorProfiles.get(sourceProfile.sourceId);
    const identities = typeof donor?.name === "string" ? legacyByName.get(donor.name) : undefined;
    const legacy = identities?.length === 1 ? identities[0] : undefined;
    if (!legacy || legacy.name === profile.name) continue;
    const expected = donorScores(donor, donorFormats);
    const previous = Object.entries(
      JSON.parse(legacy.format_scores) as Record<string, number>
    ).filter(([, score]) => score !== 0);
    if (
      previous.length &&
      previous.every(([id]) => !knownFormatIds.has(id)) &&
      JSON.stringify(previous.sort()) === JSON.stringify(expected.sort())
    ) {
      profile.legacyScoreRepair = { id: legacy.id, previousScores: legacy.format_scores };
      if (item.action === "skip-exists") item.action = "merge";
      item.detail = [
        item.detail,
        "Rebinds the exact existing donor scores to the scoped format IDs.",
      ]
        .filter(Boolean)
        .join(" ");
    } else if (previous.some(([id]) => !knownFormatIds.has(id))) {
      conflicts.push({
        area: "arr-policy-repair",
        name: legacy.name,
        reason: "Existing format names or scores differ from the exact donor score set.",
      });
    }
  }
  if (
    snapshot.qualityProfilesReadFailed ||
    snapshot.qualityProfiles.some(
      (profile) =>
        !sourceIds.has(Number(profile.id)) &&
        Array.isArray(profile.formatItems) &&
        profile.formatItems.some((item) => item?.score !== 0)
    )
  ) {
    conflicts.push({
      area: "arr-policy-repair",
      name: "Scored donor profiles",
      reason: "Every scored donor profile and its associated rules must be reviewed before repair.",
    });
  }
  const destination = new Map<string, string[]>();
  for (const row of aliases)
    destination.set(row.value, [...(destination.get(row.value) ?? []), row.identity_id]);
  const secondaryDestination = Map.groupBy(secondaryAliases, (row) => row.value);
  const donorIdentities = Map.groupBy(kind === "movie" ? snapshot.movies : snapshot.series, (row) =>
    String(row[key])
  );
  const titles = new Map<string, Set<number | null>>();
  for (const row of library) {
    const title = row.title.normalize("NFKC").trim().toLowerCase();
    const years = titles.get(title) ?? new Set<number | null>();
    years.add(row.year);
    titles.set(title, years);
  }
  const media = items
    .filter((item) => item.kind === kind)
    .flatMap<PlanItem>((item) => {
      const payload = item.payload as Record<string, unknown> & {
        sourceProfile?: ArrProfileReference;
      };
      if (!payload.sourceProfile || !sourceKeys.has(payload.sourceProfile.key)) {
        unsupported.push({
          area: kind,
          name: item.name,
          reason: "No reviewed scored donor profile applies to this title.",
        });
        return [];
      }
      const owners = destination.get(String(payload[key])) ?? [];
      const soleOwner = owners.length === 1 ? owners[0] : undefined;
      const alternate = secondaryDestination.get(String(payload[secondaryKey])) ?? [];
      if (
        donorIdentities.get(String(payload[key]))?.length !== 1 ||
        alternate.some((candidate) => candidate.identity_id !== soleOwner)
      ) {
        unsupported.push({
          area: kind,
          name: item.name,
          reason: "Existing identity requires review before assigning or creating a title.",
        });
        return [];
      }
      if (soleOwner)
        return [
          {
            ...item,
            action: "merge",
            existingIdentityId: soleOwner,
            provenance: `${source.app} / ${provider} ${String(payload[key])}`,
            payload: {
              [key]: payload[key],
              [secondaryKey]: payload[secondaryKey],
              sourceProfile: payload.sourceProfile,
            },
          },
        ];
      const years = titles.get(item.name.normalize("NFKC").trim().toLowerCase());
      const year = typeof payload.year === "number" ? payload.year : null;
      if (owners.length > 1 || (years && (year === null || years.has(null) || years.has(year)))) {
        unsupported.push({
          area: kind,
          name: item.name,
          reason: "Existing identity requires review before assigning or creating a title.",
        });
        return [];
      }
      return [item];
    });
  return [
    ...items.filter((item) => item.kind === "custom-format" && requiredFormats.has(item.name)),
    ...profiles,
    ...media,
  ];
}

function donorScores(
  profile: Record<string, unknown> | undefined,
  formats: ReadonlyMap<number, string>
): [string, number][] {
  if (!Array.isArray(profile?.formatItems)) return [];
  return profile.formatItems.flatMap((item: { format?: number; name?: string; score?: number }) => {
    const name = item.format === undefined ? item.name : formats.get(item.format);
    return name && Number.isSafeInteger(item.score) && item.score !== 0
      ? [[name, item.score!]]
      : [];
  });
}
