import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash, randomUUID } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import { withMusicEditionWrite, withMusicFileWrite } from "@mediarr/domain";
import { assertCapability } from "@mediarr/effects";
import { EventLog, type DomainEvent } from "@mediarr/jobs";
import type { Runtime } from "./runtime.js";
import type {
  FileAssignmentListOptions,
  FileAssignmentTargetPageOptions,
} from "./fileAssignments.js";
import { publicFileName, publicLabel } from "./musicImportRecovery.js";
import { knownFileSize } from "./fileSize.js";

type AssignmentRuntime = Pick<Runtime, "authorizeDatabaseMutation" | "events">;
const MAX_LINKS = 500;
const operation = "music.file-assignment.update";
const conflict = (message = "Music file assignments changed; refresh and review again"): never => {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
};
const absent = (): never => {
  throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_file_assignment_not_found_80615de658"), 404);
};
const sameIds = (left: string[], right: string[]) =>
  JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());

async function snapshotRead<T>(db: Db, read: (db: Db) => Promise<T>): Promise<T> {
  if (db.isTransaction) return read(db);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(read);
}

function selection(ids: string[]) {
  if (ids.length > MAX_LINKS || new Set(ids).size !== ids.length || ids.some((id) => !id))
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.choose_a_unique_bounded_track_37f046d201"),
      400
    );
}

function pageOptions(options: FileAssignmentTargetPageOptions) {
  const page = options.page ?? 1;
  const pageSize = options.pageSize ?? 50;
  if (
    !Number.isInteger(page) ||
    page < 1 ||
    page > 1_000_000 ||
    !Number.isInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 200
  )
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_music_assignment_page_ed5eb357fe"), 400);
  return { page, pageSize };
}

const fileColumns = (db: Db) =>
  [
    "id",
    knownFileSize(db, "size_bytes").as("size_bytes"),
    "mtime",
    "device_id",
    "inode",
    "link_count",
    "missing_since",
    "post_processing_until",
    "updated_at",
    "created_at",
    "verified_at",
    sql<string | null>`case when length(path) between 1 and 8192 then path else null end`.as(
      "path"
    ),
    sql<number>`length(path)`.as("path_length"),
  ] as const;

export class MusicFileAssignmentsService {
  constructor(
    private readonly db: Db,
    private readonly runtime: AssignmentRuntime
  ) {}

  private async authority(db: Db, actorUserId: string, lockActor = false) {
    let query = db
      .selectFrom("users")
      .select(["role", "disabled_at"])
      .where("id", "=", actorUserId);
    if (lockActor && isPostgresDb(db)) query = query.forShare();
    const actor = await query.executeTakeFirst();
    if (!actor || actor.role !== "admin" || actor.disabled_at)
      throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
    const grant = await this.runtime.authorizeDatabaseMutation(db, operation);
    if (!grant)
      throw new AppError(
        ErrorCode.EFFECT_DENIED,
        applicationMessage("apiMessage.music_assignment_editing_is_disabled_3ac8632afb"),
        503
      );
    assertCapability(grant, "DB_MUTATE", operation);
    const current = await query.executeTakeFirst();
    if (!current || current.role !== "admin" || current.disabled_at)
      throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
  }

  private async access(db: Db, actorUserId: string) {
    try {
      await this.authority(db, actorUserId);
      return { canEdit: true, reason: null as string | null };
    } catch (error) {
      if (!(error instanceof AppError) || (error.statusCode !== 403 && error.statusCode !== 503))
        throw error;
      return { canEdit: false, reason: error.message };
    }
  }

  private scopedIds(db: Db, albumId: string) {
    return db
      .selectFrom("track_file_mappings as mapping")
      .innerJoin("tracks as track", "track.id", "mapping.track_id")
      .innerJoin("album_editions as edition", "edition.id", "track.album_edition_id")
      .select("mapping.file_asset_id")
      .where("edition.album_group_identity_id", "=", albumId)
      .union(
        db
          .selectFrom("music_file_assignments")
          .select("file_asset_id")
          .where("album_identity_id", "=", albumId)
      );
  }

