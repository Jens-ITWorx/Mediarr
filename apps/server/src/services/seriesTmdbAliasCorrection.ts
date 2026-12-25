import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import { episodeOrderDigest, withRepresentationWrite } from "@mediarr/domain";
import { EventLog } from "@mediarr/jobs";
import { MetadataNoMatchError, type TmdbProvider, type TmdbSeriesStructure } from "@mediarr/metadata";

type CorrectionProvider = Pick<TmdbProvider, "seriesStructureByTvdb">;

function conflict(message: string): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}

const exactId = (value: string) => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));

async function readSeriesEvidence(db: Db, seriesId: string) {
  const series = await db.selectFrom("series").select(["title", "year"])
    .where("identity_id", "=", seriesId).executeTakeFirst();
  if (!series) throw new AppError(ErrorCode.NOT_FOUND, "Series not found.", 404);
  const aliases = await db.selectFrom("external_aliases")
    .select(["id", "provider", "value", "confidence", "verified_at"])
    .where("identity_id", "=", seriesId).where("namespace", "=", "series")
    .where("provider", "in", ["tmdb", "tvdb"]).orderBy("provider").limit(3).execute();
  const tmdb = aliases.find((alias) => alias.provider === "tmdb");
  const tvdb = aliases.find((alias) => alias.provider === "tvdb");
  if (aliases.length !== 2 || !tmdb?.verified_at || !tvdb?.verified_at ||
    !exactId(tmdb.value) || !exactId(tvdb.value) || !(tmdb.confidence > 0 && tmdb.confidence < 0.9) ||
    tvdb.confidence < 0.9)
    return conflict("Review requires a weak TMDB alias and a verified TVDB alias.");
  return { series, tmdb: { ...tmdb, verified_at: tmdb.verified_at }, tvdb };
}

