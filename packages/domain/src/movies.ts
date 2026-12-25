import { randomUUID } from "node:crypto";
import type {
  Db,
  MoviesTable,
  MovieEditionsTable,
  FileAssetsTable,
  MovieMinimumAvailability,
} from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { IdentityRepository } from "./identity.js";
import {
  validateRepresentationAssignment,
  withRepresentationWrite,
} from "./representation-write.js";

export interface MovieAggregate {
  identityId: string;
  representationProfileId: string | null;
  title: string;
  sortTitle: string;
  year: number | null;
  status: MoviesTable["status"];
  monitored: boolean;
  editions: {
    id: string;
    name: string | null;
    isDefault: boolean;
    files: FileAssetsTable[];
  }[];
}

export class MovieRepository {
  readonly #identities: IdentityRepository;

  constructor(private readonly db: Db) {
    this.#identities = new IdentityRepository(db);
  }

  /** Creates identity + movie + default edition in one call. */
  async create(input: {
    title: string;
    sortTitle?: string;
    year?: number;
    status?: MoviesTable["status"];
    monitored?: boolean;
    representationProfileId?: string | null;
    /**
     * Omit for a genuinely new movie (column default `released`, the Radarr rule). Migration,
     * takeover and rebuild-from-media pass `legacy_status` (owner decision 2026-10-28).
     */
    minimumAvailability?: MovieMinimumAvailability;
  }): Promise<string> {
    if (input.representationProfileId) {
      return withRepresentationWrite(this.db, async (trx) => {
        await validateRepresentationAssignment(trx, "movie", input.representationProfileId!);
        return new MovieRepository(trx).#create(input);
      });
    }
    return this.#create(input);
  }

  async #create(input: Parameters<MovieRepository["create"]>[0]): Promise<string> {
    const identityId = await this.#identities.create("movie");
    const now = nowIso();
    await this.db
      .insertInto("movies")
      .values({
        identity_id: identityId,
        title: input.title,
        sort_title: (input.sortTitle ?? input.title).toLowerCase(),
        year: input.year ?? null,
        status: input.status ?? "unknown",
        monitored: input.monitored === false ? 0 : 1,
        monitor_policy: null,
        representation_profile_id: input.representationProfileId ?? null,
        ...(input.minimumAvailability ? { minimum_availability: input.minimumAvailability } : {}),
        added_at: now,
        updated_at: now,
      })
      .execute();
    await this.db
      .insertInto("movie_editions")
      .values({
        id: randomUUID(),
        movie_identity_id: identityId,
        name: null,
        is_default: 1,
        created_at: now,
      })
      .execute();
    return identityId;
  }

  async addEdition(movieIdentityId: string, name: string): Promise<string> {
    const id = randomUUID();
    await this.db
      .insertInto("movie_editions")
      .values({
        id,
        movie_identity_id: movieIdentityId,
        name,
        is_default: 0,
        created_at: nowIso(),
      })
      .execute();
    return id;
  }

  /** An existing link stays (a same-path upgrade reuses the file's inventory row). */
  async attachFile(editionId: string, fileAssetId: string): Promise<void> {
    await this.db
      .insertInto("movie_edition_files")
      .values({ edition_id: editionId, file_asset_id: fileAssetId })
      .onConflict((oc) => oc.columns(["edition_id", "file_asset_id"]).doNothing())
      .execute();
  }

  async get(identityId: string): Promise<MovieAggregate | null> {
    const movie = await this.db
      .selectFrom("movies")
      .selectAll()
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    if (!movie) return null;

    const editions = await this.db
      .selectFrom("movie_editions")
      .selectAll()
      .where("movie_identity_id", "=", identityId)
      .orderBy("created_at")
      .execute();

    const files = await this.db
      .selectFrom("movie_edition_files")
      .innerJoin("file_assets", "file_assets.id", "movie_edition_files.file_asset_id")
      .select(["movie_edition_files.edition_id"])
      .selectAll("file_assets")
      .where(
        "movie_edition_files.edition_id",
        "in",
        editions.length > 0 ? editions.map((e) => e.id) : [""]
      )
      .execute();

    return {
      identityId: movie.identity_id,
      representationProfileId: movie.representation_profile_id,
      title: movie.title,
      sortTitle: movie.sort_title,
      year: movie.year,
      status: movie.status,
      monitored: movie.monitored === 1,
      editions: editions.map((e: MovieEditionsTable) => ({
        id: e.id,
        name: e.name,
        isDefault: e.is_default === 1,
        files: files
          .filter((f) => f.edition_id === e.id)
          .map(({ edition_id: _omit, ...asset }) => asset as FileAssetsTable),
      })),
    };
  }
}
