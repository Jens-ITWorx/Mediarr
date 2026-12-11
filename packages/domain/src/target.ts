/**
 * V3-C3 — the canonical typed `MediaTarget`. Before this, "what are we acting on" was passed around
 * as a bare `resourceRef` string plus a separate, easily-dropped `representation_slot` tag, so a
 * multi-representation operation (acquire / search / delete / history) could silently fall back to an
 * implicit slot and act on the WRONG physical file. `MediaTarget` makes the identity explicit and typed:
 * the canonical identity, the child identity (season/episode) where the domain has one, and — where the
 * operation's MEANING differs by representation — a REQUIRED representation slot. The representation is
 * carried durably (never re-derived from quality / root / category / filename / persona URL), and the
 * `requireRepresentation` guard forbids an implicit-slot fallback in a multi-representation context.
 */

export type MediaDomain = "movie" | "series" | "anime" | "music" | "book" | "comic" | "other";

/** The child identity within a canonical entity (series only). Absent for movie/music/etc. */
export interface ChildIdentity {
  /** Preserve an episode identity even when its numbering has not been loaded. */
  kind?: "episode";
  season?: number;
  episode?: number;
  /** anime absolute numbering (releases may be absolute-only) */
  absoluteEpisode?: number;
  /** daily shows key by air date */
  airDate?: string;
}

export interface MediaTarget {
  readonly domain: MediaDomain;
  /** the stable canonical identity id (a Mediarr uuid), NEVER a numeric compat id or a title */
  readonly identityId: string;
  /** child identity for domains that have one (series season/episode); omitted otherwise */
  readonly child?: ChildIdentity;
  /**
   * the representation slot key (e.g. "1080p", "2160p", "flac"). Present when the operation is scoped
   * to ONE representation. `undefined` means "the whole entity / all representations" — which is only
   * valid where the operation's meaning does NOT differ by representation (see requireRepresentation).
   */
  readonly representationSlot?: string;
}

export class RepresentationRequiredError extends Error {
  readonly code = "REPRESENTATION_REQUIRED" as const;
  constructor(op: string, identityId: string) {
    super(
      `operation "${op}" on multi-representation ${identityId} requires an explicit representation slot — implicit-slot fallback is forbidden (V3-C3)`
    );
    this.name = "RepresentationRequiredError";
  }
}

/**
 * Fail-closed guard for operations whose meaning differs by representation (multi-rep acquire / search
 * / delete / history). If the entity carries more than one representation, the target MUST name the
 * slot; a missing slot throws rather than silently defaulting. For a single-representation entity the
 * slot is optional (there is no ambiguity to resolve).
 */
export function requireRepresentation(
  target: MediaTarget,
  isMultiRepresentation: boolean,
  op: string
): string | undefined {
  if (
    isMultiRepresentation &&
    (target.representationSlot === undefined || target.representationSlot === null)
  ) {
    throw new RepresentationRequiredError(op, target.identityId);
  }
  return target.representationSlot;
}

/**
 * The durable resourceRef string for a target's canonical (child) identity — NEVER includes the slot.
 * Matches the exact ref forms the acquisition lifecycle already uses: `movie:<id>`, `series:<id>`,
 * `season:<seriesId>:<n>` (plain season number), and `episode:<episodeId>` (the episode's own id —
 * an episode is addressed by its identity, not by S/E in the string). Round-trips with parseResourceRef.
 */
export function targetResourceRef(target: MediaTarget): string {
  if (target.domain === "series" && target.child) {
    // season-level (a season number, no concrete episode) → season:<seriesId>:<n>
    if (
      target.child.kind !== "episode" &&
      target.child.season != null &&
      target.child.episode == null &&
      target.child.absoluteEpisode == null
    ) {
      return `season:${target.identityId}:${target.child.season}`;
    }
    // episode-level → episode:<episodeId>
    if (
      target.child.kind === "episode" ||
      target.child.episode != null ||
      target.child.absoluteEpisode != null
    ) {
      return `episode:${target.identityId}`;
    }
  }
  const kind = target.domain === "series" ? "series" : target.domain;
  return `${kind}:${target.identityId}`;
}

const ID_RE = /^[0-9a-fA-F-]{8,}$/;

/** Build a MediaTarget, validating the identity is a canonical id (not a numeric compat id / title). */
export function makeMediaTarget(input: {
  domain: MediaDomain;
  identityId: string;
  child?: ChildIdentity;
  representationSlot?: string | null;
}): MediaTarget {
  if (!ID_RE.test(input.identityId)) {
    throw new Error(
      `MediaTarget.identityId must be a canonical identity id, got "${input.identityId}"`
    );
  }
  const target: MediaTarget = {
    domain: input.domain,
    identityId: input.identityId,
    ...(input.child ? { child: input.child } : {}),
    ...(input.representationSlot != null ? { representationSlot: input.representationSlot } : {}),
  };
  return target;
}

/** A copy of the target scoped to a specific representation slot (the identity is unchanged). */
export function withRepresentation(target: MediaTarget, representationSlot: string): MediaTarget {
  return { ...target, representationSlot };
}

/**
 * Parse a durable resourceRef (`movie:<id>`, `series:<id>`, `season:<id>:<n>`, `episode:<id>` or
 * `episode:<id>:s<n>e<m>`) back into a typed MediaTarget, attaching an explicit representation slot.
 * The inverse of {@link targetResourceRef} — the ref never carried the slot, so it is supplied here.
 */
export function parseResourceRef(
  resourceRef: string,
  representationSlot?: string | null
): MediaTarget {
  const parts = resourceRef.split(":");
  const kind = parts[0] ?? "";
  const identityId = parts[1] ?? "";
  const domain: MediaDomain =
    kind === "movie"
      ? "movie"
      : kind === "series" || kind === "episode" || kind === "season"
        ? "series"
        : (kind as MediaDomain);
  const child: ChildIdentity = {};
  if (kind === "episode") child.kind = "episode";
  if (kind === "season" && parts[2] != null) child.season = Number(parts[2]);
  if (kind === "episode" && parts[2] != null) {
    const m = /^s(\d+)e(\d+)$/.exec(parts[2]);
    if (m) {
      child.season = Number(m[1]);
      child.episode = Number(m[2]);
    }
  }
  return makeMediaTarget({
    domain,
    identityId,
    ...(Object.keys(child).length ? { child } : {}),
    ...(representationSlot != null ? { representationSlot } : {}),
  });
}
