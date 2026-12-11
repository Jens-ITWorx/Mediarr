import { applicationMessage } from "@mediarr/contracts/api-messages";
import type { SecretBox } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { Outbox } from "@mediarr/jobs";
import { isWithin } from "@mediarr/workbench";
import path from "node:path";
import { adultFileAssetIds } from "./adultScope.js";
import { openSettings } from "./secret-fields.js";

/**
 * Repair for the "not listed by the media server" drift class (TODO 339/340): ask the server to
 * rescan specific Mediarr files through the same durable, guarded outbox the post-import refresh
 * uses. One implementation shared by the legacy drift-refresh endpoint and the generic Integrity
 * repair executor's `media-server.not-listed` finding class.
 */

export const MEDIA_SERVER_REFRESH_OP = "integrations.mediaserver.refresh";

export interface MediaServerRefreshEvidence {
  integration: { id: string; kind: string; name: string };
  /** de-duplicated, in request order (internal host paths; never returned by an API) */
  paths: string[];
  assets: { id: string; path: string }[];
}

/**
 * Read-only. Only present library files are accepted, and only for an enabled Plex/Jellyfin/Emby
 * server that sees Mediarr's own paths (a mapped server would be sent paths it cannot resolve).
 *
 * `hideAdult` (callers outside the adult privacy scope): files under the adult root or bound to an
 * adult item count as not present, so a guessed adult path is answered exactly like a path that does
 * not exist and cannot reveal where the adult library lives.
 */
export async function reviewMediaServerRefresh(
  db: Db,
  cipher: SecretBox | undefined,
  integrationId: string,
  paths: readonly string[],
  options: { hideAdult?: { adultRoots: readonly string[] } } = {}
): Promise<MediaServerRefreshEvidence> {
  const row = await db
    .selectFrom("integrations")
    .selectAll()
    .where("id", "=", integrationId)
    .executeTakeFirst();
  if (!row) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.integration_not_found_d800a7382e", { apiValue0: `${integrationId}` }), 404);
  if (!["plex", "jellyfin", "emby"].includes(row.kind) || row.enabled !== 1)
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.choose_an_enabled_plex_jellyfin_f74dd25113"),
      400
    );
  const settings = openSettings(row.settings, cipher) as { pathMappings?: unknown };
  if (Array.isArray(settings.pathMappings) && settings.pathMappings.length > 0)
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.this_server_sees_the_library_91f08b968d"),
      400
    );
  const unique = [...new Set(paths)];
  let present = await db
    .selectFrom("file_assets")
    .select(["id", "path"])
    .where("path", "in", unique)
    .where("missing_since", "is", null)
    .execute();
  if (options.hideAdult) {
    const adultRoots = options.hideAdult.adultRoots.map((root) => path.resolve(root));
    const adultFiles = await adultFileAssetIds(db);
    present = present.filter(
      (asset) =>
        !adultFiles.has(asset.id) &&
        !adultRoots.some((root) => isWithin(root, path.resolve(asset.path)))
    );
  }
  if (present.length !== unique.length)
    throw new AppError(
      ErrorCode.CONFLICT,
      applicationMessage("apiMessage.some_files_are_no_longer_f394eeebcf"),
      409
    );
  const byPath = new Map(present.map((asset) => [asset.path, asset.id]));
  return {
    integration: { id: row.id, kind: row.kind, name: row.name },
    paths: unique,
    assets: unique.map((p) => ({ id: byPath.get(p)!, path: p })),
  };
}

/** The one effect: a durable outbox delivery, re-authorized by the outbox at dispatch time. */
export async function enqueueMediaServerRefresh(
  outbox: Pick<Outbox, "enqueue">,
  integrationId: string,
  paths: string[],
  dedupeKey?: string
): Promise<string> {
  return outbox.enqueue(
    "mediaserver.refresh",
    { integrationId, paths },
    dedupeKey ? { dedupeKey } : {}
  );
}
