import {
  comicArchivePolicySchema,
  type ComicArchivePolicy,
} from "@mediarr/contracts/requests/comic-archive-policy";
import { readComicProfilePolicy } from "../services/comicArchiveProfiles.js";
import {
  nextProfileScoreRevision,
  validateCanonicalProfileScores,
} from "../services/profileScoreWrite.js";
import { beginConfigRestorePoint } from "../services/configRestorePoints.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { subtitleProviderActivity } from "../services/subtitleProviderActivity.js";
import { readSubtitleWanted } from "../services/subtitleSearchState.js";
import {
  BookImportNamingError,
  readBookImportTemplates,
  type BookImportTemplates,
} from "@mediarr/books";
import {
  AppError,
  AudiobookQualityPolicySchema,
  ErrorCode,
  releaseRestrictionDomainSchema,
  type AudiobookQualityPolicy,
} from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { assertVideoPlacementWritable } from "@mediarr/domain";
import {
  postNamingPreviewMovieSampleSchema,
  postNamingPreviewBodySchema_9eb8,
  postHuntCampaignsByIdStateBodySchema,
  postPolicyProfilesBodySchema,
  postHuntCampaignsBodySchema,
  postPolicyProfilesBodySchema_e4e5,
  postPolicyFormatsApplyBodySchema_275a,
  postPolicyReleaseLabBodySchema_0b66,
  getPolicyProfilesByIdReferencesParamsSchema,
  putPolicyProfilesByIdBodySchema_2298,
  postNamingPreviewBodySchema,
  postPolicyFormatsTestBodySchema_308d,
  putPolicyProfilesByIdBodySchema_31d4,
  putNamingTemplatesByKeyParamsSchema,
  postPolicyFormatsPlanBodySchema_4a5e,
  postNamingPreviewBodySchema_cd94,
  putPolicyProfilesByIdBodySchema_b29b,
  putPolicyProfilesByIdBodySchema_4af0,
  postPolicyReleaseLabBodySchema_7588,
  putPolicyProfilesByIdBodySchema,
  postPolicyReleaseLabBodySchema_6928,
  getHuntCampaignsByIdPreviewQuerySchema,
  postPolicyProfilesBodySchema_e7c0,
  postPolicyFormatsTestBodySchema,
  postPolicyFormatsPlanBodySchema_476e,
  putNamingTemplatesByKeyBodySchema,
  putNamingColonBodySchema,
  postLibraryConflictsByIdResolveBodySchema,
  postPolicyFormatsPlanBodySchema,
  putRepresentationPlacementBodySchema,
  putSubtitlesProvidersByKeyBodySchema,
  postPolicyReleaseLabBodySchema_0fe7,
  postPolicyReleaseLabBodySchema_1b04,
  postPolicyReleaseLabBodySchema_6330,
  postPolicyFormatsRollbackPlanBodySchema,
  putSubtitlesProvidersByKeyParamsSchema,
  postPolicyReleaseLabBodySchema,
  putPolicyProfilesByIdParamsSchema,
  postPolicyFormatsApplyBodySchema,
  postPolicyFormatsRollbackBodySchema,
  postNamingPreviewBodySchema_b9c9,
  putPolicyProfilesByIdBodySchema_3576,
} from "@mediarr/contracts/requests/studio";
import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { withRepresentationWrite } from "@mediarr/domain";
import { EventLog } from "@mediarr/jobs";
import {
  BOOK_TOKENS,
  DEFAULT_TEMPLATES,
  EPISODE_TOKENS,
  MOVIE_TOKENS,
  MUSIC_TOKENS,
  NAMING_COLON_KEYS,
  NAMING_MULTI_EPISODE_KEY,
  NamingEngine,
  type ColonPolicy,
  type MultiEpisodeStyle,
} from "@mediarr/naming";
import { parseOutboundProxy, type OutboundProxy } from "@mediarr/networking";
import {
  ConfigConflictError,
  ConfigStudio,
  currentFormatVersion,
  DecisionEngine,
  evaluateFormat,
  lockCustomFormats,
  parseRelease,
  QUALITIES,
  ReleaseRestrictionRepository,
  runFormatTests,
  validateCustomFormatSpec,
  validateQualityGroups,
  validateSizeLimit,
  type CustomFormatSpec,
  type DecisionPolicy,
  type DecisionTarget,
  type QualityName,
  type SizeLimit,
} from "@mediarr/release-engine";
import {
  MusicImportNamingError,
  readMusicImportTemplates,
  type MusicImportTemplates,
} from "@mediarr/soulseek";
import type { RegisteredRoot } from "@mediarr/workbench";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { isRoleAuthorized, requireAdmin } from "../plugins/auth.js";
import { ADULT_ROOT_ID, hideAdultFile, privacyScope } from "../services/adultScope.js";
import { audioProfileAuthority, readAudioProfilePolicy } from "../services/audioProfilePolicy.js";
import {
  bookNamingKeySchema,
  bookNamingTemplateSchema,
  saveBookNamingTemplate,
} from "../services/bookNamingConfiguration.js";
import {
  classifyCorruptionAsset,
  safeLibraryRelativePath,
  type CorruptionEvidenceFinding,
  type CorruptionReviewStatus,
} from "../services/corruptionEvidence.js";
import {
  musicNamingKeySchema,
  musicNamingTemplateSchema,
  saveMusicNamingTemplate,
} from "../services/musicNamingConfiguration.js";
import { loadDefaultPolicy, loadPolicyById } from "../services/policy.js";
import { readProfileReferences } from "../services/profileReferences.js";
import { readProfileUsage } from "../services/profileUsage.js";
import { formatHistoryChanges } from "../services/formatHistoryDiff.js";
import type { Runtime } from "../services/runtime.js";
import { openSettings, sealSettings } from "../services/secret-fields.js";
import { SESSION_COOKIE, validateSession } from "../services/sessions.js";
import {
  cookieTokenExpiry,
  providerAccessView,
  providerStatusView,
  readAccountSecret,
  readProxySecret,
  type SubtitleProviderSettings,
} from "../services/subtitleProviderAccess.js";
import { registerDelayProfileRoutes } from "./delayProfiles.js";
import { PROFILE_ARCHIVE_PREFIX, registerProfileArchiveRoutes } from "./profileArchive.js";
import { registerQualitySizeRoutes } from "./qualitySizes.js";
import { recentReleaseHistory } from "../services/releasePreviewHistory.js";
import { registerReleaseRestrictionRoutes } from "./releaseRestrictions.js";
import { registerSubtitleProfileRoutes } from "./subtitleProfiles.js";
import { registerSubtitleDomainDefaultRoutes } from "./subtitleDomainDefaults.js";
import { registerSubtitleItemProfileRoutes } from "./subtitleItemProfiles.js";
import { registerSubtitleRoutes } from "./subtitles.js";

const customFormatSpecSchema = z.unknown().superRefine((value, context) => {
  try {
    validateCustomFormatSpec(value);
  } catch (error) {
    context.addIssue({ code: "custom", message: (error as Error).message });
  }
});
const sizeLimitSchema = z.unknown().transform((value, context): SizeLimit => {
  try {
    return validateSizeLimit(value);
  } catch (error) {
    context.addIssue({ code: "custom", message: (error as Error).message });
    return z.NEVER;
  }
});

/**
 * ST022: the languages of a custom format that consists of exactly one non-negated language
 * condition (legacy list or a v2 expression with a single condition); null for anything else.
 */
export function pureLanguageFormat(rawSpec: string): string[] | null {
  try {
    const spec = JSON.parse(rawSpec) as {
      conditions?: unknown[];
      version?: number;
      expression?: { op?: string; condition?: unknown; nodes?: unknown[] };
    };
    let condition: unknown = null;
    if (spec.version === 2) {
      const node = spec.expression;
      if (node?.op === "condition") condition = node.condition;
      else if ((node?.op === "all" || node?.op === "any") && node.nodes?.length === 1) {
        const only = node.nodes[0] as { op?: string; condition?: unknown };
        if (only?.op === "condition") condition = only.condition;
      }
    } else if (Array.isArray(spec.conditions) && spec.conditions.length === 1)
      condition = spec.conditions[0];
    const value = condition as { type?: unknown; languages?: unknown; negate?: unknown } | null;
    if (
      !value ||
      value.type !== "language" ||
      value.negate === true ||
      !Array.isArray(value.languages)
    )
      return null;
    const languages = value.languages.filter(
      (language): language is string => typeof language === "string" && language.length > 0
    );
    return languages.length > 0 ? languages.map((language) => language.toLowerCase()) : null;
  } catch {
    return null;
  }
}