  async list(albumId: string, actorUserId: string, options: FileAssignmentListOptions = {}) {
    const { page, pageSize } = pageOptions(options);
    if (options.sort && !["path", "size-desc", "size-asc"].includes(options.sort))
      throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_music_assignment_sort_44f3924b85"), 400);
    return snapshotRead(this.db, async (db) => {
      if (
        !(await db
          .selectFrom("album_groups")
          .select("identity_id")
          .where("identity_id", "=", albumId)
          .executeTakeFirst())
      )
        absent();
      const scoped = this.scopedIds(db, albumId);
      const count = await db
        .selectFrom("file_assets")
        .select((eb) => eb.fn.count("id").as("count"))
        .where("id", "in", scoped)
        .executeTakeFirstOrThrow();
      let query = db
        .selectFrom("file_assets")
        .select(fileColumns(db))
        .select(
          sql<number>`case when exists (select 1 from track_file_mappings where file_asset_id = file_assets.id) then 0 else 1 end`.as(
            "detached"
          )
        )
        .where("id", "in", scoped);
      if (options.sort?.startsWith("size-")) {
        const size = knownFileSize(db, "file_assets.size_bytes");
        query = query
          .orderBy(sql`${size} is null`, "asc")
          .orderBy(size, options.sort === "size-asc" ? "asc" : "desc");
      } else query = query.orderBy("path");
      const rows = await query
        .orderBy("id")
        .limit(pageSize + 1)
        .offset((page - 1) * pageSize)
        .execute();
      return {
        albumId,
        page,
        pageSize,
        totalFiles: Number(count.count),
        hasMore: rows.length > pageSize,
        access: await this.access(db, actorUserId),
        files: rows.slice(0, pageSize).map((file) => ({
          fileAssetId: file.id,
          fileName: file.path ? publicFileName(file.path) : "Recorded file",
          sizeBytes: file.size_bytes === null ? null : Number(file.size_bytes),
          missing: file.missing_since !== null,
          detached: !!Number(file.detached),
        })),
      };
    });
  }

  private targetQuery(db: Db, editionId: string, fileId: string) {
    return db
      .selectFrom("tracks")
      .select(["id", "disc_number", "track_number", "duration_seconds", "monitored"])
      .select(
        sql<string | null>`case when length(title) between 1 and 4096 then title else null end`.as(
          "title"
        )
      )
      .select(sql<number>`length(title)`.as("title_length"))
      .select(
        sql<number>`case when exists (select 1 from track_file_mappings as mapping where mapping.track_id = tracks.id and mapping.file_asset_id <> ${fileId}) then 1 else 0 end`.as(
          "occupied"
        )
      )
      .where("album_edition_id", "=", editionId)
      .orderBy("disc_number")
      .orderBy("track_number")
      .orderBy("id");
  }

