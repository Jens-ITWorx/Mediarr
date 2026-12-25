import type { Db } from "./connect.js";
import type { LanguageProfilesTable } from "./types.js";

/**
 * ST072 — per-domain default subtitle language profile. The ONE resolution order every subtitle
 * reader uses: per-item assignment → slot `subtitleProfileId` → domain default → the first language profile
 * (`created_at`, `id`). A domain default that points at a deleted profile or holds a malformed
 * value is reported as invalid and is never silently replaced by the first profile.
 */
export const SUBTITLE_DEFAULT_DOMAINS = ["movie", "series"] as const;
export type SubtitleDefaultDomain = (typeof SUBTITLE_DEFAULT_DOMAINS)[number];

export const subtitleDefaultSettingKey = (domain: SubtitleDefaultDomain): string =>
  `subtitles.defaultProfile.${domain}`;

export const isSubtitleDefaultDomain = (value: unknown): value is SubtitleDefaultDomain =>
  typeof value === "string" && (SUBTITLE_DEFAULT_DOMAINS as readonly string[]).includes(value);

export type SubtitleDomainDefault =
  | { state: "unset" }
  | { state: "set"; profileId: string; profileName: string }
  | { state: "invalid"; profileId: string | null; reason: "profile-missing" | "malformed" };

export type SubtitleProfileResolution =
  | { source: "item" | "slot" | "domain" | "first"; profileId: string }
  /** The domain default is unreadable or points at a deleted profile: callers report it, never replace it. */
  | { source: "domain-invalid"; profileId: string | null }
  | { source: "none"; profileId: null };

const PROFILE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** The legacy fallback: the oldest language profile, with a stable tie-break on id. */
export async function selectFirstLanguageProfile(db: Db): Promise<LanguageProfilesTable | undefined> {
  return db
    .selectFrom("language_profiles")
    .selectAll()
    .orderBy("created_at")
    .orderBy("id")
    .executeTakeFirst();
}

export async function readSubtitleDomainDefault(
  db: Db,
  domain: SubtitleDefaultDomain
): Promise<SubtitleDomainDefault> {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", subtitleDefaultSettingKey(domain))
    .executeTakeFirst();
  if (!row) return { state: "unset" };
  if (typeof row.value !== "string" || !PROFILE_ID.test(row.value))
    return { state: "invalid", profileId: null, reason: "malformed" };
  const profile = await db
    .selectFrom("language_profiles")
    .select(["id", "name"])
    .where("id", "=", row.value)
    .executeTakeFirst();
  if (!profile) return { state: "invalid", profileId: row.value, reason: "profile-missing" };
  return { state: "set", profileId: profile.id, profileName: profile.name };
}

export async function readSubtitleDomainDefaults(
  db: Db
): Promise<Record<SubtitleDefaultDomain, SubtitleDomainDefault>> {
  const entries = await Promise.all(
    SUBTITLE_DEFAULT_DOMAINS.map(async (domain) => [domain, await readSubtitleDomainDefault(db, domain)] as const)
  );
  return Object.fromEntries(entries) as Record<SubtitleDefaultDomain, SubtitleDomainDefault>;
}

/** Who set a per-item assignment. Only "bazarr" rows follow a kept Bazarr source. */
export const SUBTITLE_ASSIGNMENT_SOURCE_BAZARR = "bazarr";

/** `movie:<identity>` or `series:<identity>`; an episode uses its series' ref. */
export const subtitleAssignmentRef = (domain: SubtitleDefaultDomain, identityId: string): string =>
  `${domain}:${identityId}`;

export interface SubtitleProfileAssignment {
  resourceRef: string;
  profileId: string;
  source: string;
}

/**
 * The per-item assignment of one movie or series, only when its profile still exists. A row
 * naming a deleted profile is ignored, so the item continues down the shared order.
 */
export async function readSubtitleProfileAssignment(
  db: Db,
  resourceRef: string
): Promise<SubtitleProfileAssignment | null> {
  const row = await db
    .selectFrom("subtitle_profile_assignments as a")
    .innerJoin("language_profiles as p", "p.id", "a.language_profile_id")
    .select(["a.resource_ref", "a.language_profile_id", "a.source"])
    .where("a.resource_ref", "=", resourceRef)
    .executeTakeFirst();
  return row ? { resourceRef: row.resource_ref, profileId: row.language_profile_id, source: row.source } : null;
}

/**
 * Resolves which language profile applies: item assignment → slot → domain default → first.
 * `resourceRef` (`movie:<id>` / `series:<id>`, the series for an episode) selects the per-item
 * assignment. `slotProfileId` is returned as-is (the caller already owns the slot policy and
 * decides what a missing slot profile means); `domain` may be null when the item's domain is
 * unknown, which skips straight to the first-profile fallback.
 */
export async function resolveSubtitleProfileId(
  db: Db,
  input: {
    domain?: SubtitleDefaultDomain | null;
    slotProfileId?: string | null;
    resourceRef?: string | null;
  }
): Promise<SubtitleProfileResolution> {
  if (input.resourceRef) {
    const assigned = await readSubtitleProfileAssignment(db, input.resourceRef);
    if (assigned) return { source: "item", profileId: assigned.profileId };
  }
  if (input.slotProfileId) return { source: "slot", profileId: input.slotProfileId };
  if (input.domain) {
    const configured = await readSubtitleDomainDefault(db, input.domain);
    if (configured.state === "set") return { source: "domain", profileId: configured.profileId };
    if (configured.state === "invalid")
      return { source: "domain-invalid", profileId: configured.profileId };
  }
  const first = await selectFirstLanguageProfile(db);
  return first ? { source: "first", profileId: first.id } : { source: "none", profileId: null };
}

export class SubtitleDefaultError extends Error {
  constructor(
    message: string,
    readonly code: "profile-missing" | "changed"
  ) {
    super(message);
    this.name = "SubtitleDefaultError";
  }
}

/**
 * Writes (or clears, with `profileId: null`) a domain default inside the caller's transaction.
 * Authorization is the caller's job and MUST happen in the same transaction first
 * (`runtime.authorizeDatabaseMutation` for the settings route, the migration apply authorizer).
 * `expected`, when given, is the value the operator reviewed; a different current value refuses.
 */
export async function writeSubtitleDomainDefault(
  trx: Db,
  domain: SubtitleDefaultDomain,
  profileId: string | null,
  options: { expected?: string | null } = {}
): Promise<void> {
  if (!trx.isTransaction) throw new Error("Subtitle default writes require a transaction");
  const key = subtitleDefaultSettingKey(domain);
  const current = await trx
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", key)
    .executeTakeFirst();
  if (options.expected !== undefined && (current?.value ?? null) !== options.expected)
    throw new SubtitleDefaultError(
      "The subtitle default for this media type changed since it was reviewed",
      "changed"
    );
  const updatedAt = new Date().toISOString();
  if (profileId === null) {
    await trx.deleteFrom("app_settings").where("key", "=", key).execute();
    return;
  }
  const profile = await trx
    .selectFrom("language_profiles")
    .select("id")
    .where("id", "=", profileId)
    .executeTakeFirst();
  if (!profile)
    throw new SubtitleDefaultError("Subtitle language profile not found", "profile-missing");
  await trx
    .insertInto("app_settings")
    .values({ key, value: profileId, updated_at: updatedAt })
    .onConflict((conflict) => conflict.column("key").doUpdateSet({ value: profileId, updated_at: updatedAt }))
    .execute();
}
