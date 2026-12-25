import path from "node:path";
import type { Db } from "@mediarr/database";
import { videoUpgradeDispatchProtected, videoUpgradeTagProtected,
  MovieRepository,
  SeriesRepository,
  RepresentationProfileRepository,
  DomainBehaviorRegistry,
  getDomain,
  readEpisodeNumbering,
  readSeriesEpisodeOrderNumbers,
  EpisodeOrderNeedsReviewError,
} from "@mediarr/domain";
import { bookSearchIdentity, bookFormatMatcher, type DesiredFormat } from "@mediarr/books";
import { ComicRepository, comicIssueMatcher, comicPackMatcher } from "@mediarr/comics";
import {
  AdultRepository,
  parseAdultItemRef,
  adultQuality,
  adultMovieMatcher,
  adultSceneMatcher,
} from "@mediarr/adult";
import {
  classifyQuality,
  parseRelease,
  qualityRank,
  readReleaseRevision,
  type DecisionPolicy,
  type DecisionTarget,
  type DomainMatcher,
} from "@mediarr/release-engine";
import type { SearchIntent } from "@mediarr/indexers";
import { loadDurationFacts, requiresDurationFacts } from "./duration-facts.js";
import { resolveMusicAlbumTarget, type MusicAlbumAcquisitionPorts } from "./music-album.js";
import {
  assertAudiobookIntentScope,
  AudiobookIntentAdmissionError,
  type AudiobookIntentWitness,
} from "./audiobook-intent-admission.js";

export interface ResolvedAcquisitionTarget {
  intent: SearchIntent;
  target: DecisionTarget;
  matcher?: DomainMatcher;
}
export interface AcquisitionTargetRequest {
  resourceRef: string;
  representationTag?: string | null | undefined;
  policy?: DecisionPolicy | undefined;
}
export interface AcquisitionTargetPorts {
  resolve: (request: AcquisitionTargetRequest) => Promise<ResolvedAcquisitionTarget | null>;
  /** No materialization is inferred from a search declaration. */
  materialize: (input: { resourceRef: string }) => Promise<void>;
}

