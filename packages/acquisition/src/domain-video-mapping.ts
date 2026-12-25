import path from "node:path";
import { nowIso, type GrabsTable, type Db } from "@mediarr/database";
import { videoUpgradeDispatchProtected, readVideoUpgradeProtectionRow, videoUpgradeOwnerOccupied,
  readSeriesEpisodeOrderNumbers, episodeOrderNaming,
  assertSeriesEpisodeOrderCurrent, EpisodeOrderNeedsReviewError,
  DomainBehaviorRegistry,
  getDomain,
  resolveVideoRoots,
  readVideoRootOverrides,
  VideoRootOverrideError,
  type MovieRepository,
  type SeriesRepository,
  type RepresentationProfileRepository,
  type RootFolderRepository,
  type MovieRepresentationRepository,
  type EpisodeRepresentationRepository,
} from "@mediarr/domain";
import type { SeedContractStore } from "@mediarr/download-clients";
import { AdultRepository, parseAdultItemRef, adultQuality } from "@mediarr/adult";
import {
  classifyQuality,
  isRevisionNonRegression,
  isStrictRevisionUpgrade,
  parseRelease,
  qualityRank,
  readReleaseRevision,
  releaseRevision,
  REVISION_PREFERENCES,
  scoreFormats,
  type DecisionPolicy,
  type QualityName,
} from "@mediarr/release-engine";
import { namingMediaInfo, seriesUsesSeasonFolder, type NamingEngine, type NamingMediaInfo } from "@mediarr/naming";
import { adultDomainEnabled, currentFileFormatScore } from "./domain-target-handlers.js";
import { readAdoptionPackPin } from "./adoption-pack-pin.js";
import type { OrchestratorDeps, ImportResult } from "./orchestrator.js";

export class RepresentationSlotUnresolvedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepresentationSlotUnresolvedError";
  }
}

export async function resolveVideoAcquisitionRoots(
  ...args: Parameters<typeof resolveVideoRoots>
): ReturnType<typeof resolveVideoRoots> {
  try {
    return await resolveVideoRoots(...args);
  } catch (error) {
    if (error instanceof VideoRootOverrideError)
      throw new RepresentationSlotUnresolvedError(error.message);
    throw error;
  }
}
type SlotGrab = Pick<
  GrabsTable,
  "id" | "representation_slot" | "representation_slot_id" | "representation_slot_key"
>;
export function isSlottedGrab(grab: SlotGrab): boolean {
  return Boolean(
    grab.representation_slot_id ?? grab.representation_slot_key ?? grab.representation_slot
  );
}
export interface VideoImportMapping {
  sourcePath: string;
  targetPath: string;
  rootPath: string;
  quality: string;
  /** Exact already-resolved metadata; no new lookup, policy or attachment behavior. */
  auditOwnership?: { kind: "movie" | "series"; parentId: string; itemId: string; editionId: string | null; slotKey: string }[];
  attach: (id: string) => Promise<void>;
  assertCurrent?: (db: Db) => Promise<void>;
  replaces: string[];
}
interface MappingContext {
  grab: GrabsTable & { resource_ref: string };
  mediaFiles: { path: string; size: number }[];
  parsedGrab: ReturnType<typeof parseRelease>;
}
type MappingResult =
  | { kind: "result"; result: ImportResult }
  | { kind: "mapped"; mappings: VideoImportMapping[]; packEpisodesSkipped: number };
export interface VideoMappingPorts {
  map: (context: MappingContext) => Promise<MappingResult>;
}
export interface VideoMappingServices {
  movies: MovieRepository;
  series: SeriesRepository;
  repProfiles: RepresentationProfileRepository;
  roots: RootFolderRepository;
  movieReps: MovieRepresentationRepository;
  episodeReps: EpisodeRepresentationRepository;
  seedContracts: SeedContractStore;
  naming: () => NamingEngine;
  resolveMovieSlot: (
    movieId: string,
    editionId: string,
    grab: SlotGrab
  ) => Promise<{
    representationId: string;
    rootPath: string;
    currentFiles: string[];
    label: string;
    merged: boolean;
  } | null>;
  episodeSlotKeyForTag: (seriesId: string, grab: SlotGrab) => Promise<string | null>;
  episodeSlotFiles: (episodeIds: string[], slotKey: string) => Promise<string[]>;
  appSetting: (key: string) => Promise<string | null>;
}
/** Map through domain aggregates first; the shared journal performs every resulting file effect. */
/** The file's media information for naming; an unavailable or failed probe leaves the tokens empty. */
export async function probeNamingMediaInfo(
  deps: Pick<OrchestratorDeps, "analyzeMedia">,
  filePath: string
): Promise<NamingMediaInfo | null> {
  if (!deps.analyzeMedia) return null;
  try {
    return namingMediaInfo(await deps.analyzeMedia(filePath));
  } catch {
    return null;
  }
}

