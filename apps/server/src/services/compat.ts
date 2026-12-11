import { applicationMessage } from "@mediarr/contracts/api-messages";
import { statfsSync } from "node:fs";
import type { Db } from "@mediarr/database";
import { lockQualityProfileReferences, nowIso } from "@mediarr/database";
import { AppError, ErrorCode, LIBRARY_TAG_LABEL_LIMIT } from "@mediarr/contracts";
import { withRepresentationWrite } from "@mediarr/domain";

/**
 * Sonarr/Radarr compatibility mapping (Seerr gateway). Numeric ids handed to Seerr are stored
 * in compat_numeric_ids and are stable forever — Seerr persists them as externalServiceId.
 * See docs/architecture/SEERR_COMPAT_CONTRACT.md (v1).
 */

export async function numericIdFor(db: Db, resourceRef: string): Promise<number> {
  // V3-H12 — a single lookup delegates to the concurrency-safe bulk allocator, so ALL compat-id
  // allocation goes through the atomic sequence reservation (no max()+1 race across parallel personas).
  const map = await numericIdsFor(db, [resourceRef]);
  const id = map.get(resourceRef);
  if (id === undefined) throw new Error(`could not allocate compat id for ${resourceRef}`);
  return id;
}

/** Batch allocation for list endpoints — one SELECT plus one INSERT per MISSING ref only
 * (a 10k-library Seerr scan must not issue 10k allocation round-trips). */
/**
 * V3-H12 — bulk, concurrency-safe compat-id allocation. Cold start (thousands of series, zero
 * pre-allocated ids) must be O(1) queries, not O(series): a contiguous id BLOCK is reserved atomically
 * from `compat_id_sequence`, then all missing refs are bulk-inserted with `ON CONFLICT(resource_ref)
 * DO NOTHING`. Two personas (/compat/sonarr and /compat/sonarr-4k) first-syncing in PARALLEL cannot
 * collide: the block reservation is serialized (a PG advisory lock / SQLite's single writer), and the
 * unique `resource_ref` index makes a concurrent insert of the same ref a harmless no-op — a final
 * re-read returns the authoritative, STABLE id for every ref.
 */
export async function numericIdsFor(db: Db, resourceRefs: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (resourceRefs.length === 0) return out;
  const unique = [...new Set(resourceRefs)];
  for (let i = 0; i < unique.length; i += 900) {
    const existing = await db.selectFrom("compat_numeric_ids").select(["numeric_id", "resource_ref"]).where("resource_ref", "in", unique.slice(i, i + 900)).execute();
    for (const row of existing) out.set(row.resource_ref, row.numeric_id);
  }
  const missing = unique.filter((r) => !out.has(r));
  if (missing.length === 0) return out;

  // reserve a contiguous block of ids in ONE ATOMIC statement — `UPDATE ... RETURNING` takes a row
  // lock on PostgreSQL and is serialized by SQLite's single writer, so two parallel personas can never
  // reserve overlapping blocks (which would collide on the numeric_id primary key). Then bulk-insert
  // (chunked) with ON CONFLICT so a ref a concurrent persona already claimed is a harmless no-op.
  const reserved = await db
    .updateTable("compat_id_sequence")
    .set((eb) => ({ next_value: eb("next_value", "+", missing.length) }))
    .where("id", "=", "compat")
    .returning("next_value")
    .executeTakeFirstOrThrow();
  const blockStart = reserved.next_value - missing.length; // RETURNING gives the value AFTER increment
  const now = nowIso();
  const rows = missing.map((ref, i) => ({ numeric_id: blockStart + i, resource_ref: ref, created_at: now }));
  for (let i = 0; i < rows.length; i += 500) {
    await db.insertInto("compat_numeric_ids").values(rows.slice(i, i + 500)).onConflict((oc) => oc.column("resource_ref").doNothing()).execute();
  }
  // authoritative re-read: a concurrent persona may have won some refs with a DIFFERENT id — the id is
  // stable per ref regardless of which persona inserted it.
  for (let i = 0; i < missing.length; i += 900) {
    const chunk = missing.slice(i, i + 900);
    const finalRows = await db.selectFrom("compat_numeric_ids").select(["numeric_id", "resource_ref"]).where("resource_ref", "in", chunk).execute();
    for (const row of finalRows) out.set(row.resource_ref, row.numeric_id);
  }
  return out;
}

export async function refForNumericId(db: Db, numericId: number): Promise<string | null> {
  if (!Number.isFinite(numericId)) return null;
  const row = await db
    .selectFrom("compat_numeric_ids")
    .select("resource_ref")
    .where("numeric_id", "=", numericId)
    .executeTakeFirst();
  return row?.resource_ref ?? null;
}

// -- tags -------------------------------------------------------------------

