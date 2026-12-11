import { sql, type Db } from "@mediarr/database";
import { musicDiskSizeSql } from "@mediarr/domain";

type DiskSizeScope =
  | "artist"
  | "album"
  | "author"
  | "work"
  | "audiobookEdition"
  | "audiobookWork"
  | "comicSeries"
  | "podcastShow"
  | "creator"
  | "game";

/** Correlated read-only totals over canonical mappings, deduplicated by FileAsset id. */
export function libraryDiskSizeSql(
  scope: DiskSizeScope,
  identityRef: "media_identities.id" | "g.identity_id"
) {
  // SQL sources are internal constants, never identifiers supplied by an HTTP query.
  if (identityRef !== "media_identities.id" && identityRef !== "g.identity_id")
    throw new Error("Unsupported disk-size identity source");
  if (scope === "artist" || scope === "album")
    return musicDiskSizeSql("media_identities.id", scope);
  const owner = identityRef === "g.identity_id" ? sql`g.identity_id` : sql`media_identities.id`;
  let membership;
  switch (scope) {
    case "author":
    case "work":
      membership = sql`select disk_mapping.file_asset_id from edition_format_assets as disk_mapping
        join book_editions as disk_edition on disk_edition.id = disk_mapping.edition_id
        join works as disk_work on disk_work.identity_id = disk_edition.work_identity_id
        where ${
          scope === "author"
            ? sql`disk_work.author_identity_id = ${owner}`
            : sql`disk_work.identity_id = ${owner}`
        }`;
      break;
    case "audiobookEdition":
    case "audiobookWork":
      membership = sql`select disk_part.file_asset_id from audiobook_parts as disk_part
        join audiobook_representations as disk_rep on disk_rep.id = disk_part.representation_id
        join audiobook_editions as disk_edition on disk_edition.identity_id = disk_rep.edition_identity_id
        where ${
          scope === "audiobookEdition"
            ? sql`disk_edition.identity_id = ${owner}`
            : sql`disk_edition.work_identity_id = ${owner}`
        }`;
      break;
    case "comicSeries":
      membership = sql`select disk_item.file_asset_id from comic_issues as disk_item
        where disk_item.series_identity_id = ${owner}`;
      break;
    case "podcastShow":
      membership = sql`select disk_item.file_asset_id from podcast_episodes as disk_item
        where disk_item.show_identity_id = ${owner}`;
      break;
    case "creator":
      membership = sql`select disk_item.file_asset_id from creator_media as disk_item
        where disk_item.creator_identity_id = ${owner}`;
      break;
    case "game":
      membership = sql`select disk_item.file_asset_id from game_editions as disk_item
        where disk_item.game_identity_id = ${owner}`;
      break;
  }
  // Podcast/Creator bytes use safe JS integers. A floating accumulator avoids SQLite
  // integer overflow even for corrupt rows; unsafe inputs or totals remain unknown.
  if (scope === "podcastShow" || scope === "creator")
    return sql<number | null>`(select case
    when count(*) <> count(disk_file.size_bytes) or min(disk_file.size_bytes) < 0
      or sum(case when disk_file.size_bytes <> cast(disk_file.size_bytes as bigint) then 1 else 0 end) > 0
      or max(disk_file.size_bytes) > cast(${Number.MAX_SAFE_INTEGER} as bigint)
      or sum(disk_file.size_bytes * 1.0) > cast(${Number.MAX_SAFE_INTEGER} as bigint) then null
    else coalesce(sum(disk_file.size_bytes * 1.0), 0) end
    from file_assets as disk_file
    where disk_file.missing_since is null and disk_file.id in (${membership}))`;
  const files = sql<number | null>`(select case
    when count(*) <> count(disk_file.size_bytes) or min(disk_file.size_bytes) < 0 then null
    else coalesce(sum(disk_file.size_bytes), 0) end
    from file_assets as disk_file
    where disk_file.missing_since is null and disk_file.id in (${membership}))`;
  if (scope !== "game") return files;
  const directoryPath = sql`lower(rtrim(replace(disk_location.directory_path, ${"\\"}, '/'), '/'))`;
  const otherPath = sql`lower(rtrim(replace(disk_other.directory_path, ${"\\"}, '/'), '/'))`;
  const filePath = sql`lower(rtrim(replace(disk_member.path, ${"\\"}, '/'), '/'))`;
  const within = (child: ReturnType<typeof sql>, parent: ReturnType<typeof sql>) =>
    sql`(${child} = ${parent} or substr(${child}, 1, length(${parent}) + 1) = (${parent} || '/'))`;
  const ambiguousPath = (value: ReturnType<typeof sql>) => sql`(
    (${value} || '/') like '%/./%' or (${value} || '/') like '%/../%'
    or ${value} like '%//%'
    or not (substr(${value}, 1, 1) = '/' or substr(${value}, 2, 2) = ':/' or ${value} = '')
  )`;
  // The importer writes exclusive locations, but the schema does not enforce exclusivity
  // or prevent overlapping editions. Without per-directory member evidence, overlap is unknown.
  const overlap = sql<boolean>`exists (
    select 1 from game_editions as disk_location
    where disk_location.game_identity_id = ${owner} and disk_location.directory_path is not null
      and (disk_location.file_asset_id is not null or disk_location.directory_path = ''
        or ${ambiguousPath(directoryPath)}
        or exists (
          select 1 from game_editions as disk_other
          where disk_other.game_identity_id = ${owner} and disk_other.directory_path is not null
            and disk_other.directory_path <> disk_location.directory_path
            and (${within(otherPath, directoryPath)} or ${within(directoryPath, otherPath)})
        ) or exists (
          select 1 from file_assets as disk_member
          where disk_member.missing_since is null and disk_member.id in (${membership})
            and (${ambiguousPath(filePath)} or ${within(filePath, directoryPath)})
        )
      )
  )`;
  // Directory inventory has no FileAsset; repeated paths represent one location.
  // Conflicting observations and any unknown observation cannot prove a byte total.
  const directories = sql<number | null>`(select case
    when count(*) <> count(disk_directory.bytes) then null
    else coalesce(sum(disk_directory.bytes), 0) end
    from (select directory_path, case
      when count(*) <> count(directory_size_bytes) or min(directory_size_bytes) < 0
        or min(directory_size_bytes) <> max(directory_size_bytes) then null
      else max(directory_size_bytes) end as bytes
      from game_editions where game_identity_id = ${owner} and directory_path is not null
      group by directory_path) as disk_directory)`;
  return sql<number | null>`(case when ${overlap} then null else ${files} + ${directories} end)`;
}

export async function libraryDiskSizes(db: Db, scope: DiskSizeScope, ids: string[]) {
  const sizes = new Map<string, number | null>();
  // Keep bind counts bounded for full-array library endpoints.
  const unique = [...new Set(ids)];
  for (let offset = 0; offset < unique.length; offset += 500) {
    const rows = await db
      .selectFrom("media_identities")
      .select(["id", libraryDiskSizeSql(scope, "media_identities.id").as("sizeBytes")])
      .where("id", "in", unique.slice(offset, offset + 500))
      .execute();
    for (const row of rows)
      sizes.set(row.id, row.sizeBytes === null ? null : Number(row.sizeBytes));
  }
  return sizes;
}
