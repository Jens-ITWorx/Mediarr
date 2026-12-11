import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  AppError,
  ErrorCode,
  libraryDeletionRequestSchema,
  libraryDeletionResultSchema,
  libraryDeletionReviewSchema,
  type LibraryDeletionMode,
  type LibraryDeletionReview,
} from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { Runtime } from "./runtime.js";

type Kind =
  | "movie"
  | "series"
  | "creator-media"
  | "comic-issue"
  | "album"
  | "book"
  | "audiobook-edition"
  | "game";
type FileSetKind = Extract<Kind, "album" | "book" | "audiobook-edition" | "game">;
/** Multi-file entries (TODO 135/136/138/234): reviewed file sets; removal is refused while the entry is still in use. */
const isFileSet = (kind: Kind): kind is FileSetKind =>
  kind === "album" || kind === "book" || kind === "audiobook-edition" || kind === "game";
type AttachmentKind = Extract<Kind, "creator-media" | "comic-issue">;
const isAttachment = (kind: Kind): kind is AttachmentKind =>
  kind === "creator-media" || kind === "comic-issue";
const ENTRY_LABEL: Record<AttachmentKind, string> = {
  "creator-media": "web media item",
  "comic-issue": "comic issue",
};
type DeletionRuntime = Pick<Runtime, "commands" | "mode" | "authorizeDatabaseMutation">;
const RECYCLE_RETENTION_DAYS = 14;
// Restarting the server invalidates outstanding reviews; no review state is written to the database.
const reviewKey = randomBytes(32);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const token = (review: Omit<LibraryDeletionReview, "reviewToken">) =>
  createHmac("sha256", reviewKey).update(JSON.stringify(review)).digest("hex");
const conflict = (message = "The library entry changed; review the deletion again") =>
  new AppError(ErrorCode.CONFLICT, message, 409);
const runtimeDenied = "Library changes are disabled in the current runtime mode";
// Typed confirmation compares canonical text so invisible Unicode/whitespace variants cannot differ.
const normalizeTitle = (value: string) => value.normalize("NFC").trim();

async function entity(db: Db, kind: Kind, identityId: string) {
  if (kind === "album") {
    const album = await db
      .selectFrom("album_groups")
      .select(["title", "release_year", "monitored"])
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    if (!album) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_66bec2bd38", { apiValue0: `${kind}` }), 404);
    return { title: album.title, year: album.release_year, monitored: album.monitored };
  }
  if (kind === "book") {
    const work = await db
      .selectFrom("works")
      .select(["title", "first_published_year", "monitored"])
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    if (!work) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_66bec2bd38", { apiValue0: `${kind}` }), 404);
    return { title: work.title, year: work.first_published_year, monitored: work.monitored };
  }
  if (kind === "audiobook-edition") {
    const edition = await db
      .selectFrom("audiobook_editions as e")
      .innerJoin("works as w", "w.identity_id", "e.work_identity_id")
      .select(["w.title", "e.subtitle", "e.monitored"])
      .where("e.identity_id", "=", identityId)
      .executeTakeFirst();
    if (!edition) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_66bec2bd38", { apiValue0: `${kind}` }), 404);
    return {
      title: edition.subtitle ? `${edition.title}: ${edition.subtitle}` : edition.title,
      year: null,
      monitored: edition.monitored,
    };
  }
  if (kind === "game") {
    const game = await db
      .selectFrom("games")
      .select(["title", "monitored"])
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    if (!game) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_66bec2bd38", { apiValue0: `${kind}` }), 404);
    return { title: game.title, year: null, monitored: game.monitored };
  }
  if (kind === "creator-media") {
    const media = await db
      .selectFrom("creator_media")
      .select(["title", "monitored"])
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    if (!media) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_66bec2bd38", { apiValue0: `${kind}` }), 404);
    return { title: media.title, year: null, monitored: media.monitored };
  }
  if (kind === "comic-issue") {
    const issue = await db
      .selectFrom("comic_issues as i")
      .innerJoin("comic_series as s", "s.identity_id", "i.series_identity_id")
      .select(["i.title", "i.issue_identifier", "i.monitored", "s.title as seriesTitle"])
      .where("i.identity_id", "=", identityId)
      .executeTakeFirst();
    if (!issue) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_66bec2bd38", { apiValue0: `${kind}` }), 404);
    return {
      title: `${issue.seriesTitle} #${issue.issue_identifier}${issue.title ? ` ${issue.title}` : ""}`,
      year: null,
      monitored: issue.monitored,
    };
  }
  const row =
    kind === "movie"
      ? await db
          .selectFrom("movies")
          .select(["title", "year", "monitored"])
          .where("identity_id", "=", identityId)
          .executeTakeFirst()
      : await db
          .selectFrom("series")
          .select(["title", "year", "monitored"])
          .where("identity_id", "=", identityId)
          .executeTakeFirst();
  if (!row) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_66bec2bd38", { apiValue0: `${kind}` }), 404);
  return row;
}

