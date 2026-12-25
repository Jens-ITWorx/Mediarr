import { randomUUID } from "node:crypto";
import type { Db, SeriesTable, FileAssetsTable } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { IdentityRepository } from "./identity.js";
import { readSeriesEpisodeOrderNumbers, EpisodeOrderNeedsReviewError, type SelectedEpisodeNumbering } from "./episode-order.js";
import { MetadataRepository } from "./metadata.js";
import {
  bumpSeriesSlotMonitoringRevisions,
  recordEpisodeMonitorOrigin,
} from "./series-slot-monitoring.js";
import {
  validateRepresentationAssignment,
  withRepresentationWrite,
} from "./representation-write.js";

export interface EpisodeView {
  identityId: string;
  seasonNumber: number;
  episodeNumber: number;
  absoluteNumber: number | null;
  selectedOrder?: SelectedEpisodeNumbering | null;
  title: string | null;
  airDate: string | null;
  monitored: boolean;
  files: FileAssetsTable[];
}

export interface SeriesAggregate {
  identityId: string;
  representationProfileId: string | null;
  title: string;
  sortTitle: string;
  year: number | null;
  status: SeriesTable["status"];
  monitored: boolean;
  seasons: {
    seasonNumber: number;
    monitored: boolean;
    episodes: EpisodeView[];
  }[];
}

export class SeriesRepository {
  readonly #identities: IdentityRepository;

  constructor(private readonly db: Db) {
    this.#identities = new IdentityRepository(db);
  }

  async create(input: {
    title: string;
    sortTitle?: string;
    year?: number;
    status?: SeriesTable["status"];
    monitored?: boolean;
    representationProfileId?: string | null;
  }): Promise<string> {
    if (input.representationProfileId) {
      return withRepresentationWrite(this.db, async (trx) => {
        await validateRepresentationAssignment(trx, "series", input.representationProfileId!);
        return new SeriesRepository(trx).#create(input);
      });
    }
    return this.#create(input);
  }

