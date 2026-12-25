import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { caseFoldKey, DEFAULT_TEMPLATES } from "@mediarr/naming";
import { musicRenameBindingSchema } from "@mediarr/storage";
import { musicOrganizationTarget } from "./musicRename.js";
import { MUSIC_NAMING_SETTING_KEYS, musicDiscNaming, type MusicNamingTemplateKey } from "./musicDiscFolders.js";
import type { Runtime } from "./runtime.js";
import type { RenamePreviewRow } from "./renamePreview.js";

const MAX_MEMBERS = 10000;
const CHUNK = 250;
const MAX_BYTES = 32 * 1024 * 1024;
const id = z.string().uuid();
const display = z
  .string()
  .trim()
  .min(1)
  .max(1000)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]+$/);
const filePath = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]+$/);
const trackSchema = z.object({
  artist: display,
  album: display,
  edition: display.nullable(),
  year: z.number().int().min(1).max(9999).nullable(),
  disc: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  track: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  title: display,
});
const held = () =>
  new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.complete_music_organization_scope_could_3fe40dde73"),
    409
  );
const key = (value: string) => caseFoldKey(path.posix.normalize(value.replace(/\\/g, "/")));
function text(db: Db, column: string, maximum: number) {
  const ref = sql.ref(column);
  const bytes = isPostgresDb(db) ? sql`octet_length(${ref})` : sql`length(cast(${ref} as blob))`;
  return sql<string | null>`case when ${bytes} <= ${maximum} then ${ref} else null end`;
}
function number(column: string) {
  const ref = sql.ref(column);
  return sql<
    number | null
  >`case when ${ref} >= 0 and ${ref} <= cast(${Number.MAX_SAFE_INTEGER} as bigint) then ${ref} else null end`;
}
export interface MusicOrganizationScope {
  resourceRef: string;
  ids: string[];
  revision: string;
  targets: Map<string, Set<string>>;
  sources: Map<string, Set<string>>;
}
function index(map: Map<string, Set<string>>, target: string, memberId: string) {
  const group = map.get(key(target)) ?? new Set<string>();
  group.add(memberId);
  map.set(key(target), group);
}