function qualityDefinition(name: string, order: number) {
  const resolution = /-(2160|1080|720)p$/.exec(name)?.[1];
  const source = name.replace(/-(?:2160|1080|720)p$/, "").toLowerCase();
  return {
    name,
    order,
    resolution: resolution ? Number(resolution) : name === "SD" || name === "DVD" ? 480 : null,
    source,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function pathEntryCount(value: unknown): number {
  if (!Array.isArray(value)) return 0;
  return value.filter(
    (entry) => typeof entry === "string" || (isRecord(entry) && typeof entry.path === "string")
  ).length;
}

function integrityFindingCount(value: unknown, pathKeys: readonly string[]): number {
  if (!Array.isArray(value)) return 0;
  return value.filter(
    (entry) => isRecord(entry) && pathKeys.every((key) => typeof entry[key] === "string")
  ).length;
}

interface PotentialDuplicateCopy {
  rootId: string;
  domain: string | null;
  relativePath: string;
  suspectedCopies: number;
  wasteBytes: number;
}

const CORRUPTION_EVIDENCE_SAMPLE_LIMIT = 250;
const CORRUPTION_EVIDENCE_LIST_LIMIT = 50;

function potentialDuplicateCopySummary(report: Record<string, unknown>, roots: RegisteredRoot[]) {
  const libraryRoots = roots.filter((root) => root.kind === "library");
  const grouped = new Map<string, PotentialDuplicateCopy>();
  for (const entry of Array.isArray(report.brokenHardlinks) ? report.brokenHardlinks : []) {
    if (!isRecord(entry)) continue;
    const libraryPath = entry.libraryPath;
    if (typeof libraryPath !== "string") continue;
    const wasteBytes = nonNegativeNumber(entry.wasteBytes);
    if (wasteBytes === undefined) continue;
    const match = libraryRoots
      .map((root) => ({ root, relativePath: safeLibraryRelativePath(root.path, libraryPath) }))
      .filter(
        (candidate): candidate is { root: RegisteredRoot; relativePath: string } =>
          candidate.relativePath !== null
      )
      .sort((a, b) => b.root.path.length - a.root.path.length)[0];
    if (!match) continue;
    const key = `${match.root.id}\u0000${match.relativePath}`;
    const current = grouped.get(key);
    if (current) {
      current.suspectedCopies++;
      current.wasteBytes += wasteBytes;
    } else {
      grouped.set(key, {
        rootId: match.root.id,
        domain: match.root.domain ?? null,
        relativePath: match.relativePath,
        suspectedCopies: 1,
        wasteBytes,
      });
    }
  }
  const copies = [...grouped.values()].sort(
    (a, b) =>
      b.wasteBytes - a.wasteBytes ||
      a.domain?.localeCompare(b.domain ?? "") ||
      a.relativePath.localeCompare(b.relativePath)
  );
  const potentialDuplicateCopyWasteBytes = copies.reduce(
    (total, copy) => total + copy.wasteBytes,
    0
  );
  const potentialDuplicateCopyCount = copies.reduce(
    (total, copy) => total + copy.suspectedCopies,
    0
  );
  return {
    potentialDuplicateCopyCount,
    potentialDuplicateCopyWasteBytes,
    potentialDuplicateCopies: copies.slice(0, 50),
    potentialDuplicateCopiesTruncated: copies.length > 50,
  };
}

async function corruptionEvidenceSummary(
  db: Db,
  roots: RegisteredRoot[],
  afterAssetId: string | null,
  hideAdult = true
) {
  const rows = await db
    .selectFrom("file_assets")
    .select(["id", "path", "media_info"])
    .where("missing_since", "is", null)
    .where("media_info", "is not", null)
    .$if(hideAdult, (query) => query.where(hideAdultFile("file_assets.id")))
    .$if(afterAssetId !== null, (query) => query.where("id", ">", afterAssetId!))
    .orderBy("id")
    .limit(CORRUPTION_EVIDENCE_SAMPLE_LIMIT + 1)
    .execute();
  const sampledRows = rows.slice(0, CORRUPTION_EVIDENCE_SAMPLE_LIMIT);
  const libraryRoots = roots.filter((root) => root.kind === "library");
  const findings: CorruptionEvidenceFinding[] = [];
  let sampledAssetCount = 0;
  let lastSampledAssetId: string | null = null;

  for (const asset of sampledRows) {
    // Stop at the display limit as well as the source-scan limit. Otherwise the next cursor
    // skips corruption findings 51..250 from a dense page and makes them unreachable.
    if (findings.length >= CORRUPTION_EVIDENCE_LIST_LIMIT) break;
    sampledAssetCount += 1;
    lastSampledAssetId = asset.id;
    const finding = await classifyCorruptionAsset(asset, libraryRoots);
    if (finding) findings.push(finding);
  }

  const statusOrder: Record<CorruptionReviewStatus, number> = {
    reviewable: 0,
    stale: 1,
    unavailable: 2,
  };
  findings.sort(
    (a, b) =>
      statusOrder[a.status] - statusOrder[b.status] ||
      a.domain?.localeCompare(b.domain ?? "") ||
      a.relativePath?.localeCompare(b.relativePath ?? "") ||
      a.assetId.localeCompare(b.assetId)
  );
  return {
    sampleLimit: CORRUPTION_EVIDENCE_SAMPLE_LIMIT,
    sampledAssetCount,
    sampleTruncated: rows.length > sampledAssetCount,
    nextCursor: rows.length > sampledAssetCount ? lastSampledAssetId : null,
    findingCount: findings.length,
    reviewableCount: findings.filter((finding) => finding.status === "reviewable").length,
    staleCount: findings.filter((finding) => finding.status === "stale").length,
    unavailableCount: findings.filter((finding) => finding.status === "unavailable").length,
    findings,
    findingsTruncated: false,
  };
}

function integrityReportSummary(report: Record<string, unknown>, roots: RegisteredRoot[]) {
  const numericFields = [
    "filesOnDisk",
    "inventorySize",
    "markedMissing",
    "unavailableAssets",
    "ownershipWasteBytes",
  ] as const;
  const numericSummary = Object.fromEntries(
    numericFields.flatMap((field) => {
      const value = nonNegativeNumber(report[field]);
      return value === undefined ? [] : [[field, value]];
    })
  );
  const rawMediaTruth = isRecord(report.mediaTruth) ? report.mediaTruth : null;
  const mediaTruthFields = [
    "sampleLimit",
    "sampled",
    "fresh",
    "stale",
    "notChecked",
    "healthy",
    "corrupt",
    "unavailable",
  ] as const;
  const mediaTruth = rawMediaTruth
    ? Object.fromEntries(
        mediaTruthFields.flatMap((field) => {
          const value = nonNegativeNumber(rawMediaTruth[field]);
          return value === undefined ? [] : [[field, value]];
        })
      )
    : undefined;
  const scannedAt =
    typeof report.scannedAt === "string" && Number.isFinite(Date.parse(report.scannedAt))
      ? report.scannedAt
      : null;

  return {
    scannedAt,
    ...numericSummary,
    ...(mediaTruth && Object.keys(mediaTruth).length > 0 ? { mediaTruth } : {}),
    // The durable report retains exact evidence for server-side Workbench revalidation. Studio is
    // deliberately a summary surface, so every array containing a filesystem path becomes a count.
    unknownFileCount: pathEntryCount(report.unknownFiles),
    staleFileRecordCount: isRecord(report.staleFileRecords)
      ? (nonNegativeNumber(report.staleFileRecords.count) ?? 0)
      : 0,
    staleFileRecordsUnavailable:
      isRecord(report.staleFileRecords) && report.staleFileRecords.unavailable === true,
    unavailablePathCount: pathEntryCount(report.unavailablePaths),
    caseFoldCollisionCount: integrityFindingCount(report.caseFoldCollisions, ["a", "b"]),
    // The stored sample is bounded; the total counts every finding of the scan.
    brokenHardlinkCount:
      nonNegativeNumber(report.brokenHardlinkTotal) ??
      integrityFindingCount(report.brokenHardlinks, ["libraryPath", "torrentPath"]),
    ...potentialDuplicateCopySummary(report, roots),
  };
}

/**
 * Studio APIs (M15 — the M12-deferred operator studios): naming preview, Policy Lab
 * (profiles + custom formats with live testing), Hunt campaigns, identity conflicts,
 * library integrity, subtitle wanted/sweep.
 */
/** A stored (possibly sealed) API key exists — read without decrypting it. */
function hasStoredKey(settings: string): boolean {
  try {
    return Boolean((JSON.parse(settings) as { apiKey?: unknown }).apiKey);
  } catch {
    return false;
  }
}

export function registerStudioRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  registerReleaseRestrictionRoutes(app, db, runtime);
  registerDelayProfileRoutes(app, db, runtime);
  registerProfileArchiveRoutes(app, db, runtime);
  registerQualitySizeRoutes(app, db);
  registerSubtitleRoutes(app, db, runtime);
  // ---- naming preview ------------------------------------------------------

  app.get("/naming/templates", { schema: { tags: ["studio"] } }, async () => {
    const overrides = await db
      .selectFrom("app_settings")
      .selectAll()
      .where("key", "like", "naming.%")
      .execute();
    const overrideMap = Object.fromEntries(
      overrides.map((o) => [o.key.slice("naming.".length), o.value])
    );
    // The token registries are the autocomplete/help source of truth for the editors.
    return {
      defaults: DEFAULT_TEMPLATES,
      overrides: overrideMap,
      tokens: {
        movie: MOVIE_TOKENS,
        episode: EPISODE_TOKENS,
        music: MUSIC_TOKENS,
        book: BOOK_TOKENS,
      },
    };
  });

  app.post(
    "/naming/preview",
    {
      schema: {
        body: z.object({
          domain: postNamingPreviewBodySchema,
          key: z.union([musicNamingKeySchema, bookNamingKeySchema]).optional(),
          template: postNamingPreviewBodySchema_9eb8,
          representation: postNamingPreviewBodySchema_b9c9,
          merged: postNamingPreviewBodySchema_cd94,
          movie: postNamingPreviewMovieSampleSchema,
        }),
        tags: ["studio"],
      },
    },
    async (req) => {
      const { domain, key, template, representation, merged, movie } = req.body as {
        domain: "movie" | "episode" | "music" | "book";
        key?: z.infer<typeof musicNamingKeySchema> | z.infer<typeof bookNamingKeySchema>;
        template: string;
        representation?: string | null;
        merged?: boolean;
        movie?: z.infer<typeof postNamingPreviewMovieSampleSchema>;
      };
      if (movie && domain !== "movie")
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.naming_key_does_not_match_0edfaf3d98"),
          400
        );
      if (
        key &&
        ((domain !== "music" && domain !== "book") ||
          (domain === "music" && !musicNamingKeySchema.safeParse(key).success) ||
          (domain === "book" && !bookNamingKeySchema.safeParse(key).success))
      )
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.naming_key_does_not_match_0edfaf3d98"),
          400
        );
      if (domain === "music" && !musicNamingTemplateSchema.safeParse(template).success)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.invalid_music_naming_template_4947f8c6ad"),
          400
        );
      if (domain === "book" && !bookNamingTemplateSchema.safeParse(template).success)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.invalid_book_naming_template_ff9e0470ee"),
          400
        );
      const validation = NamingEngine.validate(template, domain);
      if (!validation.valid)
        return { valid: false, unknownTokens: validation.unknownTokens, sample: null };
      let musicTemplates: MusicImportTemplates | undefined;
      if (domain === "music") {
        try {
          musicTemplates = await readMusicImportTemplates(db);
        } catch (error) {
          if (error instanceof MusicImportNamingError)
            throw new AppError(
              ErrorCode.CONFLICT,
              applicationMessage("apiMessage.stored_music_naming_settings_require_e004233be8"),
              409
            );
          throw error;
        }
      }
      let bookTemplates: BookImportTemplates | undefined;
      if (domain === "book") {
        try {
          bookTemplates = await readBookImportTemplates(db);
        } catch (error) {
          if (error instanceof BookImportNamingError)
            throw new AppError(
              ErrorCode.CONFLICT,
              applicationMessage("apiMessage.stored_book_naming_settings_require_a7ba45908e"),
              409
            );
          throw error;
        }
      }
      const engine = new NamingEngine({
        templates:
          domain === "book"
            ? { ...bookTemplates, [key ?? "bookFile"]: template }
            : domain === "music"
              ? { ...musicTemplates, [key ?? "trackFile"]: template }
              : domain === "movie"
                ? merged
                  ? { movieFileMerged: template }
                  : { movieFile: template }
                : { episodeFile: template },
      });
      const sample =
        domain === "book"
          ? engine.book({
              author: "Sample Author",
              title: "Sample Book",
              series: "Sample Series",
              seriesPosition: 2,
              edition: "First Edition",
              language: "en",
              extension: ".epub",
            })
          : domain === "music"
            ? engine.track({
                artist: "Sample Artist",
                album: "Sample Album",
                edition: "Deluxe",
                year: 2020,
                disc: 2,
                // The multi-disc template only applies to albums with several discs.
                discCount: key === "multiDiscTrackFile" ? 2 : 1,
                medium: "CD",
                track: 3,
                title: "Sample Track",
                extension: ".flac",
              })
            : domain === "movie"
              ? engine.movie({
                  // SN071: a chosen movie (and release) replaces the fixed sample; nothing is stored
                  title: movie?.title ?? "The Matrix",
                  year: movie ? (movie.year ?? null) : 1999,
                  quality: movie?.quality ?? "Bluray-1080p",
                  releaseGroup: movie ? (movie.releaseGroup ?? null) : "RARBG",
                  imdbId: movie ? (movie.imdbId ?? null) : "tt0133093",
                  tmdbId: movie ? (movie.tmdbId ?? null) : "603",
                  ...(movie?.edition ? { edition: movie.edition } : {}),
                  ...(representation ? { representation, merged: merged === true } : {}),
                  extension: ".mkv",
                })
              : engine.episode({
                  seriesTitle: "Severance",
                  seriesYear: 2022,
                  season: 1,
                  episodes: [5],
                  episodeTitles: ["The Grim Barbarics of Optics and Design"],
                  kind: "standard",
                  ...(representation ? { representation } : {}),
                  quality: "WEBDL-1080p",
                  releaseGroup: "NTb",
                  extension: ".mkv",
                });
      return {
        valid: true,
        unknownTokens: [],
        sample: { folders: sample.folders, fileName: sample.fileName, path: sample.fullPath("/") },
      };
    }
  );

  /** Representation placement policy (M19): split (per-root) vs merged (one folder, media-server
   * version grouping). Read/updated via app_settings. */
  app.get("/representation/placement", { schema: { tags: ["studio"] } }, async () => {
    const row = await db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", "representation.placement")
      .executeTakeFirst();
    return { placement: row?.value === "merged" ? "merged" : "split" };
  });

  app.put(
    "/representation/placement",
    { schema: { body: putRepresentationPlacementBodySchema, tags: ["studio"] } },
    async (req) => {
      requireAdmin(req);
      const { placement } = req.body as { placement: "split" | "merged" };
      // Serialize placement configuration with assignment/acquisition compatibility reads.
      await withRepresentationWrite(db, async (trx) => {
        await assertVideoPlacementWritable(trx, placement);
        await trx
          .insertInto("app_settings")
          .values({ key: "representation.placement", value: placement, updated_at: nowIso() })
          .onConflict((oc) =>
            oc.column("key").doUpdateSet({ value: placement, updated_at: nowIso() })
          )
          .execute();
      });
      return { ok: true as const };
    }
  );

  /** Colon replacement per library; both values are written so a reset is explicit too. */
  app.put(
    "/naming/colon",
    { schema: { body: putNamingColonBodySchema, tags: ["studio"] } },
    async (req) => {
      requireAdmin(req);
      const body = req.body as {
        movie: ColonPolicy;
        episode: ColonPolicy;
        multiEpisodeStyle?: MultiEpisodeStyle | null;
      };
      const values = [
        [NAMING_COLON_KEYS.movie, body.movie],
        [NAMING_COLON_KEYS.episode, body.episode],
      ] as const;
      const style = body.multiEpisodeStyle;
      await db.transaction().execute(async (trx) => {
        await currentAdminDatabaseWrite(req, runtime, "naming.colon.update")(trx);
        const finishPoint = await beginConfigRestorePoint(trx, {
          operation: "naming.colon.update",
          selection: [
            {
              table: "app_settings",
              ids: [...values.map(([key]) => key), ...(style === undefined ? [] : [NAMING_MULTI_EPISODE_KEY])],
            },
          ],
        });
        if (style === null)
          await trx.deleteFrom("app_settings").where("key", "=", NAMING_MULTI_EPISODE_KEY).execute();
        else if (style !== undefined)
          await trx
            .insertInto("app_settings")
            .values({ key: NAMING_MULTI_EPISODE_KEY, value: style, updated_at: nowIso() })
            .onConflict((oc) => oc.column("key").doUpdateSet({ value: style, updated_at: nowIso() }))
            .execute();
        for (const [key, value] of values)
          await trx
            .insertInto("app_settings")
            .values({ key, value, updated_at: nowIso() })
            .onConflict((oc) => oc.column("key").doUpdateSet({ value, updated_at: nowIso() }))
            .execute();
        await finishPoint();
      });
      await runtime.reloadNaming();
      return { ok: true as const, movie: body.movie, episode: body.episode, multiEpisodeStyle: style ?? null };
    }
  );

  /** Persist a naming override (validated) and hot-reload the live engine. */
  app.put(
    "/naming/templates/:key",
    {
      schema: {
        params: putNamingTemplatesByKeyParamsSchema,
        body: putNamingTemplatesByKeyBodySchema,
        tags: ["studio"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { key } = req.params as { key: string };
      const { template } = req.body as { template: string };
      const bookKey = bookNamingKeySchema.safeParse(key);
      if (bookKey.success) {
        const signed = req.cookies[SESSION_COOKIE];
        const session = signed ? req.unsignCookie(signed) : null;
        const token = session?.valid ? session.value : null;
        return saveBookNamingTemplate(
          db,
          runtime,
          {
            key: bookKey.data,
            template,
            actorUserId: actor.id,
            correlationId: req.id,
          },
          async (trx) => {
            const current = token ? await validateSession(trx, token) : null;
            if (!current || current.user.id !== actor.id || current.user.role !== "admin")
              throw new AppError(
                ErrorCode.FORBIDDEN,
                applicationMessage(
                  "apiMessage.current_administrator_session_is_unavailable_23423f2134"
                ),
                403
              );
          }
        );
      }
      const musicKey = musicNamingKeySchema.safeParse(key);
      if (musicKey.success)
        return saveMusicNamingTemplate(db, runtime, {
          key: musicKey.data,
          template,
          actorUserId: actor.id,
          correlationId: req.id,
        });
      const domain = key.startsWith("movie") ? "movie" : "episode";
      const validation = NamingEngine.validate(template, domain as "movie" | "episode");
      if (!validation.valid) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.unknown_tokens_d309938138", {
            apiValue0: `${validation.unknownTokens.join(", ")}`,
          }),
          400
        );
      }
      const settingKey = `naming.${key}`;
      await db.transaction().execute(async (trx) => {
        await currentAdminDatabaseWrite(req, runtime, "naming.template.update")(trx);
        const finishPoint = await beginConfigRestorePoint(trx, {
          operation: "naming.template.update",
          selection: [{ table: "app_settings", ids: [settingKey] }],
        });
        const exists = await trx
          .selectFrom("app_settings")
          .select("key")
          .where("key", "=", settingKey)
          .executeTakeFirst();
        if (exists) {
          await trx
            .updateTable("app_settings")
            .set({ value: template, updated_at: nowIso() })
            .where("key", "=", settingKey)
            .execute();
        } else {
          await trx
            .insertInto("app_settings")
            .values({ key: settingKey, value: template, updated_at: nowIso() })
            .execute();
        }
        await finishPoint();
      });
      await runtime.reloadNaming();
      return { ok: true as const };
    }
  );

  // ---- Policy Lab ----------------------------------------------------------

  app.get("/policy/profiles", { schema: { tags: ["studio"] } }, async () => {
    const [rows, formats, archived, restrictionCounts] = await Promise.all([
      db.selectFrom("quality_profiles").selectAll().orderBy("created_at").execute(),
      db.selectFrom("custom_formats").select(["id", "name", "spec"]).orderBy("name").execute(),
      db
        .selectFrom("app_settings")
        .select(["key", "value"])
        .where("key", "like", `${PROFILE_ARCHIVE_PREFIX}%`)
        .execute(),
      db
        .selectFrom("release_restrictions")
        .select("scope_id")
        .select(({ fn }) => fn.countAll<number>().as("count"))
        .where("scope_type", "=", "profile")
        .groupBy("scope_id")
        .execute(),
    ]);
    const archivedById = new Map(
      archived.map((row) => [row.key.slice(PROFILE_ARCHIVE_PREFIX.length), row.value])
    );
    return {
      qualities: QUALITIES.map(qualityDefinition),
      // ST022: a format that is exactly one language condition is offered as audio-language choice
      formats: formats.map((format) => ({
        id: format.id,
        name: format.name,
        language: pureLanguageFormat(format.spec),
      })),
      profiles: rows.map((r) => {
        const audio = readAudioProfilePolicy(r.audio_policy);
        const comic = readComicProfilePolicy(r.comic_policy);
        return {
          id: r.id,
          restrictionCount: Number(
            restrictionCounts.find((count) => count.scope_id === r.id)?.count ?? 0
          ),
          name: r.name,
          archivedAt: archivedById.get(r.id) ?? null,
          isDefault: r.created_at === rows[0]?.created_at,
          allowed: JSON.parse(r.items) as string[],
          qualityGroups:
            r.quality_groups === null ? null : validateQualityGroups(JSON.parse(r.quality_groups)),
          cutoff: r.cutoff,
          upgradesAllowed: r.upgrades_allowed === 1,
          minFormatScore: r.min_format_score,
          cutoffFormatScore: r.cutoff_format_score,
          formatScores: JSON.parse(r.format_scores) as Record<string, number>,
          sizeLimits: JSON.parse(r.size_limits) as Record<string, SizeLimit>,
          audioPolicy: audio.policy,
          comicPolicy: comic.policy,
          ...(comic.invalid ? { comicPolicyInvalid: true } : {}),
          ...(audio.invalid ? { audioPolicyInvalid: true } : {}),
          updatedAt: r.updated_at,
        };
      }),
    };
  });

  app.post(
    "/policy/profiles",
    {
      schema: {
        tags: ["studio"],
        body: z.object({
          name: postPolicyProfilesBodySchema,
          cloneFrom: postPolicyProfilesBodySchema_e7c0,
          expectedUpdatedAt: postPolicyProfilesBodySchema_e4e5,
          audioPolicy: AudiobookQualityPolicySchema.nullable().optional(),
          comicPolicy: comicArchivePolicySchema.nullable().optional(),
        }),
      },
    },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const body = req.body as {
        name: string;
        cloneFrom?: string;
        expectedUpdatedAt?: string;
        audioPolicy?: AudiobookQualityPolicy | null;
        comicPolicy?: ComicArchivePolicy | null;
      };
      const assertAudioAuthority = audioProfileAuthority(req);
      const mutation = await runtime.mutationGuard.authorize("policy.profile.create", "mutate");
      if (!mutation.allowed) throw new AppError(ErrorCode.EFFECT_DENIED, mutation.reason, 403);
      const result = await db.transaction().execute(async (trx) => {
        await lockCustomFormats(trx);
        if (body.audioPolicy !== undefined) await assertAudioAuthority(trx);
        if (!(await runtime.authorizeDatabaseMutation(trx, "policy.profile.create")))
          throw new AppError(
            ErrorCode.EFFECT_DENIED,
            applicationMessage("apiMessage.profile_creation_is_currently_disabled_25e6599e34"),
            503
          );
        const rows = await trx.selectFrom("quality_profiles").selectAll().execute();
        if (rows.some((row) => row.name.toLowerCase() === body.name.toLowerCase()))
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.a_quality_profile_with_this_caafbd105f"),
            409
          );
        const source = body.cloneFrom ? rows.find((row) => row.id === body.cloneFrom) : undefined;
        const sourceAudio = readAudioProfilePolicy(source?.audio_policy ?? null);
        const sourceComic = readComicProfilePolicy(source?.comic_policy ?? null),
          changesComic = body.comicPolicy !== undefined || source?.comic_policy != null;
        if (sourceComic.invalid)
          throw new AppError(
            ErrorCode.CONFLICT,
            "Source Comics archive policy is invalid; repair it before cloning",
            409
          );
        if (changesComic)
          await currentAdminDatabaseWrite(req, runtime, "policy.profile.create")(trx);
        const changesAudio = body.audioPolicy !== undefined || source?.audio_policy != null;
        if (changesAudio) await assertAudioAuthority(trx);
        if (body.cloneFrom && !source)
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.source_profile_not_found_ea92ba5d93"),
            404
          );
        if (source && (!body.expectedUpdatedAt || source.updated_at !== body.expectedUpdatedAt))
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.source_profile_changed_reload_before_aac60aac70"),
            409
          );
        if (sourceAudio.invalid)
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.source_profile_has_invalid_audio_ff6d2df772"),
            409
          );
        if (source) {
          try {
            validateQualityGroups(
              source.quality_groups === null ? null : JSON.parse(source.quality_groups)
            );
          } catch {
            throw new AppError(
              ErrorCode.CONFLICT,
              applicationMessage("apiMessage.source_profile_has_invalid_quality_8db3e98aa8"),
              409
            );
          }
          const formatIds = new Set(
            (await trx.selectFrom("custom_formats").select("id").execute()).map(
              (format) => format.id
            )
          );
          if (Object.keys(JSON.parse(source.format_scores)).some((key) => !formatIds.has(key)))
            throw new AppError(
              ErrorCode.VALIDATION_FAILED,
              applicationMessage("apiMessage.source_profile_references_deleted_custom_faf5b66378"),
              400
            );
        }
        const id = randomUUID();
        const timestamp = nowIso();
        if (!(await runtime.authorizeDatabaseMutation(trx, "policy.profile.create")))
          throw new AppError(
            ErrorCode.EFFECT_DENIED,
            applicationMessage("apiMessage.profile_creation_is_currently_disabled_25e6599e34"),
            503
          );
        if (changesAudio) await assertAudioAuthority(trx);
        const finishPoint = await beginConfigRestorePoint(trx, {
          operation: "policy.profile.create",
          selection: [{ table: "quality_profiles", ids: [id] }],
        });
        await trx
          .insertInto("quality_profiles")
          .values({
            id,
            name: body.name,
            items:
              source?.items ??
              JSON.stringify(
                QUALITIES.filter((quality) => quality !== "CAM" && quality !== "TELESYNC")
              ),
            cutoff: source?.cutoff ?? "WEBDL-1080p",
            quality_groups: source?.quality_groups ?? null,
            audio_policy:
              body.audioPolicy === undefined
                ? sourceAudio.policy === null
                  ? null
                  : JSON.stringify(sourceAudio.policy)
                : body.audioPolicy === null
                  ? null
                  : JSON.stringify(body.audioPolicy),
            comic_policy:
              body.comicPolicy === undefined
                ? sourceComic.policy === null
                  ? null
                  : JSON.stringify(sourceComic.policy)
                : body.comicPolicy === null
                  ? null
                  : JSON.stringify(body.comicPolicy),
            upgrades_allowed: source?.upgrades_allowed ?? 1,
            min_format_score: source?.min_format_score ?? 0,
            cutoff_format_score: source?.cutoff_format_score ?? null,
            format_scores: source?.format_scores ?? "{}",
            size_limits: source?.size_limits ?? "{}",
            created_at: timestamp,
            updated_at: timestamp,
          })
          .execute();
        if (changesComic)
          await currentAdminDatabaseWrite(req, runtime, "policy.profile.create")(trx);
        await finishPoint();
        const profile = { id, name: body.name, updatedAt: timestamp };
        const event = await new EventLog(trx).append("policy.profile.created", {
          payload: { ...profile, actorUserId: actor.id },
          correlationId: req.id,
        });
        return { profile, event };
      });
      // Configuration events have no notification mapping; broadcast only after commit.
      try {
        runtime.events.live.emit("event", result.event);
      } catch {
        /* Best-effort SSE cannot undo a committed change. */
      }
      reply.code(201);
      return result.profile;
    }
  );

  // ST006: titles, lists and version setups that use each quality profile (read-only, admin).
  app.get("/policy/profiles/usage", { schema: { tags: ["studio"] } }, async (req) => {
    requireAdmin(req);
    return { usage: await readProfileUsage(db) };
  });

  app.get(
    "/policy/profiles/:id/references",
    {
      schema: { tags: ["studio"], params: getPolicyProfilesByIdReferencesParamsSchema },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      return readProfileReferences(db, id);
    }
  );

  app.put(
    "/policy/profiles/:id",
    {
      schema: {
        params: putPolicyProfilesByIdParamsSchema,
        body: z.object({
          expectedUpdatedAt: postPolicyProfilesBodySchema_e4e5,
          name: putPolicyProfilesByIdBodySchema,
          allowed: z
            .array(z.enum(QUALITIES as unknown as [string, ...string[]]))
            .min(1)
            .optional(),
          cutoff: z.enum(QUALITIES as unknown as [string, ...string[]]).optional(),
          qualityGroups: putPolicyProfilesByIdBodySchema_b29b,
          upgradesAllowed: postNamingPreviewBodySchema_cd94,
          minFormatScore: putPolicyProfilesByIdBodySchema_31d4,
          cutoffFormatScore: putPolicyProfilesByIdBodySchema_2298,
          formatScores: putPolicyProfilesByIdBodySchema_3576,
          sizeLimits: z.record(putPolicyProfilesByIdBodySchema_4af0, sizeLimitSchema).optional(),
          audioPolicy: AudiobookQualityPolicySchema.nullable().optional(),
          comicPolicy: comicArchivePolicySchema.nullable().optional(),
        }),
        tags: ["studio"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = req.body as {
        expectedUpdatedAt?: string;
        name?: string;
        allowed?: string[];
        qualityGroups?: string[][] | null;
        cutoff?: string;
        upgradesAllowed?: boolean;
        minFormatScore?: number;
        cutoffFormatScore?: number | null;
        formatScores?: Record<string, number>;
        sizeLimits?: Record<string, SizeLimit>;
        audioPolicy?: AudiobookQualityPolicy | null;
        comicPolicy?: ComicArchivePolicy | null;
      };
      const assertAudioAuthority = audioProfileAuthority(req);
      const mutation = await runtime.mutationGuard.authorize("policy.profile.update", "mutate");
      if (!mutation.allowed) {
        throw new AppError(ErrorCode.EFFECT_DENIED, mutation.reason, 403);
      }
      const row = await db
        .selectFrom("quality_profiles")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirst();
      if (!row)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.profile_not_found_50841a4422", { apiValue0: `${id}` }),
          404
        );
      const changesAudio = body.audioPolicy !== undefined || row.audio_policy !== null;
      const changesComic = body.comicPolicy !== undefined || row.comic_policy !== null;
      if (changesComic && !body.expectedUpdatedAt)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          "Review the current Comics profile revision before changing it",
          400
        );
      if (
        body.comicPolicy === null &&
        (await db
          .selectFrom("comic_series")
          .select("identity_id")
          .where("quality_profile_id", "=", id)
          .limit(1)
          .executeTakeFirst())
      )
        throw new AppError(
          ErrorCode.CONFLICT,
          "Assign another archive profile to the Comics series before clearing this policy",
          409
        );
      if (changesAudio && !body.expectedUpdatedAt)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.reload_the_profile_before_changing_26a0a01ffd"),
          400
        );
      let qualityGroups = row.quality_groups === null ? null : JSON.parse(row.quality_groups);
      if (body.qualityGroups !== undefined) {
        if (!body.expectedUpdatedAt)
          throw new AppError(
            ErrorCode.VALIDATION_FAILED,
            applicationMessage("apiMessage.reload_the_profile_before_changing_6a9f318a09"),
            400
          );
        try {
          qualityGroups = validateQualityGroups(body.qualityGroups);
        } catch (error) {
          throw new AppError(ErrorCode.VALIDATION_FAILED, (error as Error).message, 400);
        }
      }
      if (body.name !== undefined) {
        if (!body.expectedUpdatedAt)
          throw new AppError(
            ErrorCode.VALIDATION_FAILED,
            applicationMessage("apiMessage.reload_the_profile_before_renaming_cf70619b37"),
            400
          );
      }
      const allowed = body.allowed ?? (JSON.parse(row.items) as string[]);
      const cutoff = body.cutoff ?? row.cutoff;
      if (!allowed.includes(cutoff)) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.cutoff_must_be_one_of_61d1201e10"),
          400
        );
      }
      if (body.sizeLimits) {
        const unknown = Object.keys(body.sizeLimits).filter(
          (quality) => !QUALITIES.includes(quality as never)
        );
        if (unknown.length > 0) {
          throw new AppError(
            ErrorCode.VALIDATION_FAILED,
            applicationMessage("apiMessage.unknown_qualities_3e0cdfc910", {
              apiValue0: `${unknown.join(", ")}`,
            }),
            400
          );
        }
      }
      const updatedAt = nextProfileScoreRevision(row.updated_at);
      const event = await db.transaction().execute(async (trx) => {
        await lockCustomFormats(trx);
        const finishPoint = await beginConfigRestorePoint(trx, {
          operation: "policy.profile.update",
          selection: [{ table: "quality_profiles", ids: [id] }],
        });
        if (changesComic)
          await currentAdminDatabaseWrite(req, runtime, "policy.profile.update")(trx);
        if (
          body.comicPolicy === null &&
          (await trx
            .selectFrom("comic_series")
            .select("identity_id")
            .where("quality_profile_id", "=", id)
            .limit(1)
            .executeTakeFirst())
        )
          throw new AppError(
            ErrorCode.CONFLICT,
            "The Comics archive policy still has current series assignments",
            409
          );
        if (changesAudio) await assertAudioAuthority(trx);
        if (!(await runtime.authorizeDatabaseMutation(trx, "policy.profile.update")))
          throw new AppError(
            ErrorCode.EFFECT_DENIED,
            applicationMessage("apiMessage.profile_updates_are_currently_disabled_662d9a6f6e"),
            503
          );
        if (changesAudio) await assertAudioAuthority(trx);
        if (body.name !== undefined) {
          const names = await trx.selectFrom("quality_profiles").select(["id", "name"]).execute();
          if (
            names.some(
              (profile) =>
                profile.id !== id && profile.name.toLowerCase() === body.name!.toLowerCase()
            )
          )
            throw new AppError(
              ErrorCode.CONFLICT,
              applicationMessage("apiMessage.a_quality_profile_with_this_caafbd105f"),
              409
            );
        }
        const formatIds = new Set(
          (await trx.selectFrom("custom_formats").select("id").execute()).map((format) => format.id)
        );
        await validateCanonicalProfileScores(
          trx,
          body.formatScores ?? JSON.parse(row.format_scores),
          formatIds
        );
        if (!(await runtime.authorizeDatabaseMutation(trx, "policy.profile.update")))
          throw new AppError(
            ErrorCode.EFFECT_DENIED,
            applicationMessage("apiMessage.profile_updates_are_currently_disabled_662d9a6f6e"),
            503
          );
        if (changesAudio) await assertAudioAuthority(trx);
        let update = trx
          .updateTable("quality_profiles")
          .set({
            items: JSON.stringify(allowed),
            ...(body.qualityGroups !== undefined
              ? { quality_groups: qualityGroups === null ? null : JSON.stringify(qualityGroups) }
              : {}),
            ...(body.name !== undefined ? { name: body.name } : {}),
            cutoff,
            ...(body.upgradesAllowed !== undefined
              ? { upgrades_allowed: body.upgradesAllowed ? 1 : 0 }
              : {}),
            ...(body.minFormatScore !== undefined ? { min_format_score: body.minFormatScore } : {}),
            ...(body.cutoffFormatScore !== undefined
              ? { cutoff_format_score: body.cutoffFormatScore }
              : {}),
            ...(body.formatScores !== undefined
              ? { format_scores: JSON.stringify(body.formatScores) }
              : {}),
            ...(body.sizeLimits !== undefined
              ? { size_limits: JSON.stringify(body.sizeLimits) }
              : {}),
            ...(body.audioPolicy !== undefined
              ? {
                  audio_policy: body.audioPolicy === null ? null : JSON.stringify(body.audioPolicy),
                }
              : {}),
            ...(body.comicPolicy !== undefined
              ? {
                  comic_policy: body.comicPolicy === null ? null : JSON.stringify(body.comicPolicy),
                }
              : {}),
            updated_at: updatedAt,
          })
          .where("id", "=", id)
          .where("updated_at", "=", row.updated_at);
        if (body.expectedUpdatedAt)
          update = update.where("updated_at", "=", body.expectedUpdatedAt);
        const result = await update.executeTakeFirst();
        if (changesComic)
          await currentAdminDatabaseWrite(req, runtime, "policy.profile.update")(trx);
        if (Number(result.numUpdatedRows) !== 1) {
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.quality_profile_changed_since_it_a698d7a579"),
            409
          );
        }
        await finishPoint();
        return new EventLog(trx).append("policy.profile.updated", {
          payload: {
            id,
            name: body.name ?? row.name,
            previousName: row.name,
            actorUserId: actor.id,
          },
          correlationId: req.id,
        });
      });
      try {
        runtime.events.live.emit("event", event);
      } catch {
        /* Best-effort SSE cannot undo a committed change. */
      }
      return {
        ok: true as const,
        updatedAt,
        impact: {
          before: {
            allowed: JSON.parse(row.items),
            qualityGroups: row.quality_groups === null ? null : JSON.parse(row.quality_groups),
            cutoff: row.cutoff,
            upgradesAllowed: row.upgrades_allowed === 1,
            minFormatScore: row.min_format_score,
            cutoffFormatScore: row.cutoff_format_score,
            formatScores: JSON.parse(row.format_scores),
            sizeLimits: JSON.parse(row.size_limits),
            audioPolicy: readAudioProfilePolicy(row.audio_policy).policy,
            comicPolicy: readComicProfilePolicy(row.comic_policy).policy,
          },
          proposed: {
            allowed,
            qualityGroups,
            cutoff,
            upgradesAllowed: body.upgradesAllowed ?? row.upgrades_allowed === 1,
            minFormatScore: body.minFormatScore ?? row.min_format_score,
            cutoffFormatScore:
              body.cutoffFormatScore !== undefined
                ? body.cutoffFormatScore
                : row.cutoff_format_score,
            formatScores: body.formatScores ?? JSON.parse(row.format_scores),
            sizeLimits: body.sizeLimits ?? JSON.parse(row.size_limits),
            audioPolicy:
              body.audioPolicy === undefined
                ? readAudioProfilePolicy(row.audio_policy).policy
                : body.audioPolicy,
            comicPolicy:
              body.comicPolicy === undefined
                ? readComicProfilePolicy(row.comic_policy).policy
                : body.comicPolicy,
          },
        },
      };
    }
  );

  const studio = new ConfigStudio(db, (trx) =>
    beginConfigRestorePoint(trx, {
      operation: "policy.formats.update",
      selection: [{ table: "custom_formats", all: true }],
    })
  );

  app.get("/policy/formats/history", { schema: { tags: ["studio"] } }, async () => {
    const docs = await studio.history();
    // ST030: per version, the formats and conditions added or removed versus the version before.
    const changes = formatHistoryChanges(docs);
    return {
      history: docs.map((doc) => ({
        version: doc.version,
        source: doc.source,
        comment: doc.comment,
        appliedAt: doc.applied_at,
        changes: changes.get(doc.version) ?? null,
      })),
    };
  });
  app.post(
    "/policy/formats/rollback/plan",
    { schema: { tags: ["studio"], body: postPolicyFormatsRollbackPlanBodySchema } },
    async (req) => {
      const { version } = req.body as { version: number };
      const doc = await db
        .selectFrom("config_docs")
        .select("content")
        .where("kind", "=", "custom-formats")
        .where("version", "=", version)
        .executeTakeFirst();
      if (!doc)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.custom_format_version_not_found_c84778c220"),
          404
        );
      try {
        return await studio.plan(JSON.parse(doc.content));
      } catch (error) {
        throw new AppError(ErrorCode.VALIDATION_FAILED, (error as Error).message, 400);
      }
    }
  );
  app.post(
    "/policy/formats/rollback",
    {
      schema: {
        tags: ["studio"],
        body: postPolicyFormatsRollbackBodySchema,
      },
    },
    async (req) => {
      requireAdmin(req);
      const mutation = await runtime.mutationGuard.authorize("policy.formats.rollback", "mutate");
      if (!mutation.allowed) throw new AppError(ErrorCode.EFFECT_DENIED, mutation.reason, 403);
      const { version, expectedVersion } = req.body as { version: number; expectedVersion: number };
      try {
        return await studio.rollback(version, expectedVersion);
      } catch (error) {
        throw new AppError(
          error instanceof ConfigConflictError ? ErrorCode.CONFLICT : ErrorCode.VALIDATION_FAILED,
          (error as Error).message,
          error instanceof ConfigConflictError ? 409 : 400
        );
      }
    }
  );

  app.get("/policy/formats", { schema: { tags: ["studio"] } }, async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await currentFormatVersion(db);
      const rows = await db.selectFrom("custom_formats").selectAll().orderBy("name").execute();
      const latest = await db
        .selectFrom("config_docs")
        .selectAll()
        .where("kind", "=", "custom-formats")
        .orderBy("version", "desc")
        .executeTakeFirst();
      if (before !== (latest?.version ?? 0)) continue;
      // ST028: in how many quality profiles each format carries a non-zero score.
      const scoredBy: Record<string, number> = {};
      for (const profile of await db
        .selectFrom("quality_profiles")
        .select("format_scores")
        .execute()) {
        let scores: unknown;
        try {
          scores = JSON.parse(profile.format_scores);
        } catch {
          continue;
        }
        if (!scores || typeof scores !== "object") continue;
        for (const [formatId, score] of Object.entries(scores as Record<string, unknown>))
          if (typeof score === "number" && score !== 0)
            scoredBy[formatId] = (scoredBy[formatId] ?? 0) + 1;
      }
      return {
        version: latest?.version ?? 0,
        profileScoreCounts: Object.fromEntries(rows.map((r) => [r.id, scoredBy[r.id] ?? 0])),
        provenance: latest
          ? {
              source: latest.source,
              sourceDetail: latest.source_detail,
              comment: latest.comment,
              appliedAt: latest.applied_at,
            }
          : null,
        formats: rows.map((r) => ({
          id: r.id,
          name: r.name,
          spec: JSON.parse(r.spec) as CustomFormatSpec,
          mediaDomains: r.media_domains ? (JSON.parse(r.media_domains) as string[]) : null,
          trashId: r.trash_id,
          updatedAt: r.updated_at,
        })),
      };
    }
    throw new AppError(
      ErrorCode.CONFLICT,
      applicationMessage("apiMessage.custom_formats_changed_while_loading_3d0f44c00c"),
      409
    );
  });

  app.post(
    "/policy/formats/plan",
    {
      schema: {
        body: z.object({
          formats: z
            .array(
              z.object({
                name: postPolicyFormatsPlanBodySchema,
                spec: customFormatSpecSchema,
                mediaDomains: postPolicyFormatsPlanBodySchema_4a5e,
                trashId: postPolicyFormatsPlanBodySchema_476e,
              })
            )
            .max(250),
        }),
        tags: ["studio"],
      },
    },
    async (req) => {
      const body = req.body as {
        formats: {
          name: string;
          spec: CustomFormatSpec;
          mediaDomains?: string[] | null;
          trashId?: string | null;
        }[];
      };
      try {
        return await studio.plan(body.formats);
      } catch (error) {
        throw new AppError(ErrorCode.VALIDATION_FAILED, (error as Error).message, 400);
      }
    }
  );

  /** Desired-state upsert through the Config Studio (versioned, provenance, rollback-able). */
  app.post(
    "/policy/formats/apply",
    {
      schema: {
        body: z.object({
          formats: z.array(
            z.object({
              name: postPolicyFormatsPlanBodySchema,
              spec: customFormatSpecSchema,
              mediaDomains: postPolicyFormatsPlanBodySchema_4a5e,
              trashId: postPolicyFormatsPlanBodySchema_476e,
            })
          ),
          expectedVersion: postPolicyFormatsApplyBodySchema,
          comment: postPolicyFormatsApplyBodySchema_275a,
        }),
        tags: ["studio"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const mutation = await runtime.mutationGuard.authorize("policy.formats.apply", "mutate");
      if (!mutation.allowed) {
        throw new AppError(ErrorCode.EFFECT_DENIED, mutation.reason, 403);
      }
      const body = req.body as {
        formats: {
          name: string;
          spec: CustomFormatSpec;
          mediaDomains?: string[] | null;
          trashId?: string | null;
        }[];
        expectedVersion?: number;
        comment?: string;
      };
      let result;
      try {
        result = await studio.apply(
          body.formats,
          {
            source: "manual",
            ...(body.comment ? { comment: body.comment } : {}),
          },
          body.expectedVersion
        );
      } catch (error) {
        if (error instanceof ConfigConflictError)
          throw new AppError(ErrorCode.CONFLICT, error.message, 409);
        throw new AppError(ErrorCode.VALIDATION_FAILED, (error as Error).message, 400);
      }
      const { plan, version } = result;
      await runtime.events.append("policy.formats.updated", {
        payload: { version, changes: plan.changes.length },
      });
      return { version, changes: plan.changes };
    }
  );

  /** Live CF test: parse the title, evaluate every condition, return the breakdown (G05). */
  app.post(
    "/policy/formats/test",
    {
      schema: {
        body: z.object({
          spec: customFormatSpecSchema,
          previousSpec: customFormatSpecSchema.optional(),
          formatScore: postPolicyFormatsTestBodySchema,
          title: postNamingPreviewBodySchema_9eb8,
          sizeBytes: postPolicyFormatsTestBodySchema_308d,
        }),
        tags: ["studio"],
      },
    },
    async (req) => {
      const body = req.body as {
        spec: CustomFormatSpec;
        previousSpec?: CustomFormatSpec;
        formatScore?: number;
        title: string;
        sizeBytes?: number;
      };
      const parsed = parseRelease(body.title);
      const evaluation = evaluateFormat(body.spec, parsed, body.title, body.sizeBytes ?? null);
      const previous = body.previousSpec
        ? evaluateFormat(body.previousSpec, parsed, body.title, body.sizeBytes ?? null)
        : null;
      return {
        parsed: {
          quality: parsed.quality,
          languages: parsed.languages,
          releaseGroup: parsed.releaseGroup,
        },
        evaluation,
        scorePreview: {
          before: previous?.matched ? (body.formatScore ?? 0) : 0,
          after: evaluation.matched ? (body.formatScore ?? 0) : 0,
        },
        // ST031: the format's saved example titles, re-checked against this version of the spec
        savedTests: runFormatTests(body.spec, parseRelease),
      };
    }
  );

  /**
   * Release Lab is a pure projection over the production parser, format evaluator and DecisionEngine.
   * It deliberately calls evaluateCurrent(), not decide(), so experiments never create historical decision
   * snapshots or masquerade as real acquisition evidence.
   */
  app.post(
    "/policy/release-lab",
    {
      schema: {
        body: z.object({
          profileId: postPolicyReleaseLabBodySchema,
          // Release Lab previews indexed titles; Music rules match Soulseek peer folders instead.
          domain: releaseRestrictionDomainSchema.exclude(["music"]).optional(),
          resourceRef: postPolicyReleaseLabBodySchema_0fe7,
          representationTag: postPolicyReleaseLabBodySchema_6928,
          targetTitle: postPolicyReleaseLabBodySchema_7588,
          targetYear: postPolicyReleaseLabBodySchema_0b66,
          runtimeMinutes: postPolicyReleaseLabBodySchema_1b04,
          currentQuality: z.enum(QUALITIES as unknown as [string, ...string[]]).optional(),
          currentFormatScore: putPolicyProfilesByIdBodySchema_31d4,
          // ST015: either explicit candidates, or the title's recent recorded releases
          candidates: postPolicyReleaseLabBodySchema_6330.optional(),
          recentReleases: z.literal(true).optional(),
          // ST015: an unsaved profile editor state, overlaid on profileId's saved policy (never stored)
          profileDraft: z
            .object({
              allowed: z
                .array(z.enum(QUALITIES as unknown as [string, ...string[]]))
                .min(1)
                .optional(),
              cutoff: z.enum(QUALITIES as unknown as [string, ...string[]]).optional(),
              qualityGroups: putPolicyProfilesByIdBodySchema_b29b,
              upgradesAllowed: postNamingPreviewBodySchema_cd94,
              minFormatScore: putPolicyProfilesByIdBodySchema_31d4,
              cutoffFormatScore: putPolicyProfilesByIdBodySchema_2298,
              formatScores: putPolicyProfilesByIdBodySchema_3576,
              sizeLimits: z
                .record(putPolicyProfilesByIdBodySchema_4af0, sizeLimitSchema)
                .optional(),
            })
            .strict()
            .optional(),
        }),
        tags: ["studio"],
      },
    },
    async (req) => {
      const body = req.body as {
        profileId?: string;
        domain?: "movie" | "series" | "anime" | "book" | "comic";
        resourceRef?: string;
        representationTag?: string;
        targetTitle?: string;
        targetYear?: number;
        runtimeMinutes?: number;
        currentQuality?: QualityName;
        currentFormatScore?: number;
        candidates?: {
          title: string;
          sizeBytes?: number;
          seeders?: number;
          protocol: "torrent" | "usenet";
        }[];
        recentReleases?: true;
        profileDraft?: {
          allowed?: string[];
          cutoff?: string;
          qualityGroups?: string[][] | null;
          upgradesAllowed?: boolean;
          minFormatScore?: number;
          cutoffFormatScore?: number | null;
          formatScores?: Record<string, number>;
          sizeLimits?: Record<string, SizeLimit>;
        };
      };
      const invalid = (message: string): never => {
        throw new AppError(ErrorCode.VALIDATION_FAILED, message, 400);
      };
      if (body.recentReleases && !body.resourceRef)
        invalid("Recent releases need a title (resourceRef)");
      if (body.recentReleases && body.candidates?.length)
        invalid("Send either candidates or recentReleases, not both");
      if (!body.recentReleases && !body.candidates?.length)
        invalid("Add at least one candidate release");
      if (body.profileDraft && !body.profileId)
        invalid("A profile draft needs the profile it edits (profileId)");
      let profileRow = body.profileId
        ? await db
            .selectFrom("quality_profiles")
            .select(["id", "name"])
            .where("id", "=", body.profileId)
            .executeTakeFirst()
        : await db
            .selectFrom("quality_profiles")
            .select(["id", "name"])
            .orderBy("created_at")
            .executeTakeFirst();
      if (!profileRow) {
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.quality_profile_not_found_5dd06faaf9", {
            apiValue0: `${body.profileId ?? "default"}`,
          }),
          404
        );
      }
      let policy = body.profileId
        ? await loadPolicyById(db, body.profileId)
        : await loadDefaultPolicy(db);
      // ST015: the unsaved draft replaces only the profile's own fields; delay, formats and
      // restrictions stay the current server state, exactly as a saved profile would see them.
      const draftPolicy = (base: DecisionPolicy): DecisionPolicy => {
        const draft = body.profileDraft;
        if (!draft) return base;
        let qualityGroups = base.qualityGroups ?? null;
        if (draft.qualityGroups !== undefined) {
          try {
            qualityGroups = validateQualityGroups(draft.qualityGroups);
          } catch (error) {
            invalid((error as Error).message);
          }
        }
        return {
          ...base,
          qualityGroups,
          ...(draft.allowed ? { allowedQualities: draft.allowed as QualityName[] } : {}),
          ...(draft.cutoff ? { cutoff: draft.cutoff as QualityName } : {}),
          ...(draft.upgradesAllowed !== undefined
            ? { upgradesAllowed: draft.upgradesAllowed }
            : {}),
          ...(draft.minFormatScore !== undefined ? { minFormatScore: draft.minFormatScore } : {}),
          ...(draft.cutoffFormatScore !== undefined
            ? { cutoffFormatScore: draft.cutoffFormatScore }
            : {}),
          ...(draft.formatScores ? { formatScores: draft.formatScores } : {}),
          ...(draft.sizeLimits ? { sizeLimits: draft.sizeLimits } : {}),
        };
      };
      policy = draftPolicy(policy);
      const history = body.recentReleases
        ? await recentReleaseHistory(db, body.resourceRef!, {
            adult: (await privacyScope(req, db)).adult,
          })
        : null;
      if (body.recentReleases && !history)
        throw new AppError(ErrorCode.NOT_FOUND, "This title is not available", 404);
      if (history && history.groups.length === 0)
        return {
          profile: { id: profileRow.id, name: profileRow.name },
          target: null,
          restrictionContext: null,
          evaluations: [],
          history: {
            snapshotsRead: history.snapshotsRead,
            candidatesSeen: history.candidatesSeen,
            evaluated: 0,
            truncated: false,
          },
          assignedProfile: null,
        };
      const candidates = body.candidates ?? [];
      const targetTitle =
        body.targetTitle ??
        parseRelease(history ? history.groups[0]!.title : candidates[0]!.title).title;
      const labGroups = candidates.map((candidate, index) => ({
        key: `release-lab:${index}`,
        title: candidate.title,
        sizeBytes: candidate.sizeBytes ?? null,
        infohash: null,
        bestSeeders: candidate.protocol === "torrent" ? (candidate.seeders ?? null) : null,
        sources: [
          {
            protocol: candidate.protocol,
            indexerId: "release-lab",
            indexerName: "Release Lab",
            title: candidate.title,
            guid: `release-lab:${index}`,
            downloadUrl: null,
            magnetUrl: candidate.protocol === "torrent" ? "magnet:release-lab" : null,
            infohash: null,
            sizeBytes: candidate.sizeBytes ?? null,
            publishDate: null,
            seeders: candidate.protocol === "torrent" ? (candidate.seeders ?? null) : null,
            leechers: null,
            categories: [],
            flags: [],
          },
        ],
      }));
      const groups = history ? history.groups : labGroups;
      let representationTag = body.representationTag ?? null;
      let assignedProfile: { id: string; name: string } | null = null;
      if (body.resourceRef) {
        let context;
        try {
          context = await runtime.orchestrator.resolveCurrentDecisionContext(
            body.resourceRef,
            policy,
            { representationTag }
          );
        } catch {
          throw new AppError(
            ErrorCode.VALIDATION_FAILED,
            applicationMessage("apiMessage.current_representation_policy_could_not_99ce247a10"),
            400
          );
        }
        const assigned = await db
          .selectFrom("quality_profiles")
          .select(["id", "name"])
          .where("id", "=", context.policy.profileId)
          .executeTakeFirst();
        assignedProfile = assigned ? { id: assigned.id, name: assigned.name } : null;
        // ST015: the live preview evaluates the title AS IF it used the edited profile; the plain
        // Release Lab keeps refusing a profile that differs from the title's own.
        const asIfProfile = Boolean(body.recentReleases && body.profileId);
        if (!asIfProfile && body.profileId && context.policy.profileId !== body.profileId)
          throw new AppError(
            ErrorCode.VALIDATION_FAILED,
            applicationMessage("apiMessage.preview_profile_conflicts_with_the_ab6245dfde"),
            400
          );
        if (!asIfProfile) policy = context.policy;
        representationTag = context.representationTag;
        profileRow = await db
          .selectFrom("quality_profiles")
          .select(["id", "name"])
          .where("id", "=", policy.profileId)
          .executeTakeFirst();
        if (!profileRow)
          throw new AppError(
            ErrorCode.VALIDATION_FAILED,
            applicationMessage("apiMessage.current_quality_profile_no_longer_437c266792"),
            400
          );
      }
      const resolved = body.resourceRef
        ? await runtime.orchestrator.resolveTarget(body.resourceRef, representationTag, policy)
        : null;
      if (body.resourceRef && !resolved) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.current_target_could_not_be_1a16aa670c"),
          400
        );
      }
      if (resolved && body.domain === "anime") {
        let domains: string[] = [];
        try {
          domains = await new ReleaseRestrictionRepository(db).currentIndexedDomains(
            resolved.target.resourceRef
          );
        } catch {
          /* Unknown/malformed current classification cannot authorize anime preview. */
        }
        if (!domains.includes("anime"))
          throw new AppError(
            ErrorCode.VALIDATION_FAILED,
            applicationMessage("apiMessage.current_target_is_not_proven_c430f432c3"),
            400
          );
      }
      if (
        resolved &&
        body.domain &&
        body.domain !== resolved.target.domain &&
        !(body.domain === "anime" && resolved.target.domain === "series")
      ) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.preview_domain_does_not_match_d88889b125"),
          400
        );
      }
      if (!resolved && (body.domain === "book" || body.domain === "comic")) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.book_and_comic_preview_require_8666343f85"),
          400
        );
      }
      const target: DecisionTarget = {
        ...(resolved?.target ?? {}),
        resourceRef: "release-lab:preview",
        ...(!resolved && body.runtimeMinutes !== undefined
          ? {
              durationFacts: {
                movie: {
                  minutes: body.runtimeMinutes,
                  identityId: "release-lab:preview",
                  sourceProvider: "release-lab-input",
                  sourceId: null,
                  fetchedAt: nowIso(),
                },
              },
            }
          : {}),
        domain: resolved?.target.domain ?? body.domain ?? "movie",
        title: resolved?.target.title ?? targetTitle,
        ...(resolved ? { resourceRef: resolved.target.resourceRef } : {}),
        ...(!resolved && body.targetYear !== undefined ? { year: body.targetYear } : {}),
        ...(!resolved && body.currentQuality !== undefined
          ? { currentQuality: body.currentQuality }
          : {}),
        ...(!resolved && body.currentFormatScore !== undefined
          ? { currentFormatScore: body.currentFormatScore }
          : {}),
      };
      const engine = new DecisionEngine(db);
      const current = await engine.evaluateCurrent(groups, target, policy, resolved?.matcher);
      const evaluations = current.candidates
        .sort((a, b) => {
          for (let index = 0; index < Math.max(a.scoreTuple.length, b.scoreTuple.length); index++) {
            const difference = (b.scoreTuple[index] ?? 0) - (a.scoreTuple[index] ?? 0);
            if (difference !== 0) return difference;
          }
          return a.title.localeCompare(b.title);
        })
        .map((candidate) => ({
          decision: candidate.accepted ? ("ACCEPT" as const) : ("REJECT" as const),
          candidate,
          customFormats: policy.formats.map((format) => {
            const evaluation = evaluateFormat(
              format.spec,
              candidate.parsed,
              candidate.title,
              candidate.sizeBytes
            );
            const configuredScore = policy.formatScores[format.id] ?? 0;
            return {
              id: format.id,
              name: format.name,
              matched: evaluation.matched,
              scoreContribution: evaluation.matched ? configuredScore : 0,
              configuredScore,
              conditions: evaluation.conditions,
            };
          }),
        }));
      return {
        profile: { id: profileRow.id, name: profileRow.name },
        target,
        restrictionContext: current.effectivePolicy.releaseRestrictions?.context ?? null,
        evaluations,
        ...(history
          ? {
              history: {
                snapshotsRead: history.snapshotsRead,
                candidatesSeen: history.candidatesSeen,
                evaluated: history.groups.length,
                truncated: history.truncated,
              },
              assignedProfile,
              draft: Boolean(body.profileDraft),
            }
          : {}),
      };
    }
  );

  // ---- Hunt campaigns ------------------------------------------------------

  app.get("/hunt/campaigns", { schema: { tags: ["studio"] } }, async () => {
    const rows = await db.selectFrom("campaigns").selectAll().orderBy("created_at").execute();
    return {
      campaigns: rows.map((r) => ({
        id: r.id,
        name: r.name,
        type: r.type,
        domain: r.domain,
        state: r.state,
        batchSize: r.batch_size,
        cooldownHours: r.cooldown_hours,
        cursor: r.cursor,
        lastServicedAt: r.last_serviced_at,
        itemsSearched: r.items_searched,
        itemsFound: r.items_found,
      })),
    };
  });

  /** Read-only Hunt simulation: the same target/cooldown projection as a tick, without searching. */
  app.get(
    "/hunt/campaigns/:id/preview",
    {
      schema: {
        params: putPolicyProfilesByIdParamsSchema,
        querystring: getHuntCampaignsByIdPreviewQuerySchema,
        tags: ["studio"],
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const { limit } = req.query as { limit?: number };
      const preview = await runtime.hunt.preview(id, limit);
      if (!preview)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.hunt_campaign_not_found_28f12492a1"),
          404
        );
      return preview;
    }
  );

  app.post(
    "/hunt/campaigns",
    {
      schema: {
        body: postHuntCampaignsBodySchema,
        tags: ["studio"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as {
        name: string;
        type: "missing" | "cutoff" | "upgrade";
        domain?: "movie" | "series" | "comics" | "book" | "audiobook" | null;
        batchSize: number;
        cooldownHours: number;
      };
      if ((body.domain === "book" || body.domain === "comics") && body.type !== "missing")
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.book_and_comics_hunt_campaigns_e4d9d74dcf"),
          400
        );
      // ledger #286: an Audio cutoff Hunt searches wanted alternative/upgrade representations
      if (body.domain === "audiobook" && body.type === "upgrade")
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.audio_hunt_campaigns_support_missing_4d83c5d257"),
          400
        );
      const id = await runtime.hunt.createCampaign({
        name: body.name,
        type: body.type,
        ...(body.domain ? { domain: body.domain } : {}),
        batchSize: body.batchSize,
        cooldownHours: body.cooldownHours,
      });
      reply.code(201);
      return { id };
    }
  );

  app.post(
    "/hunt/campaigns/:id/state",
    {
      schema: {
        params: putPolicyProfilesByIdParamsSchema,
        body: postHuntCampaignsByIdStateBodySchema,
        tags: ["studio"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { state } = req.body as { state: "active" | "paused" | "cancelled" };
      await db
        .updateTable("campaigns")
        .set({ state, updated_at: nowIso() })
        .where("id", "=", id)
        .execute();
      return { ok: true as const };
    }
  );

  app.post("/hunt/tick", { schema: { tags: ["studio"] } }, async (req) => {
    requireAdmin(req);
    return runtime.hunt.tick();
  });

  // ---- identity conflicts --------------------------------------------------

  app.get("/library/conflicts", { schema: { tags: ["studio"] } }, async () => {
    const rows = await db
      .selectFrom("identity_conflicts")
      .selectAll()
      .where("status", "=", "open")
      .orderBy("detected_at", "desc")
      .execute();
    return { conflicts: rows };
  });

  app.post(
    "/library/conflicts/:id/resolve",
    {
      schema: {
        params: putPolicyProfilesByIdParamsSchema,
        body: postLibraryConflictsByIdResolveBodySchema,
        tags: ["studio"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { resolution } = req.body as { resolution: string };
      await db
        .updateTable("identity_conflicts")
        .set({ status: "resolved", resolution, resolved_at: nowIso() })
        .where("id", "=", id)
        .execute();
      return { ok: true as const };
    }
  );

  // ---- library integrity ---------------------------------------------------

  app.post("/library/integrity/scan", { schema: { tags: ["studio"] } }, async (req, reply) => {
    requireAdmin(req);
    const jobId = await runtime.engine.enqueue("library.integrity", null, {
      correlationId: req.id,
    });
    reply.code(202);
    return { jobId };
  });

  app.get("/library/integrity/report", { schema: { tags: ["studio"] } }, async (req, reply) => {
    requireAdmin(req);
    const cursor = (req.query as { corruptionAfterAssetId?: unknown }).corruptionAfterAssetId;
    if (
      cursor !== undefined &&
      (typeof cursor !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cursor))
    ) {
      reply.code(400);
      return { error: "Invalid corruption evidence cursor" };
    }
    // Outside the adult scope the adult root and adult files take no part in the report (TODO 259).
    const inScope = (await privacyScope(req, db)).adult;
    const roots = runtime.workbench.roots().filter((root) => inScope || root.id !== ADULT_ROOT_ID);
    const corruptionEvidence = await corruptionEvidenceSummary(db, roots, cursor ?? null, !inScope);
    const row = await db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", "integrity.lastReport")
      .executeTakeFirst();
    if (!row) return { scannedAt: null, unknownFileCount: 0, corruptionEvidence };
    try {
      const report = JSON.parse(row.value) as unknown;
      if (!isRecord(report)) {
        return { scannedAt: null, unknownFileCount: 0, corruptionEvidence };
      }
      // The stored report never contains the adult root (its private pass writes
      // integrity.adultReport, read only by the scoped Workbench discovery), so this summary is
      // public-only for every caller and needs no projection.
      return { ...integrityReportSummary(report, roots), corruptionEvidence };
    } catch {
      return { scannedAt: null, unknownFileCount: 0, corruptionEvidence };
    }
  });

  // ---- subtitles -----------------------------------------------------------

  /**
   * §31 — the provider CONTRACT, so Subtitle Studio renders capabilities/auth/terms from data rather
   * than branching per provider. Configured rows are joined onto their descriptor; a configured
   * provider with no descriptor is reported rather than silently hidden.
   */
  /** decrypted for the presence/timestamp view; an unreadable seal still reports presence */
  const readableSettings = (raw: string): SubtitleProviderSettings => {
    try {
      return openSettings(raw, runtime.secretBox) as SubtitleProviderSettings;
    } catch {
      try {
        return JSON.parse(raw) as SubtitleProviderSettings;
      } catch {
        return {};
      }
    }
  };
  app.get("/subtitles/providers", { schema: { tags: ["studio"] } }, async (req) => {
    const { SUBTITLE_PROVIDER_DESCRIPTORS } = await import("@mediarr/subtitles");
    const admin = req.sessionUser
      ? isRoleAuthorized(req.sessionUser.role, "ADMIN_CONFIGURATION")
      : false;
    const rows = await db.selectFrom("subtitle_providers").selectAll().execute();
    const configured = new Map(rows.map((r) => [r.kind, r]));
    // ST073: what each provider actually delivered (administrators only, like its last error)
    const activity = admin ? await subtitleProviderActivity(db) : null;
    const providers = Object.values(SUBTITLE_PROVIDER_DESCRIPTORS).map((d) => {
      const row = configured.get(d.key);
      const settings = row ? readableSettings(row.settings) : {};
      const access = providerAccessView(settings);
      return {
        ...d,
        configured: Boolean(row),
        enabled: row ? Number(row.enabled) === 1 : false,
        priority: row ? Number(row.priority) : d.defaultPriority,
        // never echo a stored credential back — only whether one exists
        credentialPresent: row ? hasStoredKey(row.settings) : false,
        // TODO 186 — proxy URL (credential-free) and cookie presence only for admins; the cookie
        // value and proxy credentials are never returned to anyone.
        access: admin
          ? access
          : {
              proxy: access.proxy ? { configured: true } : null,
              cookie: { configured: access.cookie.configured },
            },
        // the raw last error can name the proxy host or address: admins only
        status: providerStatusView(runtime.subtitleProviders.status(d.key), admin),
        ...(activity
          ? { activity: activity.get(d.key) ?? { lastSuccessAt: null, downloadsLast24h: 0 } }
          : {}),
      };
    });
    const unknown = rows
      .filter((r) => !SUBTITLE_PROVIDER_DESCRIPTORS[r.kind])
      .map((r) => ({ key: r.kind, enabled: Number(r.enabled) === 1 }));
    return { providers, unknown };
  });

  /**
   * Enable, disable or re-prioritise one described provider and set its credential (TODO 181), its
   * proxy and its cookie (TODO 186). Admin-only (it stores secrets); the stored key, cookie and proxy
   * credentials are sealed and never echoed back. A provider that needs a key cannot be enabled
   * without one. Changing the proxy or cookie clears the provider's cooldown/challenge state.
   */
  app.put(
    "/subtitles/providers/:key",
    {
      schema: {
        params: putSubtitlesProvidersByKeyParamsSchema,
        body: putSubtitlesProvidersByKeyBodySchema,
        tags: ["studio"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { key } = req.params as { key: string };
      const body = req.body as {
        enabled: boolean;
        priority: number;
        apiKey?: string;
        proxy?: { url: string; username?: string; password?: string } | null;
        account?: { username: string; password?: string } | null;
        cookie?: string;
        cookieExpiresAt?: string | null;
      };
      const { subtitleProviderDescriptor, normalizeProviderCookie } =
        await import("@mediarr/subtitles");
      const descriptor = subtitleProviderDescriptor(key);
      if (!descriptor)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.unknown_subtitle_provider_27dc942252"),
          404
        );
      const mutation = await runtime.mutationGuard.authorize("subtitles.provider.update", "mutate");
      if (!mutation.allowed) throw new AppError(ErrorCode.EFFECT_DENIED, mutation.reason, 403);
      let accessChanged = false;
      await db.transaction().execute(async (trx) => {
        if (!(await runtime.authorizeDatabaseMutation(trx, "subtitles.provider.update")))
          throw new AppError(
            ErrorCode.EFFECT_DENIED,
            applicationMessage("apiMessage.changing_subtitle_providers_is_currently_65f1ce6c1a"),
            503
          );
        const row = await trx
          .selectFrom("subtitle_providers")
          .selectAll()
          .where("kind", "=", key)
          .executeTakeFirst();
        const settings = (
          row ? openSettings(row.settings, runtime.secretBox) : {}
        ) as SubtitleProviderSettings;
        if (body.apiKey !== undefined) {
          const apiKey = body.apiKey.trim();
          if (apiKey) settings.apiKey = apiKey;
          else delete settings.apiKey;
        }
        if (body.proxy === null) {
          if (settings.proxyUrl || settings.proxySecret) accessChanged = true;
          delete settings.proxyUrl;
          delete settings.proxySecret;
        } else if (body.proxy !== undefined) {
          let parsed: OutboundProxy;
          try {
            parsed = parseOutboundProxy(body.proxy.url);
          } catch (err) {
            throw new AppError(ErrorCode.VALIDATION_FAILED, (err as Error).message, 400);
          }
          const stored = settings.proxyUrl === parsed.url ? readProxySecret(settings) : {};
          const pick = (
            submitted: string | undefined,
            inUrl: string | undefined,
            kept: string | undefined
          ) => (submitted !== undefined ? submitted : inUrl !== undefined ? inUrl : kept);
          const username = pick(body.proxy.username, parsed.username, stored.username) ?? "";
          const password = pick(body.proxy.password, parsed.password, stored.password) ?? "";
          if (password && !username)
            throw new AppError(
              ErrorCode.VALIDATION_FAILED,
              applicationMessage("apiMessage.a_proxy_password_needs_a_4a89c79e6e"),
              400
            );
          const secret = username
            ? JSON.stringify({ username, ...(password ? { password } : {}) })
            : undefined;
          if (settings.proxyUrl !== parsed.url || settings.proxySecret !== secret)
            accessChanged = true;
          settings.proxyUrl = parsed.url;
          if (secret) settings.proxySecret = secret;
          else delete settings.proxySecret;
        }
        // audit 2026-12-24, finding 2: an optional provider account (OpenSubtitles login). Sealed with
        // the settings and never returned; a changed account clears the provider's cooldown.
        if (body.account === null) {
          if (settings.accountSecret) accessChanged = true;
          delete settings.accountSecret;
        } else if (body.account !== undefined) {
          if (!descriptor.optionalAccount)
            throw new AppError(
              ErrorCode.VALIDATION_FAILED,
              applicationMessage("apiMessage.subtitleProviderAccount.unsupported", {
                apiValue0: descriptor.label,
              }),
              400
            );
          const username = body.account.username.trim();
          const stored = readAccountSecret(settings);
          // the password is never shown again: resending the same username keeps the stored one
          const password = body.account.password
            ? body.account.password
            : stored?.username === username
              ? stored.password
              : "";
          if (!password)
            throw new AppError(
              ErrorCode.VALIDATION_FAILED,
              applicationMessage("apiMessage.subtitleProviderAccount.passwordRequired", {
                apiValue0: descriptor.label,
              }),
              400
            );
          const secret = JSON.stringify({ username, password });
          if (settings.accountSecret !== secret) accessChanged = true;
          settings.accountSecret = secret;
        }
        if (body.cookie !== undefined) {
          if (body.cookie.trim() === "") {
            if (settings.cookie) accessChanged = true;
            delete settings.cookie;
            delete settings.cookieUpdatedAt;
            delete settings.accessExpiresAt;
            delete settings.accessExpirySource;
          } else {
            let cookie: string;
            try {
              cookie = normalizeProviderCookie(body.cookie);
            } catch (err) {
              throw new AppError(ErrorCode.VALIDATION_FAILED, (err as Error).message, 400);
            }
            settings.cookie = cookie;
            settings.cookieUpdatedAt = nowIso();
            accessChanged = true;
            // ST075: a new cookie forgets the old expiry; a signed token inside it says when it ends
            const fromToken = cookieTokenExpiry(cookie);
            if (fromToken) {
              settings.accessExpiresAt = fromToken;
              settings.accessExpirySource = "token";
            } else {
              delete settings.accessExpiresAt;
              delete settings.accessExpirySource;
            }
          }
        }
        // ST075: the date an admin types wins over what a token says; null forgets it
        if (body.cookieExpiresAt !== undefined) {
          if (body.cookieExpiresAt === null) {
            delete settings.accessExpiresAt;
            delete settings.accessExpirySource;
          } else if (settings.cookie) {
            settings.accessExpiresAt = new Date(body.cookieExpiresAt).toISOString();
            settings.accessExpirySource = "operator";
          }
        }
        if (body.enabled && descriptor.auth === "api-key" && !settings.apiKey)
          throw new AppError(
            ErrorCode.VALIDATION_FAILED,
            applicationMessage("apiMessage.needs_an_api_key_before_d4b8e29c54", {
              apiValue0: `${descriptor.label}`,
            }),
            400
          );
        const values = {
          settings: sealSettings(settings, runtime.secretBox),
          enabled: body.enabled ? 1 : 0,
          priority: body.priority,
        };
        if (row)
          await trx
            .updateTable("subtitle_providers")
            .set(values)
            .where("id", "=", row.id)
            .execute();
        else
          await trx
            .insertInto("subtitle_providers")
            .values({
              id: randomUUID(),
              name: descriptor.label,
              kind: key,
              created_at: nowIso(),
              ...values,
            })
            .execute();
      });
      // a refreshed cookie or a new proxy deserves an immediate retry instead of the old cooldown
      if (accessChanged) runtime.subtitleProviders.reset(key);
      return { key, enabled: body.enabled, priority: body.priority };
    }
  );

  /**
   * TODO 186 — one probe search through the provider's configured proxy and cookie. Admin-only and
   * gated under deny-all like the indexer/integration tests (it calls a third party). Reports the
   * proxy/cookie/challenge outcome; a challenge is reported, never solved.
   */
  app.post(
    "/subtitles/providers/:key/test",
    { schema: { params: putSubtitlesProvidersByKeyParamsSchema, tags: ["studio"] } },
    async (req) => {
      requireAdmin(req);
      const { key } = req.params as { key: string };
      const { subtitleProviderDescriptor } = await import("@mediarr/subtitles");
      if (!subtitleProviderDescriptor(key))
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.unknown_subtitle_provider_27dc942252"),
          404
        );
      return runtime.subtitleProviders.test(key);
    }
  );

  registerSubtitleProfileRoutes(app, db);
  registerSubtitleDomainDefaultRoutes(app, db, runtime);
  registerSubtitleItemProfileRoutes(app, db, runtime);

  app.post("/subtitles/sweep", { schema: { tags: ["studio"] } }, async (req, reply) => {
    requireAdmin(req);
    const jobId = await runtime.engine.enqueue("subtitles.sweep", null, { correlationId: req.id });
    reply.code(202);
    return { jobId };
  });

  // The Wanted report is a query over every evaluated file (audit 2026-12-24, finding 1), not the
  // sample the last sweep batch happened to see. The last sweep's run facts stay alongside it.
  app.get("/subtitles/wanted", { schema: { tags: ["studio"] } }, async (req) => {
    const query = z
      .object({
        limit: z.coerce.number().int().min(1).max(500).default(50),
        offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
        language: z.string().trim().min(1).max(20).optional(),
      })
      .parse(req.query ?? {});
    const row = await db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", "subtitles.lastSweep")
      .executeTakeFirst();
    const lastSweep = row ? (JSON.parse(row.value) as Record<string, unknown>) : { sweptAt: null };
    const report = await readSubtitleWanted(db, query);
    return {
      ...lastSweep,
      sweptAt: lastSweep.sweptAt ?? null,
      wanted: report.entries,
      wantedTotal: report.total,
      wantedFiles: report.files,
      limit: query.limit,
      offset: query.offset,
    };
  });
}