  private async evidence(db: Db, albumId: string, fileId: string, selectedIds?: string[]) {
    const file = await db
      .selectFrom("file_assets")
      .select(fileColumns(db))
      .where("id", "=", fileId)
      .executeTakeFirst();
    if (!file) absent();
    const anchor = await db
      .selectFrom("music_file_assignments")
      .selectAll()
      .where("file_asset_id", "=", fileId)
      .executeTakeFirst();
    const links = await db
      .selectFrom("track_file_mappings as mapping")
      .leftJoin("tracks as track", "track.id", "mapping.track_id")
      .leftJoin("album_editions as edition", "edition.id", "track.album_edition_id")
      .select(["mapping.track_id", "track.album_edition_id", "edition.album_group_identity_id"])
      .where("mapping.file_asset_id", "=", fileId)
      .orderBy("mapping.track_id")
      .limit(MAX_LINKS + 1)
      .execute();
    if (
      !links.some((link) => link.album_group_identity_id === albumId) &&
      anchor?.album_identity_id !== albumId
    )
      absent();
    if (
      links.some((link) => link.album_group_identity_id !== albumId) ||
      (anchor && anchor.album_identity_id !== albumId)
    )
      conflict("This file is shared with another album; review its owners first");
    const editions = new Set(links.map((link) => link.album_edition_id));
    if (anchor) editions.add(anchor.edition_id);
    if (editions.size !== 1 || editions.has(null))
      conflict("A single retained Music edition is required");
    const editionId = [...editions][0]!;
    const edition = await db
      .selectFrom("album_editions")
      .select(["id", "album_group_identity_id", "is_default", "disc_count"])
      .select(sql<string | null>`case when length(name) <= 2048 then name else null end`.as("name"))
      .select(sql<number | null>`length(name)`.as("name_length"))
      .where("id", "=", editionId)
      .where("album_group_identity_id", "=", albumId)
      .executeTakeFirst();
    if (!edition) conflict("The retained Music edition is unavailable");
    for (const table of [
      "movie_edition_files",
      "movie_representation_files",
      "movie_file_assignments",
      "episode_file_mappings",
      "episode_representation_files",
      "music_representation_files",
      "series_file_assignments",
      "edition_format_assets",
      "audiobook_parts",
      "comic_issues",
      "podcast_episodes",
      "creator_media",
      "manga_chapters",
      "game_editions",
      "videos",
      "course_lessons",
      "adult_scenes",
    ] as const) {
      if (
        await db
          .selectFrom(table)
          .select("file_asset_id")
          .where("file_asset_id", "=", fileId)
          .limit(1)
          .executeTakeFirst()
      )
        conflict("Another media domain owns this file");
    }
    const currentTargetIds = links.map((link) => link.track_id);
    const wantedIds =
      selectedIds === undefined
        ? undefined
        : [...new Set([...currentTargetIds, ...selectedIds])].sort();
    let query = this.targetQuery(db, editionId, fileId);
    if (wantedIds) query = query.where("id", "in", wantedIds.length ? wantedIds : [""]);
    const targetLimit = wantedIds ? MAX_LINKS * 2 : MAX_LINKS;
    const targets = await query.limit(targetLimit + 1).execute();
    if (selectedIds?.some((id) => !targets.some((target) => target.id === id)))
      conflict("Choose tracks from this file's Music edition");
    const pending = await db
      .selectFrom("music_import_fulfillments")
      .select("plan_id")
      .where("edition_id", "=", editionId)
      .where("status", "=", "pending")
      .limit(1)
      .executeTakeFirst();
    const rename = await db
      .selectFrom("rename_operations")
      .select("plan_id")
      .where("active_file_asset_id", "=", fileId)
      .limit(1)
      .executeTakeFirst();
    const truncated = links.length > MAX_LINKS || targets.length > targetLimit;
    const invalid =
      !file!.path ||
      file!.size_bytes === null ||
      !Number.isSafeInteger(Number(file!.size_bytes)) ||
      Number(file!.size_bytes) < 0 ||
      (edition!.name_length !== null && Number(edition!.name_length) > 2048) ||
      targets.some(
        (target) =>
          !target.title ||
          !Number.isInteger(target.disc_number) ||
          target.disc_number < 1 ||
          !Number.isInteger(target.track_number) ||
          target.track_number < 1
      );
    const postProcessing =
      file!.post_processing_until &&
      (!Number.isFinite(Date.parse(file!.post_processing_until)) ||
        Date.parse(file!.post_processing_until) > Date.now());
    const blockedReason = truncated
      ? "Complete Music mapping evidence is required; use a selection review"
      : invalid
        ? "Music file or track evidence requires review"
        : pending
          ? "Complete or review the pending Music import before changing assignments"
          : rename
            ? "Finish or cancel the active rename before changing assignments"
            : postProcessing
              ? "An external post-processor still owns this file"
              : null;
    const revision = createHash("sha256")
      .update(
        JSON.stringify({
          file,
          anchor: anchor ?? null,
          edition,
          links,
          targets,
          blockedReason,
          ...(selectedIds === undefined
            ? {}
            : { reviewMode: "selection", selectedIds: [...selectedIds].sort() }),
        })
      )
      .digest("hex");
    return {
      albumId,
      editionId,
      fileAssetId: fileId,
      fileName: file!.path ? publicFileName(file!.path) : "Recorded file",
      missing: file!.missing_since !== null,
      revision,
      currentTargetIds,
      truncated,
      blockedReason,
      targets: targets.slice(0, targetLimit).map((target) => ({
        id: target.id,
        discNumber: target.disc_number,
        trackNumber: target.track_number,
        title: target.title ? (publicLabel(target.title, 512) ?? "Track") : "Track",
        available: !Number(target.occupied),
      })),
    };
  }

  async detail(albumId: string, fileId: string, actorUserId: string, reviewMode?: "selection") {
    return snapshotRead(this.db, async (db) =>
      this.view(db, albumId, fileId, actorUserId, reviewMode === "selection" ? [] : undefined)
    );
  }

  private async view(
    db: Db,
    albumId: string,
    fileId: string,
    actorUserId: string,
    selectedIds?: string[]
  ) {
    const evidence = await this.evidence(db, albumId, fileId, selectedIds);
    const access = await this.access(db, actorUserId);
    return {
      ...evidence,
      access: evidence.blockedReason ? { canEdit: false, reason: evidence.blockedReason } : access,
    };
  }

  async review(albumId: string, fileId: string, actorUserId: string, targetIds: string[]) {
    selection(targetIds);
    return snapshotRead(this.db, async (db) =>
      this.view(db, albumId, fileId, actorUserId, targetIds)
    );
  }

