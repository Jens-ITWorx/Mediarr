import type { SubtitleDefaultDomain, SubtitleDomainDefault } from "@mediarr/database";
import type { BazarrProfileUsage } from "./arr.js";
import type { PlanItem, PlanNote } from "./types.js";

/** Apply payload of a `subtitle-default` plan item. The profile is bound by name at apply time. */
export interface SubtitleDefaultPayload {
  domain: SubtitleDefaultDomain;
  profileName: string;
  sourceProfileId: number;
  /** Items in this domain that used the chosen Bazarr profile, out of all items in the domain. */
  covered: number;
  total: number;
}

const DOMAINS: { domain: SubtitleDefaultDomain; key: "series" | "movies"; noun: string }[] = [
  { domain: "series", key: "series", noun: "series" },
  { domain: "movie", key: "movies", noun: "movies" },
];

const domainLabel = (domain: SubtitleDefaultDomain) => (domain === "movie" ? "Movies" : "Series");

/**
 * Bazarr assigns a language profile per series and per movie; Mediarr has one default per media
 * type plus optional slot profiles. Per domain this proposes the Bazarr profile used by the MOST
 * items as the Mediarr domain default, matched by name to the language-profile item of the same
 * plan. A tie, an unmappable winner or an existing different Mediarr default becomes a conflict:
 * never a guess, never an overwrite. Every item not covered stays visible as a counted note.
 */
export function planBazarrSubtitleDefaults(input: {
  usage: BazarrProfileUsage[] | null | undefined;
  bazarrProfiles: Record<string, unknown>[];
  languageProfileItems: PlanItem[];
  existingDefaults: Partial<Record<SubtitleDefaultDomain, SubtitleDomainDefault>>;
  provenance: string;
  /** The per-item list is known: `planBazarrItemAssignments` writes the notes for the rest. */
  perItem?: boolean;
}): { items: PlanItem[]; unsupported: PlanNote[]; conflicts: PlanNote[] } {
  const items: PlanItem[] = [];
  const unsupported: PlanNote[] = [];
  const conflicts: PlanNote[] = [];
  if (input.usage === null) {
    unsupported.push({
      area: "language-profile-assignment",
      name: "Series and movie profile assignments",
      reason:
        "Bazarr's series or movie list could not be read; which items use which profile is not proven",
    });
    return { items, unsupported, conflicts };
  }
  const usage = input.usage ?? [];
  const nameOf = (profileId: number | null): string => {
    if (profileId === null) return "No profile";
    const raw = input.bazarrProfiles.find((row) => row.profileId === profileId)?.name;
    return typeof raw === "string" && raw.length > 0 ? raw : `Profile ${profileId}`;
  };
  /** Bazarr profile id → the domains whose default it became. */
  const coveredBy = new Map<number, Set<SubtitleDefaultDomain>>();

  for (const { domain, key, noun } of DOMAINS) {
    const total = usage.reduce((sum, row) => sum + row[key], 0);
    const assigned = usage.filter((row) => row.profileId !== null && row[key] > 0);
    if (assigned.length === 0) continue;
    const top = Math.max(...assigned.map((row) => row[key]));
    const winners = assigned.filter((row) => row[key] === top);
    if (winners.length > 1) {
      conflicts.push({
        area: "subtitle-default",
        name: `${domainLabel(domain)} default subtitle profile`,
        reason: `Bazarr profiles ${winners.map((row) => `"${nameOf(row.profileId)}"`).join(" and ")} are each used by ${top} ${noun}. Choose the default for ${noun} in Subtitles settings`,
      });
      continue;
    }
    const winner = winners[0]!;
    const profileName = nameOf(winner.profileId);
    const mapped = input.languageProfileItems.filter(
      (item) => item.kind === "language-profile" && item.name === profileName
    );
    if (mapped.length !== 1) {
      conflicts.push({
        area: "subtitle-default",
        name: `${domainLabel(domain)} default subtitle profile`,
        reason:
          mapped.length === 0
            ? `Bazarr profile "${profileName}" is used by ${top} ${noun} but does not migrate as a Mediarr language profile. Choose the default for ${noun} in Subtitles settings`
            : `More than one Bazarr profile is named "${profileName}". Choose the default for ${noun} in Subtitles settings`,
      });
      continue;
    }
    const current = input.existingDefaults[domain] ?? { state: "unset" as const };
    if (current.state === "invalid") {
      conflicts.push({
        area: "subtitle-default",
        name: `${domainLabel(domain)} default subtitle profile`,
        reason: `Mediarr's current default for ${noun} names a profile that no longer exists. Repair it in Subtitles settings before migrating Bazarr's choice "${profileName}"`,
      });
      continue;
    }
    if (current.state === "set" && current.profileName !== profileName) {
      conflicts.push({
        area: "subtitle-default",
        name: `${domainLabel(domain)} default subtitle profile`,
        reason: `Mediarr already uses "${current.profileName}" for ${noun}; Bazarr mostly uses "${profileName}". The current default is kept: change it in Subtitles settings if you want Bazarr's choice`,
      });
      continue;
    }
    const payload: SubtitleDefaultPayload = {
      domain,
      profileName,
      sourceProfileId: winner.profileId!,
      covered: top,
      total,
    };
    items.push({
      kind: "subtitle-default",
      name: `${domainLabel(domain)} → ${profileName}`,
      action: current.state === "set" ? "skip-exists" : "create",
      detail: `Default subtitle profile for ${noun}: "${profileName}", used by ${top} of ${total} ${noun} in Bazarr`,
      provenance: `${input.provenance}: /${key} profileId ${winner.profileId}`,
      payload,
    });
    const domains = coveredBy.get(winner.profileId!) ?? new Set<SubtitleDefaultDomain>();
    domains.add(domain);
    coveredBy.set(winner.profileId!, domains);
  }

  // Everything the domain defaults do not cover stays visible with its counts.
  for (const row of input.perItem ? [] : usage) {
    const covered = row.profileId === null ? undefined : coveredBy.get(row.profileId);
    const series = covered?.has("series") ? 0 : row.series;
    const movies = covered?.has("movie") ? 0 : row.movies;
    if (series === 0 && movies === 0) continue;
    const follows =
      "In Mediarr they follow the default subtitle profile for their media type unless you set a subtitle profile on the quality slot";
    unsupported.push({
      area: "language-profile-assignment",
      name: nameOf(row.profileId),
      reason:
        row.profileId === null
          ? `${series} series and ${movies} movies have no subtitle profile in Bazarr. ${follows}`
          : `Assigned to ${series} series and ${movies} movies in Bazarr. ${follows}`,
    });
  }
  return { items, unsupported, conflicts };
}
