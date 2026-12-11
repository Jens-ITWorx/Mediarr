import { applicationMessage } from "@mediarr/contracts/api-messages";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import { adultItemRef, parseAdultItemRef } from "@mediarr/adult";
import type { RegisteredRoot } from "@mediarr/storage";
import type { Runtime } from "./runtime.js";
import { ADULT_ROOT_ID } from "./adultScope.js";

/**
 * Adult scene/movie rename (adult slice 6) on the shared rename preview/evidence/operations
 * pipeline. Like musicRename.ts this module isolates the domain-specific canonical-owner proof and
 * the deterministic bindings; the movie/series binding output is never touched by it.
 */

/**
 * File-owning tables of every non-video media domain. The movie/series rename binding proof walks
 * this exact list (order is part of that proof's behavior); the adult proof walks it without
 * `adult_scenes`, which is its own canonical owner.
 */
export const RENAME_OTHER_DOMAIN_FILE_TABLES = [
  "track_file_mappings",
  "music_file_assignments",
  "music_representation_files",
  "edition_format_assets",
  "audiobook_parts",
  "comic_issues",
  "periodical_issues",
  "podcast_episodes",
  "creator_media",
  "manga_chapters",
  "game_editions",
  "videos",
  "course_lessons",
  "adult_scenes",
] as const;

const VIDEO_FILE_TABLES = [
  "movie_edition_files",
  "episode_file_mappings",
  "movie_representation_files",
  "episode_representation_files",
] as const;

function adultRenameConflict(message: ConstructorParameters<typeof AppError>[1]): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}

export const isAdultRenameRef = (ref: string): boolean => parseAdultItemRef(ref) !== null;

/** Exactly one reviewed adult library root (`library:adult`, domain `adult`). */
export function adultRenameRoot(runtime?: Partial<Pick<Runtime, "workbench">>): RegisteredRoot {
  const roots =
    runtime?.workbench
      ?.roots()
      .filter(
        (root) => root.id === ADULT_ROOT_ID && root.kind === "library" && root.domain === "adult"
      ) ?? [];
  if (roots.length !== 1) adultRenameConflict(applicationMessage("apiMessage.the_adult_library_root_must_676026c60d"));
  return roots[0]!;
}

/**
 * Deterministic canonical bindings for one adult file. Columns the monitor toggle and the wanted
 * sweep write (monitored, wanted, last_search_at, last_error, updated_at) are deliberately absent,
 * so routine catalogue bookkeeping never invalidates a reviewed rename.
 */
export async function readAdultRenameBindings(
  db: Db,
  fileId: string,
  resourceRef: string,
  runtime?: Partial<Pick<Runtime, "workbench">>
): Promise<string> {
  const ref = parseAdultItemRef(resourceRef);
  if (!ref || adultItemRef(ref.kind, ref.identityId) !== resourceRef)
    adultRenameConflict(applicationMessage("apiMessage.the_adult_item_reference_is_bd27ed1465"));
  const root = adultRenameRoot(runtime);
  const owners = await db
    .selectFrom("adult_scenes")
    .select([
      "identity_id",
      "content_kind",
      "title",
      "studio_identity_id",
      "release_date",
      "code",
      "file_asset_id",
    ])
    .where("file_asset_id", "=", fileId)
    .orderBy("identity_id")
    .limit(2)
    .execute();
  const item = owners[0];
  if (
    owners.length !== 1 ||
    !item ||
    item.identity_id !== ref.identityId ||
    item.content_kind !== ref.kind
  )
    adultRenameConflict(applicationMessage("apiMessage.the_file_has_missing_or_65f7820421"));
  for (const table of VIDEO_FILE_TABLES) {
    if (
      await db
        .selectFrom(table)
        .select("file_asset_id")
        .where("file_asset_id", "=", fileId)
        .limit(1)
        .executeTakeFirst()
    )
      adultRenameConflict(applicationMessage("apiMessage.another_media_domain_owns_this_d793295a47"));
  }
  for (const table of RENAME_OTHER_DOMAIN_FILE_TABLES) {
    if (table === "adult_scenes") continue;
    if (
      await db
        .selectFrom(table)
        .select("file_asset_id")
        .where("file_asset_id", "=", fileId)
        .limit(1)
        .executeTakeFirst()
    )
      adultRenameConflict(applicationMessage("apiMessage.another_media_domain_owns_this_d793295a47"));
  }
  const identity = await db
    .selectFrom("media_identities")
    .select("kind")
    .where("id", "=", item.identity_id)
    .executeTakeFirst();
  if (
    !identity ||
    identity.kind !== `adult-${item.content_kind}` ||
    identity.kind !== `adult-${ref.kind}`
  )
    adultRenameConflict(applicationMessage("apiMessage.the_adult_item_identity_does_ff791a4a91"));
  const studio = item.studio_identity_id
    ? ((await db
        .selectFrom("adult_studios")
        .select(["identity_id", "name", "parent_identity_id"])
        .where("identity_id", "=", item.studio_identity_id)
        .executeTakeFirst()) ?? null)
    : null;
  const performers = await db
    .selectFrom("adult_scene_performers as sp")
    .innerJoin("adult_performers as p", "p.identity_id", "sp.performer_identity_id")
    .select(["sp.performer_identity_id", "p.name", "sp.as_name"])
    .where("sp.scene_identity_id", "=", item.identity_id)
    .orderBy("sp.performer_identity_id")
    .execute();
  const naming = await db
    .selectFrom("app_settings")
    .select(["key", "value"])
    .where("key", "like", "naming.%")
    .orderBy("key")
    .execute();
  const artifacts = await db
    .selectFrom("subtitle_artifacts")
    .selectAll()
    .where("media_file_asset_id", "=", fileId)
    .orderBy("id")
    .execute();
  return JSON.stringify({
    kind: "adult",
    version: 1,
    item: {
      identity_id: item.identity_id,
      content_kind: item.content_kind,
      title: item.title,
      studio_identity_id: item.studio_identity_id,
      release_date: item.release_date,
      code: item.code,
      file_asset_id: item.file_asset_id,
    },
    identityKind: identity.kind,
    studio: studio
      ? {
          identity_id: studio.identity_id,
          name: studio.name,
          parent_identity_id: studio.parent_identity_id,
        }
      : null,
    performers: performers.map((performer) => ({
      performer_identity_id: performer.performer_identity_id,
      name: performer.name,
      as_name: performer.as_name,
    })),
    root: { id: root.id, domain: root.domain ?? null, path: root.path },
    naming,
    artifacts,
  });
}

// Completed physical moves reconcile ownership, not a now-obsolete title, studio or template.
const adultOwnershipSchema = z.object({
  kind: z.literal("adult"),
  version: z.literal(1),
  item: z.object({
    identity_id: z.string(),
    content_kind: z.enum(["scene", "movie"]),
    file_asset_id: z.string(),
  }),
  root: z.object({ id: z.string(), path: z.string() }),
  artifacts: z.array(
    z.object({
      id: z.string(),
      media_file_asset_id: z.string(),
      path: z.string().nullable(),
      kind: z.string(),
      superseded_at: z.string().nullable(),
    })
  ),
});

export function adultRenameOwnershipBindings(bindings: string): string {
  return JSON.stringify(adultOwnershipSchema.parse(JSON.parse(bindings)));
}