async function describeCorrection(
  db: Db, seriesId: string, actor: string, provider: TmdbSeriesStructure, lockJobs = false,
) {
  const local = await readSeriesEvidence(db, seriesId);
  if (!exactId(provider.tmdbId) || provider.tmdbId === local.tmdb.value)
    return conflict("Provider did not confirm a distinct replacement. Review the alias again.");
  const expectedTuples = [
    "tmdb:" + local.tmdb.value + ":" + seriesId,
    "tvdb:" + local.tvdb.value + ":" + seriesId,
  ].sort();
  const owners = await db.selectFrom("external_aliases")
    .select(["identity_id", "provider", "value"]).where("namespace", "=", "series")
    .where((eb) => eb.or([
      eb.and([eb("provider", "=", "tmdb"), eb("value", "in", [local.tmdb.value, provider.tmdbId])]),
      eb.and([eb("provider", "=", "tvdb"), eb("value", "=", local.tvdb.value)]),
    ])).limit(4).execute();
  if (owners.length !== expectedTuples.length || !owners.map((row) =>
    row.provider + ":" + row.value + ":" + row.identity_id).sort().every((row, i) => row === expectedTuples[i]))
    return conflict("Review found competing or changed provider alias ownership.");
  const selection = await db.selectFrom("series_episode_order_selections").select("revision")
    .where((eb) => eb.or([
      eb("series_identity_id", "=", seriesId),
      eb.and([eb("provider", "=", "tmdb"), eb("provider_series_id", "in", [local.tmdb.value, provider.tmdbId])]),
    ])).executeTakeFirst();
  const member = await db.selectFrom("series_episode_order_members").select("episode_identity_id")
    .where("series_identity_id", "=", seriesId).executeTakeFirst();
  const binding = await db.selectFrom("episodes as episode")
    .innerJoin("external_aliases as alias", "alias.identity_id", "episode.identity_id")
    .select("alias.id").where("episode.series_identity_id", "=", seriesId)
    .where("alias.provider", "=", "tmdb").where("alias.namespace", "=", "episode").executeTakeFirst();
  if (selection || member || binding)
    return conflict("Review the existing episode order or provider episode identities before correcting the series alias.");

  const payloadOwner = isPostgresDb(db)
    ? sql<string>`(payload::jsonb ->> 'seriesId')`
    : sql<string>`json_extract(payload, '$.seriesId')`;
  let jobs = db.selectFrom("jobs").select(["id", "status"])
    .where("type", "=", "series.sync-episodes").where("status", "in", ["queued", "running"])
    .where((eb) => eb.or([eb("resource_ref", "=", "series:" + seriesId), eb(payloadOwner, "=", seriesId)]))
    .orderBy("id").limit(101);
  if (lockJobs && isPostgresDb(db)) jobs = jobs.forUpdate().noWait();
  const pending = await jobs.execute();
  if (pending.length > 100 || pending.some((job) => job.status === "running"))
    return conflict("Wait for running episode synchronization before reviewing the alias.");
  const episodes = await db.selectFrom("episodes").select(["identity_id", "season_number", "episode_number"])
    .where("series_identity_id", "=", seriesId).orderBy("identity_id").limit(5001).execute();
  const fileLinks = await db.selectFrom("episode_file_mappings as mapping")
    .innerJoin("episodes as episode", "episode.identity_id", "mapping.episode_identity_id")
    .select(["mapping.episode_identity_id", "mapping.file_asset_id"]).where("episode.series_identity_id", "=", seriesId)
    .union(db.selectFrom("episode_representation_files as file")
      .innerJoin("episode_representations as representation", "representation.id", "file.representation_id")
      .innerJoin("episodes as episode", "episode.identity_id", "representation.episode_identity_id")
      .select(["representation.episode_identity_id", "file.file_asset_id"])
      .where("episode.series_identity_id", "=", seriesId))
    .orderBy("episode_identity_id").orderBy("file_asset_id").limit(10001).execute();
  if (episodes.length > 5000 || fileLinks.length > 10000)
    return conflict("Episode or file evidence exceeds the review limit.");
  const providerCounts = new Map(provider.seasons.map((row) => [row.seasonNumber, row.episodeCount]));
  if (providerCounts.size !== provider.seasons.length)
    return conflict("Review found ambiguous provider season evidence.");
  const localCounts = new Map<number, { count: number; beyond: number }>();
  for (const episode of episodes) {
    const stats = localCounts.get(episode.season_number) ?? { count: 0, beyond: 0 };
    stats.count++;
    if (episode.episode_number > (providerCounts.get(episode.season_number) ?? 0)) stats.beyond++;
    localCounts.set(episode.season_number, stats);
  }
  const seasonDifferences = [...new Set([...localCounts.keys(), ...providerCounts.keys()])]
    .sort((a, b) => a - b).flatMap((season) => {
      const local = localCounts.get(season)?.count ?? 0;
      const provider = providerCounts.get(season) ?? 0;
      const localBeyondProviderCount = localCounts.get(season)?.beyond ?? 0;
      return local !== provider || localBeyondProviderCount ? [{ season, local, provider, localBeyondProviderCount }] : [];
    });
  // Episodes are keyed by season and episode number, so a file stays attached to the same numbered
  // episode under the replacement entry. Only a linked episode the replacement does not cover
  // (a season it lacks, or a number beyond its count) needs a separate review first.
  const episodeNumbers = new Map(episodes.map((episode) => [episode.identity_id, episode]));
  const linkedOutsideProvider = new Set(fileLinks.flatMap((link) => {
    const episode = episodeNumbers.get(link.episode_identity_id);
    return !episode || episode.episode_number > (providerCounts.get(episode.season_number) ?? 0)
      ? [link.episode_identity_id] : [];
  })).size;
  // Episodes an earlier sync took from the wrong entry: no file, unknown to the replacement and
  // without a TheTVDB id. One that has such an id came from the source app and stays as it is.
  const known = new Set(fileLinks.map((link) => link.episode_identity_id));
  for (const alias of await db.selectFrom("external_aliases as alias")
    .innerJoin("episodes as episode", "episode.identity_id", "alias.identity_id")
    .select("alias.identity_id").where("episode.series_identity_id", "=", seriesId)
    .where("alias.provider", "=", "tvdb").where("alias.namespace", "=", "episode").execute())
    known.add(alias.identity_id);
  const strayEpisodeIds = episodes.filter((episode) => !known.has(episode.identity_id) &&
    episode.episode_number > (providerCounts.get(episode.season_number) ?? 0)).map((episode) => episode.identity_id);
  const evidenceRevision = episodeOrderDigest(
    { seriesId, actor, local, provider, episodes, fileLinks, pending, strayEpisodeIds });
  return { local, strayEpisodeIds, receipt: { seriesId, currentTmdbId: local.tmdb.value, proposedTmdbId: provider.tmdbId,
    tvdbId: local.tvdb.value, localTitle: local.series.title, localYear: local.series.year,
    providerTitle: provider.title, providerYear: provider.year, seasonDifferences, fileLinkCount: fileLinks.length,
    linkedOutsideProviderCount: linkedOutsideProvider, strayEpisodeCount: strayEpisodeIds.length,
    queuedJobCount: pending.length, canApply: linkedOutsideProvider === 0,
    blockedReason: linkedOutsideProvider ? "file-linked-episode-review-required" : null, evidenceRevision } };
}

