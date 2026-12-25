import {
  SUBTITLE_ASSIGNMENT_SOURCE_BAZARR,
  subtitleAssignmentRef,
  type Db,
  type SubtitleDefaultDomain,
} from "@mediarr/database";
import type { BazarrItemProfile } from "./arr.js";
import type { PlanItem, PlanNote } from "./types.js";

/**
 * Apply payload of a `subtitle-assignment` plan item. The profile is bound by name at apply
 * time; `profileName: null` removes a Bazarr-sourced assignment because the item follows the
 * domain default again.
 */
export interface SubtitleAssignmentPayload {
  domain: SubtitleDefaultDomain;
  resourceRef: string;
  title: string;
  profileName: string | null;
  sourceProfileId: number | null;
}

/** What Mediarr has now: library items by external id, and the stored assignments. */
export interface BazarrAssignmentState {
  /** `series:<tvdb>` / `movie:<tmdb>` → Mediarr identity id */
  library: Map<string, string>;
  /** resource_ref → current assignment with its profile name (null when the profile is gone) */
  assignments: Map<string, { profileName: string | null; source: string }>;
}

export async function loadBazarrAssignmentState(db: Db): Promise<BazarrAssignmentState> {
  const movies = await db
    .selectFrom("external_aliases as a")
    .innerJoin("movies as m", "m.identity_id", "a.identity_id")
    .select(["a.value", "a.identity_id"])
    .where("a.provider", "=", "tmdb")
    .where("a.namespace", "=", "movie")
    .execute();
  const series = await db
    .selectFrom("external_aliases as a")
    .innerJoin("series as s", "s.identity_id", "a.identity_id")
    .select(["a.value", "a.identity_id"])
    .where("a.provider", "=", "tvdb")
    .where("a.namespace", "=", "series")
    .execute();
  const rows = await db
    .selectFrom("subtitle_profile_assignments as a")
    .leftJoin("language_profiles as p", "p.id", "a.language_profile_id")
    .select(["a.resource_ref", "a.source", "p.name"])
    .execute();
  return {
    library: new Map([
      ...movies.map((row) => [`movie:${row.value}`, row.identity_id] as const),
      ...series.map((row) => [`series:${row.value}`, row.identity_id] as const),
    ]),
    assignments: new Map(
      rows.map((row) => [row.resource_ref, { profileName: row.name ?? null, source: row.source }])
    ),
  };
}

const NOUN: Record<SubtitleDefaultDomain, string> = { series: "series", movie: "movies" };

/**
 * Bazarr assigns a language profile per series and per movie. Mediarr's domain default (the one
 * this plan proposes, else the one Mediarr already has) covers the items that use it; every other
 * item keeps its Bazarr profile as a per-item assignment, found by TVDB / TMDB id. An assignment
 * Mediarr set itself (source other than "bazarr") is never overwritten. A Bazarr-sourced
 * assignment whose item now follows the default again is removed, so a kept-source sync keeps
 * the assignments current. Items that cannot be carried over stay visible as counted notes.
 */