/** Built-in aggregate semantics. Registry dispatch itself knows no domain identity rules. */
class BuiltinTargetResolvers {
  readonly #movies: MovieRepository;
  readonly #series: SeriesRepository;
  readonly #repProfiles: RepresentationProfileRepository;
  constructor(
    private readonly deps: { db: Db },
    private readonly audioWitness: () => AudiobookIntentWitness | undefined
  ) {
    this.#movies = new MovieRepository(deps.db);
    this.#series = new SeriesRepository(deps.db);
    this.#repProfiles = new RepresentationProfileRepository(deps.db);
  }
  async audio({
    resourceRef,
  }: AcquisitionTargetRequest): Promise<ResolvedAcquisitionTarget | null> {
    const witness = this.audioWitness();
    try {
      assertAudiobookIntentScope(this.deps.db, witness, resourceRef);
    } catch (error) {
      if (error instanceof AudiobookIntentAdmissionError) return null;
      throw error;
    }
    return { intent: witness.intent, target: witness.target, matcher: witness.matcher };
  }
  async movie({
    resourceRef,
    representationTag,
    policy,
  }: AcquisitionTargetRequest): Promise<ResolvedAcquisitionTarget | null> {
    const [, ...rest] = resourceRef.split(":");
    const movie = await this.#movies.get(rest.join(":"));
    if (!movie) return null;
    let currentFiles: {
      id: string;
      path: string;
      import_quality: string | null;
      import_revision: string | null;
    }[];
    if (representationTag) {
      currentFiles = await this.#representationCurrentFiles(
        "movie",
        movie.identityId,
        representationTag
      );
    } else {
      currentFiles = movie.editions.flatMap((e) => e.files.filter((f) => f.missing_since === null));
    }
    const currentFile = this.#bestCurrentFile(currentFiles, policy);
    const currentQuality = currentFile
      ? ((currentFile.import_quality as ReturnType<typeof classifyQuality> | null) ??
        classifyQuality(parseRelease(path.basename(currentFile.path)).quality))
      : undefined;
    const aliases = await this.#videoTitleAliases(movie.identityId,movie.title);
    return {
      intent: {
        ...(aliases.length ? {aliases,aliasQueryLimit:20} : {}),
        domain: "movie",
        granularity: "item",
        title: movie.title,
        ...(movie.year != null ? { year: movie.year } : {}),
      },
      target: {
        resourceRef,
        domain: "movie",
        ...(aliases.length ? {aliases} : {}),
        title: movie.title,
        ...(movie.year != null ? { year: movie.year } : {}),
        ...((representationTag ? await videoUpgradeTagProtected(this.deps.db, resourceRef, representationTag) : await videoUpgradeDispatchProtected(this.deps.db, resourceRef, null)) ? { upgradeProtected: true } : {}),
        ...(currentQuality && currentQuality !== "Unknown" ? { currentQuality } : {}),
        ...(currentQuality && currentQuality !== "Unknown"
          ? { currentRevisions: this.#bestRankRevisions(currentFiles, policy) }
          : {}),
        ...(await this.#currentFormatScore(currentFile?.id, "movie", policy)),
        ...(requiresDurationFacts(policy)
          ? {
              durationFacts: await loadDurationFacts(this.deps.db, { movieId: movie.identityId }),
            }
          : {}),
      },
    };
  }
  async episode({
    resourceRef,
    representationTag,
    policy,
  }: AcquisitionTargetRequest): Promise<ResolvedAcquisitionTarget | null> {
    const [, ...rest] = resourceRef.split(":");
    const episodeId = rest.join(":");
    const episode = await this.deps.db
      .selectFrom("episodes")
      .selectAll()
      .where("identity_id", "=", episodeId)
      .executeTakeFirst();
    if (!episode) return null;
    const series = await this.#series.get(episode.series_identity_id);
    if (!series) return null;
    const numbering = await readEpisodeNumbering(this.deps.db, episode.series_identity_id, episodeId);
    let currentFiles;
    if (representationTag) {
      const assigned = await this.deps.db
        .selectFrom("series")
        .select("representation_profile_id")
        .where("identity_id", "=", episode.series_identity_id)
        .executeTakeFirstOrThrow();
      const profile = await this.#repProfiles.resolveForItem(
        "series",
        assigned.representation_profile_id
      );
      const slot = profile?.slots.find(
        (s) => (s.clientTag ?? s.key) === representationTag || s.key === representationTag
      );
      currentFiles = slot
        ? await this.deps.db
            .selectFrom("episode_representations")
            .innerJoin(
              "episode_representation_files",
              "episode_representation_files.representation_id",
              "episode_representations.id"
            )
            .innerJoin(
              "file_assets",
              "file_assets.id",
              "episode_representation_files.file_asset_id"
            )
            .select([
              "file_assets.id",
              "file_assets.path",
              "file_assets.import_quality",
              "file_assets.import_revision",
            ])
            .where("episode_representations.episode_identity_id", "=", episodeId)
            .where("episode_representations.slot_key", "=", slot.key)
            .where("file_assets.missing_since", "is", null)
            .execute()
        : [];
    } else {
      currentFiles = await this.deps.db
        .selectFrom("episode_file_mappings")
        .innerJoin("file_assets", "file_assets.id", "episode_file_mappings.file_asset_id")
        .select([
          "file_assets.id",
          "file_assets.path",
          "file_assets.import_quality",
          "file_assets.import_revision",
        ])
        .where("episode_identity_id", "=", episodeId)
        .where("file_assets.missing_since", "is", null)
        .execute();
    }
    const currentFile = this.#bestCurrentFile(currentFiles, policy);
    const currentQuality = currentFile
      ? ((currentFile.import_quality as ReturnType<typeof classifyQuality> | null) ??
        classifyQuality(parseRelease(path.basename(currentFile.path)).quality))
      : undefined;
    const domain = "series" as const;
    const aliases = await this.#videoTitleAliases(series.identityId,series.title);
    return {
      intent: {
        domain,
        ...(aliases.length ? {aliases,aliasQueryLimit:20} : {}),
        granularity: "episode",
        title: series.title,
        ...(numbering.kind === "absolute" ? { absoluteEpisode: numbering.absolute! } : { season: numbering.season!, episode: numbering.episode }),
      },
      target: {
        resourceRef,
        domain,
        ...(aliases.length ? {aliases} : {}),
        title: series.title,
        episodeOrderMode: numbering.kind,
        episodeOrderRevision: numbering.revision,
        ...(numbering.kind === "absolute" ? {} : { season: numbering.season!, episode: numbering.episode }),
        ...((representationTag ? await videoUpgradeTagProtected(this.deps.db, resourceRef, representationTag) : await videoUpgradeDispatchProtected(this.deps.db, resourceRef, null)) ? { upgradeProtected: true } : {}),
        ...(currentQuality && currentQuality !== "Unknown" ? { currentQuality } : {}),
        ...(currentQuality && currentQuality !== "Unknown"
          ? { currentRevisions: this.#bestRankRevisions(currentFiles, policy) }
          : {}),
        ...(await this.#currentFormatScore(currentFile?.id, "series", policy)),
        ...(numbering.kind !== "dvd" && numbering.absolute != null ? { absoluteEpisode: numbering.absolute } : {}),
        ...(numbering.kind === "aired" ? await this.#sceneNumbers(episode.identity_id, {
          seriesId: series.identityId,
          season: episode.season_number,
          episode: episode.episode_number,
          absolute: episode.absolute_number,
        }) : {}),
        ...(numbering.kind === "aired" && episode.air_date != null ? { airDate: episode.air_date } : {}),
        ...(requiresDurationFacts(policy)
          ? {
              durationFacts: await loadDurationFacts(this.deps.db, {
                seriesId: episode.series_identity_id,
              }),
            }
          : {}),
      },
    };
  }
  async season({
    resourceRef,
    policy,
  }: AcquisitionTargetRequest): Promise<ResolvedAcquisitionTarget | null> {
    const [, ...rest] = resourceRef.split(":");
    const [seriesId, seasonStr] = [rest[0]!, rest[1]!];
    const series = await this.#series.get(seriesId);
    if (!series) return null;
    const numbering = await readSeriesEpisodeOrderNumbers(this.deps.db, seriesId);
    let selectedSeason = Number(seasonStr);
    if (numbering.kind === "absolute") throw new EpisodeOrderNeedsReviewError(["absolute-season-pack-requires-review"]);
    if (numbering.kind === "dvd") {
      const canonical = series.seasons.find((season) => season.seasonNumber === selectedSeason)?.episodes ?? [];
      const mapped = canonical.map((episode) => numbering.members.get(episode.identityId));
      const targets = new Set(mapped.map((member) => member?.season));
      if (!canonical.length || mapped.some((member) => !member || member.season === null) || targets.size !== 1) throw new EpisodeOrderNeedsReviewError(["season-pack-spans-order-seasons"]);
      selectedSeason = mapped[0]!.season!;
      const owners = [...numbering.members].filter(([, member]) => member.season === selectedSeason).map(([id]) => id);
      const canonicalIds = new Set(canonical.map((episode) => episode.identityId));
      if (owners.length !== canonicalIds.size || owners.some((id) => !canonicalIds.has(id))) throw new EpisodeOrderNeedsReviewError(["season-pack-cuts-canonical-season"]);
    }
    const aliases = await this.#videoTitleAliases(series.identityId,series.title);
    return {
      intent: {
        domain: "series",
        ...(aliases.length ? {aliases,aliasQueryLimit:20} : {}),
        granularity: "season",
        title: series.title,
        season: selectedSeason,
      },
      target: {
        resourceRef,
        domain: "series",
        ...(aliases.length ? {aliases} : {}),
        title: series.title,
        season: selectedSeason,
        episodeOrderMode: numbering.kind,
        episodeOrderRevision: numbering.revision,
        ...(requiresDurationFacts(policy)
          ? { durationFacts: await loadDurationFacts(this.deps.db, { seriesId }) }
          : {}),
      },
    };
  }
  async #videoTitleAliases(identityId:string,canonicalTitle:string):Promise<string[]> {
    const rows=await this.deps.db.selectFrom("title_aliases").select("title").where("identity_id","=",identityId).orderBy("created_at").orderBy("id").limit(100).execute();
    const normalize=(value:string)=>value.normalize("NFC").trim().replace(/\s+/gu," ");
    const seen=new Set([normalize(canonicalTitle).toLowerCase()]),aliases:string[]=[];
    for(const row of rows){const title=normalize(row.title),folded=title.toLowerCase();
      if(!title || title.length>200 || /[\u0000-\u001f\u007f]/u.test(row.title) || seen.has(folded))continue;
      seen.add(folded);aliases.push(title);if(aliases.length>=20)break;
    }
    return aliases;
  }
  async #representationCurrentFiles(
    domain: "movie",
    movieId: string,
    tag: string
  ): Promise<
    { id: string; path: string; import_quality: string | null; import_revision: string | null }[]
  > {
    void domain;
    const movieRow = await this.deps.db
      .selectFrom("movies")
      .select("representation_profile_id")
      .where("identity_id", "=", movieId)
      .executeTakeFirst();
    const profile = await this.#repProfiles.resolveForItem(
      "movie",
      movieRow?.representation_profile_id ?? null
    );
    const slot = profile?.slots.find((s) => (s.clientTag ?? s.key) === tag || s.key === tag);
    if (!slot) return [];
    const files = await this.deps.db
      .selectFrom("movie_editions")
      .innerJoin("movie_representations", "movie_representations.edition_id", "movie_editions.id")
      .innerJoin(
        "movie_representation_files",
        "movie_representation_files.representation_id",
        "movie_representations.id"
      )
      .innerJoin("file_assets", "file_assets.id", "movie_representation_files.file_asset_id")
      .select([
        "file_assets.id",
        "file_assets.path",
        "file_assets.import_quality",
        "file_assets.import_revision",
      ])
      .where("movie_editions.movie_identity_id", "=", movieId)
      .where("movie_representations.slot_key", "=", slot.key)
      .where("file_assets.missing_since", "is", null)
      .execute();
    return files;
  }
  #bestCurrentFile<
    T extends { path: string; import_quality: string | null; import_revision: string | null },
  >(files: T[], policy?: DecisionPolicy): T | undefined {
    const rank = (file: {
      path: string;
      import_quality: string | null;
      import_revision: string | null;
    }) =>
      qualityRank(
        (file.import_quality as ReturnType<typeof classifyQuality> | null) ??
          classifyQuality(parseRelease(path.basename(file.path)).quality),
        policy?.qualityGroups
      );
    return [...files].sort((a, b) => rank(b) - rank(a) || a.path.localeCompare(b.path))[0];
  }
  #bestRankRevisions(
    files: { path: string; import_quality: string | null; import_revision: string | null }[],
    policy?: DecisionPolicy
  ) {
    const rank = (file: (typeof files)[number]) =>
      qualityRank(
        (file.import_quality as ReturnType<typeof classifyQuality> | null) ??
          classifyQuality(parseRelease(path.basename(file.path)).quality),
        policy?.qualityGroups
      );
    const bestRank = Math.max(...files.map(rank));
    return files
      .filter((file) => rank(file) === bestRank)
      .map((file) => readReleaseRevision(file.import_revision));
  }
  async #currentFormatScore(
    fileAssetId: string | undefined,
    domain: "movie" | "series",
    policy?: DecisionPolicy
  ): Promise<{ currentFormatScore?: number }> {
    const score = await currentFileFormatScore(this.deps.db, fileAssetId, domain, policy);
    return score === null ? {} : { currentFormatScore: score };
  }
  async book(
    resourceRef: string,
    representationTag: string | null
  ): Promise<{ intent: SearchIntent; target: DecisionTarget; matcher: DomainMatcher } | null> {
    const identity = await bookSearchIdentity(this.deps.db, resourceRef);
    if (!identity) return null;
    // A book acquisition without a stated format has no definable success condition, so it is
    // refused rather than silently defaulted to whatever turns up.
    const format = normalizeBookFormat(representationTag);
    if (!format) return null;

    const aliases: string[] = [];
    if (identity.author) aliases.push(`${identity.author} ${identity.title}`);

    return {
      intent: {
        domain: "book",
        granularity: "item",
        title: identity.author ? `${identity.author} ${identity.title}` : identity.title,
        aliases: [identity.title, ...aliases],
        ...(identity.year != null ? { year: identity.year } : {}),
        categories: bookCategories(),
      },
      target: {
        resourceRef,
        domain: "book",
        title: identity.title,
        aliases: [identity.title, ...aliases],
        ...(identity.year != null ? { year: identity.year } : {}),
      },
      matcher: bookFormatMatcher({
        title: identity.title,
        author: identity.author,
        aliases,
        desiredFormat: format,
        isbn: identity.isbn,
        language: identity.language,
        year: identity.year,
      }),
    };
  }
  async comic(
    kind: "comic-issue" | "comic-volume",
    id: string,
    resourceRef: string
  ): Promise<{ intent: SearchIntent; target: DecisionTarget; matcher: DomainMatcher } | null> {
    const comics = new ComicRepository(this.deps.db);
    const categories = comicCategories();
    if (kind === "comic-issue") {
      const issue = await comics.getIssue(id);
      if (!issue) return null;
      if (!(await this.#comicIssueAcquisitionAllowed(issue))) return null;
      const series = await comics.getSeries(issue.seriesIdentityId);
      if (!series) return null;
      return {
        intent: {
          domain: "comic",
          granularity: "item",
          title: series.title,
          ...(series.start_year != null ? { year: series.start_year } : {}),
          categories,
          issue: issue.issueIdentifier,
        },
        target: {
          resourceRef,
          domain: "comic",
          title: series.title,
          ...(series.start_year != null ? { year: series.start_year } : {}),
        },
        matcher: comicIssueMatcher({
          series: series.title,
          issueIdentifier: issue.issueIdentifier,
        }),
      };
    }
    // comic-volume: acquire a pack covering the still-wanted issues
    const series = await comics.getSeries(id);
    if (!series) return null;
    const wanted = (await comics.recomputeWanted(id)).map((w) => w.issueIdentifier);
    return {
      intent: {
        domain: "comic",
        granularity: "season",
        title: series.title,
        ...(series.start_year != null ? { year: series.start_year } : {}),
        categories,
      },
      target: { resourceRef, domain: "comic", title: series.title },
      matcher: comicPackMatcher({ series: series.title, wantedIssues: wanted }),
    };
  }
  async adult(
    id: string,
    resourceRef: string
  ): Promise<{ intent: SearchIntent; target: DecisionTarget; matcher: DomainMatcher } | null> {
    if (!(await adultDomainEnabled(this.deps.db))) return null;
    const ref = parseAdultItemRef(resourceRef);
    if (!ref || ref.identityId !== id.toLowerCase()) return null;
    const item = await new AdultRepository(this.deps.db).item(ref.identityId).catch(() => null);
    if (!item || item.kind !== ref.kind) return null;
    const studioNames = item.studio
      ? [
          item.studio.name,
          ...(
            await this.deps.db
              .selectFrom("adult_studios as s")
              .innerJoin("adult_studios as parent", "parent.identity_id", "s.parent_identity_id")
              .select("parent.name")
              .where("s.identity_id", "=", item.studio.identityId)
              .execute()
          ).map((row) => row.name),
        ]
      : [];
    const performerNames = item.performers.map((p) => p.asName ?? p.name);
    const file = item.fileAssetId
      ? await this.deps.db
          .selectFrom("file_assets")
          .select(["path", "import_quality"])
          .where("id", "=", item.fileAssetId)
          .where("missing_since", "is", null)
          .executeTakeFirst()
      : undefined;
    const currentQuality = file
      ? ((file.import_quality as ReturnType<typeof classifyQuality> | null) ??
        adultQuality(parseRelease(path.basename(file.path)), path.basename(file.path)))
      : undefined;
    const year = item.releaseDate ? Number(item.releaseDate.slice(0, 4)) : undefined;
    const categories = adultCategories();
    if (item.kind === "movie")
      return {
        intent: {
          domain: "adult",
          granularity: "item",
          title: item.title,
          ...(year !== undefined ? { year } : {}),
          categories,
        },
        target: {
          resourceRef,
          domain: "adult",
          title: item.title,
          ...(year !== undefined ? { year } : {}),
          ...(currentQuality && currentQuality !== "Unknown" ? { currentQuality } : {}),
        },
        matcher: adultMovieMatcher({ title: item.title, year: year ?? null, studioNames }),
      };
    const sameDay =
      item.studio && item.releaseDate
        ? await this.deps.db
            .selectFrom("adult_scenes")
            .select("identity_id")
            .where("studio_identity_id", "=", item.studio.identityId)
            .where("release_date", "=", item.releaseDate)
            .where("identity_id", "!=", item.identityId)
            .where("wanted", "=", 1)
            .where("file_asset_id", "is", null)
            .execute()
        : [];
    const dated = item.releaseDate ? item.releaseDate.slice(2).replace(/-/g, " ") : "";
    const studio = item.studio?.name ?? "";
    return {
      intent: {
        domain: "adult",
        granularity: "item",
        title: [studio, dated].filter(Boolean).join(" ") || item.title,
        aliases: [
          ...(performerNames[0] ? [`${studio} ${performerNames[0]}`.trim()] : []),
          `${studio} ${item.title}`.trim(),
        ],
        categories,
      },
      target: {
        resourceRef,
        domain: "adult",
        title: item.title,
        ...(item.releaseDate ? { airDate: item.releaseDate } : {}),
        ...(currentQuality && currentQuality !== "Unknown" ? { currentQuality } : {}),
      },
      matcher: adultSceneMatcher({
        studioNames,
        releaseDate: item.releaseDate,
        performerNames,
        title: item.title,
        sameDayCompetitors: sameDay.length,
      }),
    };
  }
  async #sceneNumbers(
    episodeId: string,
    tvdb: {
      seriesId: string;
      season: number | null;
      episode: number | null;
      absolute: number | null;
    }
  ): Promise<{
    sceneSeason?: number;
    sceneEpisode?: number;
    sceneAbsolute?: number;
    sceneNumberingConflict?: boolean;
  }> {
    const row = await this.deps.db
      .selectFrom("scene_mappings")
      .select(["scene_season", "scene_episode", "scene_absolute"])
      .where("episode_identity_id", "=", episodeId)
      .executeTakeFirst();
    // Does ANOTHER episode of this series carry this episode's TVDB number as its scene number?
    // Then a release numbered like this episode is ambiguous (review it, never guess).
    const clash =
      tvdb.season != null && tvdb.episode != null
        ? await this.deps.db
            .selectFrom("scene_mappings")
            .select("episode_identity_id")
            .where("series_identity_id", "=", tvdb.seriesId)
            .where("episode_identity_id", "!=", episodeId)
            .where((eb) =>
              eb.or([
                eb.and([
                  eb("scene_season", "=", tvdb.season!),
                  eb("scene_episode", "=", tvdb.episode!),
                ]),
                ...(tvdb.absolute != null ? [eb("scene_absolute", "=", tvdb.absolute)] : []),
              ])
            )
            .executeTakeFirst()
        : undefined;
    return {
      ...(row?.scene_season != null && row.scene_episode != null
        ? { sceneSeason: row.scene_season, sceneEpisode: row.scene_episode }
        : {}),
      ...(row?.scene_absolute != null ? { sceneAbsolute: row.scene_absolute } : {}),
      ...(clash ? { sceneNumberingConflict: true } : {}),
    };
  }
  async #comicIssueAcquisitionAllowed(issue: {
    wanted: boolean;
    fileAssetId: string | null;
  }): Promise<boolean> {
    if (!issue.fileAssetId) return true;
    if (!issue.wanted) return false;
    const asset = await this.deps.db
      .selectFrom("file_assets")
      .select("missing_since")
      .where("id", "=", issue.fileAssetId)
      .executeTakeFirst();
    return Boolean(asset?.missing_since);
  }
}
function bookCategories(): number[] {
  const c = Number(getDomain("book").defaultIndexerCategory);
  return Number.isFinite(c) ? [c] : [];
}
export function normalizeBookFormat(value: string | null | undefined): DesiredFormat | null {
  const v = (value ?? "").trim().toLowerCase();
  return v === "epub" || v === "pdf" || v === "azw3" || v === "mobi" ? (v as DesiredFormat) : null;
}
function adultCategories(): number[] {
  const c = Number(getDomain("adult").defaultIndexerCategory);
  return Number.isFinite(c) ? [c] : [];
}
export async function adultDomainEnabled(db: Db): Promise<boolean> {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", "adult.enabled")
    .executeTakeFirst();
  return row?.value === "1";
}
function comicCategories(): number[] {
  const cats = new Set<number>();
  for (const key of ["comic", "book"] as const) {
    const c = Number(getDomain(key).defaultIndexerCategory);
    if (Number.isFinite(c)) cats.add(c);
  }
  return [...cats];
}