  async #create(input: Parameters<SeriesRepository["create"]>[0]): Promise<string> {
    const identityId = await this.#identities.create("series");
    const now = nowIso();
    await this.db
      .insertInto("series")
      .values({
        identity_id: identityId,
        title: input.title,
        sort_title: (input.sortTitle ?? input.title).toLowerCase(),
        year: input.year ?? null,
        status: input.status ?? "unknown",
        monitored: input.monitored === false ? 0 : 1,
        monitor_policy: null,
        representation_profile_id: input.representationProfileId ?? null,
        added_at: now,
        updated_at: now,
      })
      .execute();
    return identityId;
  }

  async addSeason(
    seriesIdentityId: string,
    seasonNumber: number,
    monitored = true
  ): Promise<string> {
    const id = randomUUID();
    await this.db
      .insertInto("seasons")
      .values({
        id,
        series_identity_id: seriesIdentityId,
        season_number: seasonNumber,
        monitored: monitored ? 1 : 0,
      })
      .execute();
    return id;
  }

  /** Creates the episode with its own media identity (episodes carry provider aliases too). */
  async addEpisode(
    seriesIdentityId: string,
    input: {
      seasonNumber: number;
      episodeNumber: number;
      absoluteNumber?: number;
      title?: string;
      airDate?: string;
      monitored?: boolean;
      /** Only the governed metadata producer may classify an initial flag as automatic. */
      monitoringOrigin?: "metadata";
    }
  ): Promise<string> {
    if (input.monitoringOrigin === "metadata" && !this.db.isTransaction)
      return withRepresentationWrite(this.db, (trx) =>
        new SeriesRepository(trx).addEpisode(seriesIdentityId, input)
      );
    if (input.monitoringOrigin === "metadata")
      await this.db
        .updateTable("series")
        .set((eb) => ({ updated_at: eb.ref("updated_at") }))
        .where("identity_id", "=", seriesIdentityId)
        .execute();
    const identityId = await this.#identities.create("episode");
    await this.db
      .insertInto("episodes")
      .values({
        identity_id: identityId,
        series_identity_id: seriesIdentityId,
        season_number: input.seasonNumber,
        episode_number: input.episodeNumber,
        absolute_number: input.absoluteNumber ?? null,
        title: input.title ?? null,
        air_date: input.airDate ?? null,
        monitored: input.monitored === false ? 0 : 1,
        updated_at: nowIso(),
      })
      .execute();
    if (input.monitoringOrigin === "metadata")
      await recordEpisodeMonitorOrigin(this.db, [identityId], "metadata");
    return identityId;
  }

  async setSeriesMonitored(seriesIdentityId: string, monitored: boolean): Promise<void> {
    await withRepresentationWrite(this.db, async (trx) => {
      const changed = await trx
        .updateTable("series")
        .set({ monitored: monitored ? 1 : 0, updated_at: nowIso() })
        .where("identity_id", "=", seriesIdentityId)
        .executeTakeFirst();
      if (Number(changed.numUpdatedRows) === 0) return;
      await bumpSeriesSlotMonitoringRevisions(trx, seriesIdentityId);
    });
  }

  /** Refresh provider fields without changing monitoring, file mappings, numbering or manual locks. */
  async refreshEpisodeMetadata(
    episodeIdentityId: string,
    input: { title: string | null; airDate: string | null; runtime?: number | null; overview?: string | null },
    sourceId: string
  ): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const metadata = new MetadataRepository(trx);
      // FS093: the episode summary for its expanded details; a missing one never erases a known one
      if (typeof input.overview === "string" && input.overview.trim()) {
        await metadata.setField(episodeIdentityId, "overview", input.overview.trim().slice(0, 4000), {
          provider: "tmdb",
          sourceId,
        });
      }
      if (
        typeof input.runtime === "number" &&
        Number.isFinite(input.runtime) &&
        input.runtime > 0
      ) {
        await metadata.setField(episodeIdentityId, "runtime", input.runtime, {
          provider: "tmdb",
          sourceId,
        });
      }
      const patch: { title?: string | null; air_date?: string | null; updated_at: string } = {
        updated_at: nowIso(),
      };
      for (const field of ["title", "airDate"] as const) {
        // Missing provider data does not erase known values during a degraded refresh.
        if (input[field] == null) continue;
        await metadata.setField(episodeIdentityId, field, input[field], {
          provider: "tmdb",
          sourceId,
        });
        const resolved = await metadata.getField<string | null>(episodeIdentityId, field);
        if (resolved) {
          if (field === "title") patch.title = resolved.value;
          else patch.air_date = resolved.value;
        }
      }
      await trx
        .updateTable("episodes")
        .set(patch)
        .where("identity_id", "=", episodeIdentityId)
        .execute();
    });
  }

  /** Invalidate before fetching: a failed or partial refresh cannot retain provider coverage proof. */
  async invalidateSeasonCoverage(seriesId: string, season: number): Promise<void> {
    await this.db
      .updateTable("metadata_fields")
      .set({ stale: 1 })
      .where("identity_id", "=", seriesId)
      .where("field", "=", `seasonCoverage:${season}`)
      .where("locked", "=", 0)
      .execute();
  }

  async recordSeasonCoverage(
    seriesId: string,
    season: number,
    episodes: number[],
    expectedCount: number,
    sourceId: string
  ): Promise<boolean> {
    const valid =
      Number.isInteger(season) &&
      season >= 0 &&
      Number.isInteger(expectedCount) &&
      expectedCount > 0 &&
      episodes.length === expectedCount &&
      new Set(episodes).size === episodes.length &&
      episodes.every((number) => Number.isInteger(number) && number > 0);
    if (!valid) {
      await this.invalidateSeasonCoverage(seriesId, season);
      return false;
    }
    const result = await new MetadataRepository(this.db).setField(
      seriesId,
      `seasonCoverage:${season}`,
      [...episodes].sort((a, b) => a - b),
      { provider: "tmdb", sourceId }
    );
    return result.applied;
  }

  /** Season monitoring cascades to its episodes (master TODO 082) — the way every arr behaves. */
  async setSeasonMonitored(
    seriesIdentityId: string,
    seasonNumber: number,
    monitored: boolean
  ): Promise<{ episodes: number }> {
    return withRepresentationWrite(this.db, async (trx) => {
      const locked = await trx
        .updateTable("series")
        .set((eb) => ({ updated_at: eb.ref("updated_at") }))
        .where("identity_id", "=", seriesIdentityId)
        .executeTakeFirst();
      if (Number(locked.numUpdatedRows) === 0) return { episodes: 0 };
      await bumpSeriesSlotMonitoringRevisions(trx, seriesIdentityId);
      await trx
        .updateTable("seasons")
        .set({ monitored: monitored ? 1 : 0 })
        .where("series_identity_id", "=", seriesIdentityId)
        .where("season_number", "=", seasonNumber)
        .execute();
      const result = await trx
        .updateTable("episodes")
        .set({ monitored: monitored ? 1 : 0, updated_at: nowIso() })
        .where("series_identity_id", "=", seriesIdentityId)
        .where("season_number", "=", seasonNumber)
        .executeTakeFirst();
      const episodeIds = await trx
        .selectFrom("episodes")
        .select("identity_id")
        .where("series_identity_id", "=", seriesIdentityId)
        .where("season_number", "=", seasonNumber)
        .execute();
      await recordEpisodeMonitorOrigin(
        trx,
        episodeIds.map((row) => row.identity_id),
        "native-season"
      );
      return { episodes: Number(result.numUpdatedRows ?? 0) };
    });
  }

  async setEpisodeMonitored(episodeIdentityId: string, monitored: boolean): Promise<boolean> {
    return withRepresentationWrite(this.db, async (trx) => {
      const episode = await trx
        .selectFrom("episodes")
        .select("series_identity_id")
        .where("identity_id", "=", episodeIdentityId)
        .executeTakeFirst();
      if (!episode) return false;
      await trx
        .updateTable("series")
        .set((eb) => ({ updated_at: eb.ref("updated_at") }))
        .where("identity_id", "=", episode.series_identity_id)
        .execute();
      await bumpSeriesSlotMonitoringRevisions(trx, episode.series_identity_id);
      const result = await trx
        .updateTable("episodes")
        .set({ monitored: monitored ? 1 : 0, updated_at: nowIso() })
        .where("identity_id", "=", episodeIdentityId)
        .executeTakeFirst();
      await recordEpisodeMonitorOrigin(trx, [episodeIdentityId], "native-episode");
      return Number(result.numUpdatedRows ?? 0) > 0;
    });
  }

  /**
   * Anime absolute numbering (master TODO 079): number every regular-season episode in air order
   * (season, episode) across the whole series; specials never get an absolute number. Existing
   * numbers are kept so a partial import never renumbers what a file already matched.
   */
  async assignAbsoluteNumbers(seriesIdentityId: string): Promise<{ assigned: number }> {
    const rows = await this.db
      .selectFrom("episodes")
      .select(["identity_id", "season_number", "episode_number", "absolute_number"])
      .where("series_identity_id", "=", seriesIdentityId)
      .where("season_number", ">", 0)
      .orderBy("season_number")
      .orderBy("episode_number")
      .execute();
    const used = new Set(rows.map((r) => r.absolute_number).filter((n): n is number => n != null));
    let next = 1;
    let assigned = 0;
    for (const r of rows) {
      if (r.absolute_number != null) continue;
      while (used.has(next)) next += 1;
      await this.db
        .updateTable("episodes")
        .set({ absolute_number: next, updated_at: nowIso() })
        .where("identity_id", "=", r.identity_id)
        .execute();
      used.add(next);
      assigned += 1;
    }
    return { assigned };
  }

  /**
   * One file can satisfy multiple episodes (multi-episode file) — mappings, not ownership. An
   * existing mapping stays (a same-path upgrade reuses the file's inventory row).
   */
  async mapFileToEpisodes(fileAssetId: string, episodeIdentityIds: string[]): Promise<void> {
    if (episodeIdentityIds.length === 0) return;
    await this.db
      .insertInto("episode_file_mappings")
      .values(
        episodeIdentityIds.map((episodeId) => ({
          episode_identity_id: episodeId,
          file_asset_id: fileAssetId,
        }))
      )
      .onConflict((oc) => oc.columns(["episode_identity_id", "file_asset_id"]).doNothing())
      .execute();
  }

  async get(identityId: string): Promise<SeriesAggregate | null> {
    const series = await this.db
      .selectFrom("series")
      .selectAll()
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    if (!series) return null;

    const seasons = await this.db
      .selectFrom("seasons")
      .selectAll()
      .where("series_identity_id", "=", identityId)
      .orderBy("season_number")
      .execute();

    const episodes = await this.db
      .selectFrom("episodes")
      .selectAll()
      .where("series_identity_id", "=", identityId)
      .orderBy("season_number")
      .orderBy("episode_number")
      .execute();

    const mappings = await this.db
      .selectFrom("episode_file_mappings")
      .innerJoin("file_assets", "file_assets.id", "episode_file_mappings.file_asset_id")
      .innerJoin("episodes", "episodes.identity_id", "episode_file_mappings.episode_identity_id")
      .select(["episode_file_mappings.episode_identity_id"])
      .selectAll("file_assets")
      .where("episodes.series_identity_id", "=", identityId)
      .execute();

    // Group once: a long-running daily show has thousands of episodes, and filtering the whole
    // episode and file lists per season and per episode made this quadratic (AU-P4).
    const filesByEpisode = new Map<string, FileAssetsTable[]>();
    for (const { episode_identity_id: episodeId, ...asset } of mappings) {
      const files = filesByEpisode.get(episodeId);
      if (files) files.push(asset as FileAssetsTable);
      else filesByEpisode.set(episodeId, [asset as FileAssetsTable]);
    }
    const episodesBySeason = new Map<number, typeof episodes>();
    for (const episode of episodes) {
      const list = episodesBySeason.get(episode.season_number);
      if (list) list.push(episode);
      else episodesBySeason.set(episode.season_number, [episode]);
    }

    let selectedOrder: Map<string, SelectedEpisodeNumbering> | null = null;
    let alternateOrder = false;
    try {
      const order = await readSeriesEpisodeOrderNumbers(this.db, identityId);
      selectedOrder = order.members; alternateOrder = order.kind !== "aired";
    } catch (error) { if (!(error instanceof EpisodeOrderNeedsReviewError)) throw error; alternateOrder = true; }
    return {
      identityId: series.identity_id,
      representationProfileId: series.representation_profile_id,
      title: series.title,
      sortTitle: series.sort_title,
      year: series.year,
      status: series.status,
      monitored: series.monitored === 1,
      seasons: seasons.map((s) => ({
        seasonNumber: s.season_number,
        monitored: s.monitored === 1,
        episodes: (episodesBySeason.get(s.season_number) ?? []).map((e) => ({
            identityId: e.identity_id,
            seasonNumber: e.season_number,
            episodeNumber: e.episode_number,
            absoluteNumber: e.absolute_number,
            ...(alternateOrder ? { selectedOrder: selectedOrder?.get(e.identity_id) ?? null } : {}),
            title: e.title,
            airDate: e.air_date,
            monitored: e.monitored === 1,
            files: filesByEpisode.get(e.identity_id) ?? [],
          })),
      })),
    };
  }
}