async function resolveCorrection(db: Db, seriesId: string, provider: CorrectionProvider) {
  const local = await readSeriesEvidence(db, seriesId);
  try {
    const structure = await provider.seriesStructureByTvdb(local.tvdb.value);
    return { local, structure };
  } catch (error) {
    if (error instanceof MetadataNoMatchError)
      return conflict("TMDB did not confirm a series for this TVDB identity.");
    throw error;
  }
}

/** Portable, read-only evidence for an actor to review before making a separate write decision. */
export async function previewSeriesTmdbAliasCorrection(db: Db, seriesId: string, actor: string, provider: CorrectionProvider) {
  const { local, structure } = await resolveCorrection(db, seriesId, provider);
  const current = await describeCorrection(db, seriesId, actor, structure);
  if (episodeOrderDigest(local) !== episodeOrderDigest(current.local))
    return conflict("Alias evidence changed during provider lookup. Review again.");
  return current.receipt;
}

/** Changes one series alias. The caller must supply current administrative DB mutation authority. */
export async function applySeriesTmdbAliasCorrection(
  db: Db, seriesId: string, actor: string, evidenceRevision: string, provider: CorrectionProvider,
  authorize: (trx: Db) => Promise<void>,
) {
  const { local, structure } = await resolveCorrection(db, seriesId, provider);
  return withRepresentationWrite(db, async (trx) => {
    await authorize(trx);
    // Other alias writers need not use the representation lock. Refuse contention instead of
    // allowing a new competing owner between checking the provider keys and changing the row.
    if (isPostgresDb(trx)) {
      await sql`lock table external_aliases in share row exclusive mode nowait`.execute(trx);
      await sql`lock table episode_file_mappings, episode_representation_files in share mode nowait`.execute(trx);
    }
    const current = await describeCorrection(trx, seriesId, actor, structure, true);
    if (current.receipt.evidenceRevision !== evidenceRevision || episodeOrderDigest(local) !== episodeOrderDigest(current.local))
      return conflict("Alias evidence changed. Review again.");
    if (!current.receipt.canApply)
      return conflict("Some file-linked episodes are not covered by the replacement entry. Review them before correcting the series alias.");
    const previous = current.local.tmdb;
    const updated = await trx.updateTable("external_aliases")
      .set({ value: structure.tmdbId, confidence: 0.95, verified_at: nowIso() })
      .where("id", "=", previous.id).where("identity_id", "=", seriesId)
      .where("provider", "=", "tmdb").where("namespace", "=", "series")
      .where("value", "=", previous.value).where("confidence", "=", previous.confidence)
      .where("verified_at", "=", previous.verified_at).executeTakeFirst();
    if (updated.numUpdatedRows !== 1n) return conflict("Alias evidence changed. Review again.");
    // They stay listed, but nothing searches for episodes this series never had.
    for (let offset = 0; offset < current.strayEpisodeIds.length; offset += 500)
      await trx.updateTable("episodes").set({ monitored: 0, updated_at: nowIso() })
        .where("identity_id", "in", current.strayEpisodeIds.slice(offset, offset + 500))
        .where("monitored", "=", 1).execute();
    await new EventLog(trx).append("series.tmdb-alias.corrected", {
      resourceRef: "series:" + seriesId, payload: { actor, ...current.receipt },
    });
    return current.receipt;
  });
}
