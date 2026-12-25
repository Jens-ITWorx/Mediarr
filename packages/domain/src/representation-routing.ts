import { isDeepStrictEqual } from "node:util";
import type { Db } from "@mediarr/database";
import {
  normalizeRepresentationSlot,
  RepresentationProfileRepository,
  type RepresentationSlot,
} from "./representations.js";
import { validateRepresentationAssignment, withRepresentationWrite } from "./representation-write.js";

/** A quality profile and/or folder chosen outside a setup; null keeps the domain default. */
export interface VideoRouting {
  qualityProfileId: string | null;
  rootFolderId: string | null;
}

const SINGLE_SLOT: RepresentationSlot = {
  key: "default",
  label: "Default",
  qualityProfileId: null,
  rootFolderId: null,
  clientTag: null,
  required: true,
};

/**
 * The default layout with its main version on the given routing. A chosen profile means one version
 * in that profile, like Radarr and Sonarr; a folder alone leaves any other versions where they were.
 */
function routedSlots(base: RepresentationSlot[], routing: VideoRouting): RepresentationSlot[] {
  const [main = SINGLE_SLOT, ...others] = base;
  const rootFolderId = routing.rootFolderId ?? main.rootFolderId;
  const slots =
    routing.qualityProfileId === null
      ? [{ ...main, rootFolderId }, ...others]
      : [
          {
            ...main,
            key: SINGLE_SLOT.key,
            // the slot key doubles as the client tag when none is set, so keep the old key as tag
            clientTag: main.clientTag ?? (main.key === SINGLE_SLOT.key ? null : main.key),
            required: true,
            qualityProfileId: routing.qualityProfileId,
            rootFolderId,
          },
        ];
  return slots.map(normalizeRepresentationSlot);
}

const unlabelled = (slots: RepresentationSlot[]) => slots.map((slot) => ({ ...slot, label: "" }));

/** Same versions, profiles and folders, and no retention rule the caller did not choose. */
function sameRouting(slots: RepresentationSlot[], wanted: RepresentationSlot[]): boolean {
  return (
    slots.length === wanted.length &&
    slots.every((slot, index) => {
      const other = wanted[index]!;
      return (
        slot.key === other.key &&
        slot.required === other.required &&
        slot.qualityProfileId === other.qualityProfileId &&
        slot.rootFolderId === other.rootFolderId &&
        slot.lifecycle?.retention.mode === other.lifecycle?.retention.mode
      );
    })
  );
}

/**
 * The setup that puts a new title on this routing, for `representation_profile_id`. An existing
 * setup is reused where possible: a second one with the same profile and folder would make that
 * profile ambiguous for the Radarr/Sonarr-compatible add (see radarrLibraryBindings).
 */
export async function ensureRoutedRepresentationProfile(
  db: Db,
  domain: "movie" | "series",
  routing: VideoRouting,
  name: string
): Promise<string> {
  return withRepresentationWrite(db, async (trx) => {
    const profiles = new RepresentationProfileRepository(trx);
    const inherited = await profiles.defaultFor(domain);
    const base = await validateRepresentationAssignment(trx, domain, inherited?.id ?? null);
    const slots = routedSlots(base?.slots ?? [SINGLE_SLOT], routing);
    const known = await profiles.list(domain);
    const match =
      known.find((profile) => isDeepStrictEqual(unlabelled(profile.slots), unlabelled(slots))) ??
      known.find((profile) => sameRouting(profile.slots, slots));
    if (match) return match.id;
    const names = new Set(known.map((profile) => profile.name));
    let free = name;
    for (let copy = 2; names.has(free); copy++) free = `${name} (${copy})`;
    return profiles.create({ name: free, domain, slots });
  });
}
