import { sql, type Db } from "@mediarr/database";

/** Separate FileAsset sets prevent multi-episode packs from being summed once per episode. */
export async function seriesDiskSizes(db: Db, seriesId: string) {
  const { rows } = await sql<{ scope: string; owner: string; bytes: number | null }>`
    with membership as (
      select e.identity_id as episode_id, e.season_number, m.file_asset_id
      from episodes e join episode_file_mappings m on m.episode_identity_id = e.identity_id
      where e.series_identity_id = ${seriesId}
      union
      select e.identity_id as episode_id, e.season_number, m.file_asset_id
      from episodes e join episode_representations r on r.episode_identity_id = e.identity_id
      join episode_representation_files m on m.representation_id = r.id
      where e.series_identity_id = ${seriesId}
    ), owners as (
      select 'series' as scope, ${seriesId} as owner, file_asset_id from membership
      union
      select 'season' as scope, cast(season_number as text) as owner, file_asset_id from membership
      union
      select 'episode' as scope, episode_id as owner, file_asset_id from membership
    )
    select owners.scope, owners.owner, case
      when count(*) <> count(f.size_bytes) or min(f.size_bytes) < 0
        or sum(case when f.size_bytes <> cast(f.size_bytes as bigint) then 1 else 0 end) > 0
        or max(f.size_bytes) > cast(${Number.MAX_SAFE_INTEGER} as bigint)
        or sum(f.size_bytes * 1.0) > cast(${Number.MAX_SAFE_INTEGER} as bigint) then null
      else sum(f.size_bytes * 1.0) end as bytes
    from owners join file_assets f on f.id = owners.file_asset_id
    where f.missing_since is null
    group by owners.scope, owners.owner
  `.execute(db);
  const total = rows.find((r) => r.scope === "series");
  const value = (row: (typeof rows)[number]) => (row.bytes === null ? null : Number(row.bytes));
  return {
    total: total ? value(total) : 0,
    seasons: new Map(
      rows.filter((r) => r.scope === "season").map((r) => [Number(r.owner), value(r)])
    ),
    episodes: new Map(rows.filter((r) => r.scope === "episode").map((r) => [r.owner, value(r)])),
  };
}
