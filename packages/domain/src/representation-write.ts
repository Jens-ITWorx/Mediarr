import { randomUUID } from "node:crypto";
import { nowIso, type Db } from "@mediarr/database";
import {
  RepresentationProfileRepository,
  type RepresentationProfileView,
} from "./representations.js";

export class RepresentationAssignmentError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 409 = 400
  ) {
    super(message);
    this.name = "RepresentationAssignmentError";
  }
}

/** Serialize configuration and Add identity checks before reading; callbacks must use the passed DB. */
export async function withRepresentationWrite<T>(
  db: Db,
  edit: (trx: Db) => Promise<T>
): Promise<T> {
  const locked = async (trx: Db): Promise<T> => {
    const now = nowIso();
    await trx
      .insertInto("app_settings")
      .values({ key: "representation.config.write-lock", value: "initial", updated_at: now })
      .onConflict((oc) => oc.column("key").doNothing())
      .execute();
    await trx
      .updateTable("app_settings")
      .set({ value: randomUUID(), updated_at: now })
      .where("key", "=", "representation.config.write-lock")
      .execute();
    return edit(trx);
  };
  return db.isTransaction ? locked(db) : db.transaction().execute(locked);
}

/** Timestamp remains an ISO display value while changing even under a fixed/backwards clock. */
export function nextRepresentationRevision(previous: string): string {
  const previousMs = Date.parse(previous);
  if (!Number.isFinite(previousMs))
    throw new RepresentationAssignmentError(
      "representation profile revision is invalid; repair it before editing"
    );
  return new Date(Math.max(Date.now(), previousMs + 1)).toISOString();
}

/** Validate explicit operator selection against current stored bindings. Null deliberately inherits. */
export async function validateRepresentationAssignment(
  db: Db,
  domain: "movie" | "series",
  profileId: string | null,
  expectedUpdatedAt?: string
): Promise<RepresentationProfileView | null> {
  return validateRepresentationProfileBindings(db, domain, profileId, expectedUpdatedAt);
}

/** Same current binding checks for server-owned configuration restoration in any native domain. */
export async function validateRepresentationProfileBindings(
  db: Db,
  domain: string,
  profileId: string | null,
  expectedUpdatedAt?: string
): Promise<RepresentationProfileView | null> {
  if (profileId === null) return null;
  let profile: RepresentationProfileView | undefined;
  try {
    profile = await new RepresentationProfileRepository(db).get(profileId);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) {
      throw new RepresentationAssignmentError(
        "representation profile configuration is invalid; repair it before assigning"
      );
    }
    throw error;
  }
  if (!profile)
    throw new RepresentationAssignmentError(
      "representation profile not found; reload available setups"
    );
  if (profile.domain !== domain)
    throw new RepresentationAssignmentError(
      "representation profile domain does not match this item"
    );
  if (expectedUpdatedAt !== undefined && profile.updatedAt !== expectedUpdatedAt) {
    throw new RepresentationAssignmentError(
      "representation profile changed; reload and review the setup before saving",
      409
    );
  }
  if (profile.slots.length === 0)
    throw new RepresentationAssignmentError("representation profile needs at least one slot");
  const aliases = new Set<string>();
  for (const slot of profile.slots) {
    if (typeof slot.key !== "string" || !slot.key.trim())
      throw new RepresentationAssignmentError("representation slot key is invalid");
    for (const reference of [slot.qualityProfileId, slot.rootFolderId, slot.clientTag]) {
      if (reference !== null && (typeof reference !== "string" || !reference.trim())) {
        throw new RepresentationAssignmentError(
          "representation slot binding is invalid; repair the setup before assigning"
        );
      }
    }
    for (const alias of new Set([slot.key, slot.clientTag ?? slot.key])) {
      if (typeof alias !== "string" || !alias.trim() || aliases.has(alias))
        throw new RepresentationAssignmentError("representation slot routing is ambiguous");
      aliases.add(alias);
    }
    if (slot.qualityProfileId !== null) {
      const quality = await db
        .selectFrom("quality_profiles")
        .select("id")
        .where("id", "=", slot.qualityProfileId)
        .executeTakeFirst();
      if (!quality)
        throw new RepresentationAssignmentError(`quality profile for slot ${slot.key} not found`);
    }
    if (slot.rootFolderId !== null) {
      const root = await db
        .selectFrom("root_folders")
        .select(["id", "domain"])
        .where("id", "=", slot.rootFolderId)
        .executeTakeFirst();
      if (!root)
        throw new RepresentationAssignmentError(`root folder for slot ${slot.key} not found`);
      if (root.domain !== domain)
        throw new RepresentationAssignmentError(
          `root folder domain for slot ${slot.key} does not match this item`
        );
    }
    const subtitleId = slot.lifecycle?.subtitleProfileId;
    if (subtitleId !== null && subtitleId !== undefined) {
      const subtitle = await db
        .selectFrom("language_profiles")
        .select("id")
        .where("id", "=", subtitleId)
        .executeTakeFirst();
      if (!subtitle)
        throw new RepresentationAssignmentError(`subtitle profile for slot ${slot.key} not found`);
    }
  }
  return profile;
}