  async targetPage(
    albumId: string,
    fileId: string,
    actorUserId: string,
    options: FileAssignmentTargetPageOptions = {}
  ) {
    const { page, pageSize } = pageOptions(options);
    return snapshotRead(this.db, async (db) => {
      const current = await this.evidence(db, albumId, fileId, []);
      const count = await db
        .selectFrom("tracks")
        .select((eb) => eb.fn.count("id").as("count"))
        .where("album_edition_id", "=", current.editionId)
        .executeTakeFirstOrThrow();
      const targets = await this.targetQuery(db, current.editionId, fileId)
        .limit(pageSize + 1)
        .offset((page - 1) * pageSize)
        .execute();
      return {
        albumId,
        editionId: current.editionId,
        fileAssetId: fileId,
        page,
        pageSize,
        totalTargets: Number(count.count),
        hasMore: targets.length > pageSize,
        access: await this.access(db, actorUserId),
        targets: targets.slice(0, pageSize).map((target) => ({
          id: target.id,
          discNumber: target.disc_number,
          trackNumber: target.track_number,
          title: target.title ? (publicLabel(target.title, 512) ?? "Track") : "Track",
          available: !!target.title && !Number(target.occupied),
        })),
      };
    });
  }

  async replace(input: {
    albumId: string;
    fileAssetId: string;
    actorUserId: string;
    correlationId: string;
    revision: string;
    targetIds: string[];
    reviewMode?: "selection" | undefined;
  }) {
    selection(input.targetIds);
    let event: DomainEvent | undefined;
    const result = await withMusicFileWrite(this.db, input.fileAssetId, async (fileDb) => {
      await this.authority(fileDb, input.actorUserId, true);
      const selectedIds = input.reviewMode === "selection" ? input.targetIds : undefined;
      const initial = await this.evidence(fileDb, input.albumId, input.fileAssetId, selectedIds);
      return withMusicEditionWrite(fileDb, initial.editionId, async (db) => {
        const current = await this.evidence(db, input.albumId, input.fileAssetId, selectedIds);
        if (current.editionId !== initial.editionId || current.revision !== input.revision)
          conflict();
        if (current.truncated || current.blockedReason)
          conflict(current.blockedReason ?? undefined);
        const selected = input.targetIds.map((id) =>
          current.targets.find((target) => target.id === id)
        );
        if (selected.some((target) => !target || !target.available))
          conflict("A selected Music track is foreign or occupied");
        await this.authority(db, input.actorUserId, true);
        if (sameIds(current.currentTargetIds, input.targetIds))
          return {
            ...current,
            access: { canEdit: true, reason: null },
            mediaBytesMutated: false as const,
          };
        await db
          .deleteFrom("track_file_mappings")
          .where("file_asset_id", "=", input.fileAssetId)
          .execute();
        if (input.targetIds.length)
          await db
            .insertInto("track_file_mappings")
            .values(
              input.targetIds.map((id) => ({ track_id: id, file_asset_id: input.fileAssetId }))
            )
            .execute();
        const now = nowIso();
        await db
          .insertInto("music_file_assignments")
          .values({
            file_asset_id: input.fileAssetId,
            album_identity_id: input.albumId,
            edition_id: current.editionId,
            revision: randomUUID(),
            updated_at: now,
          })
          .onConflict((oc) =>
            oc.column("file_asset_id").doUpdateSet({ revision: randomUUID(), updated_at: now })
          )
          .execute();
        event = await new EventLog(db).append("music.file-assignment.changed", {
          resourceRef: `album:${input.albumId}`,
          correlationId: input.correlationId,
          payload: {
            actorUserId: input.actorUserId,
            fileAssetId: input.fileAssetId,
            editionId: current.editionId,
            previousTargetIds: current.currentTargetIds,
            targetIds: [...input.targetIds].sort(),
            reviewedRevision: current.revision,
            mediaBytesMutated: false,
          },
        });
        const after = await this.evidence(db, input.albumId, input.fileAssetId, selectedIds);
        if (after.blockedReason || after.truncated) conflict();
        await this.authority(db, input.actorUserId, true);
        return {
          ...after,
          access: { canEdit: true, reason: null },
          mediaBytesMutated: false as const,
        };
      });
    });
    if (event) {
      try {
        await this.runtime.events.publishCommitted(event);
      } catch {
        /* The committed audit is authoritative. */
      }
    }
    return result;
  }
}
