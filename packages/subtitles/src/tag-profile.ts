import { sql, type Db } from "@mediarr/database";

export const TAG_PROFILE_SETTING = "subtitles.tagProfile";

export interface TagProfileSetting {
  tagId: number;
  profileId: string;
}

export function parseTagProfileSetting(value: string): TagProfileSetting | null {
  if (typeof value !== "string" || value.length > 1024) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Object.keys(parsed).length !== 2 ||
      !("tagId" in parsed) ||
      !("profileId" in parsed)
    )
      return null;
    const { tagId, profileId } = parsed;
    if (
      typeof tagId !== "number" ||
      !Number.isSafeInteger(tagId) ||
      tagId <= 0 ||
      typeof profileId !== "string" ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(profileId)
    )
      return null;
    return { tagId, profileId };
  } catch {
    return null;
  }
}

/** Match only one canonical movie or episode. Legacy and representation links can
 * describe the same item. Count distinct owners before filtering by the tag so
 * a tagged row cannot hide a conflicting untagged binding. */
export async function subtitleTagMatch(
  db: Db,
  fileId: string,
  tagId: number
): Promise<"match" | "none" | "unsafe"> {
  const { rows } = await sql<{ tagged: number; private_file: number }>`
    with owners as (
      select 'movie:' || m.identity_id as resource_ref, m.identity_id as item_id
      from movie_edition_files f
      join movie_editions e on e.id = f.edition_id
      join movies m on m.identity_id = e.movie_identity_id
      where f.file_asset_id = ${fileId}
      union
      select 'movie:' || m.identity_id, m.identity_id
      from movie_representation_files f
      join movie_representations r on r.id = f.representation_id
      join movie_editions e on e.id = r.edition_id
      join movies m on m.identity_id = e.movie_identity_id
      where f.file_asset_id = ${fileId}
      union
      select 'series:' || s.identity_id, e.identity_id
      from episode_file_mappings f
      join episodes e on e.identity_id = f.episode_identity_id
      join series s on s.identity_id = e.series_identity_id
      where f.file_asset_id = ${fileId}
      union
      select 'series:' || s.identity_id, e.identity_id
      from episode_representation_files f
      join episode_representations r on r.id = f.representation_id
      join episodes e on e.identity_id = r.episode_identity_id
      join series s on s.identity_id = e.series_identity_id
      where f.file_asset_id = ${fileId}
    )
    select case when t.id is null then 0 else 1 end as tagged,
      case when exists (select 1 from adult_scenes where file_asset_id = ${fileId})
        then 1 else 0 end as private_file
    from owners o
    left join resource_tags rt on rt.resource_ref = o.resource_ref and rt.tag_id = ${tagId}
    left join compat_tags t on t.id = rt.tag_id
    limit 2
  `.execute(db);
  if (rows.length !== 1 || rows[0]!.private_file) return "unsafe";
  return rows[0]!.tagged ? "match" : "none";
}
