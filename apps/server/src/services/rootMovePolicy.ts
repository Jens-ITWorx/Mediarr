import path from "node:path";
import { VideoRootPolicyRefusal } from "./videoRootPolicyError.js";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import type { VideoRootPolicyView } from "@mediarr/contracts/video-root-policy";
import { isPostgresDb, type Db } from "@mediarr/database";
import {
  RepresentationProfileRepository,
  RootFolderRepository,
  readVideoRootOverrides,
  resolveVideoRoots,
} from "@mediarr/domain";
import { rootMoveDomain } from "./rootMove.js";
import type { Runtime } from "./runtime.js";

/** Presentation only. Server-observed pending tokens never leave this read-only snapshot. */
export async function readRootMovePolicy(
  db: Db,
  runtime: Pick<Runtime, "libraryRoots">,
  resourceRef: string
): Promise<VideoRootPolicyView> {
  const work = async (connection: Db): Promise<VideoRootPolicyView> => {
    const domain = rootMoveDomain(resourceRef);
    if (!domain)
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.media_item_was_not_found_1d3df33f4d"),
        404
      );
    const id = resourceRef.slice(domain.length + 1);
    const item = await connection
      .selectFrom(domain === "movie" ? "movies" : "series")
      .select("representation_profile_id")
      .where("identity_id", "=", id)
      .executeTakeFirst();
    if (!item)
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.media_item_was_not_found_1d3df33f4d"),
        404
      );
    const repository = new RepresentationProfileRepository(connection);
    const profile =
      item.representation_profile_id === null
        ? await repository.defaultFor(domain)
        : await repository.get(item.representation_profile_id);
    const placement =
      (
        await connection
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", "representation.placement")
          .executeTakeFirst()
      )?.value === "merged"
        ? "merged"
        : "split";
    if (!profile) return { resourceRef, domain, placement, profile: null, slots: [] };
    const overrides = await readVideoRootOverrides(connection, { domain, id });
    const pending = overrides.filter((row) => row.pending_move_token !== null);
    const tokens = new Set(pending.map((row) => row.pending_move_token));
    if (tokens.size > 1) throw new VideoRootPolicyRefusal("VIDEO_ROOT_MOVE_PENDING");
    const folders = await new RootFolderRepository(connection).list(domain);
    const fallback = folders.filter(
      (root) => path.resolve(root.path) === path.resolve(runtime.libraryRoots[domain])
    );
    const fallbackId = fallback.length === 1 ? fallback[0]!.id : null;
    const slots: VideoRootPolicyView["slots"] = [];
    for (const slot of profile.slots) {
      const roots = await resolveVideoRoots(
        connection,
        { domain, id },
        profile,
        slot.key,
        placement,
        pending[0]?.pending_move_token ?? undefined
      );
      const own = overrides.find((row) => row.slot_key === slot.key);
      const inherited = placement === "merged" ? profile.slots[0]!.rootFolderId : slot.rootFolderId;
      slots.push({
        key: slot.key,
        label: slot.label,
        revision: roots.overrideRevision,
        overrideRootFolderId: own?.root_folder_id ?? null,
        inheritedRootFolderId: inherited ?? fallbackId,
        effectiveRootFolderId: roots.placementRootFolderId ?? fallbackId,
        source: roots.source,
        pending: pending.length > 0,
        editable:
          pending.length === 0 && (placement !== "merged" || slot.key === profile.slots[0]!.key),
      });
    }
    return {
      resourceRef,
      domain,
      placement,
      profile: { id: profile.id, name: profile.name, revision: profile.updatedAt },
      slots,
    };
  };
  if (db.isTransaction) return work(db);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(work);
}