export function createAcquisitionTargetRegistry(
  db: Db,
  audioWitness: () => AudiobookIntentWitness | undefined,
  musicAlbum?: MusicAlbumAcquisitionPorts
) {
  const handlers = new BuiltinTargetResolvers({ db }, audioWitness);
  const registry = new DomainBehaviorRegistry<AcquisitionTargetPorts>();
  registry.register({
    declaration: getDomain("movie"),
    resourceKinds: ["movie"],
    ports: { resolve: (request) => handlers.movie(request) },
  });
  registry.register({
    declaration: getDomain("series"),
    resourceKinds: ["episode", "season"],
    ports: {
      resolve: (request) => {
        const kind = request.resourceRef.slice(0, request.resourceRef.indexOf(":"));
        return kind === "episode" ? handlers.episode(request) : handlers.season(request);
      },
    },
  });
  registry.register({
    declaration: getDomain("book"),
    resourceKinds: ["book-work", "book-edition"],
    ports: {
      resolve: (request) => handlers.book(request.resourceRef, request.representationTag ?? null),
    },
  });
  registry.register({
    declaration: getDomain("comic"),
    resourceKinds: ["comic-issue", "comic-volume"],
    ports: {
      resolve: (request) => {
        const [kind, ...id] = request.resourceRef.split(":");
        if (kind !== "comic-issue" && kind !== "comic-volume") return Promise.resolve(null);
        return handlers.comic(kind, id.join(":"), request.resourceRef);
      },
    },
  });
  registry.register({
    declaration: getDomain("adult"),
    resourceKinds: ["adult-scene", "adult-movie"],
    ports: {
      resolve: (request) =>
        handlers.adult(
          request.resourceRef.slice(request.resourceRef.indexOf(":") + 1),
          request.resourceRef
        ),
    },
  });
  registry.register({
    declaration: getDomain("audiobook"),
    resourceKinds: ["audiobook-edition"],
    ports: { resolve: (request) => handlers.audio(request) },
  });
  registry.register({
    declaration: getDomain("music"),
    resourceKinds: ["album"],
    // A not-wanted album resolves to nothing, so no path (search, delay resume, RSS) can grab it.
    ports: { resolve: (request) => resolveMusicAlbumTarget(musicAlbum, request.resourceRef) },
  });
  return registry;
}

