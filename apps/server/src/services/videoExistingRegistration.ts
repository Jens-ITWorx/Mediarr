import path from "node:path";
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { type Db } from "@mediarr/database";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import {
  EpisodeRepresentationRepository,
  FileAssetRepository,
  MovieRepository,
  MovieRepresentationRepository,
  RepresentationProfileRepository,
  SeriesRepository,
  withRepresentationWrite,
} from "@mediarr/domain";
import {
  containPath,
  OwnershipGraph,
  sourceContentSnapshot,
  statIdentity,
  type RegisteredRoot,
} from "@mediarr/storage";
import { isAdultRootId } from "./adultScope.js";
import { EventLog } from "@mediarr/jobs";

export type VideoSlotSnapshot =
  | {
      ok: true;
      rootPath: string;
      contextRevision: string;
      representationId: string | null;
      configuredRootFolderId: string | null;
      qualityProfileId: string | null;
      editionId?: string;
      filled: boolean;
    }
  | { ok: false; reason: string };
const refused = () =>
  new AppError(
    ErrorCode.CONFLICT,
    "The existing file or selected version changed. Review its current inventory before registering it.",
    409
  );
export async function videoReviewRevision(
  sourcePath: string,
  contextRevision: string
): Promise<string> {
  const s = await lstat(sourcePath, { bigint: true });
  if (!s.isFile() || s.isSymbolicLink()) throw refused();
  return createHash("sha256")
    .update(
      JSON.stringify([
        contextRevision,
        s.dev.toString(),
        s.ino.toString(),
        s.size.toString(),
        s.mtimeNs.toString(),
        s.ctimeNs.toString(),
      ])
    )
    .digest("hex");
}

export async function containPublicVideoSource(
  db: Db,
  roots: RegisteredRoot[],
  sourcePath: string,
  registration = false
) {
  const source = await containPath(
    sourcePath,
    roots.filter(
      (root) =>
        !isAdultRootId(root.id) &&
        root.domain !== "adult" &&
        (!registration || (root.writable && root.kind === "library"))
    )
  ).catch(() => {
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      "Source is outside a readable registered root",
      400
    );
  });
  for (const root of roots.filter((root) => isAdultRootId(root.id) || root.domain === "adult"))
    if (
      await containPath(source.absolutePath, [root]).then(
        () => true,
        () => false
      )
    )
      throw new AppError(ErrorCode.NOT_FOUND, "Library source unavailable", 404);
  const identity = await statIdentity(source.absolutePath);
  const hidden = await db
    .selectFrom("file_assets as f")
    .innerJoin("adult_scenes as hidden", "hidden.file_asset_id", "f.id")
    .select("f.id")
    .where((eb) =>
      eb.or([
        eb("f.path", "in", [source.absolutePath, source.realPath]),
        eb.and([eb("f.device_id", "=", identity.deviceId), eb("f.inode", "=", identity.inode)]),
      ])
    )
    .limit(1)
    .executeTakeFirst();
  if (hidden) throw new AppError(ErrorCode.NOT_FOUND, "Library source unavailable", 404);
  return source;
}

export async function canRegisterExistingVideoFile(
  db: Db,
  roots: RegisteredRoot[],
  sourcePath: string,
  selected: VideoSlotSnapshot
): Promise<boolean> {
  if (!selected.ok || selected.filled) return false;
  try {
    const source = await containPublicVideoSource(db, roots, sourcePath, true);
    await containPath(source.absolutePath, [
      { id: "current-version-root", kind: "library", path: selected.rootPath, writable: false },
    ]);
    const identity = await statIdentity(source.absolutePath);
    const known = await db
      .selectFrom("file_assets")
      .select("id")
      .where((eb) =>
        eb.or([
          eb("path", "=", source.absolutePath),
          eb.and([eb("device_id", "=", identity.deviceId), eb("inode", "=", identity.inode)]),
        ])
      )
      .limit(1)
      .executeTakeFirst();
    const owners = await new OwnershipGraph(db).ownersOfPath(source.absolutePath);
    return !known && !owners?.owners.some((owner) => owner.ownerKind !== "torrent");
  } catch {
    return false;
  }
}