function previewFor(runtime: DeletionRuntime, kind: Kind, identityId: string, db: Db) {
  return isFileSet(kind)
    ? runtime.commands.previewFileSet(kind, identityId, db)
    : isAttachment(kind)
      ? runtime.commands.previewAttachmentFile(kind, identityId, db)
      : runtime.commands.previewMediaFiles(kind, identityId, db);
}

async function read(
  db: Db,
  runtime: DeletionRuntime,
  kind: Kind,
  identityId: string,
  actorUserId: string
): Promise<LibraryDeletionReview> {
  const actor = await db
    .selectFrom("users")
    .select(["role", "disabled_at"])
    .where("id", "=", actorUserId)
    .executeTakeFirst();
  if (!actor || actor.role !== "admin" || actor.disabled_at !== null)
    throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
  const row = await entity(db, kind, identityId);
  const preview = await previewFor(runtime, kind, identityId, db);
  // Removing the entry itself is offered for Movies, Series and games; other domains stop
  // monitoring instead.
  const noRemoval = isAttachment(kind)
    ? `Removing a ${ENTRY_LABEL[kind]} from the library is not available yet; delete its file and stop monitoring instead`
    : isFileSet(kind)
      ? await runtime.commands.fileSetRemovalBlocker(kind, identityId, db)
      : null;
  const semantics = await runtime.mode.semantics();
  const canMutate = (await runtime.authorizeDatabaseMutation(db, `${kind}.delete`)) !== null;
  const noFiles = preview.count === 0 ? "There are no present files to remove" : null;
  const mode = (
    value: LibraryDeletionMode,
    removesEntry: boolean,
    recyclesFiles: boolean,
    reason: string | null
  ) => ({
    mode: value,
    available: reason === null,
    removesEntry,
    recyclesFiles,
    requiresTypedTitle: removesEntry,
    reason,
  });
  const review = {
    version: 1 as const,
    kind,
    identityId,
    title: row.title,
    year: row.year ?? null,
    monitored: row.monitored === 1,
    files: { count: preview.count, totalBytes: preview.totalBytes },
    modes: [
      mode("files_keep_monitoring", false, true, noFiles),
      mode("files_unmonitor", false, true, noFiles),
      mode("remove_keep_files", true, false, noRemoval),
      mode("remove_delete_files", true, preview.count > 0, noRemoval),
    ],
    runtime: {
      canMutate,
      filesPlanOnly: !semantics.allowsDestructive,
      reason: canMutate
        ? semantics.allowsDestructive
          ? null
          : "Safe Mode: file removal is planned only; nothing is recycled"
        : runtimeDenied,
    },
    recycleRetentionDays: RECYCLE_RETENTION_DAYS,
    revision: digest({ kind, identityId, row, files: preview.fileIds }),
  };
  return libraryDeletionReviewSchema.parse({ ...review, reviewToken: token(review) });
}