/** Live library files among `paths` that the pack file does not upgrade; empty when it upgrades all. */
async function filesPackDoesNotUpgrade(
  db: Db,
  paths: string[],
  candidate: { quality: QualityName; title: string; sizeBytes: number },
  policy: DecisionPolicy | null
): Promise<string[]> {
  const current = await db
    .selectFrom("file_assets")
    .select(["id", "path", "import_quality", "import_revision"])
    .where("path", "in", paths)
    .where("missing_since", "is", null)
    .execute();
  const kept: string[] = [];
  for (const file of current)
    if (!(await packFileUpgrades(db, file, candidate, policy))) kept.push(file.path);
  return kept;
}

/**
 * A higher quality rank is an upgrade and a lower one never is. At the same rank only a strict
 * revision upgrade or a higher known custom-format score (without a revision regression) is.
 * An unknown candidate quality, or a profile without upgrades, keeps the current file.
 */
async function packFileUpgrades(
  db: Db,
  current: { id: string; path: string; import_quality: string | null; import_revision: string | null },
  candidate: { quality: QualityName; title: string; sizeBytes: number },
  policy: DecisionPolicy | null
): Promise<boolean> {
  if (candidate.quality === "Unknown") return false;
  if (policy && !policy.upgradesAllowed) return false;
  const currentQuality =
    (current.import_quality as QualityName | null) ??
    classifyQuality(parseRelease(path.basename(current.path)).quality);
  const currentRank = qualityRank(currentQuality, policy?.qualityGroups);
  const candidateRank = qualityRank(candidate.quality, policy?.qualityGroups);
  if (candidateRank !== currentRank) return candidateRank > currentRank;
  const installed = readReleaseRevision(current.import_revision);
  if (!installed) return false;
  const parsed = parseRelease(candidate.title);
  const revision = releaseRevision(parsed);
  if (!isRevisionNonRegression(revision, installed)) return false;
  const preference = policy?.revisionPreference?.series;
  const upgradeToRevision =
    preference === undefined || !REVISION_PREFERENCES.includes(preference) || preference === "preferAndUpgrade";
  if (upgradeToRevision && isStrictRevisionUpgrade(revision, installed)) return true;
  const currentScore = policy
    ? await currentFileFormatScore(db, current.id, "series", policy)
    : null;
  if (currentScore === null || !policy) return false;
  return (
    scoreFormats(policy.formats, policy.formatScores, parsed, candidate.title, candidate.sizeBytes, "series")
      .totalScore > currentScore
  );
}