export async function listTags(db: Db): Promise<{ id: number; label: string }[]> {
  const rows = await db.selectFrom("compat_tags").selectAll().orderBy("id").execute();
  return rows.map((r) => ({ id: r.id, label: r.label }));
}

export async function createTag(db: Db, label: string): Promise<{ id: number; label: string }> {
  const clean = validateTagLabel(label);
  return withRepresentationWrite(db, async (trx) => {
    const existing = await trx
      .selectFrom("compat_tags")
      .selectAll()
      .where("label", "=", clean)
      .executeTakeFirst();
    if (existing) return { id: existing.id, label: existing.label };
    const max = await trx
      .selectFrom("compat_tags")
      .select((eb) => eb.fn.max("id").as("m"))
      .executeTakeFirst();
    const next = Number(max?.m ?? 0) + 1;
    await trx
      .insertInto("compat_tags")
      .values({ id: next, label: clean, created_at: nowIso() })
      .execute();
    return { id: next, label: clean };
  });
}

export function validateTagLabel(label: unknown): string {
  if (typeof label !== "string" || !label.trim() || label.trim().length > LIBRARY_TAG_LABEL_LIMIT)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.tag_label_must_contain_1_90e901a910"), 400);
  return label.trim();
}

export async function renameTag(
  db: Db,
  id: number,
  label: string
): Promise<{ id: number; label: string }> {
  const clean = validateTagLabel(label);
  if (!Number.isSafeInteger(id) || id <= 0)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_tag_id_5eeeca9fac"), 400);
  return withRepresentationWrite(db, async (trx) => {
    const existing = await trx
      .selectFrom("compat_tags")
      .select("id")
      .where("id", "=", id)
      .executeTakeFirst();
    if (!existing) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.tag_not_found_ae7d1afaba"), 404);
    const collision = await trx
      .selectFrom("compat_tags")
      .select("id")
      .where("label", "=", clean)
      .where("id", "!=", id)
      .executeTakeFirst();
    if (collision) throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.tag_label_already_exists_5bcf90ce16"), 409);
    await trx.updateTable("compat_tags").set({ label: clean }).where("id", "=", id).execute();
    return { id, label: clean };
  });
}

export async function tagsFor(db: Db, resourceRef: string): Promise<number[]> {
  const rows = await db
    .selectFrom("resource_tags")
    .select("tag_id")
    .where("resource_ref", "=", resourceRef)
    .execute();
  return rows.map((r) => r.tag_id);
}

/** Batched tag lookup for many resources (H-scale): one query → a map of ref → tag ids. */
export async function tagsForMany(db: Db, resourceRefs: string[]): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  if (resourceRefs.length === 0) return out;
  const unique = [...new Set(resourceRefs)];
  const rows: { resource_ref: string; tag_id: number }[] = [];
  for (let i = 0; i < unique.length; i += 900) {
    rows.push(...(await db.selectFrom("resource_tags").select(["resource_ref", "tag_id"]).where("resource_ref", "in", unique.slice(i, i + 900)).execute()));
  }
  for (const r of rows) {
    const list = out.get(r.resource_ref) ?? [];
    list.push(r.tag_id);
    out.set(r.resource_ref, list);
  }
  return out;
}

export async function setTags(db: Db, resourceRef: string, tagIds: number[]): Promise<void> {
  const match = /^(movie|series):([^:]+)$/.exec(resourceRef);
  if (
    !match ||
    !Array.isArray(tagIds) ||
    tagIds.length > 1000 ||
    tagIds.some((id) => !Number.isSafeInteger(id) || id <= 0)
  ) {
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_tag_assignment_af477d9dd2"), 400);
  }
  const domain = match[1]!;
  const identityId = match[2]!;
  const unique = [...new Set(tagIds)].sort((a, b) => a - b);
  // Configuration precedes the canonical item lock, matching Add/setup writers. The
  // callback must only use trx so the old selection survives any insertion failure.
  await withRepresentationWrite(db, async (trx) => {
    const item = await trx
      .updateTable(domain === "movie" ? "movies" : "series")
      .set({ identity_id: identityId })
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    if (Number(item.numUpdatedRows) === 0)
      throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.library_item_not_found_db5279d599"), 404);
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500);
      const known = await trx
        .selectFrom("compat_tags")
        .select("id")
        .where("id", "in", chunk)
        .execute();
      if (known.length !== chunk.length)
        throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.tag_not_found_ae7d1afaba"), 400);
    }
    const current = (await tagsFor(trx, resourceRef)).sort((a, b) => a - b);
    if (current.length === unique.length && current.every((id, i) => id === unique[i])) return;
    await trx.deleteFrom("resource_tags").where("resource_ref", "=", resourceRef).execute();
    const now = nowIso();
    for (const tagId of unique) {
      await trx
        .insertInto("resource_tags")
        .values({ resource_ref: resourceRef, tag_id: tagId, created_at: now })
        .execute();
    }
  });
}

