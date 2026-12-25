import { NAMING_COLON_KEYS, NAMING_MULTI_EPISODE_KEY, arrColonPolicy, arrMultiEpisodeStyle } from "@mediarr/naming";
import { createHash } from "node:crypto";
import { readArrDefaultSetup, scopeArrPolicyRepair } from "./arr-policy-repair.js";
import { convertArrSizePolicy } from "./arr-size-policy.js";
import { mapArrReleaseRestriction } from "./arr-release-restrictions.js";
import {
  matchingProfile,
  readArrProfilePolicy,
  readArrProfileTarget,
  ArrProfileAssignmentError,
  heldArrProfileFingerprint,
  profileFingerprint,
  type ProfilePayload,
  type ArrProfileReference,
} from "./arr-profile-policy.js";
import {
  readSubtitleDomainDefaults,
  type Db,
  type DelayProfilesTable,
  type Selectable,
  type SubtitleDefaultDomain,
  type SubtitleDomainDefault,
} from "@mediarr/database";
import { planBazarrSubtitleDefaults, type SubtitleDefaultPayload } from "./bazarr-subtitle-defaults.js";
import { loadBazarrAssignmentState, planBazarrItemAssignments } from "./bazarr-item-assignments.js";
import type { DonorSnapshot } from "@mediarr/donor-migration";
import {
  lockCustomFormats,
  normalizeAonarrCustomFormat,
  type CustomFormatSpec,
} from "@mediarr/release-engine";
import type { ArrSnapshot } from "./arr.js";
import { fillSeriesPolicy, sonarrSeriesType } from "./series-type.js";
import { ARR_CONNECTION_LIMIT, arrImportMinFreeBytes, arrRevisionPreference, summarizeArrConnections } from "./connect.js";
import {
  mapCustomFormatSpecs,
  customFormatSemanticKey,
  mapMusicNamingFormat,
  mapNamingFormat,
  mapProfileItems,
  mapQualityName,
  type ArrCfSpecification,
} from "./mapping.js";
import { lidarrTrackPosition, matchLidarrLibrary } from "./library-match.js";
import type { MigrationPlan, PlanItem, PlanNote, SourceInfo } from "./types.js";

/**
 * Builds a MigrationPlan by diffing a source snapshot against live Mediarr state. Pure reads —
 * nothing is written until applyPlan. Existing entities become skip-exists rows so re-running
 * a migration is visibly idempotent.
 */

interface Existing {
  tmdb: Set<string>;
  tvdb: Set<string>;
  /** stored series policy per TVDB id, to fill in a missing series type */
  seriesPolicies: Map<string, string | null>;
  /** tag labels already on each library item, by TMDB (movie) and TVDB (series) id */
  movieTags: Map<string, Set<string>>;
  seriesTags: Map<string, Set<string>>;
  delayProfileNames: Set<string>;
  musicbrainzArtists: Set<string>;
  musicbrainzArtistsWithAlbums: Set<string>;
  authorNames: Set<string>;
  /** lower-case work titles per lower-case author name, so a re-run adds only new books */
  authorWorkTitles: Map<string, Set<string>>;
  /** MusicBrainz release groups already in the library, so a re-run adds only new albums */
  musicbrainzAlbums: Set<string>;
  profileNames: Set<string>;
  formatNames: Set<string>;
  formatDefinitions: Map<string, { spec: string; media_domains: string | null }>;
  indexerNames: Set<string>;
  /** Existing indexers by normalized endpoint address, to recognise one imported under another name. */
  indexerUrls: Map<string, string>;
  /** Sites Mediarr already searches without Prowlarr, by site name. */
  directIndexers: Set<string>;
  clientNames: Set<string>;
  tagLabels: Set<string>;
  /** external keys of list exclusions Mediarr already has */
  listExclusionKeys: Set<string>;
  languageProfileNames: Set<string>;
  namingTemplates: Map<string, string>;
  subtitleDefaults: Record<SubtitleDefaultDomain, SubtitleDomainDefault>;
  activeDelayProfileId?: string;
  defaultDelayProfile?: Selectable<DelayProfilesTable>;
}

async function loadExisting(db: Db): Promise<Existing> {
  const aliases = await db
    .selectFrom("external_aliases")
    .select(["provider", "namespace", "value"])
    .execute();
  const seriesPolicies = await db
    .selectFrom("series")
    .innerJoin("external_aliases as a", "a.identity_id", "series.identity_id")
    .select(["a.value", "series.monitor_policy"])
    .where("a.provider", "=", "tvdb")
    .where("a.namespace", "=", "series")
    .execute();
  const itemTags = await db
    .selectFrom("resource_tags as rt")
    .innerJoin("compat_tags as t", "t.id", "rt.tag_id")
    .select(["rt.resource_ref", "t.label"])
    .where((eb) => eb.or([eb("rt.resource_ref", "like", "movie:%"), eb("rt.resource_ref", "like", "series:%")]))
    .execute();
  const tagsByRef = new Map<string, Set<string>>();
  for (const row of itemTags) {
    const set = tagsByRef.get(row.resource_ref) ?? new Set<string>();
    set.add(row.label);
    tagsByRef.set(row.resource_ref, set);
  }
  const identityAliases = await db
    .selectFrom("external_aliases")
    .select(["identity_id", "provider", "namespace", "value"])
    .where((eb) => eb.or([
      eb.and([eb("provider", "=", "tmdb"), eb("namespace", "=", "movie")]),
      eb.and([eb("provider", "=", "tvdb"), eb("namespace", "=", "series")]),
    ]))
    .execute();
  const delayNames = await db.selectFrom("delay_profiles").select("name").execute();
  const listExclusions = await db.selectFrom("list_exclusions").select("external_key").where("source_id", "is", null).execute();
  const profiles = await db.selectFrom("quality_profiles").select("name").execute();
  const formats = await db
    .selectFrom("custom_formats")
    .select(["name", "spec", "media_domains"])
    .execute();
  const indexers = await db.selectFrom("indexers").select(["name", "url", "protocol"]).execute();
  const clients = await db.selectFrom("download_clients").select("name").execute();
  const tags = await db.selectFrom("compat_tags").select("label").execute();
  const langProfiles = await db.selectFrom("language_profiles").select("name").execute();
  const authorRows = await db.selectFrom("authors").selectAll().execute();
  const workRows = await db
    .selectFrom("works")
    .innerJoin("authors", "authors.identity_id", "works.author_identity_id")
    .select(["authors.name as author", "works.title as title"])
    .execute();
  const authorWorkTitles = new Map<string, Set<string>>();
  for (const row of workRows) {
    const key = row.author.toLowerCase();
    const set = authorWorkTitles.get(key) ?? new Set<string>();
    set.add(row.title.toLowerCase());
    authorWorkTitles.set(key, set);
  }
  // artists that already carry albums — a re-run must not re-add them
  const artistsWithAlbums = await db
    .selectFrom("external_aliases")
    .innerJoin("album_groups", "album_groups.artist_identity_id", "external_aliases.identity_id")
    .select("external_aliases.value")
    .where("external_aliases.provider", "=", "musicbrainz")
    .where("external_aliases.namespace", "=", "artist")
    .groupBy("external_aliases.value")
    .execute();
  const namingTemplates = await db
    .selectFrom("app_settings")
    .select(["key", "value"])
    .where("key", "like", "naming.%")
    .execute();
  const activeDelay = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", "delay.activeProfileId")
    .executeTakeFirst();
  const defaultDelayProfile = await db
    .selectFrom("delay_profiles")
    .selectAll()
    .orderBy("created_at")
    .orderBy("id")
    .executeTakeFirst();
  return {
    tmdb: new Set(
      aliases.filter((a) => a.provider === "tmdb" && a.namespace === "movie").map((a) => a.value)
    ),
    tvdb: new Set(
      aliases.filter((a) => a.provider === "tvdb" && a.namespace === "series").map((a) => a.value)
    ),
    seriesPolicies: new Map(seriesPolicies.map((row) => [row.value, row.monitor_policy])),
    movieTags: new Map(identityAliases.filter((a) => a.provider === "tmdb")
      .map((a) => [a.value, tagsByRef.get(`movie:${a.identity_id}`) ?? new Set<string>()])),
    seriesTags: new Map(identityAliases.filter((a) => a.provider === "tvdb")
      .map((a) => [a.value, tagsByRef.get(`series:${a.identity_id}`) ?? new Set<string>()])),
    delayProfileNames: new Set(delayNames.map((row) => row.name)),
    musicbrainzArtists: new Set(
      aliases
        .filter((a) => a.provider === "musicbrainz" && a.namespace === "artist")
        .map((a) => a.value)
    ),
    musicbrainzArtistsWithAlbums: new Set(artistsWithAlbums.map((a) => a.value)),
    authorNames: new Set(authorRows.map((a) => a.name.toLowerCase())),
    authorWorkTitles,
    musicbrainzAlbums: new Set(
      aliases
        .filter((a) => a.provider === "musicbrainz" && a.namespace === "album")
        .map((a) => a.value)
    ),
    profileNames: new Set(profiles.map((p) => p.name)),
    formatNames: new Set(formats.map((f) => f.name)),
    formatDefinitions: new Map(formats.map((f) => [f.name, f])),
    indexerNames: new Set(indexers.map((i) => i.name)),
    indexerUrls: new Map(indexers.map((i) => [indexerEndpointKey(i.url), i.name])),
    directIndexers: new Set(
      indexers
        .filter((i) => i.protocol === "definition" || !/\/\d+\/api$/.test(indexerEndpointKey(i.url)))
        .map((i) => indexerSiteName(i.name))
    ),
    clientNames: new Set(clients.map((c) => c.name)),
    tagLabels: new Set(tags.map((t) => t.label)),
    listExclusionKeys: new Set(listExclusions.flatMap((row) => (row.external_key ? [row.external_key] : []))),
    languageProfileNames: new Set(langProfiles.map((l) => l.name)),
    namingTemplates: new Map(namingTemplates.map(({ key, value }) => [key, value])),
    subtitleDefaults: await readSubtitleDomainDefaults(db),
    ...(activeDelay ? { activeDelayProfileId: activeDelay.value } : {}),
    ...(defaultDelayProfile ? { defaultDelayProfile } : {}),
  };
}

const CLIENT_KIND_MAP: Record<string, string> = {
  qbittorrent: "qbittorrent",
  transmission: "transmission",
  sabnzbd: "sabnzbd",
  nzbget: "nzbget",
  deluge: "deluge",
  rtorrent: "rtorrent",
  flood: "flood",
  aria2: "aria2",
  torrentblackhole: "blackhole",
  usenetblackhole: "blackhole",
};

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}
function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string" || v.trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function arrField(fields: unknown, name: string): unknown {
  if (!Array.isArray(fields)) return undefined;
  return (fields as { name?: string; value?: unknown }[]).find((f) => f.name === name)?.value;
}

function arrPolicyName(source: SourceInfo, id: number, name: string): string {
  const origin = createHash("sha256").update(source.location.replace(/\/+$/, "")).digest("hex");
  const prefix = `${source.app} ${origin.slice(0, 16)} #${id}: `;
  return prefix + name.slice(0, 200 - prefix.length).trimEnd();
}

function equivalentArrFormat(
  local: { spec: string; media_domains: string | null },
  donor: CustomFormatSpec | null,
  domains: string[] | null
): boolean {
  if (!donor) return false;
  try {
    return (
      JSON.stringify(JSON.parse(local.media_domains ?? "null")) === JSON.stringify(domains) &&
      customFormatSemanticKey(JSON.parse(local.spec)) === customFormatSemanticKey(donor)
    );
  } catch {
    return false;
  }
}