/** Complete bounded SQL collision projection. Never stats or reads unselected media bytes. */
export async function readMusicOrganizationScope(
  db: Db,
  runtime: Pick<Runtime, "workbench">,
  resourceRef: string
): Promise<MusicOrganizationScope> {
  if (!resourceRef.startsWith("album:") || !id.safeParse(resourceRef.slice(6)).success)
    throw held();
  const albumId = resourceRef.slice(6);
  if (
    !(await db
      .selectFrom("album_groups")
      .select("identity_id")
      .where("identity_id", "=", albumId)
      .executeTakeFirst())
  )
    throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_album_was_not_found_bfc8a2bdf1"), 404);
  const roots = runtime.workbench.roots().filter((root) => root.id === "library:music");
  const parsedRoot =
    roots.length === 1 ? musicRenameBindingSchema.shape.root.safeParse(roots[0]) : null;
  if (!parsedRoot?.success) throw held();
  const root = parsedRoot.data;
  const membership = db
    .selectFrom("track_file_mappings as membership_mapping")
    .innerJoin("tracks as membership_track", "membership_track.id", "membership_mapping.track_id")
    .innerJoin(
      "album_editions as membership_edition",
      "membership_edition.id",
      "membership_track.album_edition_id"
    )
    .select("membership_mapping.file_asset_id")
    .where("membership_edition.album_group_identity_id", "=", albumId)
    .union(
      db
        .selectFrom("music_file_assignments")
        .select("file_asset_id")
        .where("album_identity_id", "=", albumId)
    );
  const members = await db
    .selectFrom(membership.as("members"))
    .select(text(db, "members.file_asset_id", 36).as("id"))
    .orderBy("file_asset_id")
    .limit(MAX_MEMBERS + 1)
    .execute();
  if (members.length > MAX_MEMBERS || members.some((row) => !id.safeParse(row.id).success))
    throw held();
  const ids = members.map((row) => row.id!);
  const templates: Record<MusicNamingTemplateKey, string> = {
    artistFolder: DEFAULT_TEMPLATES.artistFolder,
    albumFolder: DEFAULT_TEMPLATES.albumFolder,
    trackFile: DEFAULT_TEMPLATES.trackFile,
    multiDiscTrackFile: DEFAULT_TEMPLATES.multiDiscTrackFile,
  };
  for (const row of await db
    .selectFrom("app_settings")
    .select(["key", text(db, "value", 4000).as("value")])
    .where("key", "in", MUSIC_NAMING_SETTING_KEYS)
    .execute()) {
    const value = display.safeParse(row.value);
    if (!value.success) throw held();
    const name = row.key.slice("naming.".length) as keyof typeof templates;
    templates[name] = value.data;
  }
  const targets = new Map<string, Set<string>>(),
    sources = new Map<string, Set<string>>();
  const hash = createHash("sha256");
  let bytes = 0,
    rowsSeen = 0;
  const absorb = (value: unknown) => {
    const encoded = JSON.stringify(value);
    bytes += Buffer.byteLength(encoded, "utf8");
    if (bytes > MAX_BYTES) throw held();
    hash.update(encoded).update("\n");
  };
  absorb({ version: 1, resourceRef, root, templates, ids });
  for (let offset = 0; offset < ids.length; offset += CHUNK) {
    const chunk = ids.slice(offset, offset + CHUNK);
    const rows = await db
      .selectFrom("file_assets as f")
      .leftJoin("track_file_mappings as m", (join) =>
        join.onRef("m.file_asset_id", "=", "f.id").on(
          "m.track_id",
          "=",
          sql<string>`(select first_mapping.track_id from track_file_mappings as first_mapping
          where first_mapping.file_asset_id = f.id order by first_mapping.track_id limit 1)`
        )
      )
      .leftJoin("tracks as t", "t.id", "m.track_id")
      .leftJoin("album_editions as e", "e.id", "t.album_edition_id")
      .leftJoin("album_groups as a", "a.identity_id", "e.album_group_identity_id")
      .leftJoin("artists as artist", "artist.identity_id", "a.artist_identity_id")
      .select([
        text(db, "f.id", 36).as("id"),
        text(db, "f.path", 8192).as("path"),
        text(db, "f.updated_at", 40).as("updatedAt"),
        text(db, "f.mtime", 40).as("mtime"),
        number("f.size_bytes").as("size"),
        text(db, "f.device_id", 64).as("device"),
        text(db, "f.inode", 64).as("inode"),
        sql<number>`case when f.missing_since is null then 0 else 1 end`.as("missing"),
        text(db, "m.track_id", 36).as("trackId"),
        text(db, "t.album_edition_id", 36).as("editionId"),
        text(db, "e.album_group_identity_id", 36).as("albumId"),
        text(db, "a.artist_identity_id", 36).as("artistId"),
        text(db, "artist.name", 4000).as("artist"),
        text(db, "a.title", 4000).as("album"),
        text(db, "e.name", 4000).as("edition"),
        sql<number>`case when e.name is null then 1 else 0 end`.as("editionNull"),
        number("a.release_year").as("year"),
        sql<number>`case when a.release_year is null then 1 else 0 end`.as("yearNull"),
        number("t.disc_number").as("disc"),
        number("e.disc_count").as("discCount"),
        text(db, "e.media_formats", 64000).as("mediaFormats"),
        number("t.track_number").as("track"),
        text(db, "t.title", 4000).as("title"),
        sql<
          number | string
        >`(select count(*) from (select 1 from track_file_mappings as count_mapping
          where count_mapping.file_asset_id = f.id limit 2) as limited_mapping)`.as("mappingCount"),
      ])
      .where("f.id", "in", chunk)
      .orderBy("f.id")
      .orderBy("m.track_id")
      .limit(CHUNK + 1)
      .execute();
    rowsSeen += rows.length;
    if (rowsSeen > MAX_MEMBERS || new Set(rows.map((row) => row.id)).size !== chunk.length)
      throw held();
    for (const row of rows) {
      if (!row.id || !filePath.safeParse(row.path).success) throw held();
      absorb(row);
      index(sources, row.path!, row.id);
      // Detached/multi-track assets have no single target; current-path occupancy still participates.
      if (Number(row.mappingCount) !== 1 || row.albumId !== albumId) continue;
      if (
        !id.safeParse(row.trackId).success ||
        !id.safeParse(row.editionId).success ||
        !id.safeParse(row.artistId).success ||
        (!row.yearNull && row.year === null) ||
        (!row.editionNull && row.edition === null)
      )
        throw held();
      const track = trackSchema.safeParse({
        artist: row.artist,
        album: row.album,
        edition: row.editionNull ? null : row.edition,
        year: row.yearNull ? null : row.year,
        disc: row.disc,
        track: row.track,
        title: row.title,
      });
      if (!track.success) throw held();
      const relative = musicOrganizationTarget(root.path, templates, {
        ...track.data,
        ...musicDiscNaming(row.discCount, row.mediaFormats, track.data.disc),
        extension: path.extname(row.path!),
      });
      const target = path.resolve(root.path, relative);
      if (!filePath.safeParse(target).success) throw held();
      absorb({ target });
      index(targets, target, row.id);
    }
  }
  return { resourceRef, ids, revision: hash.digest("hex"), sources, targets };
}
export function applyMusicOrganizationCollisions(
  scope: MusicOrganizationScope,
  rows: RenamePreviewRow[]
) {
  for (const row of rows) {
    if (!row.proposedPath) continue;
    const target = key(row.proposedPath);
    if (
      [...(scope.targets.get(target) ?? [])].some((id) => id !== row.fileAssetId) &&
      !row.warnings.includes("Multiple files would resolve to the same target path.")
    )
      row.warnings.push("Multiple files would resolve to the same target path.");
    if (
      [...(scope.sources.get(target) ?? [])].some((id) => id !== row.fileAssetId) &&
      !row.warnings.includes(
        "The proposed target is currently occupied by another mapped media file."
      )
    )
      row.warnings.push("The proposed target is currently occupied by another mapped media file.");
    if (row.warnings.length) row.status = "needs_review";
  }
}