export function planBazarrItemAssignments(input: {
  items: BazarrItemProfile[];
  bazarrProfiles: Record<string, unknown>[];
  languageProfileItems: PlanItem[];
  /** profile name of the Mediarr domain default after this plan, null when there is none */
  domainDefaults: Record<SubtitleDefaultDomain, string | null>;
  state: BazarrAssignmentState;
  provenance: string;
}): { items: PlanItem[]; unsupported: PlanNote[]; conflicts: PlanNote[] } {
  const items: PlanItem[] = [];
  const unsupported: PlanNote[] = [];
  const conflicts: PlanNote[] = [];
  const nameOf = (profileId: number): string => {
    const raw = input.bazarrProfiles.find((row) => row.profileId === profileId)?.name;
    return typeof raw === "string" && raw.length > 0 ? raw : `Profile ${profileId}`;
  };
  const mappable = (name: string) =>
    input.languageProfileItems.filter((item) => item.kind === "language-profile" && item.name === name)
      .length === 1;

  /** counted notes: key → { label, reason builder, series, movies } */
  const counted = new Map<string, { name: string; why: string; series: number; movies: number }>();
  const count = (key: string, name: string, why: string, domain: SubtitleDefaultDomain) => {
    const entry = counted.get(key) ?? { name, why, series: 0, movies: 0 };
    if (domain === "series") entry.series += 1;
    else entry.movies += 1;
    counted.set(key, entry);
  };
  const seen = new Map<string, string | null>();

  for (const row of input.items) {
    const { domain } = row;
    const profileName = row.profileId === null ? null : nameOf(row.profileId);
    const followsDefault = profileName === null || profileName === input.domainDefaults[domain];
    const identity = row.externalId ? input.state.library.get(`${domain}:${row.externalId}`) : undefined;
    const unmappable = profileName !== null && !followsDefault && !mappable(profileName);
    if (profileName === null) count("none", "No profile", "no-profile", domain);
    else if (unmappable) count(`unmappable:${profileName}`, profileName, "unmappable", domain);
    else if (!followsDefault && !identity)
      count(`missing:${profileName}`, profileName, "missing", domain);
    // an unmappable profile keeps whatever Mediarr has; it is noted above
    if (!identity || unmappable) continue;

    const resourceRef = subtitleAssignmentRef(domain, identity);
    const wanted = followsDefault ? null : profileName;
    if (seen.has(resourceRef)) {
      if (seen.get(resourceRef) !== wanted)
        conflicts.push({
          area: "subtitle-assignment",
          name: row.title,
          reason: `Bazarr lists this ${domain === "movie" ? "movie" : "series"} more than once with different subtitle profiles. Mediarr keeps what it has; choose the profile in Mediarr`,
        });
      continue;
    }
    seen.set(resourceRef, wanted);
    const current = input.state.assignments.get(resourceRef);
    if (current && current.source !== SUBTITLE_ASSIGNMENT_SOURCE_BAZARR) {
      if (wanted !== null && current.profileName !== wanted)
        conflicts.push({
          area: "subtitle-assignment",
          name: row.title,
          reason: `Mediarr uses "${current.profileName ?? "a deleted profile"}" for this item; Bazarr uses "${wanted}". The choice made in Mediarr is kept`,
        });
      continue;
    }
    if (wanted === null && !current) continue;
    const payload: SubtitleAssignmentPayload = {
      domain,
      resourceRef,
      title: row.title,
      profileName: wanted,
      sourceProfileId: row.profileId,
    };
    const action = !current ? "create" : current.profileName === wanted ? "skip-exists" : "merge";
    items.push({
      kind: "subtitle-assignment",
      name: `${row.title} → ${wanted ?? "default"}`,
      action,
      detail:
        wanted === null
          ? `Follows the default subtitle profile for ${NOUN[domain]} again`
          : `Uses subtitle profile "${wanted}" instead of the default for ${NOUN[domain]}`,
      provenance: `${input.provenance}: /${domain === "movie" ? "movies" : "series"} ${domain === "movie" ? "tmdbId" : "tvdbId"} ${row.externalId} profileId ${row.profileId ?? "none"}`,
      payload,
    });
  }

  const follows =
    "In Mediarr they follow the default subtitle profile for their media type unless you set a subtitle profile on the quality slot";
  for (const entry of counted.values()) {
    const { series, movies } = entry;
    unsupported.push({
      area: "language-profile-assignment",
      name: entry.name,
      reason:
        entry.why === "no-profile"
          ? `${series} series and ${movies} movies have no subtitle profile in Bazarr. ${follows}`
          : entry.why === "unmappable"
            ? `Assigned to ${series} series and ${movies} movies in Bazarr, but the profile does not migrate as a Mediarr language profile. ${follows}`
            : `Assigned to ${series} series and ${movies} movies in Bazarr that are not in the Mediarr library yet. A later sync assigns the profile once they are`,
    });
  }
  return { items, unsupported, conflicts };
}