export async function planFromArr(
  db: Db,
  snapshot: ArrSnapshot,
  options?: MigrationPlan["options"]
): Promise<MigrationPlan> {
  const existing = await loadExisting(db);
  const items: PlanItem[] = [];
  const unsupported: PlanNote[] = [];
  const conflicts: PlanNote[] = [];
  const src = `${snapshot.source.app} ${snapshot.source.version ?? "?"}`;
  const donorTagLabels = donorTagLabelResolver(snapshot.tags);
  let restrictionsIncomplete = snapshot.releaseProfiles === null;
  if (restrictionsIncomplete)
    unsupported.push({
      area: "release-restriction",
      name: "Source release profiles",
      reason: "Source endpoint is unavailable; donor release restriction coverage is not proven",
    });
  const restrictionItems: PlanItem[] = [];
  for (const row of snapshot.releaseProfiles ?? []) {
    const mapped = mapArrReleaseRestriction(snapshot.source, row);
    if (mapped.unsupported) {
      unsupported.push({
        area: "release-restriction",
        name: typeof row.name === "string" ? row.name.slice(0, 120) : "Unnamed restriction",
        reason: mapped.unsupported,
      });
      // Unknown enabled state is not proof that an unsupported hard restriction is inactive.
      if (row.enabled !== false) restrictionsIncomplete = true;
    }
    for (const payload of mapped.rules)
      restrictionItems.push({
        kind: "release-restriction",
        name: payload.spec.name,
        action: "create",
        provenance: `${src}: /releaseprofile#${String(row.id)} ${payload.spec.mode}`,
        payload,
      });
  }
  if (restrictionItems.length > 256) {
    restrictionsIncomplete = true;
    unsupported.push({
      area: "release-restriction",
      name: "Source release profiles",
      reason:
        "Mapped configuration exceeds the 256-rule limit; no partial rule set will be imported",
    });
  } else items.push(...restrictionItems);
  const strictProfiles =
    (snapshot.source.app === "radarr" || snapshot.source.app === "sonarr") &&
    snapshot.qualityDefinitions !== undefined;
  const sourceProfiles = new Map<number, ArrProfileReference>();
  const arrProfileCandidates: NonNullable<MigrationPlan["arrProfileCandidates"]> = [];
  const assignments = options?.arrProfileAssignments ?? [];
  const boundKeys = new Set<string>();
  if (
    !Array.isArray(assignments) ||
    assignments.length > 128 ||
    assignments.some(
      (a) =>
        !a ||
        !a.source ||
        !a.target ||
        Object.keys(a).length !== 2 ||
        Object.keys(a.source).length !== 5 ||
        Object.keys(a.target).length !== 2 ||
        !["radarr", "sonarr"].includes(a.source.app) ||
        typeof a.source.location !== "string" ||
        !Number.isSafeInteger(a.source.sourceId) ||
        a.source.sourceId <= 0 ||
        a.source.key !==
          JSON.stringify([
            a.source.app,
            a.source.location.replace(/\/+$/, ""),
            a.source.sourceId,
          ]) ||
        !/^[a-f0-9]{64}$/.test(a.source.fingerprint) ||
        typeof a.target.id !== "string" ||
        !a.target.id ||
        !/^[a-f0-9]{64}$/.test(a.target.revision)
    ) ||
    new Set(assignments.map((a) => a.source.key)).size !== assignments.length ||
    (assignments.length > 0 && (!strictProfiles || options?.arrSizePolicy !== "native-reviewed"))
  )
    throw new ArrProfileAssignmentError(
      "Assignments require unique, fully qualified, reviewed Radarr/Sonarr source profiles"
    );
  if (strictProfiles && snapshot.qualityProfilesReadFailed)
    unsupported.push({
      area: "quality-profile",
      name: "Source profiles",
      reason:
        "The donor quality-profile endpoint could not be read; dependent new media cannot be imported.",
    });

  // -- tags ------------------------------------------------------------------
  for (const tag of snapshot.tags) {
    items.push({
      kind: "tag",
      name: tag.label,
      action: existing.tagLabels.has(tag.label) ? "skip-exists" : "create",
      provenance: `${src}: /tag#${tag.id}`,
      payload: { label: tag.label },
    });
  }

  // -- quality profiles (+ per-profile CF scores fold into the profile) ------
  const mappedFormats = snapshot.customFormats.map((cf) => ({
    cf,
    name: str(cf.name) ?? "unnamed",
    mapped: mapCustomFormatSpecs(
      (cf.specifications as ArrCfSpecification[]) ?? [],
      snapshot.source.app
    ),
  }));
  const reviewedArr = strictProfiles && options?.arrSizePolicy === "native-reviewed";
  const resolvedFormats = new Map<
    string,
    { name: string; spec: CustomFormatSpec; domains: string[] | null }
  >();
  const cfNameById = new Map<number, string>();
  const seenFormatIds = new Set<number>();
  const ambiguousFormatIds = new Set<number>();
  for (const { cf, name } of mappedFormats) {
    const id = num(cf.id);
    if (id === null) continue;
    if (seenFormatIds.has(id)) ambiguousFormatIds.add(id);
    seenFormatIds.add(id);
    if (str(cf.name)) cfNameById.set(id, name);
  }
  for (const { cf, name, mapped } of mappedFormats) {
    const local = existing.formatDefinitions.get(name);
    const conflictsWithLocal = local && !equivalentArrFormat(local, mapped.spec, null);
    const id = num(cf.id);
    const unique = mappedFormats.filter((entry) => entry.name === name).length === 1;
    if (
      reviewedArr &&
      mapped.spec &&
      unique &&
      id !== null &&
      Number.isSafeInteger(id) &&
      id > 0 &&
      !ambiguousFormatIds.has(id)
    ) {
      const qualified = arrPolicyName(snapshot.source, id, name);
      const prior = existing.formatDefinitions.get(qualified);
      if (options?.arrPolicyRepair || conflictsWithLocal || prior) {
        const domains = snapshot.source.app === "radarr" ? ["movie"] : ["series", "anime"];
        if (
          !mappedFormats.some((entry) => entry.name === qualified) &&
          (!prior || equivalentArrFormat(prior, mapped.spec, domains))
        ) {
          resolvedFormats.set(name, { name: qualified, spec: mapped.spec, domains });
          continue;
        }
        conflicts.push({
          area: "custom-format",
          name,
          reason:
            "The source-specific format name is occupied by a different definition. Review the conflict before importing scored profiles.",
        });
        continue;
      }
    }
    if (options?.arrPolicyRepair) continue;
    if (conflictsWithLocal) {
      conflicts.push({
        area: "custom-format",
        name,
        reason:
          "Existing same-name format has different or unverifiable conditions or media scope; format and scored dependent profiles are skipped. Reconcile the complete definitions and preview again.",
      });
    } else if (mapped.spec && unique && (id === null || !ambiguousFormatIds.has(id))) {
      resolvedFormats.set(name, { name, spec: mapped.spec, domains: null });
    }
  }
  for (const profile of snapshot.qualityProfiles) {
    const name = str(profile.name) ?? "unnamed";
    if (
      strictProfiles &&
      (options?.arrSizePolicy !== "native-reviewed" || snapshot.qualityProfilesReadFailed)
    ) {
      unsupported.push({
        area: "quality-profile",
        name,
        reason:
          "Profile skipped: explicitly review the native size-policy conversion before importing this profile and its dependent media.",
      });
      continue;
    }
    if (
      strictProfiles &&
      (!Number.isSafeInteger(profile.id) ||
        Number(profile.id) <= 0 ||
        snapshot.qualityProfiles.filter((p) => p.id === profile.id).length !== 1 ||
        snapshot.qualityProfiles.filter((p) => p.name === profile.name).length !== 1)
    ) {
      unsupported.push({
        area: "quality-profile",
        name,
        reason: "Profile skipped: missing or ambiguous donor profile identity/name.",
      });
      continue;
    }
    if (strictProfiles) {
      const invalidThreshold = ["minFormatScore", "cutoffFormatScore"].some(
        (key) => profile[key] != null && !Number.isSafeInteger(profile[key])
      );
      const invalidUpgrades =
        profile.upgradeAllowed !== undefined && typeof profile.upgradeAllowed !== "boolean";
      const invalidScores =
        profile.formatItems !== undefined &&
        (!Array.isArray(profile.formatItems) ||
          profile.formatItems.some(
            (entry: unknown) =>
              !entry ||
              typeof entry !== "object" ||
              !Number.isSafeInteger((entry as { score?: unknown }).score)
          ));
      if (invalidThreshold || invalidUpgrades || invalidScores) {
        unsupported.push({
          area: "quality-profile",
          name,
          reason:
            "Profile skipped: malformed format-score thresholds, score entries or upgrade flag cannot be converted safely.",
        });
        continue;
      }
    }
    const flatById = new Map<number, string>();
    const collect = (entries: unknown): void => {
      if (!Array.isArray(entries)) return;
      for (const e of entries as {
        id?: number;
        quality?: { id?: number; name?: string };
        items?: unknown;
      }[]) {
        if (!e || typeof e !== "object") continue;
        if (e.quality?.id != null && typeof e.quality.name === "string")
          flatById.set(e.quality.id, e.quality.name);
        if (e.items) collect(e.items);
      }
    };
    const nativeReviewed = strictProfiles && options?.arrSizePolicy === "native-reviewed";
    // Native adaptation validates its own bounded, one-level graph and never needs a recursive
    // fallback lookup through untrusted donor groups.
    if (!nativeReviewed) collect(profile.items);
    const mapped = mapProfileItems(
      (profile.items as Parameters<typeof mapProfileItems>[0]) ?? [],
      num(profile.cutoff),
      flatById,
      nativeReviewed ? "native-reviewed" : "donor-order"
    );
    const formatScores = new Map<string, number>();
    const scoreFormats = new Map<string, { semantic: string; domains: string[] | null }>();
    let usesScopedFormat = false;
    const blockedScores: string[] = [];
    const observedScores = new Map<string, number>();
    let zeroScoresIgnored = 0;
    if (Array.isArray(profile.formatItems)) {
      for (const fi of profile.formatItems as {
        format?: number;
        name?: string;
        score?: number;
      }[]) {
        const cfName = fi.format != null ? cfNameById.get(fi.format) : fi.name;
        if (cfName && observedScores.has(cfName) && observedScores.get(cfName) !== fi.score)
          blockedScores.push(cfName);
        if (cfName) observedScores.set(cfName, fi.score!);
        if (fi.score === 0) zeroScoresIgnored++;
        if (!Number.isFinite(fi.score) || fi.score === 0) continue;
        const format = cfName ? resolvedFormats.get(cfName) : undefined;
        if (!format || (fi.name != null && fi.name !== cfName)) {
          blockedScores.push(fi.name ?? cfName ?? `format id ${String(fi.format)}`);
        } else {
          formatScores.set(format.name, fi.score!);
          if (strictProfiles)
            scoreFormats.set(format.name, {
              semantic: customFormatSemanticKey(format.spec),
              domains: format.domains,
            });
          usesScopedFormat ||= format.domains !== null;
        }
      }
    }
    if (blockedScores.length > 0) {
      unsupported.push({
        area: "quality-profile",
        name,
        reason: `profile skipped entirely: scored custom formats cannot be preserved (${[...new Set(blockedScores)].join(", ")}); resolve unsupported or missing donor formats and preview again. Existing same-name formats are not substitutes.`,
      });
      continue;
    }
    const retainHeldScores = (reason: string) => {
      const scores = Object.fromEntries(formatScores);
      const retainScores = reviewedArr && formatScores.size > 0;
      unsupported.push({
        area: "quality-profile",
        name,
        reason: retainScores
          ? `${reason} Format scores retained for review: ${Object.entries(scores)
              .map(([format, score]) => `${format} = ${score}`)
              .join(", ")}.`
          : reason,
        ...(retainScores
          ? { arrFormatScores: { sourceProfileId: Number(profile.id), scores } }
          : {}),
      });
    };
    let qualityHold = mapped.unsupported.length
      ? `profile skipped entirely: ${mapped.unsupported.join("; ")}`
      : null;
    let converted: ReturnType<typeof convertArrSizePolicy> | undefined;
    if (strictProfiles && !qualityHold) {
      try {
        converted = convertArrSizePolicy(profile, snapshot.qualityDefinitions ?? null);
      } catch (error) {
        qualityHold = `Profile skipped: ${(error as Error).message}`;
      }
    }
    const profileIdentity = {
      key: JSON.stringify([snapshot.source.app, snapshot.source.location.replace(/\/+$/, ""), profile.id]),
      app: snapshot.source.app,
      location: snapshot.source.location,
      sourceId: Number(profile.id),
    };
    const assignment = assignments.find((a) => a.source.key === profileIdentity.key);
    let basisSource: ArrProfileReference | undefined;
    if (qualityHold) {
      if (profile.upgradeAllowed !== false && profile.minUpgradeFormatScore !== undefined &&
          profile.minUpgradeFormatScore !== 1) {
        retainHeldScores("Profile skipped: the donor's minimum format-score upgrade step needs review.");
        continue;
      }
      if (reviewedArr && formatScores.size > 0) {
        basisSource = {
          ...profileIdentity,
          fingerprint: heldArrProfileFingerprint({
            profile,
            definitions: snapshot.qualityDefinitions,
            scores: Object.fromEntries(formatScores),
            formats: Object.fromEntries(scoreFormats),
          }),
        };
        arrProfileCandidates.push({ name, source: basisSource, qualityBasis: true });
      }
      if (!basisSource || !assignment) {
        retainHeldScores(qualityHold);
        continue;
      }
    }
    const payload: ProfilePayload & { sizeEvidence?: unknown; sizeNotes?: string[] } = {
      name,
      allowed: mapped.allowed,
      qualityGroups: mapped.qualityGroups,
      cutoff: mapped.cutoff ?? mapped.allowed.at(-1) ?? null,
      minFormatScore: num(profile.minFormatScore) ?? 0,
      cutoffFormatScore: num(profile.cutoffFormatScore),
      upgradesAllowed: profile.upgradeAllowed !== false,
      formatScores: Object.fromEntries(formatScores),
    };
    // ST118: how the donor profile was translated — shown in the preview, not part of the
    // fingerprint and ignored by apply
    (payload as { translation?: unknown }).translation = {
      aliased: mapped.aliased,
      zeroScoresIgnored,
      donorOrderRetained: false,
      cutoffFromDonor: num(profile.cutoff) !== null,
      cutoffFallback: mapped.cutoff === null,
      ...(mapped.qualityPolicy ? { qualityPolicy: mapped.qualityPolicy } : {}),
    };
    if (strictProfiles) {
      try {
        payload.formatEvidence = Object.fromEntries(scoreFormats);
        if (usesScopedFormat || basisSource) {
          payload.name = arrPolicyName(snapshot.source, Number(profile.id), name);
          if (snapshot.qualityProfiles.some((p) => p.name === payload.name))
            throw new Error("The source-specific profile name conflicts with a donor profile name");
        }
        if (basisSource && assignment) {
          const basis = await db.transaction().execute(async (tx) => {
            await lockCustomFormats(tx);
            const policy = await readArrProfilePolicy(tx, assignment.target.id);
            if (policy.target.revision !== assignment.target.revision)
              throw new ArrProfileAssignmentError("Selected target profile changed; review again");
            return policy;
          });
          Object.assign(payload, basis.quality, { qualityBasis: basis.target });
          payload.sizeNotes = [qualityHold!];
        } else if (converted) {
          payload.sizeLimits = converted.sizeLimits;
          payload.sizeEvidence = converted.evidence;
          payload.sizeNotes = [...(mapped.qualityPolicy?.notes ?? []), ...converted.notes];
        }
        payload.sourceProfile = { ...profileIdentity, fingerprint: profileFingerprint(payload) };
        if (!basisSource) arrProfileCandidates.push({ name, source: payload.sourceProfile });
        if (assignment) {
          if (
            Object.entries(basisSource ?? payload.sourceProfile).some(
              ([field, value]) => assignment.source[field as keyof ArrProfileReference] !== value
            )
          )
            throw new ArrProfileAssignmentError("Source profile changed; review its assignment again");
          if (!basisSource) {
            payload.targetProfile = await db.transaction().execute(async (tx) => {
              await lockCustomFormats(tx);
              const target = await readArrProfileTarget(tx, assignment.target.id);
              if (target.revision !== assignment.target.revision)
                throw new ArrProfileAssignmentError("Selected target profile changed; review again");
              return target;
            });
          } else await matchingProfile(db, payload);
          boundKeys.add(profileIdentity.key);
        } else await matchingProfile(db, payload);
        sourceProfiles.set(Number(profile.id), payload.sourceProfile);
      } catch (error) {
        retainHeldScores(`Profile skipped: ${(error as Error).message}`);
        continue;
      }
    }
    items.push({
      kind: "quality-profile",
      name: payload.name,
      action:
        payload.targetProfile || existing.profileNames.has(payload.name) ? "skip-exists" : "create",
      provenance: `${src}: /qualityprofile "${name}"`,
      ...(strictProfiles
        ? {
            detail: payload.targetProfile
              ? `Explicit assignment to existing native profile ${payload.targetProfile.name}; its policy is retained.`
              : payload.qualityBasis
                ? `Creates a separate profile using the quality settings of ${payload.qualityBasis.name} and the exact donor format scores.`
              : usesScopedFormat
                ? `Preserves the scores from ${name} in a separate source profile using reviewed Mediarr native ranking.`
                : "Reviewed conversion to Mediarr native MiB/min ranking; donor ordering is not retained.",
          }
        : {}),
      payload,
    });
  }

  // -- custom formats --------------------------------------------------------
  for (const { name, mapped } of mappedFormats) {
    for (const reason of mapped.unsupported) {
      unsupported.push({ area: "custom-format", name, reason });
    }
    const format = resolvedFormats.get(name);
    if (!format) {
      unsupported.push({
        area: "custom-format",
        name,
        reason:
          "custom format skipped entirely: conditions are unsupported, empty, the donor name is ambiguous or an existing same-name definition differs; reconcile the complete definitions and preview again",
      });
      continue;
    }
    items.push({
      kind: "custom-format",
      name: format.name,
      action: existing.formatNames.has(format.name) ? "skip-exists" : "create",
      ...(format.domains
        ? {
            detail: `Preserves the source definition of ${name} separately for ${format.domains.join(", ")}.`,
          }
        : {}),
      provenance: `${src}: /customformat "${name}"`,
      payload: {
        name: format.name,
        spec: format.spec,
        ...(format.domains ? { mediaDomains: format.domains } : {}),
      },
    });
  }

  // -- naming ----------------------------------------------------------------
  if (snapshot.namingConfig && snapshot.source.app === "lidarr") {
    planLidarrNaming(snapshot.namingConfig, existing.namingTemplates, src, items, conflicts, unsupported);
  } else if (snapshot.namingConfig) {
    const formats: { sourceKey: string; targetKey: string }[] =
      snapshot.source.app === "radarr"
        ? [
            { sourceKey: "standardMovieFormat", targetKey: "naming.movieFile" },
            { sourceKey: "movieFolderFormat", targetKey: "naming.movieFolder" },
          ]
        : [
            { sourceKey: "standardEpisodeFormat", targetKey: "naming.episodeFile" },
            { sourceKey: "dailyEpisodeFormat", targetKey: "naming.dailyEpisodeFile" },
            { sourceKey: "animeEpisodeFormat", targetKey: "naming.animeEpisodeFile" },
            { sourceKey: "seriesFolderFormat", targetKey: "naming.seriesFolder" },
            { sourceKey: "seasonFolderFormat", targetKey: "naming.seasonFolder" },
            { sourceKey: "specialsFolderFormat", targetKey: "naming.specialsFolder" },
          ];
    for (const { sourceKey, targetKey } of formats) {
      const value = str(snapshot.namingConfig[sourceKey]);
      if (!value) continue;
      const mapped = mapNamingFormat(value);
      if (!mapped.template) {
        unsupported.push({
          area: "naming",
          name: sourceKey,
          reason: `unmapped tokens ${mapped.unsupported.join(", ")} — Mediarr default kept (a half-mapped template would misname files)`,
        });
        continue;
      }
      const existingTemplate = existing.namingTemplates.get(targetKey);
      if (existingTemplate !== undefined && existingTemplate !== mapped.template) {
        conflicts.push({
          area: "naming",
          name: targetKey,
          reason: "The existing Mediarr template differs and will be kept.",
        });
      }
      items.push({
        kind: "naming",
        name: targetKey,
        action: existingTemplate === undefined ? "create" : "skip-exists",
        ...(mapped.substitutions.length > 0 ? { detail: mapped.substitutions.join("; ") } : {}),
        provenance: `${src}: /config/naming#${sourceKey}`,
        payload: { settings: { [targetKey]: mapped.template } },
      });
    }
    // Colon replacement differs per donor (Radarr often deletes, Sonarr replaces smartly).
    const colonKey = snapshot.source.app === "radarr" ? NAMING_COLON_KEYS.movie : NAMING_COLON_KEYS.episode;
    const rawColon = snapshot.namingConfig.colonReplacementFormat;
    const colon = arrColonPolicy(rawColon);
    if (rawColon !== undefined && rawColon !== null && !colon) {
      unsupported.push({
        area: "naming",
        name: "colonReplacementFormat",
        reason: `colon replacement ${String(rawColon).slice(0, 40)} has no Mediarr equivalent — Mediarr's " - " kept`,
      });
    } else if (colon) {
      const existingColon = existing.namingTemplates.get(colonKey);
      if (existingColon !== undefined && existingColon !== colon)
        conflicts.push({ area: "naming", name: colonKey, reason: "The existing Mediarr colon replacement differs and will be kept." });
      items.push({
        kind: "naming",
        name: colonKey,
        action: existingColon === undefined ? "create" : "skip-exists",
        detail: `colons: ${colon}`,
        provenance: `${src}: /config/naming#colonReplacementFormat`,
        payload: { settings: { [colonKey]: colon } },
      });
    }
    // Sonarr names a file with several episodes in its own style (e.g. Extend: S01E01-02).
    const rawStyle = snapshot.source.app === "sonarr" ? snapshot.namingConfig.multiEpisodeStyle : undefined;
    const style = arrMultiEpisodeStyle(rawStyle);
    if (rawStyle !== undefined && rawStyle !== null && !style) {
      unsupported.push({
        area: "naming",
        name: "multiEpisodeStyle",
        reason: `multi-episode style ${String(rawStyle).slice(0, 40)} has no Mediarr equivalent — Mediarr's S01E01-E02 kept`,
      });
    } else if (style) {
      const existingStyle = existing.namingTemplates.get(NAMING_MULTI_EPISODE_KEY);
      if (existingStyle !== undefined && existingStyle !== style)
        conflicts.push({ area: "naming", name: NAMING_MULTI_EPISODE_KEY, reason: "The existing Mediarr multi-episode style differs and will be kept." });
      items.push({
        kind: "naming",
        name: NAMING_MULTI_EPISODE_KEY,
        action: existingStyle === undefined ? "create" : "skip-exists",
        detail: `multi-episode files: ${style}`,
        provenance: `${src}: /config/naming#multiEpisodeStyle`,
        payload: { settings: { [NAMING_MULTI_EPISODE_KEY]: style } },
      });
    }
  }

  // -- delay profiles --------------------------------------------------------
  // Only an explicitly unscoped, unambiguous donor default can become a global local policy.
  // Protocol exclusion is not equivalent to Mediarr's tie-break preference. Tag-scoped donor
  // profiles become tag-scoped Mediarr profiles (below); only an unscoped one is the global default.
  const globalDelays = snapshot.delayProfiles.filter(
    (profile) => Array.isArray(profile.tags) && profile.tags.length === 0
  );
  // Scoped profiles are pushed after the global item, so the default is settled first.
  const scopedDelayItems: PlanItem[] = [];
  for (const [index, profile] of snapshot.delayProfiles.entries()) {
    const label = `donor delay profile ${str(profile.name) ?? String(profile.id ?? index + 1)}`;
    if (!Array.isArray(profile.tags)) {
      unsupported.push({ area: "delay-profile", name: label,
        reason: "Donor tag scope is missing or malformed; global applicability cannot be proven." });
      continue;
    }
    if (profile.tags.length === 0) continue;
    // ST040: a tag-scoped donor profile becomes a Mediarr delay profile scoped to the same tags and
    // to this donor's library; it only applies to items that carry one of those tags.
    const tagLabels = donorTagLabels(profile.tags);
    const problem = tagLabels.length !== profile.tags.length
      ? "A donor tag of this profile is unknown; the profile is not imported."
      : delayProfileProblem(profile);
    if (problem) {
      unsupported.push({ area: "delay-profile", name: label, reason: problem });
      continue;
    }
    const app = snapshot.source.app;
    const name = `${app.charAt(0).toUpperCase()}${app.slice(1)}: ${tagLabels.join(", ")}`.slice(0, 100);
    scopedDelayItems.push({
      kind: "delay-profile",
      name,
      action: existing.delayProfileNames.has(name) ? "skip-exists" : "create",
      provenance: `${src}: /delayprofile#${String(profile.id ?? index + 1)} tags ${tagLabels.join(", ")}`,
      payload: {
        scoped: true,
        name,
        tagLabels,
        mediaDomains: app === "radarr" ? ["movie"] : app === "lidarr" ? ["music"] : ["series", "anime"],
        preferredProtocol: str(profile.preferredProtocol) ?? "either",
        usenetDelayMinutes: num(profile.usenetDelay) ?? 0,
        torrentDelayMinutes: num(profile.torrentDelay) ?? 0,
        bypassIfHighestQuality: profile.bypassIfHighestQuality === true,
      },
    });
  }
  if (globalDelays.length > 1)
    unsupported.push({
      area: "delay-profile",
      name: "donor global delay profiles",
      reason:
        "Multiple unscoped donor profiles are ambiguous; select and review the intended global settings manually.",
    });
  const candidateDelay = globalDelays.length === 1 ? globalDelays[0] : undefined;
  const disabledProtocol =
    candidateDelay &&
    (candidateDelay.enableTorrent === false || candidateDelay.enableUsenet === false);
  const invalidProtocol =
    candidateDelay &&
    ((candidateDelay.preferredProtocol !== undefined &&
      !["torrent", "usenet", "either"].includes(String(candidateDelay.preferredProtocol))) ||
      [candidateDelay.enableTorrent, candidateDelay.enableUsenet].some(
        (value) => value !== undefined && typeof value !== "boolean"
      ));
  const unsupportedBypass =
    candidateDelay &&
    // "Bypass if highest quality" maps exactly; a custom-format bypass does not.
    ((candidateDelay.bypassIfHighestQuality !== undefined && typeof candidateDelay.bypassIfHighestQuality !== "boolean") ||
      (candidateDelay.bypassIfAboveCustomFormatScore !== undefined && candidateDelay.bypassIfAboveCustomFormatScore !== false) ||
      (candidateDelay.minimumCustomFormatScore !== undefined &&
        candidateDelay.minimumCustomFormatScore !== 0 &&
        candidateDelay.bypassIfAboveCustomFormatScore !== false));
  const invalidDelay =
    candidateDelay &&
    [candidateDelay.torrentDelay, candidateDelay.usenetDelay].some(
      (value) => typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 10080
    );
  if (disabledProtocol)
    unsupported.push({
      area: "delay-profile",
      name: "donor protocol restrictions",
      reason:
        "A donor download protocol is disabled. Mediarr's preferred protocol only breaks ties and cannot preserve this exclusion; configure manually.",
    });
  if (invalidProtocol)
    unsupported.push({
      area: "delay-profile",
      name: "donor protocol values",
      reason: "Donor protocol preference or enable flags are invalid; the profile is not imported.",
    });
  if (unsupportedBypass)
    unsupported.push({
      area: "delay-profile",
      name: "donor delay bypass rules",
      reason:
        "Enabled or ambiguous donor highest-quality/custom-format bypass rules are not mapped; review the entire delay profile manually.",
    });
  if (invalidDelay)
    unsupported.push({
      area: "delay-profile",
      name: "donor delay values",
      reason:
        "Both donor delays must be whole numbers from 0 to 10080 minutes; invalid or missing values are not imported.",
    });
  const delay =
    !disabledProtocol && !invalidProtocol && !invalidDelay && !unsupportedBypass
      ? candidateDelay
      : undefined;
  if (delay && existing.activeDelayProfileId !== undefined) {
    unsupported.push({
      area: "delay-profile",
      name: "donor delay settings",
      reason:
        "An explicit active delay profile is configured. Review the donor delay settings in Settings; migration will not overwrite an active or inactive profile.",
    });
  } else if (delay && !existing.defaultDelayProfile) {
    unsupported.push({
      area: "delay-profile",
      name: "donor delay settings",
      reason:
        "No local default delay profile exists. Initialize delay settings and preview the migration again.",
    });
  } else if (delay) {
    const payload = {
      preferredProtocol: str(delay.preferredProtocol) ?? "either",
      usenetDelayMinutes: num(delay.usenetDelay) ?? 0,
      torrentDelayMinutes: num(delay.torrentDelay) ?? 0,
      bypassIfHighestQuality: delay.bypassIfHighestQuality === true,
      expectedDelayProfile: existing.defaultDelayProfile ?? null,
    };
    const local = existing.defaultDelayProfile;
    // The scheduled source sync plans this every run: when Mediarr already holds the donor's
    // values, nothing changes, so it is no write and no reason for a pre-apply backup.
    const unchanged =
      local !== undefined &&
      local.preferred_protocol ===
        (["torrent", "usenet", "either"].includes(payload.preferredProtocol)
          ? payload.preferredProtocol
          : "either") &&
      local.usenet_delay_minutes === payload.usenetDelayMinutes &&
      local.torrent_delay_minutes === payload.torrentDelayMinutes &&
      local.bypass_above_format_score === null &&
      Number(local.bypass_if_highest_quality) === (payload.bypassIfHighestQuality ? 1 : 0);
    items.push({
      kind: "delay-profile",
      name: "default delay profile",
      action: unchanged ? "skip-exists" : "merge",
      provenance: `${src}: /delayprofile#${snapshot.delayProfiles.indexOf(delay) + 1}`,
      payload,
    });
  }
  items.push(...scopedDelayItems);

  // -- automatic tags (Auto Tagging on one quality profile) -------------------
  // A donor rule "quality profile P -> tags T" becomes a Mediarr tag rule: items using the
  // Mediarr profile imported for P count as carrying T (delay scope), new items included.
  for (const [index, rule] of (snapshot.autoTagging ?? []).entries()) {
    const ruleName = str(rule.name) ?? String(rule.id ?? index + 1);
    const label = `donor auto-tag rule ${ruleName}`;
    const specs = Array.isArray(rule.specifications) ? (rule.specifications as Record<string, unknown>[]) : [];
    const spec = specs.length === 1 ? specs[0]! : null;
    const donorProfileId = spec?.implementation === "QualityProfileSpecification" && spec.negate !== true
      ? num(arrField(spec.fields, "value")) : null;
    const tagLabels = donorTagLabels(rule.tags);
    const sourceProfile = donorProfileId === null ? undefined : sourceProfiles.get(donorProfileId);
    const problem =
      !spec || donorProfileId === null
        ? "Only a rule with exactly one non-negated quality profile condition is imported; set it up manually."
        : !Array.isArray(rule.tags) || tagLabels.length === 0 || tagLabels.length !== rule.tags.length
          ? "A tag of this rule is unknown; the rule is not imported."
          : !sourceProfile
            ? "The rule's quality profile is not imported; the rule is not imported."
            : null;
    if (problem) {
      unsupported.push({ area: "tag-rule", name: label, reason: problem });
      continue;
    }
    const profileName = snapshot.qualityProfiles.find((p) => Number(p.id) === donorProfileId)?.name;
    items.push({
      kind: "tag-rule",
      name: `${ruleName}: ${tagLabels.join(", ")} for profile ${str(profileName) ?? donorProfileId}`.slice(0, 200),
      action: "create",
      detail: "Items using this quality profile count as carrying the tags for delay profiles, also when added later",
      provenance: `${src}: /autotagging#${String(rule.id ?? index + 1)}`,
      payload: { tagLabels, sourceProfile },
    });
  }

  // -- import list exclusions ("never add again") -----------------------------
  // They become global Mediarr list exclusions keyed by the donor's provider id, so a Mediarr
  // import list never re-adds what the operator excluded in Radarr/Sonarr.
  if (Array.isArray(snapshot.listExclusions) && !options?.arrPolicyRepair) {
    const provider = snapshot.source.app === "radarr" ? "tmdb" : "tvdb";
    const entries = new Map<string, { externalKey: string; title: string; year: number | null }>();
    let unreadable = 0;
    for (const row of snapshot.listExclusions.slice(0, LIST_EXCLUSION_LIMIT)) {
      const id = num(provider === "tmdb" ? row.tmdbId : row.tvdbId);
      const title = str(provider === "tmdb" ? (row.movieTitle ?? row.title) : row.title)?.trim().slice(0, 300);
      if (id === null || !Number.isSafeInteger(id) || id <= 0 || !title) {
        unreadable++;
        continue;
      }
      const year = num(row.movieYear ?? row.year);
      entries.set(`${provider}:${id}`, {
        externalKey: `${provider}:${id}`,
        title,
        year: year !== null && Number.isInteger(year) && year > 1800 && year < 3000 ? year : null,
      });
    }
    if (snapshot.listExclusions.length > LIST_EXCLUSION_LIMIT || unreadable)
      unsupported.push({
        area: "list-exclusions",
        name: "donor list exclusions",
        reason: `${unreadable + Math.max(0, snapshot.listExclusions.length - LIST_EXCLUSION_LIMIT)} exclusions are unreadable or beyond the first ${LIST_EXCLUSION_LIMIT}; add them manually.`,
      });
    const missing = [...entries.values()].filter((entry) => !existing.listExclusionKeys.has(entry.externalKey));
    if (entries.size)
      items.push({
        kind: "list-exclusions",
        name: `${entries.size} list exclusions`,
        action: missing.length ? "create" : "skip-exists",
        detail: missing.length
          ? `${missing.length} titles become global list exclusions; Mediarr import lists will not add them`
          : "All exclusions already exist",
        provenance: `${src}: /importlistexclusion`,
        payload: { app: snapshot.source.app, entries: missing },
      });
  }

  // -- root folders: report-only (never reorganize media on migration) -------
  for (const root of snapshot.rootFolders) {
    conflicts.push({
      area: "root-folder",
      name: root.path,
      reason:
        "verify this path is reachable from Mediarr and configure it as a library root; Mediarr will NOT move or reorganize any media",
    });
  }

  // -- indexers --------------------------------------------------------------
  if (snapshot.source.app === "prowlarr") {
    // Prowlarr indexers are imported as its per-indexer Torznab/Newznab endpoints, which is
    // exactly how Sonarr/Radarr consume Prowlarr — Prowlarr keeps managing the definitions.
    for (const ix of snapshot.indexers) {
      const name = str(ix.name) ?? "unnamed";
      const id = num(ix.id);
      if (id == null) continue;
      const protocol = str(ix.protocol) === "usenet" ? "newznab" : "torznab";
      const url = `${snapshot.source.location}/${id}/api`;
      // Sonarr and Radarr list the same endpoint as "<name> (Prowlarr)" and hide its key, so an
      // earlier import of theirs left that indexer without a usable key. The endpoint is Prowlarr's
      // own, so Prowlarr's key is the right one: the existing indexer gets it instead of a duplicate.
      const sameEndpoint = existing.indexerUrls.get(indexerEndpointKey(url));
      if (sameEndpoint && !existing.indexerNames.has(name)) {
        items.push({
          kind: "indexer",
          name: sameEndpoint,
          action: "merge",
          detail: "already present for this Prowlarr endpoint: only its key is set to Prowlarr's key",
          provenance: `${src}: /indexer#${id}`,
          payload: {
            name: sameEndpoint,
            protocol,
            url,
            apiKey: "PROWLARR_API_KEY", // substituted at apply from the connection
            categories: [],
            priority: num(ix.priority) ?? 25,
            enabled: ix.enable !== false,
          },
        });
        continue;
      }
      // A site that was switched to searching directly must not come back through Prowlarr.
      const direct = existing.directIndexers.has(indexerSiteName(name));
      items.push({
        kind: "indexer",
        name,
        action: direct || existing.indexerNames.has(name) ? "skip-exists" : "create",
        detail: direct
          ? "Mediarr already searches this site without Prowlarr"
          : "proxied through Prowlarr's per-indexer Torznab endpoint",
        provenance: `${src}: /indexer#${id}`,
        payload: {
          name,
          protocol,
          url,
          apiKey: "PROWLARR_API_KEY", // substituted at apply from the connection
          categories: [],
          priority: num(ix.priority) ?? 25,
          enabled: ix.enable !== false,
        },
      });
    }
  } else {
    for (const ix of snapshot.indexers) {
      const name = str(ix.name) ?? "unnamed";
      const impl = str(ix.implementation) ?? "";
      if (impl !== "Torznab" && impl !== "Newznab") {
        unsupported.push({
          area: "indexer",
          name,
          reason: `implementation ${impl || "unknown"} is app-specific; import it via Prowlarr or a Mediarr definition instead`,
        });
        continue;
      }
      const baseUrl = str(arrField(ix.fields, "baseUrl"));
      if (!baseUrl) {
        unsupported.push({ area: "indexer", name, reason: "no baseUrl field present" });
        continue;
      }
      const categories = arrField(ix.fields, "categories");
      // The *arr API answers a stored key as asterisks. That is not a key: keeping it made every
      // search answer 401, so the indexer is imported without one and says so.
      const sourceKey = str(arrField(ix.fields, "apiKey"));
      const hiddenKey = isHiddenSecret(sourceKey);
      items.push({
        kind: "indexer",
        name,
        action:
          existing.indexerNames.has(name) || existing.directIndexers.has(indexerSiteName(name))
            ? "skip-exists"
            : "create",
        ...(hiddenKey
          ? { detail: "the source app hides this key: enter it on the indexer, or import Prowlarr to set it" }
          : ix.enableRss === false && ix.enableAutomaticSearch === false
            ? { detail: "only used for manual search in the source app: imported switched off" }
            : {}),
        provenance: `${src}: /indexer "${name}" (${impl})`,
        payload: {
          name,
          protocol: impl === "Newznab" ? "newznab" : "torznab",
          url: baseUrl.replace(/\/+$/, "") + (str(arrField(ix.fields, "apiPath")) ?? "/api"),
          apiKey: hiddenKey ? null : sourceKey,
          categories: Array.isArray(categories)
            ? categories.map(Number).filter(Number.isFinite)
            : [],
          priority: num(ix.priority) ?? 25,
          enabled: ix.enableRss !== false || ix.enableAutomaticSearch !== false,
        },
      });
    }
  }

  // -- download clients ------------------------------------------------------
  for (const client of snapshot.downloadClients) {
    const name = str(client.name) ?? "unnamed";
    const impl = (str(client.implementation) ?? "").toLowerCase();
    const kind = CLIENT_KIND_MAP[impl];
    if (!kind) {
      unsupported.push({
        area: "download-client",
        name,
        reason: `implementation ${client.implementation ?? "unknown"} has no Mediarr adapter`,
      });
      continue;
    }
    // Same as for indexers: the *arr API hides stored credentials as asterisks, which are not a
    // password. The client is imported without them and says so.
    const clientPassword = str(arrField(client.fields, "password"));
    const clientKey = str(arrField(client.fields, "apiKey"));
    const hiddenCredential = isHiddenSecret(clientPassword) || isHiddenSecret(clientKey);
    items.push({
      kind: "download-client",
      name,
      action: existing.clientNames.has(name) ? "skip-exists" : "create",
      ...(hiddenCredential
        ? { detail: "the source app hides this client's password or key: enter it on the download client" }
        : {}),
      provenance: `${src}: /downloadclient "${name}" (${client.implementation})`,
      payload: {
        name,
        kind,
        host: str(arrField(client.fields, "host")),
        port: num(arrField(client.fields, "port")),
        useSsl: arrField(client.fields, "useSsl") === true,
        urlBase: str(arrField(client.fields, "urlBase")),
        username: str(arrField(client.fields, "username")),
        password: isHiddenSecret(clientPassword) ? null : clientPassword,
        apiKey: isHiddenSecret(clientKey) ? null : clientKey,
        category:
          str(arrField(client.fields, "movieCategory")) ??
          str(arrField(client.fields, "tvCategory")) ??
          str(arrField(client.fields, "musicCategory")) ??
          str(arrField(client.fields, "bookCategory")) ??
          str(arrField(client.fields, "category")),
        importedCategory:
          str(arrField(client.fields, "movieImportedCategory")) ??
          str(arrField(client.fields, "tvImportedCategory")) ??
          str(arrField(client.fields, "musicImportedCategory")) ??
          str(arrField(client.fields, "bookImportedCategory")),
        enabled: client.enable !== false,
        priority: num(client.priority) ?? 1,
      },
    });
  }

  // -- libraries -------------------------------------------------------------
  for (const movie of snapshot.movies) {
    const tmdbId = num(movie.tmdbId);
    const title = str(movie.title) ?? "unnamed";
    if (restrictionsIncomplete) {
      unsupported.push({
        area: "movie",
        name: title,
        reason: "Media import withheld: enabled donor release restrictions need native review",
      });
      continue;
    }
    if (tmdbId == null || tmdbId <= 0) {
      unsupported.push({ area: "movie", name: title, reason: "no tmdbId on source movie" });
      continue;
    }
    const sourceProfile = sourceProfiles.get(Number(movie.qualityProfileId));
    if (
      strictProfiles &&
      !existing.tmdb.has(String(tmdbId)) &&
      (!Number.isSafeInteger(movie.qualityProfileId) || !sourceProfile)
    ) {
      unsupported.push({
        area: "movie",
        name: title,
        reason:
          "New media skipped: its donor quality-profile assignment is missing, unsupported or not explicitly reviewed.",
      });
      continue;
    }
    const movieTagLabels = donorTagLabels(movie.tags);
    const movieExists = existing.tmdb.has(String(tmdbId));
    const missingMovieTags = movieExists && !options?.arrPolicyRepair
      ? movieTagLabels.filter((label) => !existing.movieTags.get(String(tmdbId))?.has(label)) : [];
    items.push({
      kind: "movie",
      name: title,
      action: !movieExists ? "create" : missingMovieTags.length ? "merge" : "skip-exists",
      ...(missingMovieTags.length ? { detail: `Adds tags from Radarr: ${missingMovieTags.join(", ")}; nothing else changes` } : {}),
      provenance: `${src}: /movie tmdb:${tmdbId}`,
      payload: {
        // A tag-only merge never touches the profile, so it carries no profile dependency.
        ...(strictProfiles && sourceProfile && !missingMovieTags.length ? { sourceProfile } : {}),
        tagLabels: movieTagLabels,
        title,
        ...(strictProfiles &&
        typeof movie.runtime === "number" &&
        Number.isFinite(movie.runtime) &&
        movie.runtime > 0
          ? {
              runtime: movie.runtime,
              runtimeSource: {
                provider: snapshot.source.app,
                sourceId: `${snapshot.source.location}/movie/${String(movie.id ?? movie.tmdbId)}`,
              },
            }
          : {}),
        year: num(movie.year),
        tmdbId: String(tmdbId),
        imdbId: str(movie.imdbId),
        monitored: movie.monitored !== false,
        hasFile: movie.hasFile === true,
        path: str(movie.path),
      },
    });
  }

  for (const series of snapshot.series) {
    const tvdbId = num(series.tvdbId);
    const title = str(series.title) ?? "unnamed";
    if (restrictionsIncomplete) {
      unsupported.push({
        area: "series",
        name: title,
        reason: "Media import withheld: enabled donor release restrictions need native review",
      });
      continue;
    }
    if (tvdbId == null || tvdbId <= 0) {
      unsupported.push({ area: "series", name: title, reason: "no tvdbId on source series" });
      continue;
    }
    const sourceId = num(series.id);
    if (options?.arrPolicyRepair && !existing.tvdb.has(String(tvdbId)) &&
        (sourceId === null || !snapshot.episodesBySeriesId.has(sourceId))) {
      unsupported.push({ area: "series", name: title,
        reason: "New series held because its donor episode inventory was not read." });
      continue;
    }
    const episodes = sourceId != null ? (snapshot.episodesBySeriesId.get(sourceId) ?? []) : [];
    const sourceProfile = sourceProfiles.get(Number(series.qualityProfileId));
    if (
      strictProfiles &&
      !existing.tvdb.has(String(tvdbId)) &&
      (!Number.isSafeInteger(series.qualityProfileId) || !sourceProfile)
    ) {
      unsupported.push({
        area: "series",
        name: title,
        reason:
          "New media skipped: its donor quality-profile assignment is missing, unsupported or not explicitly reviewed.",
      });
      continue;
    }
    const seriesType = sonarrSeriesType(series.seriesType);
    const exists = existing.tvdb.has(String(tvdbId));
    // Sonarr "Season Folder" off keeps episodes directly in the series folder.
    const seasonFolder = series.seasonFolder !== false;
    // Sonarr turns scene numbering on where TheXEM maps the series; Mediarr then fetches it too.
    const sceneNumbering = series.useSceneNumbering === true && seriesType !== "anime";
    const policyFill = exists && !options?.arrPolicyRepair
      ? fillSeriesPolicy(existing.seriesPolicies.get(String(tvdbId)) ?? null, seriesType, seasonFolder, sceneNumbering) : null;
    const fillType = policyFill !== null;
    const seriesTagLabels = donorTagLabels(series.tags);
    const missingSeriesTags = exists && !options?.arrPolicyRepair
      ? seriesTagLabels.filter((label) => !existing.seriesTags.get(String(tvdbId))?.has(label)) : [];
    const mergeDetail = [
      ...(policyFill?.type ? [`Series type ${seriesType} from Sonarr`] : []),
      ...(policyFill?.seasonFolder ? ["no season folders, as in Sonarr"] : []),
      ...(policyFill?.sceneNumbering ? ["scene numbering from TheXEM, as in Sonarr"] : []),
      ...(missingSeriesTags.length ? [`adds tags from Sonarr: ${missingSeriesTags.join(", ")}`] : []),
    ];
    const mergeSeries = fillType || missingSeriesTags.length > 0;
    items.push({
      kind: "series",
      name: title,
      action: !exists ? "create" : mergeSeries ? "merge" : "skip-exists",
      ...(mergeSeries ? { detail: `${mergeDetail.join("; ")}; nothing else changes` } : {}),
      provenance: `${src}: /series tvdb:${tvdbId} (${episodes.length} episodes)`,
      payload: {
        seriesType,
        ...(seasonFolder ? {} : { seasonFolder: false }),
        ...(sceneNumbering ? { sceneNumbering: true } : {}),
        tagLabels: seriesTagLabels,
        // A type/tag-only merge never touches the profile, so it carries no profile dependency.
        ...(strictProfiles && sourceProfile && !mergeSeries ? { sourceProfile } : {}),
        title,
        year: num(series.year),
        tvdbId: String(tvdbId),
        ...(options?.arrPolicyRepair ? { tmdbId: num(series.tmdbId) } : {}),
        monitored: series.monitored !== false,
        seasons: Array.isArray(series.seasons)
          ? (series.seasons as { seasonNumber?: number; monitored?: boolean }[]).map((s) => ({
              seasonNumber: num(s.seasonNumber) ?? 0,
              monitored: s.monitored !== false,
            }))
          : [],
        episodes: episodes.map((e) => ({
          season: num(e.seasonNumber) ?? 0,
          episode: num(e.episodeNumber) ?? 0,
          title: str(e.title),
          ...(strictProfiles &&
          typeof e.runtime === "number" &&
          Number.isFinite(e.runtime) &&
          e.runtime > 0
            ? {
                runtime: e.runtime,
                runtimeSource: {
                  provider: snapshot.source.app,
                  sourceId: `${snapshot.source.location}/episode/${String(e.id ?? `${series.id}:${e.seasonNumber}:${e.episodeNumber}`)}`,
                },
              }
            : {}),
          airDate: str(e.airDate),
          absolute: num(e.absoluteEpisodeNumber),
          monitored: e.monitored !== false,
        })),
      },
    });
  }

  const library = await matchLidarrLibrary(db, snapshot);
  for (const artist of snapshot.artists) {
    const name = str(artist.artistName) ?? str(artist.name) ?? "unnamed";
    const mbId = str(artist.foreignArtistId);
    const sourceId = num(artist.id);
    // P1C: the artist's albums and tracks travel with it — an artist without its albums is not a
    // migrated library. Existing artists that have no albums yet are MERGED (albums added).
    let trackCount = 0;
    const albums = (sourceId != null ? (snapshot.albumsByArtistId.get(sourceId) ?? []) : []).map(
      (album) => {
        const albumSourceId = num(album.id);
        const sourceTracks = albumSourceId != null ? (snapshot.tracksByAlbumId.get(albumSourceId) ?? []) : [];
        trackCount += sourceTracks.length;
        // An album the scan already holds travels with only what the import adds to it: the
        // recording of a track it has, and the tracks it lacks.
        const held = albumSourceId != null ? library.albums.get(albumSourceId) : undefined;
        const tracks = sourceTracks.flatMap((t) => {
          const trackSourceId = num(t.id);
          const existingTrackId = held && trackSourceId != null ? held.tracks.get(trackSourceId) : undefined;
          const recordingId = str(t.foreignRecordingId);
          if (held && !(existingTrackId ? recordingId : trackSourceId != null && held.missing.has(trackSourceId)))
            return [];
          return [{
            ...lidarrTrackPosition(t),
            title: str(t.title) ?? "",
            recordingId,
            trackId: str(t.foreignTrackId),
            durationSeconds:
              num(t.duration) != null ? Math.round((num(t.duration) as number) / 1000) : null,
            monitored: t.monitored !== false,
            ...(existingTrackId ? { existingTrackId } : {}),
          }];
        });
        const releaseDate = str(album.releaseDate);
        const secondary = Array.isArray(album.secondaryTypes)
          ? album.secondaryTypes.map((entry: unknown) =>
              (typeof entry === "string" ? entry : str((entry as { name?: unknown } | null)?.name) ?? "").toLowerCase()
            )
          : [];
        const type = secondary.includes("live")
          ? "live"
          : secondary.includes("compilation")
            ? "compilation"
            : (str(album.albumType) ?? "album").toLowerCase();
        return {
          title: str(album.title) ?? "untitled",
          musicbrainzId: str(album.foreignAlbumId),
          releaseYear: releaseDate ? Number.parseInt(releaseDate.slice(0, 4), 10) || null : null,
          albumType: (["album", "ep", "single", "compilation", "live"].includes(type)
            ? type
            : "album") as "album" | "ep" | "single" | "compilation" | "live",
          monitored: album.monitored !== false,
          tracks,
          ...(held ? { existingAlbumId: held.albumId, existingEditionId: held.editionId } : {}),
        };
      }
    );
    const known = !!mbId && existing.musicbrainzArtists.has(mbId);
    const adopted = !known && sourceId != null ? library.artists.get(sourceId) : undefined;
    if (!known && sourceId != null && library.unclear.has(sourceId)) {
      conflicts.push({
        area: "artist",
        name,
        reason: "An artist with this name is already in the library, but none of its files are the ones Lidarr lists. Link that artist to MusicBrainz on its page, then preview again.",
      });
      items.push({
        kind: "artist",
        name,
        action: "skip-exists",
        detail: "Not imported: review the artist with the same name first.",
        provenance: `${src}: /artist "${name}"`,
        payload: { name, musicbrainzId: mbId, monitored: artist.monitored !== false, albums: [] },
      });
      continue;
    }
    // A kept Lidarr keeps adding releases: merge the albums the library does not have yet.
    const newAlbums = albums.filter(
      (album) => album.musicbrainzId && !existing.musicbrainzAlbums.has(album.musicbrainzId)
    );
    const action = known
      ? existing.musicbrainzArtistsWithAlbums.has(mbId)
        ? newAlbums.length > 0
          ? "merge"
          : "skip-exists"
        : albums.length > 0
          ? "merge"
          : "skip-exists"
      : adopted
        ? "merge"
        : "create";
    const heldAlbums = albums.filter((album) => album.existingAlbumId);
    const addedTracks = heldAlbums.reduce(
      (n, album) => n + album.tracks.filter((track) => !track.existingTrackId).length,
      0
    );
    items.push({
      kind: "artist",
      name,
      action,
      ...(adopted ? { existingIdentityId: adopted.artistId } : {}),
      detail: [
        `${albums.length} albums, ${trackCount} tracks`,
        ...(adopted ? [`linked to the artist in the library through ${adopted.sharedFiles} shared files`] : []),
        ...(heldAlbums.length
          ? [`${heldAlbums.length} albums are already in the library`, `${addedTracks} missing tracks are added to them`]
          : []),
      ].join("; "),
      provenance: `${src}: /artist "${name}" (+${albums.length} albums)`,
      payload: { name, musicbrainzId: mbId, monitored: artist.monitored !== false, albums },
    });
  }

  if (snapshot.source.app === "lidarr") planLidarrFollows(snapshot, src, items, unsupported);

  for (const author of snapshot.authors) {
    const name = str(author.authorName) ?? str(author.name) ?? "unnamed";
    const authorId = num(author.id);
    const books = (authorId != null ? (snapshot.booksByAuthorId?.get(authorId) ?? []) : []).map((book) => {
      const releaseDate = str(book.releaseDate);
      return {
        title: str(book.title) ?? "untitled",
        goodreadsId: str(book.foreignBookId),
        year: releaseDate ? Number.parseInt(releaseDate.slice(0, 4), 10) || null : null,
        seriesName: str(book.seriesTitle),
        monitored: book.monitored !== false,
      };
    });
    const knownTitles = existing.authorWorkTitles.get(name.toLowerCase());
    const newBooks = books.filter((book) => !knownTitles?.has(book.title.toLowerCase()));
    const action = !existing.authorNames.has(name.toLowerCase())
      ? "create"
      : newBooks.length > 0
        ? "merge"
        : "skip-exists";
    items.push({
      kind: "author",
      name,
      action,
      ...(books.length ? { detail: `${books.length} books` } : {}),
      provenance: `${src}: /author "${name}"${books.length ? ` (+${books.length} books)` : ""}`,
      payload: { name, monitored: author.monitored !== false, books },
    });
  }

  // -- bazarr language profiles ---------------------------------------------
  for (const profile of snapshot.languageProfiles) {
    const name = str(profile.name) ?? "unnamed";
    const rawItems = Array.isArray(profile.items)
      ? (profile.items as Record<string, unknown>[])
      : [];
    const requirements = rawItems
      .map((item) => {
        const language = str(item.language);
        if (!language) return null;
        const truthy = (v: unknown): boolean => v === true || v === "True" || v === "1" || v === 1;
        return {
          language,
          forced: truthy(item.forced) ? ("only" as const) : ("no" as const),
          hearingImpaired: truthy(item.hi) ? ("only" as const) : ("no" as const),
        };
      })
      .filter((r) => r !== null);
    if (requirements.length === 0) {
      unsupported.push({ area: "language-profile", name, reason: "no parseable language items" });
      continue;
    }
    items.push({
      kind: "language-profile",
      name,
      action: existing.languageProfileNames.has(name) ? "skip-exists" : "create",
      provenance: `${src}: /system/languages/profiles "${name}"`,
      payload: { name, requirements },
    });
  }

  // -- bazarr per-item assignments --------------------------------------------
  // Bazarr assigns a profile per series/movie. Per domain the most-used profile becomes a
  // proposed Mediarr domain default (after its language-profile item, so apply finds it); ties,
  // unmappable profiles and existing different defaults are conflicts, the rest counted notes.
  // With the per-item list, every item off its domain default keeps its profile as a per-item
  // assignment (slice 6, owner decision 2026-12-16).
  if (snapshot.source.app === "bazarr") {
    const languageProfileItems = items.filter((item) => item.kind === "language-profile");
    const perItem = Array.isArray(snapshot.languageProfileItems)
      ? snapshot.languageProfileItems
      : null;
    const defaults = planBazarrSubtitleDefaults({
      usage: snapshot.languageProfileUsage,
      bazarrProfiles: snapshot.languageProfiles,
      languageProfileItems,
      existingDefaults: existing.subtitleDefaults,
      provenance: src,
      perItem: perItem !== null && snapshot.languageProfileUsage !== null,
    });
    items.push(...defaults.items);
    unsupported.push(...defaults.unsupported);
    conflicts.push(...defaults.conflicts);
    if (perItem && snapshot.languageProfileUsage !== null) {
      const defaultName = (domain: SubtitleDefaultDomain): string | null => {
        const planned = defaults.items.find(
          (item) => (item.payload as SubtitleDefaultPayload).domain === domain
        );
        if (planned) return (planned.payload as SubtitleDefaultPayload).profileName;
        const current = existing.subtitleDefaults[domain];
        return current.state === "set" ? current.profileName : null;
      };
      const assignments = planBazarrItemAssignments({
        items: perItem,
        bazarrProfiles: snapshot.languageProfiles,
        languageProfileItems,
        domainDefaults: { movie: defaultName("movie"), series: defaultName("series") },
        state: await loadBazarrAssignmentState(db),
        provenance: src,
      });
      items.push(...assignments.items);
      unsupported.push(...assignments.unsupported);
      conflicts.push(...assignments.conflicts);
    }
  }

  if (assignments.some((a) => !boundKeys.has(a.source.key)))
    throw new ArrProfileAssignmentError(
      "An assignment is stale, unsupported or does not bind exactly one reviewed source profile"
    );
  return {
    source: snapshot.source,
    ...(strictProfiles ? { arrProfileCandidates } : {}),
    ...(options?.arrPolicyRepair ? {
      arrDefaultSetupRevision: (await readArrDefaultSetup(db, snapshot.source.app === "radarr" ? "movie" : "series")).revision,
    } : {}),
    items: options?.arrPolicyRepair
      ? await scopeArrPolicyRepair(db, snapshot, items, unsupported, conflicts)
      : items,
    unsupported,
    conflicts,
    ...(options ? { options } : {}),
    ...(Array.isArray(snapshot.notifications) && snapshot.notifications.length <= ARR_CONNECTION_LIMIT &&
      snapshot.notifications.every(row => typeof row?.implementation === "string" && row.implementation.trim()) &&
      !options?.arrPolicyRepair
      ? { connections: summarizeArrConnections(snapshot.notifications) } : {}),
    ...(arrImportMinFreeBytes(snapshot.mediaManagement) !== null && !options?.arrPolicyRepair
      ? { importMinFreeBytes: arrImportMinFreeBytes(snapshot.mediaManagement)! } : {}),
    ...(typeof snapshot.downloadClientConfig?.autoRedownloadFailed === "boolean" && !options?.arrPolicyRepair
      ? { redownloadFailed: snapshot.downloadClientConfig.autoRedownloadFailed } : {}),
    ...(arrRevisionPreference(snapshot.mediaManagement) && !options?.arrPolicyRepair
      ? { revisionPreference: arrRevisionPreference(snapshot.mediaManagement)! } : {}),
  };
}