// -- external provider refs -------------------------------------------------

export async function providerRefFor(
  db: Db,
  identityId: string,
  provider: "tmdb" | "tvdb" | "imdb",
  namespace: "movie" | "series" | "imdb"
): Promise<string | null> {
  const row = await db
    .selectFrom("external_aliases")
    .select("value")
    .where("identity_id", "=", identityId)
    .where("provider", "=", provider)
    .where("namespace", "=", namespace)
    .executeTakeFirst();
  return row?.value ?? null;
}

export async function identityForProviderRef(
  db: Db,
  provider: "tmdb" | "tvdb",
  namespace: string,
  value: string
): Promise<string | null> {
  const row = await db
    .selectFrom("external_aliases")
    .select("identity_id")
    .where("provider", "=", provider)
    .where("namespace", "=", namespace)
    .where("value", "=", value)
    .executeTakeFirst();
  return row?.identity_id ?? null;
}

// -- root folders -----------------------------------------------------------

export function rootFolderDto(id: number, rootPath: string): {
  id: number;
  path: string;
  accessible: boolean;
  freeSpace: number;
  totalSpace: number;
  unmappedFolders: { name: string; path: string }[];
} {
  let free = 0;
  let total = 0;
  let accessible = true;
  try {
    const s = statfsSync(rootPath);
    free = Number(s.bavail) * Number(s.bsize);
    total = Number(s.blocks) * Number(s.bsize);
  } catch {
    accessible = false;
  }
  return { id, path: rootPath, accessible, freeSpace: free, totalSpace: total, unmappedFolders: [] };
}

// -- profile listing --------------------------------------------------------

/** Existing external IDs are historical identity; only new bindings need profile admission. */
export async function qualityProfileNumericIdsFor(db: Db, profileIds: string[]): Promise<Map<string, number>> {
  // A caller-owned transaction must obtain writer admission before its first mapping read.
  if (db.isTransaction) return withRepresentationWrite(db, (trx) => allocateProfileNumericIds(trx, profileIds));
  return allocateProfileNumericIds(db, profileIds);
}

async function allocateProfileNumericIds(db: Db, profileIds: string[]): Promise<Map<string, number>> {
  const ids = [...new Set(profileIds)];
  const out = new Map<string, number>();
  for (let offset = 0; offset < ids.length; offset += 900) {
    const refs = ids.slice(offset, offset + 900).map((id) => `quality-profile:${id}`);
    const rows = await db.selectFrom("compat_numeric_ids").select(["numeric_id", "resource_ref"])
      .where("resource_ref", "in", refs).execute();
    for (const row of rows) out.set(row.resource_ref.slice("quality-profile:".length), row.numeric_id);
  }
  const missing = ids.filter((id) => !out.has(id));
  if (!missing.length) return out;
  const allocate = async (trx: Db) => {
    // Config admission serializes with composite persona activation before sorted profile rows.
    // Keep the shared order: config, profiles, sequence reservation, mapping inserts.
    await lockQualityProfileReferences(trx, missing);
    const allocated = await numericIdsFor(trx, missing.map((id) => `quality-profile:${id}`));
    for (const id of missing) out.set(id, allocated.get(`quality-profile:${id}`)!);
    return out;
  };
  return db.isTransaction ? allocate(db) : withRepresentationWrite(db, allocate);
}

export async function qualityProfileNumericIdFor(db: Db, profileId: string): Promise<number> {
  return (await qualityProfileNumericIdsFor(db, [profileId])).get(profileId)!;
}

export async function qualityProfileDtos(db: Db): Promise<{ id: number; name: string }[]> {
  const list = async (connection: Db) => {
    const rows = await connection.selectFrom("quality_profiles").selectAll().orderBy("created_at").execute();
    const ids = await qualityProfileNumericIdsFor(connection, rows.map((row) => row.id));
    return rows.map((row) => ({ id: ids.get(row.id)!, name: row.name }));
  };
  return db.isTransaction ? withRepresentationWrite(db, list) : list(db);
}

/** Resolves a compat qualityProfileId back to the internal quality_profiles row id. */
export async function profileIdForCompatId(db: Db, compatId: number): Promise<string | null> {
  const ref = await refForNumericId(db, compatId);
  if (!ref?.startsWith("quality-profile:")) return null;
  return ref.slice("quality-profile:".length);
}

/** A stable numeric mapping alone does not prove that its quality policy still exists. */
export async function resolveCompatQualityProfile(db: Db, value: unknown): Promise<string> {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_quality_profile_id_66ae852f43"), 400);
  const profileId = await profileIdForCompatId(db, value);
  const profile = profileId
    ? await db.selectFrom("quality_profiles").select("id").where("id", "=", profileId).executeTakeFirst()
    : undefined;
  if (!profile) throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.quality_profile_not_found_35f7af040b"), 400);
  return profile.id;
}
