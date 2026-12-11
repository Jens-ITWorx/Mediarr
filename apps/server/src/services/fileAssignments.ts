import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash, randomUUID } from "node:crypto";
import { nowIso, sql, type Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";

const LIMIT = 2000;
const BINDING_LIMIT = 10000;
export interface FileAssignmentListOptions {
  page?: number | undefined;
  pageSize?: number | undefined;
  sort?: "path" | "size-desc" | "size-asc" | undefined;
  reviewMode?: "selection" | undefined;
}
export interface FileAssignmentTargetPageOptions {
  page?: number | undefined;
  pageSize?: number | undefined;
}
const conflict = (message: ConstructorParameters<typeof AppError>[1]): never => {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
};
const absent = (): never => {
  throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.file_assignment_not_found_36e7370263"), 404);
};

export class FileAssignmentsService {
  constructor(
    private readonly db: Db,
    private readonly authorizeCurrent: (db: Db) => Promise<boolean>,
    private readonly kind: "series" | "movie"
  ) {}

  private get representationTable() {
    return this.kind === "series" ? "episode_representations" : "movie_representations";
  }

  private get bindingTable() {
    return this.kind === "series" ? "episode_representation_files" : "movie_representation_files";
  }

  private scopedFileIds(db: Db, scopeId: string) {
    return this.kind === "series"
      ? db
          .selectFrom("episode_file_mappings as m")
          .innerJoin("episodes as e", "e.identity_id", "m.episode_identity_id")
          .select("m.file_asset_id")
          .where("e.series_identity_id", "=", scopeId)
          .union(
            db
              .selectFrom("episode_representation_files as m")
              .innerJoin("episode_representations as r", "r.id", "m.representation_id")
              .innerJoin("episodes as e", "e.identity_id", "r.episode_identity_id")
              .select("m.file_asset_id")
              .where("e.series_identity_id", "=", scopeId)
          )
          .union(
            db
              .selectFrom("series_file_assignments")
              .select("file_asset_id")
              .where("series_identity_id", "=", scopeId)
          )
      : db
          .selectFrom("movie_edition_files as m")
          .innerJoin("movie_editions as e", "e.id", "m.edition_id")
          .select("m.file_asset_id")
          .where("e.movie_identity_id", "=", scopeId)
          .union(
            db
              .selectFrom("movie_representation_files as m")
              .innerJoin("movie_representations as r", "r.id", "m.representation_id")
              .innerJoin("movie_editions as e", "e.id", "r.edition_id")
              .select("m.file_asset_id")
              .where("e.movie_identity_id", "=", scopeId)
          )
          .union(
            db
              .selectFrom("movie_file_assignments")
              .select("file_asset_id")
              .where("movie_identity_id", "=", scopeId)
          );
  }

  private async targetRows(
    db: Db,
    scopeId: string,
    options: { ids?: string[]; limit: number; offset?: number; fileId?: string }
  ) {
    const occupied =
      sql<number>`case when exists (select 1 from ${sql.table(this.bindingTable)} as b where b.representation_id = r.id and b.file_asset_id <> ${options.fileId ?? null}) then 1 else 0 end`.as(
        "occupied"
      );
    return this.kind === "series"
      ? await db
          .selectFrom("episode_representations as r")
          .innerJoin("episodes as e", "e.identity_id", "r.episode_identity_id")
          .selectAll("r")
          .select(["e.season_number", "e.episode_number", "e.title"])
          .select(occupied)
          .where("e.series_identity_id", "=", scopeId)
          .$if(options.ids !== undefined, (q) =>
            q.where("r.id", "in", options.ids?.length ? options.ids : [""])
          )
          .orderBy("e.season_number")
          .orderBy("e.episode_number")
          .orderBy("r.id")
          .limit(options.limit)
          .offset(options.offset ?? 0)
          .execute()
      : await db
          .selectFrom("movie_representations as r")
          .innerJoin("movie_editions as e", "e.id", "r.edition_id")
          .selectAll("r")
          .select(["e.name as edition_name", "e.is_default"])
          .select(occupied)
          .where("e.movie_identity_id", "=", scopeId)
          .$if(options.ids !== undefined, (q) =>
            q.where("r.id", "in", options.ids?.length ? options.ids : [""])
          )
          .orderBy("e.id")
          .orderBy("r.id")
          .limit(options.limit)
          .offset(options.offset ?? 0)
          .execute();
  }

  private async targets(db: Db, scopeId: string, fileId?: string, ids?: string[]) {
    const rows = await this.targetRows(db, scopeId, {
      ...(ids === undefined ? {} : { ids }),
      limit: LIMIT + 1,
    });
    const bindings = rows.length
      ? await db
          .selectFrom(this.bindingTable)
          .selectAll()
          .where(
            "representation_id",
            "in",
            rows.map((row) => row.id)
          )
          .orderBy("representation_id")
          .orderBy("file_asset_id")
          .limit(BINDING_LIMIT + 1)
          .execute()
      : [];
    return {
      rows,
      bindings,
      truncated: rows.length > LIMIT || bindings.length > BINDING_LIMIT,
      targets: rows.slice(0, LIMIT).map((row) => ({
        id: row.id,
        ...("episode_identity_id" in row
          ? {
              episodeId: row.episode_identity_id,
              seasonNumber: row.season_number,
              episodeNumber: row.episode_number,
              title: row.title,
            }
          : {
              editionId: row.edition_id,
              editionName: row.edition_name ?? (row.is_default ? "Default edition" : null),
            }),
        slotKey: row.slot_key,
        available: !bindings.some(
          (binding) => binding.representation_id === row.id && binding.file_asset_id !== fileId
        ),
      })),
    };
  }

  async list(scopeId: string, options?: FileAssignmentListOptions) {
    const paged = options !== undefined && Object.keys(options).length > 0;
    const page = options?.page ?? 1;
    const pageSize = paged ? (options?.pageSize ?? 100) : LIMIT;
    const sort = options?.sort ?? "path";
    if (
      !Number.isInteger(page) ||
      page < 1 ||
      page > 1_000_000 ||
      !Number.isInteger(pageSize) ||
      pageSize < 1 ||
      (paged && pageSize > 200) ||
      !["path", "size-desc", "size-asc"].includes(sort)
    )
      throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_file_inventory_page_5949dd48f0"), 400);
    if (
      !(await this.db
        .selectFrom(this.kind === "series" ? "series" : "movies")
        .select("identity_id")
        .where("identity_id", "=", scopeId)
        .executeTakeFirst())
    )
      absent();
    const base = this.db
      .selectFrom("file_assets as f")
      .where("f.id", "in", this.scopedFileIds(this.db, scopeId));
    const totalFiles = paged
      ? Number(
          (await base.select((eb) => eb.fn.count("f.id").as("count")).executeTakeFirstOrThrow())
            .count
        )
      : undefined;
    let query = base
      .select(["f.id", "f.path", "f.size_bytes"])
      .select(
        sql<number>`case when exists (select 1 from ${sql.table(this.bindingTable)} as b where b.file_asset_id = f.id) then 1 else 0 end`.as(
          "has_representation"
        )
      );
    if (sort !== "path")
      query = query.orderBy("f.size_bytes", sort === "size-desc" ? "desc" : "asc");
    const rows = await query
      .orderBy("f.path")
      .orderBy("f.id")
      .limit(pageSize + 1)
      .offset((page - 1) * pageSize)
      .execute();
    const evidence =
      options?.reviewMode === "selection"
        ? { targets: [], bindings: [], truncated: false }
        : await this.targets(this.db, scopeId);
    const mapped = rows.length
      ? await this.db
          .selectFrom(this.kind === "series" ? "episode_file_mappings" : "movie_edition_files")
          .select("file_asset_id")
          .distinct()
          .where(
            "file_asset_id",
            "in",
            rows.map((row) => row.id)
          )
          .execute()
      : [];
    return {
      files: rows.slice(0, pageSize).map((row) => {
        const currentTargetIds = evidence.bindings
          .filter((binding) => binding.file_asset_id === row.id)
          .map((binding) => binding.representation_id);
        return {
          fileAssetId: row.id,
          path: row.path,
          sizeBytes: Number(row.size_bytes),
          ...(options?.reviewMode === "selection" ? {} : { currentTargetIds }),
          detached:
            !Number(row.has_representation) &&
            !mapped.some((mapping) => mapping.file_asset_id === row.id),
        };
      }),
      targets: evidence.targets,
      truncated: (!paged && rows.length > LIMIT) || evidence.truncated,
      ...(paged ? { page, pageSize, totalFiles, hasMore: rows.length > pageSize } : {}),
    };
  }

  private async snapshot(db: Db, scopeId: string, fileId: string, selectedIds?: string[]) {
    const file = await db
      .selectFrom("file_assets")
      .selectAll()
      .where("id", "=", fileId)
      .executeTakeFirst();
    if (!file) absent();
    const anchor =
      this.kind === "series"
        ? await db
            .selectFrom("series_file_assignments")
            .select(["series_identity_id as scope_id", "revision", "updated_at"])
            .where("file_asset_id", "=", fileId)
            .executeTakeFirst()
        : await db
            .selectFrom("movie_file_assignments")
            .select(["movie_identity_id as scope_id", "revision", "updated_at"])
            .where("file_asset_id", "=", fileId)
            .executeTakeFirst();
    const parents =
      this.kind === "series"
        ? await db
            .selectFrom("episode_file_mappings as m")
            .innerJoin("episodes as e", "e.identity_id", "m.episode_identity_id")
            .select(["e.identity_id as parent_id", "e.series_identity_id as scope_id"])
            .where("m.file_asset_id", "=", fileId)
            .orderBy("e.identity_id")
            .limit(501)
            .execute()
        : await db
            .selectFrom("movie_edition_files as m")
            .innerJoin("movie_editions as e", "e.id", "m.edition_id")
            .select(["e.id as parent_id", "e.movie_identity_id as scope_id"])
            .where("m.file_asset_id", "=", fileId)
            .orderBy("e.id")
            .limit(501)
            .execute();
    const representations =
      this.kind === "series"
        ? await db
            .selectFrom("episode_representation_files as m")
            .innerJoin("episode_representations as r", "r.id", "m.representation_id")
            .innerJoin("episodes as e", "e.identity_id", "r.episode_identity_id")
            .select(["r.id", "e.series_identity_id as scope_id"])
            .where("m.file_asset_id", "=", fileId)
            .orderBy("r.id")
            .limit(501)
            .execute()
        : await db
            .selectFrom("movie_representation_files as m")
            .innerJoin("movie_representations as r", "r.id", "m.representation_id")
            .innerJoin("movie_editions as e", "e.id", "r.edition_id")
            .select(["r.id", "e.movie_identity_id as scope_id"])
            .where("m.file_asset_id", "=", fileId)
            .orderBy("r.id")
            .limit(501)
            .execute();
    if (!parents.length && !representations.length && anchor?.scope_id !== scopeId) absent();
    if (
      parents.some((e) => e.scope_id !== scopeId) ||
      representations.some((r) => r.scope_id !== scopeId) ||
      (anchor && anchor.scope_id !== scopeId)
    )
      conflict(applicationMessage("apiMessage.a_different_owns_this_file_48fb7f99d3", { apiValue0: `${this.kind}` }));
    for (const table of [
      ...(this.kind === "series"
        ? (["movie_edition_files", "movie_representation_files", "movie_file_assignments"] as const)
        : ([
            "episode_file_mappings",
            "episode_representation_files",
            "series_file_assignments",
          ] as const)),
      "track_file_mappings",
      "music_file_assignments",
      "music_representation_files",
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
        conflict(applicationMessage("apiMessage.another_media_domain_owns_this_38582b627a"));
    }
    const targets = await this.targets(
      db,
      scopeId,
      fileId,
      selectedIds === undefined
        ? undefined
        : [...new Set([...representations.map((r) => r.id), ...selectedIds])].sort()
    );
    if (selectedIds?.some((id) => !targets.rows.some((row) => row.id === id)))
      conflict(applicationMessage("apiMessage.a_selected_representation_is_foreign_d80040d5ec"));
    const activeRename = await db
      .selectFrom("rename_operations")
      .select("plan_id")
      .where("active_file_asset_id", "=", fileId)
      .executeTakeFirst();
    const blockedReason = activeRename
      ? "Finish or cancel the active rename before changing assignments."
      : file!.post_processing_until &&
          (!Number.isFinite(Date.parse(file!.post_processing_until)) ||
            Date.parse(file!.post_processing_until) > Date.now())
        ? "An external post-processor still owns this file."
        : null;
    // Artifact identity stays on the FileAsset. Include it in the review, never rewrite it.
    const artifacts = await db
      .selectFrom("subtitle_artifacts")
      .selectAll()
      .where("media_file_asset_id", "=", fileId)
      .orderBy("id")
      .limit(501)
      .execute();
    const revision = createHash("sha256")
      .update(
        JSON.stringify({
          file,
          anchor: anchor ?? null,
          parents,
          representations,
          targets: targets.rows,
          bindings: targets.bindings,
          artifacts,
          blockedReason,
          ...(selectedIds === undefined
            ? {}
            : { reviewMode: "selection", selectedIds: [...selectedIds].sort() }),
        })
      )
      .digest("hex");
    return {
      fileAssetId: fileId,
      path: file!.path,
      revision,
      currentTargetIds: representations.map((r) => r.id),
      currentParentIds: parents.map((e) => e.parent_id),
      targets: targets.targets,
      truncated:
        targets.truncated ||
        parents.length > 500 ||
        representations.length > 500 ||
        artifacts.length > 500,
      blockedReason,
    };
  }

  async detail(scopeId: string, fileId: string, reviewMode?: "selection") {
    return this.snapshot(this.db, scopeId, fileId, reviewMode === "selection" ? [] : undefined);
  }

  async review(scopeId: string, fileId: string, targetIds: string[]) {
    this.validateSelection(targetIds);
    return this.snapshot(this.db, scopeId, fileId, targetIds);
  }

  private validateSelection(targetIds: string[]) {
    if (
      targetIds.length > 500 ||
      new Set(targetIds).size !== targetIds.length ||
      targetIds.some((id) => !id)
    )
      conflict(applicationMessage("apiMessage.select_a_unique_bounded_representation_7e63530b72"));
  }

  async targetPage(scopeId: string, fileId: string, options: FileAssignmentTargetPageOptions = {}) {
    const page = options.page ?? 1;
    const pageSize = options.pageSize ?? 100;
    if (
      !Number.isInteger(page) ||
      page < 1 ||
      page > 1_000_000 ||
      !Number.isInteger(pageSize) ||
      pageSize < 1 ||
      pageSize > 200
    )
      throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_assignment_target_page_4f9e350cac"), 400);
    // Authorize the file's scope independently of the browsed target page.
    await this.snapshot(this.db, scopeId, fileId, []);
    const count =
      this.kind === "series"
        ? await this.db
            .selectFrom("episode_representations as r")
            .innerJoin("episodes as e", "e.identity_id", "r.episode_identity_id")
            .where("e.series_identity_id", "=", scopeId)
            .select((eb) => eb.fn.count("r.id").as("count"))
            .executeTakeFirstOrThrow()
        : await this.db
            .selectFrom("movie_representations as r")
            .innerJoin("movie_editions as e", "e.id", "r.edition_id")
            .where("e.movie_identity_id", "=", scopeId)
            .select((eb) => eb.fn.count("r.id").as("count"))
            .executeTakeFirstOrThrow();
    const rows = await this.targetRows(this.db, scopeId, {
      fileId,
      limit: pageSize + 1,
      offset: (page - 1) * pageSize,
    });
    return {
      targets: rows.slice(0, pageSize).map((row) => ({
        id: row.id,
        ...("episode_identity_id" in row
          ? {
              episodeId: row.episode_identity_id,
              seasonNumber: row.season_number,
              episodeNumber: row.episode_number,
              title: row.title,
            }
          : {
              editionId: row.edition_id,
              editionName: row.edition_name ?? (row.is_default ? "Default edition" : null),
            }),
        slotKey: row.slot_key,
        available: !Number(row.occupied),
      })),
      page,
      pageSize,
      totalTargets: Number(count.count),
      hasMore: rows.length > pageSize,
    };
  }

  async replace(input: {
    scopeId: string;
    fileAssetId: string;
    revision: string;
    targetIds: string[];
    reviewMode?: "selection" | undefined;
    actorId: string;
    correlationId: string;
  }) {
    const { scopeId, fileAssetId, targetIds } = input;
    this.validateSelection(targetIds);
    return this.db.transaction().execute(async (trx) => {
      if (!(await this.authorizeCurrent(trx)))
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.assignment_updates_are_currently_disabled_a4893f7546"),
          503
        );
      // Same lock order as rename admission: FileAsset first, then representation rows.
      await trx
        .updateTable("file_assets")
        .set((eb) => ({ updated_at: eb.ref("updated_at") }))
        .where("id", "=", fileAssetId)
        .execute();
      const selectedIds = input.reviewMode === "selection" ? targetIds : undefined;
      const initial = await this.snapshot(trx, scopeId, fileAssetId, selectedIds);
      if (initial.truncated || initial.blockedReason)
        conflict(initial.blockedReason ?? "Complete representation evidence is required.");
      if (targetIds.some((id) => !initial.targets.some((target) => target.id === id)))
        conflict(applicationMessage("apiMessage.a_selected_representation_is_foreign_d80040d5ec"));
      const lockIds = [...new Set([...initial.currentTargetIds, ...targetIds])].sort();
      for (const id of lockIds)
        await trx
          .updateTable(this.representationTable)
          .set((eb) => ({ updated_at: eb.ref("updated_at") }))
          .where("id", "=", id)
          .execute();
      const current = await this.snapshot(trx, scopeId, fileAssetId, selectedIds);
      if (current.revision !== input.revision)
        conflict(applicationMessage("apiMessage.file_assignments_changed_reload_the_596ff88af4"));
      if (current.truncated || current.blockedReason)
        conflict(current.blockedReason ?? "Complete representation evidence is required.");
      const selected = targetIds.map((id) => current.targets.find((target) => target.id === id));
      if (selected.some((target) => !target || !target.available))
        conflict(applicationMessage("apiMessage.a_selected_representation_is_foreign_270fe400b6"));
      const newParentIds = [
        ...new Set(
          selected.map((target) =>
            "episodeId" in target! ? target!.episodeId! : target!.editionId!
          )
        ),
      ].sort();
      const changed =
        JSON.stringify([...targetIds].sort()) !==
          JSON.stringify([...current.currentTargetIds].sort()) ||
        JSON.stringify(newParentIds) !== JSON.stringify([...current.currentParentIds].sort());
      if (!changed)
        return { fileAssetId, targetIds: [...targetIds].sort(), mediaBytesMutated: false as const };
      if (!(await this.authorizeCurrent(trx)))
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.assignment_updates_are_currently_disabled_a4893f7546"),
          503
        );
      await trx.deleteFrom(this.bindingTable).where("file_asset_id", "=", fileAssetId).execute();
      await trx
        .deleteFrom(this.kind === "series" ? "episode_file_mappings" : "movie_edition_files")
        .where("file_asset_id", "=", fileAssetId)
        .execute();
      if (targetIds.length)
        await trx
          .insertInto(this.bindingTable)
          .values(targetIds.map((id) => ({ representation_id: id, file_asset_id: fileAssetId })))
          .execute();
      if (newParentIds.length && this.kind === "series")
        await trx
          .insertInto("episode_file_mappings")
          .values(
            newParentIds.map((id) => ({ episode_identity_id: id, file_asset_id: fileAssetId }))
          )
          .execute();
      if (newParentIds.length && this.kind === "movie")
        await trx
          .insertInto("movie_edition_files")
          .values(newParentIds.map((id) => ({ edition_id: id, file_asset_id: fileAssetId })))
          .execute();
      const now = nowIso();
      for (const id of lockIds) {
        const remaining = await trx
          .selectFrom("file_assets")
          .select("id")
          .where(
            "id",
            "in",
            trx
              .selectFrom(this.bindingTable)
              .select("file_asset_id")
              .where("representation_id", "=", id)
          )
          .where("missing_since", "is", null)
          .limit(1)
          .executeTakeFirst();
        await trx
          .updateTable(this.representationTable)
          .set({ status: remaining ? "filled" : "wanted", updated_at: now })
          .where("id", "=", id)
          .execute();
      }
      if (this.kind === "series")
        await trx
          .insertInto("series_file_assignments")
          .values({
            file_asset_id: fileAssetId,
            series_identity_id: scopeId,
            revision: randomUUID(),
            updated_at: now,
          })
          .onConflict((oc) =>
            oc.column("file_asset_id").doUpdateSet({ revision: randomUUID(), updated_at: now })
          )
          .execute();
      else
        await trx
          .insertInto("movie_file_assignments")
          .values({
            file_asset_id: fileAssetId,
            movie_identity_id: scopeId,
            revision: randomUUID(),
            updated_at: now,
          })
          .onConflict((oc) =>
            oc.column("file_asset_id").doUpdateSet({ revision: randomUUID(), updated_at: now })
          )
          .execute();
      await trx
        .insertInto("events")
        .values({
          id: randomUUID(),
          type: `library.${this.kind}.file-assignment.changed`,
          occurred_at: now,
          resource_ref: `${this.kind}:${scopeId}`,
          correlation_id: input.correlationId,
          job_id: null,
          payload: JSON.stringify({
            actorUserId: input.actorId,
            fileAssetId,
            previousTargetIds: current.currentTargetIds,
            [this.kind === "series" ? "previousEpisodeIds" : "previousEditionIds"]:
              current.currentParentIds,
            targetIds: [...targetIds].sort(),
            [this.kind === "series" ? "episodeIds" : "editionIds"]: newParentIds,
            mediaBytesMutated: false,
          }),
        })
        .execute();
      return { fileAssetId, targetIds: [...targetIds].sort(), mediaBytesMutated: false as const };
    });
  }
}
