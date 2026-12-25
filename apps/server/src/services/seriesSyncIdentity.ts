import { nowIso, type Db } from "@mediarr/database";
import {
  EpisodeOrderNeedsReviewError,
  withRepresentationWrite,
} from "@mediarr/domain";
import { MetadataNoMatchError, type TmdbEpisodeSummary, type TmdbSeriesStructure } from "@mediarr/metadata";
import { looseEpisodeTitleKey } from "./sonarrProviderLinks.js";

function review(reason: string): never {
  throw new EpisodeOrderNeedsReviewError([reason]);
}

async function readWeakCrossReferences(db: Db, seriesId: string, tmdbId: string) {
  const aliases = await db
    .selectFrom("external_aliases")
    .select(["id", "provider", "value", "confidence", "verified_at"])
    .where("identity_id", "=", seriesId)
    .where("namespace", "=", "series")
    .where("provider", "in", ["tmdb", "tvdb"])
    .orderBy("provider")
    .limit(3)
    .execute();
  const tmdb = aliases.find((alias) => alias.provider === "tmdb");
  if (!tmdb || tmdb.value !== tmdbId) return review("series-provider-identity-changed");
  if (tmdb.confidence >= 0.9) return null;
  const tvdb = aliases.find((alias) => alias.provider === "tvdb");
  if (
    aliases.length !== 2 ||
    !tmdb.verified_at ||
    !tvdb?.verified_at ||
    tvdb.confidence < 0.9 ||
    ![tmdb.value, tvdb.value].every((id) => /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)))
  ) {
    return review("series-provider-identity-unverified");
  }
  const competing = await db
    .selectFrom("external_aliases")
    .select("id")
    .where("identity_id", "!=", seriesId)
    .where("namespace", "=", "series")
    .where((eb) =>
      eb.or([
        eb.and([eb("provider", "=", "tmdb"), eb("value", "=", tmdb.value)]),
        eb.and([eb("provider", "=", "tvdb"), eb("value", "=", tvdb.value)]),
      ])
    )
    .executeTakeFirst();
  if (competing) return review("ambiguous-series-provider-identity");
  return { tmdb, tvdb };
}

interface SeriesSyncSource {
  readTmdb(id: string): Promise<TmdbSeriesStructure>;
  readByTvdb(id: string): Promise<TmdbSeriesStructure>;
  /** One season's episodes; lets file names prove a match TMDB has no TheTVDB link for. */
  readSeason?(id: string, season: number): Promise<TmdbEpisodeSummary[]>;
  authorize(db: Db): Promise<void>;
}

/** At least this many files, and this share of them, must carry one of the entry's episode titles. */
const PROOF_FILES = 5;
const PROOF_SHARE = 0.6;
const plain = (text: string) =>
  text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/&/g, " and ").replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * TMDB often has a series without a link to TheTVDB. Its episode titles then decide: they must occur
 * in the names of the series' files. Those names come from the donor, unlike the episode rows here,
 * which an earlier sync may have filled from the very entry in question.
 */
async function provenByFileNames(db: Db, seriesId: string, structure: TmdbSeriesStructure, source: SeriesSyncSource) {
  if (!source.readSeason || structure.seasons.length > 60) return false;
  const files = await db.selectFrom("file_assets as file")
    .innerJoin("episode_file_mappings as link", "link.file_asset_id", "file.id")
    .innerJoin("episodes as episode", "episode.identity_id", "link.episode_identity_id")
    .select("file.path").distinct()
    .where("episode.series_identity_id", "=", seriesId).where("file.missing_since", "is", null).execute();
  if (files.length < PROOF_FILES) return false;
  const titles = new Set<string>();
  for (const season of structure.seasons)
    for (const episode of await source.readSeason(structure.tmdbId, season.seasonNumber)) {
      const key = plain(episode.title ?? "");
      if (key.length >= 6 && looseEpisodeTitleKey(episode.title) && !/^(?:episode|aflevering|chapter|part|deel)\d+$/.test(key))
        titles.add(key);
    }
  const name = plain(structure.title);
  titles.delete(name);
  const proven = files.filter(({ path }) => {
    // the series name itself may contain an episode title; only what follows it counts
    const base = plain(path.slice(path.lastIndexOf("/") + 1)).replace(name, "");
    return [...titles].some((title) => base.includes(title));
  }).length;
  return proven >= PROOF_FILES && proven / files.length >= PROOF_SHARE;
}

/** A weak title match must agree with the verified TVDB link, or be proven by the files' names. */
export async function loadSeriesSyncStructure(
  db: Db,
  seriesId: string,
  tmdbId: string,
  source: SeriesSyncSource
): Promise<TmdbSeriesStructure> {
  const references = await readWeakCrossReferences(db, seriesId, tmdbId);
  if (!references) return source.readTmdb(tmdbId);
  const structure = await source.readByTvdb(references.tvdb.value).catch(async (error: unknown) => {
    if (!(error instanceof MetadataNoMatchError)) throw error;
    const matched = await source.readTmdb(tmdbId);
    if (await provenByFileNames(db, seriesId, matched, source)) return matched;
    throw error;
  });
  if (structure.tmdbId !== tmdbId) return review("series-provider-identity-changed");

  await withRepresentationWrite(db, async (trx) => {
    await source.authorize(trx);
    const current = await readWeakCrossReferences(trx, seriesId, tmdbId);
    if (!current || JSON.stringify(current) !== JSON.stringify(references))
      return review("series-provider-identity-changed");
    const updated = await trx
      .updateTable("external_aliases")
      .set({ confidence: 0.95, verified_at: nowIso() })
      .where("id", "=", current.tmdb.id)
      .where("value", "=", current.tmdb.value)
      .where("confidence", "=", current.tmdb.confidence)
      .where("verified_at", "=", current.tmdb.verified_at)
      .where((eb) =>
        eb.exists(
          eb.selectFrom("external_aliases as verified_tvdb")
            .select("verified_tvdb.id")
            .where("verified_tvdb.id", "=", current.tvdb.id)
            .where("verified_tvdb.value", "=", current.tvdb.value)
            .where("verified_tvdb.confidence", "=", current.tvdb.confidence)
            .where("verified_tvdb.verified_at", "=", current.tvdb.verified_at)
        )
      )
      .executeTakeFirst();
    if (updated.numUpdatedRows !== 1n) return review("series-provider-identity-changed");
  });
  return structure;
}
