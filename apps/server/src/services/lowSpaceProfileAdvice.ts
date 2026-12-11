import { statfs } from "node:fs/promises";
import type { Db } from "@mediarr/database";
import type { RegisteredRoot } from "@mediarr/storage";

/**
 * FE020: when the library folders of a media type are nearly full (under 15% free), the add dialog
 * suggests a profile without 4K instead of one that allows it, and says why. Advice only: nothing
 * changes until the operator picks the profile. Read-only (statfs and profile rows).
 */
export const LOW_SPACE_SHARE = 0.15;

const UHD = /2160|\b4k\b|uhd/i;

/** "heavy" when any allowed quality is 4K; "light" when it allows qualities and none are 4K. */
export function profileWeight(items: readonly string[]): "heavy" | "light" | "unknown" {
  if (items.length === 0) return "unknown";
  return items.some((item) => UHD.test(item)) ? "heavy" : "light";
}

const parseList = (raw: string | null | undefined): string[] => {
  try {
    const value = JSON.parse(raw ?? "[]") as unknown;
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
};

export interface LowSpaceAdvice {
  freePercent: number;
  /** representation profiles of this media type that allow 4K */
  heavyProfileIds: string[];
  lighter: { profileId: string; profileName: string } | null;
}

export async function lowSpaceProfileAdvice(deps: {
  db: Db;
  domain: "movie" | "series";
  roots: RegisteredRoot[];
  freeShare?: (path: string) => Promise<number | null>;
}): Promise<LowSpaceAdvice | null> {
  const freeShare =
    deps.freeShare ??
    ((path: string) =>
      statfs(path)
        .then((fs) => {
          const total = Number(fs.blocks) * Number(fs.bsize);
          return total > 0 ? (Number(fs.bavail) * Number(fs.bsize)) / total : null;
        })
        .catch(() => null));
  const roots = deps.roots.filter((root) => root.kind === "library" && root.domain === deps.domain);
  const shares = (await Promise.all(roots.map((root) => freeShare(root.path)))).filter(
    (share): share is number => share !== null && Number.isFinite(share)
  );
  // all roots must be measurable and every one of them nearly full: one roomy root is enough
  if (shares.length === 0 || shares.length < roots.length) return null;
  const best = Math.max(...shares);
  if (best >= LOW_SPACE_SHARE) return null;

  const profiles = await deps.db
    .selectFrom("representation_profiles")
    .select(["id", "name", "slots", "is_default"])
    .where("domain", "=", deps.domain)
    .execute();
  const quality = new Map(
    (await deps.db.selectFrom("quality_profiles").select(["id", "items"]).execute()).map((row) => [row.id, parseList(row.items)])
  );
  const weigh = (slotsRaw: string): "heavy" | "light" | "unknown" => {
    let slots: { qualityProfileId?: unknown }[] = [];
    try {
      const value = JSON.parse(slotsRaw) as unknown;
      slots = Array.isArray(value) ? (value as { qualityProfileId?: unknown }[]) : [];
    } catch {
      return "unknown";
    }
    const weights = slots.map((slot) =>
      typeof slot.qualityProfileId === "string" ? profileWeight(quality.get(slot.qualityProfileId) ?? []) : "unknown"
    );
    if (weights.includes("heavy")) return "heavy";
    return weights.length > 0 && weights.every((weight) => weight === "light") ? "light" : "unknown";
  };
  const weighed = profiles.map((profile) => ({ ...profile, weight: weigh(profile.slots) }));
  const heavy = weighed.filter((profile) => profile.weight === "heavy");
  if (heavy.length === 0) return null;
  const light = weighed
    .filter((profile) => profile.weight === "light")
    .sort((a, b) => Number(b.is_default) - Number(a.is_default) || a.name.localeCompare(b.name))[0];
  return {
    freePercent: Math.round(best * 1000) / 10,
    heavyProfileIds: heavy.map((profile) => profile.id),
    lighter: light ? { profileId: light.id, profileName: light.name } : null,
  };
}