/** Metadata-only binding through the canonical inventory, representation writer and ownership graph. */
export async function registerExistingVideoFile(
  db: Db,
  input: {
    domain: "movie" | "episode";
    identityId: string;
    slotKey: string;
    sourcePath: string;
    expectedSourceContentSha256: string;
    expectedContextRevision: string;
    correlationId?: string;
  },
  options: {
    roots: () => RegisteredRoot[];
    resolve: (connection: Db) => Promise<VideoSlotSnapshot>;
    authorize: (trx: Db) => Promise<EffectCapability | null>;
    verify: () => Promise<boolean>;
  }
) {
  const observe = async (connection: Db = db) => {
    const source = await containPublicVideoSource(
      connection,
      options.roots(),
      input.sourcePath,
      true
    );
    const selected = await options.resolve(connection);
    if (
      !selected.ok ||
      selected.filled ||
      (await videoReviewRevision(source.absolutePath, selected.contextRevision)) !==
        input.expectedContextRevision
    )
      throw refused();
    await containPath(source.absolutePath, [
      {
        id: "current-version-root",
        kind: "library",
        domain: input.domain === "episode" ? "series" : "movie",
        path: selected.rootPath,
        writable: false,
      },
    ]);
    const content = await sourceContentSnapshot(source.absolutePath);
    if (content.sha256 !== input.expectedSourceContentSha256 || !(await options.verify()))
      throw refused();
    return { source, selected, content };
  };
  await observe();
  return withRepresentationWrite(db, async (trx) => {
    assertCapability(
      await options.authorize(trx),
      "DB_MUTATE",
      "register existing video inventory"
    );
    const live = await observe(trx),
      identity = await statIdentity(live.source.absolutePath);
    const conflict = await trx
      .selectFrom("file_assets")
      .select("id")
      .where((eb) =>
        eb.or([
          eb("path", "=", live.source.absolutePath),
          eb.and([eb("device_id", "=", identity.deviceId), eb("inode", "=", identity.inode)]),
        ])
      )
      .limit(1)
      .executeTakeFirst();
    const owners = await new OwnershipGraph(trx).ownersOfPath(live.source.absolutePath);
    if (conflict || owners?.owners.some((owner) => owner.ownerKind !== "torrent")) throw refused();
    const parent =
      input.domain === "movie"
        ? await trx
            .selectFrom("movies")
            .select("representation_profile_id")
            .where("identity_id", "=", input.identityId)
            .executeTakeFirst()
        : await trx
            .selectFrom("episodes")
            .innerJoin("series", "series.identity_id", "episodes.series_identity_id")
            .select("series.representation_profile_id")
            .where("episodes.identity_id", "=", input.identityId)
            .executeTakeFirst();
    if (!parent) throw refused();
    const profile = await new RepresentationProfileRepository(trx).resolveForItem(
        input.domain === "movie" ? "movie" : "series",
        parent.representation_profile_id
      ),
      slot = profile?.slots.find((value) => value.key === input.slotKey);
    if (!slot) throw refused();
    let representationId = live.selected.representationId;
    if (!representationId) {
      if (input.domain === "movie") {
        if (!live.selected.editionId) throw refused();
        representationId = await new MovieRepresentationRepository(trx).ensureSlot({
          editionId: live.selected.editionId,
          slotKey: input.slotKey,
          qualityProfileId: live.selected.qualityProfileId,
          rootFolderId: live.selected.configuredRootFolderId,
        });
      } else
        representationId = await new EpisodeRepresentationRepository(trx).ensureSlot({
          episodeIdentityId: input.identityId,
          slotKey: input.slotKey,
          qualityProfileId: live.selected.qualityProfileId,
          rootFolderId: live.selected.configuredRootFolderId,
        });
    }
    const asset = await new FileAssetRepository(trx).upsertByPath({
      path: live.source.absolutePath,
      sizeBytes: identity.sizeBytes,
      mtime: identity.mtime,
      deviceId: identity.deviceId,
      inode: identity.inode,
      linkCount: identity.linkCount,
    });
    if (input.domain === "movie") {
      if (!live.selected.editionId) throw refused();
      await new MovieRepository(trx).attachFile(live.selected.editionId, asset.id);
      await new MovieRepresentationRepository(trx).attachFile(representationId, asset.id);
    } else {
      await new SeriesRepository(trx).mapFileToEpisodes(asset.id, [input.identityId]);
      await new EpisodeRepresentationRepository(trx).attachFile(representationId, asset.id);
    }
    const final = await sourceContentSnapshot(live.source.absolutePath, live.content.identity);
    if (final.sha256 !== input.expectedSourceContentSha256 || !(await options.verify()))
      throw refused();
    await new OwnershipGraph(trx).ingestLibraryFile(asset.id, live.source.absolutePath, identity);
    await new EventLog(trx).append("representation.published", {
      resourceRef: `${input.domain}:${input.identityId}`,
      ...(input.correlationId ? { correlationId: input.correlationId } : {}),
      payload: {
        slot: input.slotKey,
        label: slot.label || slot.key,
        source: "existing-registration",
        mediaBytesMutated: false,
      },
    });
    // This transaction has no filesystem executor: the file keeps its path, bytes and links.
    return {
      status: "imported" as const,
      reason: null,
      fileAssetId: asset.id,
      targetPath: path.resolve(live.source.absolutePath),
      mediaBytesMutated: false as const,
    };
  });
}
