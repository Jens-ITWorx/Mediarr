import { createHash } from "node:crypto";
import { releaseProtocol, type RawRelease } from "./types.js";

export interface ReleaseGroup {
  /** Stable protocol-scoped key: infohash, Unicode title/size, or opaque source identity. */
  key: string;
  title: string;
  sizeBytes: number | null;
  infohash: string | null;
  bestSeeders: number | null;
  /** every source offering this release — provenance is never erased */
  sources: RawRelease[];
}

function normalizeTitle(title: string): string {
  return title
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Canonical cross-indexer deduplication: identical releases offered by several indexers become
 * ONE group that keeps every source (different freeleech/age/download options). Strongest
 * evidence first: infohash; fallback: normalized title + size within 2% tolerance.
 */
export class ReleaseDeduper {
  readonly #byInfohash = new Map<string, ReleaseGroup>();
  readonly #byTitle = new Map<string, ReleaseGroup[]>();
  readonly #byOpaqueSource = new Map<string, ReleaseGroup>();

  add(release: RawRelease): { group: ReleaseGroup; isNewGroup: boolean } {
    const protocol = releaseProtocol(release);
    const hashKey = release.infohash ? `${protocol}|${release.infohash}` : null;
    if (hashKey) {
      const existing = this.#byInfohash.get(hashKey);
      if (existing) {
        existing.sources.push(release);
        existing.bestSeeders = maxNullable(existing.bestSeeders, release.seeders);
        return { group: existing, isNewGroup: false };
      }
    }

    const normalized = normalizeTitle(release.title);
    // Titles made entirely of separators contain no comparable text. Only the same source's
    // exact identity may group them; other indexers or GUIDs need independent decisions.
    const opaqueKey =
      normalized || release.infohash
        ? null
        : `source:${createHash("sha256")
            .update(
              JSON.stringify([protocol, release.indexerId, release.guid, release.title, release.sizeBytes])
            )
            .digest("hex")}`;
    const opaqueGroup = opaqueKey == null ? null : this.#byOpaqueSource.get(opaqueKey);
    if (opaqueGroup) {
      opaqueGroup.sources.push(release);
      opaqueGroup.bestSeeders = maxNullable(opaqueGroup.bestSeeders, release.seeders);
      return { group: opaqueGroup, isNewGroup: false };
    }
    const candidates = this.#byTitle.get(normalized) ?? [];
    for (const group of normalized ? candidates : []) {
      if (releaseProtocol(group.sources[0]!) === protocol && sizesMatch(group.sizeBytes, release.sizeBytes)) {
        group.sources.push(release);
        group.bestSeeders = maxNullable(group.bestSeeders, release.seeders);
        if (!group.infohash && release.infohash) {
          group.infohash = release.infohash;
          this.#byInfohash.set(hashKey!, group);
        }
        return { group, isNewGroup: false };
      }
    }

    const group: ReleaseGroup = {
      key: `${protocol}|${release.infohash ?? (normalized ? `${normalized}|${release.sizeBytes ?? "?"}` : opaqueKey!)}`,
      title: release.title,
      sizeBytes: release.sizeBytes,
      infohash: release.infohash,
      bestSeeders: release.seeders,
      sources: [release],
    };
    if (hashKey) this.#byInfohash.set(hashKey, group);
    if (opaqueKey) this.#byOpaqueSource.set(opaqueKey, group);
    this.#byTitle.set(normalized, [...candidates, group]);
    return { group, isNewGroup: true };
  }

  groups(): ReleaseGroup[] {
    const seen = new Set<ReleaseGroup>();
    const out: ReleaseGroup[] = [];
    for (const list of this.#byTitle.values()) {
      for (const g of list) {
        if (!seen.has(g)) {
          seen.add(g);
          out.push(g);
        }
      }
    }
    return out;
  }
}

function sizesMatch(a: number | null, b: number | null): boolean {
  if (a == null || b == null) return a == null && b == null;
  const tolerance = Math.max(a, b) * 0.02;
  return Math.abs(a - b) <= tolerance;
}

function maxNullable(a: number | null, b: number | null): number | null {
  if (a == null) return b;
  if (b == null) return a;
  return Math.max(a, b);
}