// -- AoNarr donor ------------------------------------------------------------

export async function planFromDonor(
  db: Db,
  snapshot: DonorSnapshot,
  location: string
): Promise<MigrationPlan> {
  const existing = await loadExisting(db);
  const items: PlanItem[] = [];
  const unsupported: PlanNote[] = [];
  const conflicts: PlanNote[] = [];
  const src = "aonarr (donor schema v1)";

  const profileNameById = new Map<number, string>();
  for (const profile of snapshot.qualityProfiles) profileNameById.set(profile.id, profile.name);

  for (const tag of snapshot.tags) {
    items.push({
      kind: "tag",
      name: tag.name,
      action: existing.tagLabels.has(tag.name) ? "skip-exists" : "create",
      provenance: `${src}: tags#${tag.id}`,
      payload: { label: tag.name },
    });
  }

  for (const profile of snapshot.qualityProfiles) {
    const allowed: string[] = [];
    const dropped: string[] = [];
    for (const q of profile.allowedQualities) {
      const mapped = mapQualityName(q);
      if (mapped) allowed.push(mapped);
      else dropped.push(q);
    }
    if (dropped.length > 0) {
      unsupported.push({
        area: "quality-profile",
        name: profile.name,
        reason: `unmapped qualities: ${dropped.join(", ")}`,
      });
    }
    const cutoff = profile.cutoff ? mapQualityName(profile.cutoff) : null;
    const definitions = [...snapshot.qualities].sort((a, b) => a.rank - b.rank || a.id - b.id);
    const rankGroups = new Map<number, typeof definitions>();
    for (const definition of definitions) {
      const group = rankGroups.get(definition.rank) ?? [];
      group.push(definition);
      rankGroups.set(definition.rank, group);
    }
    const cutoffDefinition = definitions.find((q) => mapQualityName(q.name) === cutoff);
    const mappedOrder = mapProfileItems(
      [...rankGroups].map(([, group]) => ({
        items: group.map((q) => ({
          quality: { id: q.id, name: q.name },
          allowed: allowed.includes(mapQualityName(q.name) ?? ""),
        })),
      })),
      cutoffDefinition?.id ?? null,
      new Map()
    );
    const missingAllowed = allowed.filter((q) => !mappedOrder.allowed.includes(q));
    const duplicateAllowed = new Set(allowed).size !== allowed.length;
    if (
      duplicateAllowed ||
      dropped.length ||
      mappedOrder.unsupported.length ||
      missingAllowed.length ||
      definitions.some((q) => !Number.isFinite(q.rank))
    ) {
      unsupported.push({
        area: "quality-profile",
        name: profile.name,
        reason: `profile skipped entirely: ${[...mappedOrder.unsupported, ...dropped.map((q) => `unsupported ${q}`), ...missingAllowed.map((q) => `missing allowed rank ${q}`), ...(duplicateAllowed ? ["duplicate normalized allowed quality aliases"] : [])].join("; ") || "invalid donor quality rank"}`,
      });
      continue;
    }
    items.push({
      kind: "quality-profile",
      name: profile.name,
      action: existing.profileNames.has(profile.name) ? "skip-exists" : "create",
      provenance: `${src}: quality_profiles#${profile.id}`,
      payload: {
        name: profile.name,
        allowed,
        qualityGroups: mappedOrder.qualityGroups,
        cutoff: cutoff ?? allowed.at(-1) ?? null,
        minFormatScore: profile.minFormatScore ?? 0,
        cutoffFormatScore: null,
        upgradesAllowed: true,
        formatScores: {},
      },
    });
  }

  for (const cf of snapshot.customFormats) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(cf.patterns);
    } catch {
      parsed = null;
    }
    const mapped = normalizeAonarrCustomFormat(parsed);
    if (!mapped.spec) {
      unsupported.push({
        area: "custom-format",
        name: cf.name,
        reason: mapped.unsupported.join("; "),
      });
      continue;
    }
    items.push({
      kind: "custom-format",
      name: cf.name,
      action: existing.formatNames.has(cf.name) ? "skip-exists" : "create",
      provenance: `${src}: custom_formats#${cf.id}`,
      payload: {
        name: cf.name,
        spec: mapped.spec,
        mediaDomains: cf.mediaTypes,
        trashId: cf.trashId,
      },
    });
  }

  for (const ix of snapshot.indexers) {
    const protocol =
      ix.protocol === "newznab" || ix.protocol === "usenet"
        ? "newznab"
        : ix.protocol === "rss"
          ? "rss"
          : "torznab";
    items.push({
      kind: "indexer",
      name: ix.name,
      action: existing.indexerNames.has(ix.name) ? "skip-exists" : "create",
      provenance: `${src}: indexers#${ix.id}`,
      payload: {
        name: ix.name,
        protocol,
        url: ix.url,
        apiKey: ix.apiKey,
        categories: (() => {
          try {
            const parsed = JSON.parse(ix.categories ?? "[]") as unknown;
            return Array.isArray(parsed) ? parsed.map(Number).filter(Number.isFinite) : [];
          } catch {
            return [];
          }
        })(),
        priority: ix.priority ?? 25,
        enabled: ix.enabled,
      },
    });
  }

  for (const client of snapshot.downloadClients) {
    const kind = CLIENT_KIND_MAP[client.type.toLowerCase()];
    if (!kind) {
      unsupported.push({
        area: "download-client",
        name: client.name,
        reason: `donor client type ${client.type} has no Mediarr adapter`,
      });
      continue;
    }
    items.push({
      kind: "download-client",
      name: client.name,
      action: existing.clientNames.has(client.name) ? "skip-exists" : "create",
      provenance: `${src}: download_clients#${client.id}`,
      payload: {
        name: client.name,
        kind,
        host: client.host,
        port: client.port,
        useSsl: client.useSsl,
        urlBase: null,
        username: client.username,
        password: client.password,
        apiKey: client.apiKey,
        category: client.category,
        enabled: client.enabled,
        priority: 1,
      },
    });
  }

  for (const root of snapshot.rootFolders) {
    conflicts.push({
      area: "root-folder",
      name: root.path,
      reason:
        "verify this path is reachable from Mediarr and configure it as a library root; Mediarr will NOT move or reorganize any media",
    });
  }

  const domainCounts = new Map<string, number>();
  for (const media of snapshot.mediaItems) {
    if (media.type === "movie") {
      const tmdbId = media.externalIds["tmdb"];
      if (!tmdbId) {
        unsupported.push({ area: "movie", name: media.title, reason: "no tmdb external id" });
        continue;
      }
      items.push({
        kind: "movie",
        name: media.title,
        action: existing.tmdb.has(tmdbId) ? "skip-exists" : "create",
        provenance: `${src}: media_items#${media.id} tmdb:${tmdbId}`,
        payload: {
          title: media.title,
          year: media.year,
          tmdbId,
          imdbId: media.externalIds["imdb"] ?? null,
          monitored: media.monitored,
          hasFile: media.hasFile,
          path: media.path,
        },
      });
    } else if (media.type === "series" || media.type === "anime") {
      const tvdbId = media.externalIds["tvdb"];
      if (!tvdbId) {
        unsupported.push({ area: "series", name: media.title, reason: "no tvdb external id" });
        continue;
      }
      const episodes = snapshot.episodes.filter((e) => e.mediaItemId === media.id);
      const seasons = [...new Set(episodes.map((e) => e.seasonNumber))].map((n) => ({
        seasonNumber: n,
        monitored: episodes.some((e) => e.seasonNumber === n && e.monitored),
      }));
      items.push({
        kind: "series",
        name: media.title,
        action: existing.tvdb.has(tvdbId) ? "skip-exists" : "create",
        provenance: `${src}: media_items#${media.id} tvdb:${tvdbId} (${episodes.length} episodes)`,
        payload: {
          title: media.title,
          year: media.year,
          tvdbId,
          monitored: media.monitored,
          seasons,
          episodes: episodes.map((e) => ({
            season: e.seasonNumber,
            episode: e.episodeNumber,
            title: e.title,
            airDate: e.airDate,
            absolute: null,
            monitored: e.monitored,
          })),
        },
      });
    } else if (media.type === "artist") {
      const mbId = media.externalIds["musicbrainz"] ?? null;
      items.push({
        kind: "artist",
        name: media.title,
        action: mbId && existing.musicbrainzArtists.has(mbId) ? "skip-exists" : "create",
        provenance: `${src}: media_items#${media.id}`,
        payload: { name: media.title, musicbrainzId: mbId, monitored: media.monitored },
      });
    } else if (media.type === "author") {
      items.push({
        kind: "author",
        name: media.title,
        action: existing.authorNames.has(media.title.toLowerCase()) ? "skip-exists" : "create",
        provenance: `${src}: media_items#${media.id}`,
        payload: { name: media.title, monitored: media.monitored },
      });
    } else {
      domainCounts.set(media.type, (domainCounts.get(media.type) ?? 0) + 1);
    }
  }
  for (const [domain, count] of domainCounts) {
    unsupported.push({
      area: "library",
      name: domain,
      reason: `${count} donor ${domain} item(s) not migrated — the ${domain} domain migrates once its provider adapters land (tracked in the ledger)`,
    });
  }

  return {
    source: { app: "aonarr", version: "donor-v1", location },
    items,
    unsupported,
    conflicts,
  };
}