/**
 * The custom-format score of a library file, from its active operator format override, when that
 * override still describes the same bytes; null when the score is not known.
 */
export async function currentFileFormatScore(
  db: Db,
  fileAssetId: string | undefined,
  domain: "movie" | "series",
  policy?: DecisionPolicy
): Promise<number | null> {
  if (!fileAssetId || !policy) return null;
  const row = await db
    .selectFrom("file_custom_format_overrides as o")
    .innerJoin("file_assets as f", "f.id", "o.file_asset_id")
    .select([
      "o.format_ids",
      "o.device_id",
      "o.inode",
      "o.size_bytes",
      "o.quick_hash",
      "f.device_id as fileDeviceId",
      "f.inode as fileInode",
      "f.size_bytes as fileSizeBytes",
      "f.quick_hash as fileQuickHash",
    ])
    .where("o.file_asset_id", "=", fileAssetId)
    .where("o.active", "=", 1)
    .where("f.missing_since", "is", null)
    .executeTakeFirst();
  if (
    !row ||
    row.device_id !== row.fileDeviceId ||
    row.inode !== row.fileInode ||
    row.quick_hash !== row.fileQuickHash ||
    Number(row.size_bytes) !== Number(row.fileSizeBytes)
  )
    return null;
  let ids: unknown;
  try {
    ids = JSON.parse(row.format_ids);
  } catch {
    return null;
  }
  if (!Array.isArray(ids)) return null;
  const applicable = new Set(
    policy.formats
      .filter((format) => format.mediaDomains == null || format.mediaDomains.includes(domain))
      .map((format) => format.id)
  );
  let score = 0;
  for (const id of ids) {
    if (typeof id !== "string") return null;
    if (applicable.has(id)) score += policy.formatScores[id] ?? 0;
  }
  return Number.isFinite(score) ? score : null;
}
