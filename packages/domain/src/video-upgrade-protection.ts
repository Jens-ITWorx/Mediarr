import { createHash } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { RepresentationProfileRepository } from "./representations.js";

export type VideoUpgradeKind = "movie" | "series";
export interface VideoUpgradeOwner { kind: VideoUpgradeKind; parentId: string; itemId: string; editionId: string | null; slotKey: string }
export interface VideoUpgradeProtectionRow { kind: VideoUpgradeKind; parent_id: string; protected: number; revision: string; updated_at: string; actor_id: string }
export const videoProtectionDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const initialVideoProtectionRevision = (kind: VideoUpgradeKind, id: string) => videoProtectionDigest(["video-upgrade-protection-v1", kind, id, "initial"]);
export function upgradeProtectionConflict(reason: "upgrade_protected" | "import_in_progress" | "review_required"): never {
  throw new AppError(ErrorCode.CONFLICT, reason === "upgrade_protected" ? "The current registered version is protected against upgrades" : "An unfinished import requires review before changing upgrade protection", 409, { reason });
}
export const isVideoUpgradeProtectionConflict = (error: unknown): boolean => error instanceof AppError && error.statusCode === 409 && ["upgrade_protected", "import_in_progress", "review_required"].includes(String(error.details?.reason));
export async function readVideoUpgradeProtectionRow(db: Db, kind: VideoUpgradeKind, id: string): Promise<VideoUpgradeProtectionRow | null> {
  return (await sql<VideoUpgradeProtectionRow>`select * from video_upgrade_protection where kind=${kind} and parent_id=${id}`.execute(db)).rows[0] ?? null;
}
/** Same parent locks for pin writes and plan admission. No lock is held over filesystem IO. */
export async function lockVideoUpgradeParents(db: Db, parents: readonly Pick<VideoUpgradeOwner, "kind" | "parentId">[]): Promise<void> {
  if (!db.isTransaction) throw new Error("Upgrade protection admission requires an owning transaction");
  try { for (const key of [...new Set(parents.map(p => `${p.kind}:${p.parentId}`))].sort()) {
    const separator = key.indexOf(":"), kind = key.slice(0, separator) as VideoUpgradeKind, id = key.slice(separator + 1);
    if (isPostgresDb(db)) {
      const row = await db.selectFrom(kind === "movie" ? "movies" : "series").select("identity_id").where("identity_id", "=", id).forUpdate().noWait().executeTakeFirst();
      if (!row) throw new AppError(ErrorCode.NOT_FOUND, "Video title not found", 404);
    } else {
      const locked = await db.updateTable(kind === "movie" ? "movies" : "series").set(eb => ({ updated_at: eb.ref("updated_at") })).where("identity_id", "=", id).executeTakeFirst();
      if (Number(locked.numUpdatedRows) !== 1) throw new AppError(ErrorCode.NOT_FOUND, "Video title not found", 404);
    }
  } } catch (error) {
    if (error && typeof error === "object" && "code" in error && ["55P03", "40P01", "40001", "SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT"].includes(String(error.code))) upgradeProtectionConflict("import_in_progress");
    throw error;
  }
}
/** Exact present registered ownership. Unknown quality is still an occupied target. */
export async function videoUpgradeOwnerOccupied(db: Db, owner: VideoUpgradeOwner): Promise<boolean> {
  const files = owner.kind === "movie"
    ? owner.slotKey === "default"
      ? sql`select rf.file_asset_id from movie_representation_files rf join movie_representations r on r.id=rf.representation_id join movie_editions e on e.id=r.edition_id where e.movie_identity_id=${owner.parentId} and e.id=${owner.editionId} and r.slot_key='default' union select ef.file_asset_id from movie_edition_files ef join movie_editions e on e.id=ef.edition_id where e.movie_identity_id=${owner.parentId} and e.id=${owner.editionId} and not exists(select 1 from movie_representations r where r.edition_id=e.id and r.slot_key='default')`
      : sql`select rf.file_asset_id from movie_representation_files rf join movie_representations r on r.id=rf.representation_id join movie_editions e on e.id=r.edition_id where e.movie_identity_id=${owner.parentId} and e.id=${owner.editionId} and r.slot_key=${owner.slotKey}`
    : owner.slotKey === "default"
      ? sql`select rf.file_asset_id from episode_representation_files rf join episode_representations r on r.id=rf.representation_id join episodes e on e.identity_id=r.episode_identity_id where e.series_identity_id=${owner.parentId} and e.identity_id=${owner.itemId} and r.slot_key='default' union select ef.file_asset_id from episode_file_mappings ef join episodes e on e.identity_id=ef.episode_identity_id where e.series_identity_id=${owner.parentId} and e.identity_id=${owner.itemId} and not exists(select 1 from episode_representations r where r.episode_identity_id=e.identity_id and r.slot_key='default')`
      : sql`select rf.file_asset_id from episode_representation_files rf join episode_representations r on r.id=rf.representation_id join episodes e on e.identity_id=r.episode_identity_id where e.series_identity_id=${owner.parentId} and e.identity_id=${owner.itemId} and r.slot_key=${owner.slotKey}`;
  return !!(await sql<{ id: string }>`select f.id from file_assets f where f.missing_since is null and f.id in (${files}) limit 1`.execute(db)).rows.length;
}
/** Bounded page batch: parents are resolved by IDs, never by filenames or title text. */
export async function protectedVideoItems(db: Db, movieIds: readonly string[], episodeIds: readonly string[]): Promise<Set<string>> {
  const result = new Set<string>();
  for (const [kind, ids] of [["movie", movieIds], ["series", episodeIds]] as const) for (let i = 0; i < ids.length; i += 256) {
    const part = ids.slice(i, i + 256); if (!part.length) continue;
    const rows = kind === "movie"
      ? await sql<{ id: string }>`select parent_id id from video_upgrade_protection where kind='movie' and protected=1 and parent_id in (${sql.join(part)})`.execute(db)
      : await sql<{ id: string }>`select e.identity_id id from episodes e join video_upgrade_protection p on p.kind='series' and p.parent_id=e.series_identity_id and p.protected=1 where e.identity_id in (${sql.join(part)})`.execute(db);
    for (const row of rows.rows) result.add(`${kind}:${row.id}`);
  }
  return result;
}
export async function resolveVideoUpgradeParent(db: Db, resourceRef: string): Promise<{ kind: VideoUpgradeKind; parentId: string; itemId: string | null } | null> {
  const [kind, id] = resourceRef.split(":"); if (!id) return null;
  if (kind === "movie") return await db.selectFrom("movies").select("identity_id").where("identity_id", "=", id).executeTakeFirst() ? { kind: "movie", parentId: id, itemId: id } : null;
  if (kind === "episode") { const row = await db.selectFrom("episodes").select("series_identity_id").where("identity_id", "=", id).executeTakeFirst(); return row ? { kind: "series", parentId: row.series_identity_id, itemId: id } : null; }
  if (["series", "season", "seasons"].includes(kind!)) return await db.selectFrom("series").select("identity_id").where("identity_id", "=", id).executeTakeFirst() ? { kind: "series", parentId: id, itemId: null } : null;
  return null;
}
/** Unknown ownership is not permission to overwrite. Missing targets remain eligible. */
export async function videoUpgradeDispatchProtected(db: Db, resourceRef: string, slotKey: string | null): Promise<boolean> {
  const parent = await resolveVideoUpgradeParent(db, resourceRef); if (!parent) return false; // Existing resource authorization remains authoritative; no unknown title-wide pause.
  if (!(await readVideoUpgradeProtectionRow(db, parent.kind, parent.parentId))?.protected) return false;
  if (parent.itemId === null) return false; // Packs are reduced/reviewed by exact mapping owners, not blanket-paused.
  const edition = parent.kind === "movie" ? await db.selectFrom("movie_editions").select("id").where("movie_identity_id", "=", parent.parentId).orderBy("is_default", "desc").orderBy("created_at").executeTakeFirst() : null;
  if (parent.kind === "movie" && !edition) return true;
  return videoUpgradeOwnerOccupied(db, { ...parent, itemId: parent.itemId, editionId: edition?.id ?? null, slotKey: slotKey ?? "default" });
}
/** Resolve client labels through the actual assignment; alternate editions cannot occupy default. */
export async function videoUpgradeTagProtected(db: Db, resourceRef: string, tag: string): Promise<boolean> {
  const parent = await resolveVideoUpgradeParent(db, resourceRef);
  if (!parent || (await readVideoUpgradeProtectionRow(db, parent.kind, parent.parentId))?.protected !== 1) return false;
  const assigned = await db.selectFrom(parent.kind === "movie" ? "movies" : "series").select("representation_profile_id").where("identity_id", "=", parent.parentId).executeTakeFirst();
  const profile = await new RepresentationProfileRepository(db).resolveForItem(parent.kind, assigned?.representation_profile_id ?? null);
  const matches = profile?.slots.filter(slot => slot.key === tag || (slot.clientTag ?? slot.key) === tag) ?? [];
  if (matches.length !== 1) return true; // Unknown protected ownership requires review, never a guessed empty slot.
  return videoUpgradeDispatchProtected(db, resourceRef, matches[0]!.key);
}
/** Prepared markers are authoritative; neither job completion nor lease expiry clears them. */
export async function videoUpgradeActivationState(db: Db, kind: VideoUpgradeKind, id: string, ownGrabWithoutMarker?: string): Promise<"available" | "import_in_progress" | "review_required"> {
  // An earlier plan of THIS SAME grab is still a reservation: incomplete recovery may not replan.
  const marker = (await sql<{ status: string | null }>`select p.status from video_upgrade_history h left join import_plans p on p.id=h.plan_id where h.kind=${kind} and h.parent_id=${id} and h.entry_kind='plan' and h.state='prepared' order by h.prepared_at,h.id limit 1`.execute(db)).rows[0];
  if (marker) return ["planned", "running"].includes(marker.status ?? "") ? "import_in_progress" : "review_required";
  const subject = kind === "movie" ? sql`g.resource_ref=${`movie:${id}`}` : sql`(g.resource_ref in (${`series:${id}`},${`season:${id}`},${`seasons:${id}`}) or g.resource_ref like ${`season:${id}:%`} or g.resource_ref like ${`seasons:${id}:%`} or exists(select 1 from episodes e where e.series_identity_id=${id} and g.resource_ref='episode:' || e.identity_id))`;
  const noSelf = ownGrabWithoutMarker ? sql`and g.id<>${ownGrabWithoutMarker}` : sql``;
  const payloadGrab = isPostgresDb(db) ? sql`case when pg_input_is_valid(j.payload,'jsonb') then cast(j.payload as jsonb)->>'grabId' else null end` : sql`case when json_valid(j.payload) then json_extract(j.payload,'$.grabId') else null end`;
  const legacy = await sql`select g.id from grabs g where ${subject} and not exists(select 1 from video_upgrade_history h where h.grab_id=g.id and h.entry_kind='plan') and (g.import_plan_id is not null and g.status<>'imported' or (true ${noSelf} and exists(select 1 from jobs j where j.type='import.grab' and j.status in ('queued','running') and (j.resource_ref='grab:' || g.id or ${payloadGrab}=g.id)))) limit 1`.execute(db);
  return legacy.rows.length ? "review_required" : "available";
}
/** Before materialized plan transaction commits; no physical operation can have started yet. */
export async function assertVideoUpgradePlanAllowed(db: Db, grab: { id: string; resource_ref: string | null }, mappings: readonly { targetPath: string; replaces: string[]; auditOwnership?: VideoUpgradeOwner[] }[]): Promise<void> {
  const fallback = grab.resource_ref ? await resolveVideoUpgradeParent(db, grab.resource_ref) : null;
  const owners = mappings.flatMap(mapping => mapping.auditOwnership ?? []), allParents = owners.length ? owners : fallback ? [fallback] : [];
  const parents = [...new Map(allParents.map(parent => [`${parent.kind}:${parent.parentId}`, parent])).values()];
  await lockVideoUpgradeParents(db, parents);
  for (const parent of parents) {
    if (!(await readVideoUpgradeProtectionRow(db, parent.kind, parent.parentId))?.protected) continue;
    if (!fallback || fallback.kind !== parent.kind || fallback.parentId !== parent.parentId) upgradeProtectionConflict("review_required");
    const state = await videoUpgradeActivationState(db, parent.kind, parent.parentId, grab.id); if (state !== "available") upgradeProtectionConflict(state);
    if (!owners.length) upgradeProtectionConflict("review_required");
    for (const mapping of mappings) {
      const exact = mapping.auditOwnership?.filter(owner => owner.kind === parent.kind && owner.parentId === parent.parentId) ?? [];
      if (!exact.length) upgradeProtectionConflict("review_required");
      for (const owner of exact) {
        const bound = owner.kind === "movie"
          ? owner.itemId === owner.parentId && owner.editionId !== null && !!await db.selectFrom("movie_editions").select("id").where("id", "=", owner.editionId).where("movie_identity_id", "=", owner.parentId).executeTakeFirst()
          : !!await db.selectFrom("episodes").select("identity_id").where("identity_id", "=", owner.itemId).where("series_identity_id", "=", owner.parentId).executeTakeFirst();
        if (!bound || !owner.slotKey) upgradeProtectionConflict("review_required");
        if (await videoUpgradeOwnerOccupied(db, owner)) upgradeProtectionConflict("upgrade_protected");
      }
      // A name collision with any currently present recorded asset is never an empty first fill.
      const collision = await db.selectFrom("file_assets").select("id").where("path", "=", mapping.targetPath).where("missing_since", "is", null).executeTakeFirst();
      const presentReplacement = mapping.replaces.length ? await db.selectFrom("file_assets").select("id").where("path", "in", mapping.replaces).where("missing_since", "is", null).executeTakeFirst() : null;
      if (collision || presentReplacement) upgradeProtectionConflict("upgrade_protected");
    }
  }
}