/** A value the source API returned in place of a stored secret (asterisks only). */
export function isHiddenSecret(value: string | null | undefined): boolean {
  return typeof value === "string" && /^\*{3,}$/.test(value.trim());
}

/** The site an indexer searches: Prowlarr adds " (Prowlarr)" to the names it hands to the *arr apps. */
export function indexerSiteName(name: string): string {
  return name.replace(/\s*\(prowlarr\)\s*$/i, "").trim().toLowerCase();
}

/** One indexer endpoint, compared without case in scheme and host and without trailing slashes. */
export function indexerEndpointKey(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "");
  try {
    const parsed = new URL(trimmed);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

const LIST_EXCLUSION_LIMIT = 5000;

/** Donor tag ids to their labels, in donor order; ids without a donor tag are dropped. */
function donorTagLabelResolver(tags: readonly { id: number; label: string }[]) {
  const labels = new Map(tags.map((tag) => [tag.id, tag.label]));
  return (ids: unknown): string[] => Array.isArray(ids)
    ? [...new Set(ids.flatMap((id) => {
        const label = labels.get(Number(id));
        return typeof label === "string" && label.trim() ? [label] : [];
      }))].slice(0, 64)
    : [];
}

/** Why a donor delay profile cannot be represented exactly; null when it can. */
function delayProfileProblem(profile: Record<string, unknown>): string | null {
  if (profile.enableTorrent === false || profile.enableUsenet === false)
    return "A donor download protocol is disabled. Mediarr's preferred protocol only breaks ties and cannot preserve this exclusion; configure manually.";
  if ((profile.preferredProtocol !== undefined && !["torrent", "usenet", "either"].includes(String(profile.preferredProtocol))) ||
      [profile.enableTorrent, profile.enableUsenet].some((value) => value !== undefined && typeof value !== "boolean"))
    return "Donor protocol preference or enable flags are invalid; the profile is not imported.";
  if ((profile.bypassIfHighestQuality !== undefined && typeof profile.bypassIfHighestQuality !== "boolean") ||
      (profile.bypassIfAboveCustomFormatScore !== undefined && profile.bypassIfAboveCustomFormatScore !== false) ||
      (profile.minimumCustomFormatScore !== undefined && profile.minimumCustomFormatScore !== 0 &&
        profile.bypassIfAboveCustomFormatScore !== false))
    return "Enabled or ambiguous donor highest-quality/custom-format bypass rules are not mapped; review the entire delay profile manually.";
  if ([profile.torrentDelay, profile.usenetDelay].some((value) => typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 10080))
    return "Both donor delays must be whole numbers from 0 to 10080 minutes; invalid or missing values are not imported.";
  return null;
}

/**
 * Lidarr keeps the album folder inside its track format ("{Album Title} ({Release Year})/…").
 * Mediarr splits it into an album folder and a track file template; both halves must map, or
 * neither is written. Lidarr's colon setting is not carried: Mediarr has no music colon setting,
 * and writing it to the episode key would rename TV files.
 */
function planLidarrNaming(
  config: Record<string, unknown>,
  existingTemplates: Map<string, string>,
  src: string,
  items: PlanItem[],
  conflicts: PlanNote[],
  unsupported: PlanNote[]
): void {
  const push = (targetKey: string, template: string, sourceKey: string, substitutions: string[]) => {
    const existingTemplate = existingTemplates.get(targetKey);
    if (existingTemplate !== undefined && existingTemplate !== template)
      conflicts.push({ area: "naming", name: targetKey, reason: "The existing Mediarr template differs and will be kept." });
    items.push({
      kind: "naming",
      name: targetKey,
      action: existingTemplate === undefined ? "create" : "skip-exists",
      ...(substitutions.length > 0 ? { detail: substitutions.join("; ") } : {}),
      provenance: `${src}: /config/naming#${sourceKey}`,
      payload: { settings: { [targetKey]: template } },
    });
  };
  const reject = (name: string, reason: string) => unsupported.push({ area: "naming", name, reason });

  const artistFormat = str(config.artistFolderFormat);
  if (artistFormat) {
    const mapped = mapMusicNamingFormat(artistFormat);
    if (artistFormat.includes("/")) reject("artistFolderFormat", "the artist folder spans several folders — Mediarr default kept");
    else if (!mapped.template)
      reject("artistFolderFormat", `unmapped tokens ${mapped.unsupported.join(", ")} — Mediarr default kept`);
    else push("naming.artistFolder", mapped.template, "artistFolderFormat", mapped.substitutions);
  }

  const trackFormat = str(config.standardTrackFormat);
  if (trackFormat) {
    const parts = trackFormat.split("/");
    const album = parts.length === 2 ? mapMusicNamingFormat(parts[0]!) : null;
    const track = parts.length === 2 ? mapMusicNamingFormat(parts[1]!) : null;
    if (!album || !track)
      reject(
        "standardTrackFormat",
        "Mediarr always files tracks in one album folder (album/track); this format has a different shape — Mediarr defaults kept"
      );
    else if (!album.template || !track.template)
      reject(
        "standardTrackFormat",
        `unmapped tokens ${[...album.unsupported, ...track.unsupported].join(", ")} — Mediarr defaults kept`
      );
    else if (!/\{Track(:0+)?\}/.test(track.template))
      reject("standardTrackFormat", "the track file name has no track number — Mediarr defaults kept");
    else {
      push("naming.albumFolder", album.template, "standardTrackFormat", album.substitutions);
      push("naming.trackFile", track.template, "standardTrackFormat", track.substitutions);
    }
  }

  // Lidarr's multi-disc format is album/[disc folder/]track; Mediarr keeps the album folder from
  // the standard format and takes the rest as its multi-disc template.
  const multiDisc = str(config.multiDiscTrackFormat);
  if (multiDisc && multiDisc !== trackFormat) {
    const parts = multiDisc.split("/");
    const standardAlbum = trackFormat ? trackFormat.split("/")[0] : null;
    const rest = parts.length === 2 || parts.length === 3 ? parts.slice(1) : null;
    const mapped = rest?.map((part) => mapMusicNamingFormat(part)) ?? null;
    if (!rest || !mapped || parts[0] !== standardAlbum)
      reject(
        "multiDiscTrackFormat",
        "the multi-disc format must use the same album folder as the standard track format, with at most one disc folder — Mediarr uses the track file format for albums with several discs"
      );
    else if (mapped.some((part) => !part.template))
      reject(
        "multiDiscTrackFormat",
        `unmapped tokens ${mapped.flatMap((part) => part.unsupported).join(", ")} — Mediarr uses the track file format for albums with several discs`
      );
    else if (!/\{Track(:0+)?\}/.test(mapped[mapped.length - 1]!.template!))
      reject("multiDiscTrackFormat", "the track file name has no track number — Mediarr uses the track file format");
    else
      push(
        "naming.multiDiscTrackFile",
        mapped.map((part) => part.template).join("/"),
        "multiDiscTrackFormat",
        mapped.flatMap((part) => part.substitutions)
      );
  }

  if (config.colonReplacementFormat !== undefined && config.colonReplacementFormat !== null)
    reject(
      "colonReplacementFormat",
      "Mediarr has no separate colon setting for music; music names replace a colon with \" - \""
    );
}

const LIDARR_PRIMARY = new Set(["Album", "EP", "Single", "Broadcast", "Other"]);
const LIDARR_SECONDARY = new Set([
  "Compilation", "Soundtrack", "Spokenword", "Interview", "Audiobook", "Audio drama",
  "Live", "Remix", "DJ-mix", "Mixtape/Street", "Demo", "Field recording",
]);

/**
 * Lidarr "Monitor new items: all" → Mediarr follows the artist; the metadata profile those
 * artists use → which release types a follow adds. Lidarr's release-status filter has no Mediarr
 * equivalent (MusicBrainz groups have no status) and is reported, not guessed.
 */
function planLidarrFollows(snapshot: ArrSnapshot, src: string, items: PlanItem[], unsupported: PlanNote[]): void {
  const followed = snapshot.artists.filter((artist) => str(artist.monitorNewItems)?.toLowerCase() === "all" && artist.monitored !== false);
  const mbids = [...new Set(followed.map((artist) => str(artist.foreignArtistId)?.toLowerCase()).filter((id): id is string => !!id && /^[0-9a-f-]{36}$/.test(id)))];
  if (mbids.length === 0) return;
  const counts = new Map<number, number>();
  for (const artist of followed) {
    const id = Number(artist.metadataProfileId);
    if (Number.isInteger(id)) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const [profileId] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? [];
  if (counts.size > 1)
    unsupported.push({ area: "music", name: "metadataProfile", reason: "followed artists use different metadata profiles; Mediarr has one policy, so the most used profile is carried" });
  const profile = (snapshot.metadataProfiles ?? []).find((row) => Number(row.id) === profileId);
  let types: { primary: string[]; secondary: string[] } | null = null;
  if (profile) {
    const allowedNames = (key: string, field: string) =>
      (Array.isArray(profile[key]) ? (profile[key] as Record<string, unknown>[]) : [])
        .filter((entry) => entry.allowed === true)
        .map((entry) => str((entry[field] as Record<string, unknown> | undefined)?.name))
        .filter((name): name is string => !!name);
    const primary = allowedNames("primaryAlbumTypes", "albumType").filter((name) => LIDARR_PRIMARY.has(name));
    const secondary = allowedNames("secondaryAlbumTypes", "albumType").filter((name) => LIDARR_SECONDARY.has(name));
    types = { primary, secondary };
    const statuses = allowedNames("releaseStatuses", "releaseStatus");
    if (statuses.length > 0 && !(statuses.length === 1 && statuses[0] === "Official"))
      unsupported.push({ area: "music", name: "releaseStatuses", reason: `Lidarr also allows ${statuses.join(", ")} releases; Mediarr follows release groups, which have no status` });
  } else {
    unsupported.push({ area: "music", name: "metadataProfile", reason: "the metadata profile could not be read; Mediarr's default types (albums and EPs, studio only) apply" });
  }
  items.push({
    kind: "music-follow",
    name: "Monitor new albums",
    action: "create",
    detail: `${mbids.length} artist(s)${types ? `; types: ${[...types.primary, ...types.secondary].join(", ") || "none"}` : ""}`,
    provenance: `${src}: /artist monitorNewItems=all${profile ? `, /metadataprofile "${str(profile.name) ?? profileId}"` : ""}`,
    payload: { artistMbids: mbids, ...(types ? { types } : {}) },
  });
}