export function createVideoMappingRegistry(deps: OrchestratorDeps, services: VideoMappingServices) {
  const registry = new DomainBehaviorRegistry<VideoMappingPorts>();
  registry.register({
    declaration: getDomain("movie"),
    resourceKinds: ["movie"],
    ports: {
      map: async ({ grab, mediaFiles, parsedGrab }) => {
        const mappings: VideoImportMapping[] = [];
        const movieId = grab.resource_ref.slice("movie:".length);
        const movie = await services.movies.get(movieId);
        if (!movie)
          return {
            kind: "result",
            result: {
              status: "failed",
              planId: null,
              importedFiles: [],
              replacedFiles: [],
              reason: "movie missing",
            },
          };
        const main = mediaFiles.reduce((a, b) => (a.size >= b.size ? a : b));
        const quality = classifyQuality(parseRelease(path.basename(main.path)).quality);
        const edition = movie.editions.find((e) => e.isDefault) ?? movie.editions[0]!;

        // Representation-aware placement (M18/M19): a slot-tagged grab imports into the slot's root
        // (split) or a shared folder with a representation-labeled filename (merged, for Plex/
        // Jellyfin/Emby version grouping), attaches to that representation only — so a 2160p import
        // NEVER recycles the 1080p file. Untagged grabs keep the legacy edition-level behavior.
        const slotResolved = isSlottedGrab(grab)
          ? await services.resolveMovieSlot(movie.identityId, edition.id, grab)
          : null;
        const movieRoot = slotResolved?.rootPath ?? deps.libraryRoots.movie;
        if (await videoUpgradeDispatchProtected(deps.db, grab.resource_ref, grab.representation_slot_key)) return { kind: "result", result: { status: "needs_review", planId: null, importedFiles: [], replacedFiles: [], reason: "upgrade_protected" } };

        const named = services.naming().movie({
          title: movie.title,
          year: movie.year,
          // editorial edition and technical representation are orthogonal — both feed naming
          ...(edition.name ? { edition: edition.name } : {}),
          ...(slotResolved
            ? { representation: slotResolved.label, merged: slotResolved.merged }
            : {}),
          quality: quality === "Unknown" ? classifyQuality(parsedGrab.quality) : quality,
          releaseGroup: parsedGrab.releaseGroup,
          extension: path.extname(main.path),
          ...(services.naming().usesMediaInfo("movie")
            ? { mediaInfo: await probeNamingMediaInfo(deps, main.path), sourceName: `${grab.release_title} ${path.basename(main.path)}` }
            : {}),
        });

        mappings.push({
          sourcePath: main.path,
          targetPath: named.fullPath(movieRoot),
          rootPath: movieRoot,
          quality: quality === "Unknown" ? classifyQuality(parsedGrab.quality) : quality,
          ...(!slotResolved || grab.representation_slot_key ? { auditOwnership: [{ kind: "movie" as const, parentId: movieId, itemId: movieId, editionId: edition.id, slotKey: grab.representation_slot_key ?? "default" }] } : {}),
          attach: slotResolved
            ? async (fileAssetId) => {
                await services.movies.attachFile(edition.id, fileAssetId); // aggregate compat
                await services.movieReps.attachFile(slotResolved.representationId, fileAssetId);
                await deps.events.append("representation.published", {
                  ...(grab.resource_ref ? { resourceRef: grab.resource_ref } : {}),
                  payload: {
                    slot: grab.representation_slot,
                    label: slotResolved.label,
                    placement: slotResolved.merged ? "merged" : "split",
                    edition: edition.name ?? "default",
                  },
                });
              }
            : async (fileAssetId) => services.movies.attachFile(edition.id, fileAssetId),
          // slot-scoped replaces: only this representation's own files are superseded on upgrade
          replaces: slotResolved ? slotResolved.currentFiles : edition.files.map((f) => f.path),
        });
        return { kind: "mapped", mappings, packEpisodesSkipped: 0 };
      },
    },
  });
  registry.register({
    declaration: getDomain("adult"),
    resourceKinds: ["adult-scene", "adult-movie"],
    ports: {
      map: async ({ grab, mediaFiles, parsedGrab }) => {
        const mappings: VideoImportMapping[] = [];
        // Adult scene/movie (TODO 258): the largest media file, named into the domain's own root.
        // A disabled domain or a missing root holds the import for review; nothing lands.
        const ref = parseAdultItemRef(grab.resource_ref);
        const adultRoot = deps.libraryRoots.adult;
        if (!ref || !adultRoot || !(await adultDomainEnabled(deps.db)))
          return {
            kind: "result",
            result: {
              status: "needs_review",
              planId: null,
              importedFiles: [],
              replacedFiles: [],
              reason: "adult domain disabled or without a library root",
            },
          };
        const adult = new AdultRepository(deps.db);
        const item = await adult.item(ref.identityId).catch(() => null);
        if (!item || item.kind !== ref.kind)
          return {
            kind: "result",
            result: {
              status: "failed",
              planId: null,
              importedFiles: [],
              replacedFiles: [],
              reason: "adult item missing",
            },
          };
        const main = mediaFiles.reduce((a, b) => (a.size >= b.size ? a : b));
        const fileQuality = adultQuality(
          parseRelease(path.basename(main.path)),
          path.basename(main.path)
        );
        const quality =
          fileQuality === "Unknown" ? adultQuality(parsedGrab, grab.release_title) : fileQuality;
        const named = services.naming().adult({
          kind: item.kind,
          title: item.title,
          studio: item.studio?.name ?? null,
          date: item.releaseDate,
          performers: item.performers.map((p) => p.asName ?? p.name),
          code: item.code,
          quality: quality === "Unknown" ? null : quality,
          releaseGroup: parsedGrab.releaseGroup,
          extension: path.extname(main.path),
        });
        const current = item.fileAssetId
          ? await deps.db
              .selectFrom("file_assets")
              .select("path")
              .where("id", "=", item.fileAssetId)
              .executeTakeFirst()
          : undefined;
        mappings.push({
          sourcePath: main.path,
          targetPath: named.fullPath(adultRoot),
          rootPath: adultRoot,
          quality,
          attach: async (fileAssetId) => {
            await deps.db
              .updateTable("adult_scenes")
              .set({
                file_asset_id: fileAssetId,
                wanted: 0,
                last_error: null,
                updated_at: nowIso(),
              })
              .where("identity_id", "=", item.identityId)
              .execute();
          },
          replaces: current ? [current.path] : [],
        });
        return { kind: "mapped", mappings, packEpisodesSkipped: 0 };
      },
    },
  });
  registry.register({
    declaration: getDomain("series"),
    resourceKinds: ["episode", "season", "seasons", "series"],
    ports: {
      map: async ({ grab, mediaFiles, parsedGrab }) => {
        const mappings: VideoImportMapping[] = [];
        let packEpisodesSkipped = 0;
        const [kind] = grab.resource_ref.split(":");
        // episode / season pack: parse EVERY file and map to concrete episodes
        const pack = kind === "season" || kind === "seasons";
        if (kind === "series") return { kind: "result", result: { status: "needs_review", planId: null, importedFiles: [], replacedFiles: [], reason: "Complete-series import requires explicit episode-scope review" } };
        // a released adoption is still treated as adopted (fail closed: its pin/single-episode rules apply)
        const adopted = ["migration-adoption", "migration-adoption-released"].includes(
          (await services.seedContracts.getByGrab(grab.id))?.source ?? ""
        );
        // One gate for adopted packs (ledger #219 + 2026-10-29 decision 3): the grab must carry a
        // self-consistent reviewed episode pin (plan hash + digest), and the current Partial import
        // context must be exactly that reviewed pack with a scope covering the whole pin.
        const adoptedPackPin = adopted && pack ? await readAdoptionPackPin(deps.db, grab) : null;
        if (adopted && pack && !adoptedPackPin)
          throw new RepresentationSlotUnresolvedError(
            "adopted pack has no self-consistent reviewed episode pin; packs require separate review"
          );
        if (
          adoptedPackPin &&
          !((await deps.allowsAdoptedPack?.(grab.resource_ref, adoptedPackPin)) ?? false)
        )
          throw new RepresentationSlotUnresolvedError(
            "adopted pack imports only under Partial with a scope matching its reviewed episode pin"
          );
        if (adopted && !adoptedPackPin && (kind !== "episode" || mediaFiles.length !== 1)) {
          throw new RepresentationSlotUnresolvedError(
            "adopted download requires exactly one media file for its reviewed episode; packs require separate review"
          );
        }
        const seriesId = pack
          ? grab.resource_ref.split(":")[1]!
          : (
              await deps.db
                .selectFrom("episodes")
                .select(["series_identity_id"])
                .where("identity_id", "=", grab.resource_ref.slice("episode:".length))
                .executeTakeFirstOrThrow()
            ).series_identity_id;
        const series = await services.series.get(seriesId);
        // Sonarr "Season Folder" off: episodes go directly into the series folder.
        const seasonFolder = seriesUsesSeasonFolder(
          (await deps.db.selectFrom("series").select("monitor_policy").where("identity_id", "=", seriesId)
            .executeTakeFirst())?.monitor_policy
        );
        if (!series)
          return {
            kind: "result",
            result: {
              status: "failed",
              planId: null,
              importedFiles: [],
              replacedFiles: [],
              reason: "series missing",
            },
          };
        const allEpisodes = series.seasons.flatMap((s) => s.episodes);
        const order = await readSeriesEpisodeOrderNumbers(deps.db, seriesId);
        if (grab.episode_order_revision != null
          ? grab.episode_order_revision !== order.revision
          : order.kind !== "aired")
          throw new EpisodeOrderNeedsReviewError(["grab-episode-order-selection-changed"]);
        const upgradeProtected = (await readVideoUpgradeProtectionRow(deps.db, "series", seriesId))?.protected === 1;
        // C3/H6: the grab's representation tag → the episode representation SLOT this import fills.
        let repSlotKey = isSlottedGrab(grab)
          ? await services.episodeSlotKeyForTag(seriesId, grab)
          : null;
        const assigned = await deps.db
          .selectFrom("series")
          .select("representation_profile_id")
          .where("identity_id", "=", seriesId)
          .executeTakeFirstOrThrow();
        const profile = await services.repProfiles.resolveForItem(
          "series",
          assigned.representation_profile_id
        );
        const rootOverrides = await readVideoRootOverrides(deps.db, {
          domain: "series",
          id: seriesId,
        });
        if (repSlotKey === null && rootOverrides.length) {
          if (profile?.slots.length !== 1)
            throw new RepresentationSlotUnresolvedError(
              "Legacy series grab has no unambiguous overridden slot"
            );
          repSlotKey = profile.slots[0]!.key;
        }
        const slot = profile?.slots.find((candidate) => candidate.key === repSlotKey);
        const durableRep = grab.representation_slot_id
          ? await deps.db
              .selectFrom("episode_representations")
              .select(["root_folder_id", "episode_identity_id"])
              .where("id", "=", grab.representation_slot_id)
              .executeTakeFirst()
          : undefined;
        const merged =
          repSlotKey !== null &&
          (await services.appSetting("representation.placement")) === "merged";
        const roots =
          profile && slot
            ? await resolveVideoAcquisitionRoots(
                deps.db,
                { domain: "series", id: seriesId },
                profile,
                slot.key,
                merged ? "merged" : "split"
              )
            : null;
        if (
          rootOverrides.length &&
          (!roots || (durableRep && durableRep.root_folder_id !== roots.configuredRootFolderId))
        )
          throw new RepresentationSlotUnresolvedError(
            "Series root override differs from its realized representation"
          );
        const rootId = merged
          ? (roots?.placementRootFolderId ?? profile?.slots[0]?.rootFolderId)
          : (durableRep?.root_folder_id ?? roots?.configuredRootFolderId ?? slot?.rootFolderId);
        const root = rootId ? await services.roots.get(rootId) : undefined;
        if (rootId && (!root || root.domain !== "series"))
          throw new RepresentationSlotUnresolvedError(
            `grab ${grab.id} has an unavailable series representation root`
          );
        const episodeRoot = root?.path ?? deps.libraryRoots.series;
        // The profile an occupied episode's upgrade is judged by (loaded once, only for packs).
        let packPolicy: DecisionPolicy | null | undefined;
        const packUpgradePolicy = async (): Promise<DecisionPolicy | null> => {
          if (packPolicy !== undefined) return packPolicy;
          const profileId =
            slot?.qualityProfileId ??
            (repSlotKey === null
              ? profile?.slots.find((candidate) => candidate.key === "default")?.qualityProfileId
              : undefined);
          packPolicy =
            profileId && deps.loadPolicyForProfile
              ? await deps.loadPolicyForProfile(profileId, deps.db)
              : ((await deps.loadDefaultPolicy?.(deps.db)) ?? null);
          return packPolicy;
        };

        for (const file of mediaFiles) {
          const parsedFile = parseRelease(path.basename(file.path));
          // anime absolute fallback: match by absolute number when SxxExx missing
          let matched = allEpisodes.filter(
            (e) => order.kind === "absolute"
              ? parsedFile.absoluteEpisodes.includes(order.members.get(e.identityId)!.absolute!)
              : order.kind === "dvd"
                ? parsedFile.seasons.includes(order.members.get(e.identityId)!.season!) &&
                  parsedFile.episodes.includes(order.members.get(e.identityId)!.episode)
                :
              (parsedFile.seasons.includes(e.seasonNumber) &&
                parsedFile.episodes.includes(e.episodeNumber)) ||
              (parsedFile.absoluteEpisodes.length > 0 &&
                e.absoluteNumber != null &&
                parsedFile.absoluteEpisodes.includes(e.absoluteNumber)) ||
              (parsedFile.airDate != null && e.airDate === parsedFile.airDate)
          );
          if (order.kind === "aired" && !adopted && matched.length === 0 && kind === "episode" && mediaFiles.length === 1) {
            // single-file grab for a known episode: trust the grab's own target
            const targetEpisode = allEpisodes.find(
              (e) => e.identityId === grab.resource_ref!.slice("episode:".length)
            );
            if (targetEpisode) matched = [targetEpisode];
          }
          if (
            adopted &&
            (adoptedPackPin
              ? matched.some((e) => !adoptedPackPin.includes(`episode:${e.identityId}`))
              : matched.length !== 1 || `episode:${matched[0]!.identityId}` !== grab.resource_ref)
          ) {
            throw new RepresentationSlotUnresolvedError(
              "adopted episode payload does not match its exact reviewed resource"
            );
          }
          if (matched.length === 0) continue; // unmatched extras stay put (never guessed into place)
          if (order.kind !== "aired" && (kind === "episode"
            ? !matched.some((episode) => `episode:${episode.identityId}` === grab.resource_ref)
            : matched.some((episode) => episode.seasonNumber !== Number(grab.resource_ref.split(":")[2]))))
            throw new EpisodeOrderNeedsReviewError(["payload-outside-selected-order-target"]);
          if (
            deps.verifyImportResources &&
            !(await deps.verifyImportResources(
              matched.map((episode) => `episode:${episode.identityId}`)
            ))
          ) {
            throw new RepresentationSlotUnresolvedError(
              "parsed episode mappings are outside the reviewed import scope"
            );
          }

          if (upgradeProtected) {
            const occupied = [];
            for (const episode of matched) if (await videoUpgradeOwnerOccupied(deps.db, { kind: "series", parentId: seriesId, itemId: episode.identityId, editionId: null, slotKey: repSlotKey ?? "default" })) occupied.push(episode.identityId);
            if (occupied.length && (!pack || occupied.length !== matched.length)) return { kind: "result", result: { status: "needs_review", planId: null, importedFiles: [], replacedFiles: [], reason: "upgrade_protected: indivisible mapping includes an occupied target" } };
            if (occupied.length) {
              packEpisodesSkipped++;
              await deps.events.append("import.pack_episode_skipped", { resourceRef: grab.resource_ref, payload: { grabId: grab.id, episodes: occupied, reason: "upgrade_protected" } });
              continue;
            }
          }
          const numbering = episodeOrderNaming(matched, order);
          const season = numbering.season;
          const isAnime =
            numbering.namingMode === "anime" ||
            (order.kind === "aired" && matched.some((e) => e.absoluteNumber != null) && parsedFile.absoluteEpisodes.length > 0);
          const isDaily = order.kind === "aired" && parsedFile.airDate != null;
          const quality = classifyQuality(parsedFile.quality);
          const named = services.naming().episode({
            seriesTitle: series.title,
            seriesYear: series.year,
            ...(repSlotKey ? { representation: repSlotKey, merged } : {}),
            season,
            episodes: numbering.episodes,
            episodeTitles: matched.map((e) => e.title ?? ""),
            ...(isAnime
              ? { absoluteEpisodes: numbering.absoluteEpisodes.filter((n): n is number => n != null) }
              : {}),
            ...(isDaily ? { airDate: parsedFile.airDate } : {}),
            kind: isAnime ? "anime" : isDaily ? "daily" : "standard",
            quality: quality === "Unknown" ? classifyQuality(parsedGrab.quality) : quality,
            releaseGroup: parsedFile.releaseGroup ?? parsedGrab.releaseGroup,
            extension: path.extname(file.path),
            ...(seasonFolder ? {} : { seasonFolder: false }),
            ...(services.naming().usesMediaInfo("episode")
              ? { mediaInfo: await probeNamingMediaInfo(deps, file.path), sourceName: `${grab.release_title} ${path.basename(file.path)}` }
              : {}),
          });
          const episodeIds = matched.map((e) => e.identityId);
          // C3/H6: when this grab serves a representation slot, scope the upgrade `replaces` to THAT
          // slot's current files only (a UHD import never supersedes the HD file), and attach the new
          // file to the episode representation. Single-representation series keep the legacy behavior.
          let replaces: string[];
          if (repSlotKey) {
            replaces = await services.episodeSlotFiles(episodeIds, repSlotKey);
          } else {
            replaces = matched.flatMap((e) => e.files.map((f) => f.path));
          }
          if (
            pack &&
            replaces.length > 0 &&
            // an adopted pack never replaces in any mode (2026-10-30): occupied episodes keep their copy
            (adoptedPackPin !== null || (await deps.skipOccupiedPackEpisodes?.()))
          ) {
            // the existing copy stays exactly as it is; the episode keeps its current file
            await deps.events.append("import.pack_episode_skipped", {
              ...(grab.resource_ref ? { resourceRef: grab.resource_ref } : {}),
              payload: {
                grabId: grab.id,
                episodes: episodeIds,
                reason: "the episode already has a file in this slot",
              },
            });
            packEpisodesSkipped += 1;
            continue;
          }
          if (pack && replaces.length > 0) {
            // A pack is grabbed for its missing episodes. An occupied episode keeps its file unless
            // this pack file is an upgrade for it under the profile (Sonarr's import upgrade check).
            const kept = await filesPackDoesNotUpgrade(
              deps.db,
              replaces,
              {
                quality: quality === "Unknown" ? classifyQuality(parsedGrab.quality) : quality,
                title: grab.release_title,
                sizeBytes: file.size,
              },
              await packUpgradePolicy()
            );
            if (kept.length > 0) {
              await deps.events.append("import.pack_episode_skipped", {
                ...(grab.resource_ref ? { resourceRef: grab.resource_ref } : {}),
                payload: {
                  grabId: grab.id,
                  episodes: episodeIds,
                  reason: "the pack file is not an upgrade for the episode's current file",
                },
              });
              packEpisodesSkipped += 1;
              continue;
            }
          }
          mappings.push({
            sourcePath: file.path,
            targetPath: named.fullPath(episodeRoot),
            rootPath: episodeRoot,
            quality: quality === "Unknown" ? classifyQuality(parsedGrab.quality) : quality,
            auditOwnership: episodeIds.map(itemId => ({ kind: "series" as const, parentId: seriesId, itemId, editionId: null, slotKey: repSlotKey ?? "default" })),
            assertCurrent: async (db) => {
              const current = await assertSeriesEpisodeOrderCurrent(db, seriesId);
              if ((current?.revision ?? "aired-default") !== order.revision)
                throw new EpisodeOrderNeedsReviewError(["episode-order-selection-changed"]);
            },
            attach: async (fileAssetId) => {
              await services.series.mapFileToEpisodes(fileAssetId, episodeIds);
              if (repSlotKey) {
                for (const epId of episodeIds) {
                  const repId = await services.episodeReps.ensureSlot({
                    episodeIdentityId: epId,
                    slotKey: repSlotKey,
                    rootFolderId: roots
                      ? roots.configuredRootFolderId
                      : slot
                        ? slot.rootFolderId
                        : (rootId ?? null),
                    monitored: true,
                  });
                  await services.episodeReps.attachFile(repId, fileAssetId);
                }
                await deps.events.append("representation.published", {
                  ...(grab.resource_ref ? { resourceRef: grab.resource_ref } : {}),
                  payload: { slot: repSlotKey, domain: "episode" },
                });
              }
            },
            replaces,
          });
        }
        return { kind: "mapped", mappings, packEpisodesSkipped: packEpisodesSkipped };
      },
    },
  });
  return registry;
}