export async function reviewLibraryDeletion(
  db: Db,
  runtime: DeletionRuntime,
  kind: Kind,
  identityId: string,
  actorUserId: string
) {
  if (!z.string().uuid().safeParse(identityId).success)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_library_identity_9a10a4d2f7"), 400);
  return read(db, runtime, kind, identityId, actorUserId);
}

/** Applies exactly the reviewed intent through the guarded command boundary. */
export async function confirmLibraryDeletion(
  db: Db,
  runtime: DeletionRuntime,
  kind: Kind,
  identityId: string,
  actorUserId: string,
  rawRequest: unknown,
  correlationId: string
) {
  const parsed = libraryDeletionRequestSchema.safeParse(rawRequest);
  if (!parsed.success)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_library_deletion_request_ce9acaba83"), 400);
  const request = parsed.data;
  const current = await reviewLibraryDeletion(db, runtime, kind, identityId, actorUserId);
  if (
    current.revision !== request.expectedRevision ||
    !timingSafeEqual(
      Buffer.from(current.reviewToken, "hex"),
      Buffer.from(request.reviewToken, "hex")
    )
  )
    throw conflict();
  if (!current.runtime.canMutate) throw new AppError(ErrorCode.EFFECT_DENIED, runtimeDenied, 503);
  const mode = current.modes.find((entry) => entry.mode === request.mode)!;
  if (!mode.available) throw conflict(mode.reason ?? "This deletion mode is unavailable");
  if (
    mode.requiresTypedTitle &&
    normalizeTitle(request.confirmationTitle ?? "") !== normalizeTitle(current.title)
  )
    throw conflict("Type the exact title to confirm removing this entry");
  // The command re-checks authorization right before every effect and executes only on the
  // reviewed file set, so a mode switch or a newly linked file in between refuses instead.
  const expectedFileIds = (await previewFor(runtime, kind, identityId, db)).fileIds;
  const authorize = async (connection: Db) => {
    if (!(await runtime.authorizeDatabaseMutation(connection, `${kind}.delete`)))
      throw new AppError(ErrorCode.EFFECT_DENIED, runtimeDenied, 503);
  };

  const result = isFileSet(kind)
    ? await runtime.commands.recycleFileSet(
        kind,
        identityId,
        {
          stopMonitoring: request.mode === "files_unmonitor",
          ...(mode.removesEntry
            ? { removeEntry: { deleteFiles: request.mode === "remove_delete_files" } }
            : {}),
          title: current.title,
          authorize,
          expectedFileIds,
          createdBy: actorUserId,
        },
        correlationId
      )
    : isAttachment(kind)
      ? await runtime.commands.recycleAttachmentFile(
          kind,
          identityId,
          {
            stopMonitoring: request.mode === "files_unmonitor",
            title: current.title,
            authorize,
            expectedFileIds,
            createdBy: actorUserId,
          },
          correlationId
        )
      : mode.removesEntry
        ? await (
            kind === "movie" ? runtime.commands.deleteMovie : runtime.commands.deleteSeries
          ).call(
            runtime.commands,
            identityId,
            {
              deleteFiles: request.mode === "remove_delete_files",
              tombstoneDetail: "Removed from the library by an administrator",
              createdBy: actorUserId,
              authorize,
              expectedFileIds,
            },
            correlationId
          )
        : await runtime.commands.recycleMediaFiles(
            kind,
            identityId,
            { stopMonitoring: request.mode === "files_unmonitor", authorize, expectedFileIds },
            correlationId
          );
  const after =
    result.status === "removed" && mode.removesEntry
      ? null
      : await entity(db, kind, identityId).catch(() => null);
  return libraryDeletionResultSchema.parse({
    version: 1,
    mode: request.mode,
    status: result.status,
    filesRecycled: result.filesRecycled,
    // Paths stay server-side; the operator sees counts only.
    filesStillOnDisk: result.stillOnDisk.length,
    filesPreservedShared: result.sharedPreserved?.length ?? 0,
    entryRemoved: mode.removesEntry && result.status === "removed",
    monitored: after ? after.monitored === 1 : null,
    tombstoneRecorded: Boolean(result.tombstoneId),
  });
}
