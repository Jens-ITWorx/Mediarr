import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  MAX_TARGET_FILE_OFFSET,
  MAX_TARGET_OFFSET,
  artifactId,
  extractBody,
  inventoryQuery,
  requestSchema_1138180da2,
  postSubtitlesTranscribeBodySchema,
  requestSchema_3e6683a2b3,
  putSubtitlesTranslationProvidersByIdParamsSchema,
  storedSubtitleRequirement,
  subtitlePlaceBody,
  subtitleSearchBody,
  targetsQuery,
  translationBody,
  translationProviderCreateBody,
  translationProviderUpdateBody,
} from "@mediarr/contracts/requests/subtitles";
import {
  selectFirstLanguageProfile,
  sql,
  type Db,
  type SubtitleArtifactsTable,
} from "@mediarr/database";
import {
  MAX_SUBTITLE_SYNC_OFFSET_MS,
  SubtitleEngine,
  SubtitleInventory,
  synchronizedSubtitlePath,
  type LanguageProfile,
} from "@mediarr/subtitles";
import type { FastifyInstance } from "fastify";
import path from "node:path";
import { z } from "zod";
import { authorizeAction, requireAdmin } from "../plugins/auth.js";
import { effectiveAudioLanguages } from "../services/fileLanguageOverride.js";
import type { Runtime } from "../services/runtime.js";
import { readTranscriptionSettings } from "../services/transcription.js";
import { checkSubtitleSync } from "../services/subtitleSyncCheck.js";
import { isAdultFile, privacyScope } from "../services/adultScope.js";
import { backdropForFile } from "../services/fileBackdrop.js";
import { resolveSubtitleSearchContext } from "../services/subtitleSearchContext.js";

const offsetMs = z.coerce
  .number()
  .int()
  .min(-MAX_SUBTITLE_SYNC_OFFSET_MS)
  .max(MAX_SUBTITLE_SYNC_OFFSET_MS)
  .refine((value) => value !== 0, "Synchronization offset must not be zero");
const previewQuery = z.object({ artifactId, offsetMs });
const syncBody = z.object({ artifactId, offsetMs }).strict();

type SubtitleSearchInput = z.infer<typeof subtitleSearchBody>;

function requirementFrom(input: SubtitleSearchInput) {
  return {
    language: input.language.toLowerCase(),
    forced: input.forced,
    hearingImpaired: input.hearingImpaired,
    minScore: input.minScore,
    cutoffScore: input.cutoffScore,
  };
}

async function queryFrom(db: Db, input: SubtitleSearchInput, mediaPath: string) {
  const resolved = await resolveSubtitleSearchContext(db, input.mediaFileAssetId, mediaPath, input);
  if (!resolved)
    throw new AppError(
      ErrorCode.CONFLICT,
      "The file's media identity is ambiguous or changed. Review its library attachment before searching for subtitles.",
      409
    );
  return resolved.query;
}

function languageProfileFromRow(row: {
  id: string;
  name: string;
  requirements: string;
  audio_exclusions: string;
  equivalences: string;
}): LanguageProfile | null {
  try {
    const requirements = storedSubtitleRequirement.array().safeParse(JSON.parse(row.requirements));
    const audioExclusions = requestSchema_1138180da2.safeParse(JSON.parse(row.audio_exclusions));
    const equivalences = requestSchema_3e6683a2b3.safeParse(JSON.parse(row.equivalences));
    if (!requirements.success || !audioExclusions.success || !equivalences.success) return null;
    return {
      id: row.id,
      name: row.name,
      requirements: requirements.data.map((requirement) => ({
        ...requirement,
        language: requirement.language.toLowerCase(),
      })),
      audioExclusions: audioExclusions.data.map((language) => language.toLowerCase()),
      equivalences: Object.fromEntries(
        Object.entries(equivalences.data).map(([language, values]) => [
          language.toLowerCase(),
          values.map((value) => value.toLowerCase()),
        ])
      ),
    };
  } catch {
    return null;
  }
}

async function activeArtifact(db: Db, id: string): Promise<SubtitleArtifactsTable> {
  const row = await db
    .selectFrom("subtitle_artifacts")
    .selectAll()
    .where("id", "=", id)
    .where("superseded_at", "is", null)
    .executeTakeFirst();
  if (!row)
    throw new AppError(
      ErrorCode.NOT_FOUND,
      applicationMessage("apiMessage.subtitle_artifact_not_found_eaf7001436"),
      404
    );
  return row;
}

/** Media Truth languages with an operator's live language correction applied (TODO 142). */
async function effectiveLanguages(
  db: Db,
  fileAssetId: string,
  raw: string | null
): Promise<string[] | null> {
  const analysed = audioLanguagesFromMediaInfo(raw);
  if (analysed === null) return null;
  return effectiveAudioLanguages(db, fileAssetId, raw);
}

function audioLanguagesFromMediaInfo(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    const info: unknown = JSON.parse(raw);
    if (!info || typeof info !== "object" || Array.isArray(info) || !("audio" in info)) return null;
    const audio = info.audio;
    if (!Array.isArray(audio)) return null;
    const languages: string[] = [];
    for (const track of audio) {
      if (!track || typeof track !== "object" || Array.isArray(track)) return null;
      const language = (track as { language?: unknown }).language;
      if (language !== undefined && language !== null && typeof language !== "string") return null;
      if (typeof language === "string" && language.length > 0) languages.push(language);
    }
    return languages;
  } catch {
    return null;
  }
}

async function scopedSubtitleFile(db: Db, id: string) {
  const row = await db
    .selectFrom("file_assets")
    .select(["id", "path", "media_info"])
    .where("id", "=", id)
    .where("missing_since", "is", null)
    .executeTakeFirst();
  if (!row)
    throw new AppError(
      ErrorCode.NOT_FOUND,
      applicationMessage("apiMessage.current_linked_media_file_not_d3b998a2a5"),
      404
    );
  const linked =
    (await db
      .selectFrom("movie_edition_files")
      .select("file_asset_id")
      .where("file_asset_id", "=", id)
      .executeTakeFirst()) ??
    (await db
      .selectFrom("episode_file_mappings")
      .select("file_asset_id")
      .where("file_asset_id", "=", id)
      .executeTakeFirst()) ??
    (await db
      .selectFrom("movie_representation_files")
      .select("file_asset_id")
      .where("file_asset_id", "=", id)
      .executeTakeFirst()) ??
    (await db
      .selectFrom("episode_representation_files")
      .select("file_asset_id")
      .where("file_asset_id", "=", id)
      .executeTakeFirst());
  if (!linked)
    throw new AppError(
      ErrorCode.NOT_FOUND,
      applicationMessage("apiMessage.current_linked_media_file_not_d3b998a2a5"),
      404
    );
  const audioLanguages = await effectiveLanguages(db, row.id, row.media_info);
  return {
    audioLanguages,
    file: { id: row.id, path: row.path, analyzed: audioLanguages !== null },
  };
}

/** User-facing subtitle inventory and transformation controls. */
export function registerSubtitleRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  // Machine translation is intentionally separate from subtitle-search providers: an operator sees
  // exactly where cue text can leave Mediarr, can test it with a harmless probe, and can disable it
  // without affecting subtitle discovery or placement.
  app.get("/subtitles/translation/providers", { schema: { tags: ["studio"] } }, async (req) => {
    authorizeAction(req, "READ_SEARCH");
    return { providers: await runtime.subtitleTranslation.list() };
  });

  app.post(
    "/subtitles/translation/providers",
    { schema: { body: translationProviderCreateBody, tags: ["studio"] } },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as z.infer<typeof translationProviderCreateBody>;
      try {
        const id = await runtime.subtitleTranslation.create(body);
        reply.code(201);
        return { id };
      } catch (error) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          error instanceof Error ? error.message : "Translation provider configuration is invalid",
          400
        );
      }
    }
  );

  app.put(
    "/subtitles/translation/providers/:id",
    {
      schema: {
        params: putSubtitlesTranslationProvidersByIdParamsSchema,
        body: translationProviderUpdateBody,
        tags: ["studio"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = req.body as z.infer<typeof translationProviderUpdateBody>;
      try {
        await runtime.subtitleTranslation.update(id, body);
        return { ok: true as const };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Translation provider configuration is invalid";
        const status = message === "Translation provider not found" ? 404 : 400;
        throw new AppError(
          status === 404 ? ErrorCode.NOT_FOUND : ErrorCode.VALIDATION_FAILED,
          message,
          status
        );
      }
    }
  );

  app.delete(
    "/subtitles/translation/providers/:id",
    { schema: { params: putSubtitlesTranslationProvidersByIdParamsSchema, tags: ["studio"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      try {
        await runtime.subtitleTranslation.remove(id);
        return { ok: true as const };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Translation provider not found";
        throw new AppError(ErrorCode.NOT_FOUND, message, 404);
      }
    }
  );

  app.post(
    "/subtitles/translation/providers/:id/test",
    { schema: { params: putSubtitlesTranslationProvidersByIdParamsSchema, tags: ["studio"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      try {
        return await runtime.subtitleTranslation.test(id, req.signal);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Translation connection test failed";
        const status =
          message === "Translation provider not found"
            ? 404
            : message.includes(" is disabled; enable it before use")
              ? 400
              : 502;
        throw new AppError(
          status === 404
            ? ErrorCode.NOT_FOUND
            : status === 400
              ? ErrorCode.VALIDATION_FAILED
              : ErrorCode.INTERNAL,
          message,
          status
        );
      }
    }
  );

  app.post(
    "/subtitles/search",
    { schema: { body: subtitleSearchBody, tags: ["studio"] } },
    async (req) => {
      authorizeAction(req, "READ_SEARCH");
      const input = req.body as SubtitleSearchInput;
      const media = await db
        .selectFrom("file_assets")
        .select(["id", "path"])
        .where("id", "=", input.mediaFileAssetId)
        .where("missing_since", "is", null)
        .executeTakeFirst();
      if (!media)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.media_file_asset_not_found_8e84ed85bc"),
          404
        );
      const report = await runtime.subtitle.search({
        requirement: requirementFrom(input),
        mediaPath: media.path,
        mediaFileAssetId: media.id,
        query: await queryFrom(db, input, media.path),
      });
      return { mediaFileAssetId: media.id, mediaPath: media.path, ...report };
    }
  );

  app.get(
    "/subtitles/targets",
    { schema: { querystring: targetsQuery, tags: ["studio"] } },
    async (req) => {
      authorizeAction(req, "READ_SEARCH");
      const { limit, mediaFileAssetId, profileId, fileOffset, targetOffset, q } =
        req.query as z.infer<typeof targetsQuery>;
      const pagination = {
        limit,
        fileOffset,
        targetOffset,
        scannedFiles: 0,
        next: null as { fileOffset: number; targetOffset: number } | null,
        bounded: false,
      };
      const scoped = mediaFileAssetId ? await scopedSubtitleFile(db, mediaFileAssetId) : null;
      // ST072: without an explicit profile the first profile is only the shared fallback; the
      // inventory applies slot profile → domain default per file in representation mode.
      const profileRow = profileId
        ? await db
            .selectFrom("language_profiles")
            .selectAll()
            .where("id", "=", profileId)
            .executeTakeFirst()
        : await selectFirstLanguageProfile(db);
      if (profileId && !profileRow)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.subtitle_language_profile_not_found_f06905201f"),
          404
        );
      if (!profileRow)
        return {
          profile: null,
          targets: [],
          pagination,
          notice:
            scoped && !scoped.file.analyzed
              ? "Analyze this media file and configure a subtitle language profile before evaluating requirements."
              : "Configure a subtitle language profile before searching missing subtitles.",
          // AU-I01: a stable code the web shows in the interface language (the English notice stays for API clients)
          noticeCode: scoped && !scoped.file.analyzed ? "analyze_and_profile" : "no_profile",
          ...(scoped ? { file: scoped.file } : {}),
        };
      const profile = languageProfileFromRow(profileRow);
      if (!profile)
        return {
          profile: { id: profileRow.id, name: profileRow.name },
          targets: [],
          pagination,
          notice: "The selected subtitle language profile is invalid; repair it before searching.",
          noticeCode: "invalid_profile",
          ...(scoped ? { file: scoped.file } : {}),
        };

      if (scoped && !scoped.file.analyzed)
        return {
          profile: { id: profile.id, name: profile.name },
          targets: [],
          pagination,
          file: scoped.file,
          notice: "Analyze this media file before evaluating subtitle requirements.",
          noticeCode: "analyze_first",
        };

      // This route is deliberately read-only: it never syncs embedded streams or discovers sidecars.
      // Those cataloguing writes belong to the durable sweep. Existing artifacts and media_info are
      // enough to expose a bounded target picker without making a GET mutate the inventory.
      let filesQuery = db
        .selectFrom("file_assets")
        .select(["id", "path", "media_info"])
        .where("missing_since", "is", null)
        .where("media_info", "is not", null)
        .orderBy("path")
        .orderBy("id");
      if (scoped) filesQuery = filesQuery.where("id", "=", scoped.file.id);
      if (q) {
        const pattern = `%${q.toLowerCase().replace(/[!%_]/g, "!$&")}%`;
        filesQuery = filesQuery.where(sql<boolean>`lower(path) like ${pattern} escape '!'`);
      }
      const files = await filesQuery
        .offset(fileOffset)
        .limit(limit + 1)
        .execute();
      const inventory = new SubtitleInventory(db);
      const targets: Array<{
        mediaFileAssetId: string;
        mediaPath: string;
        mediaTitle: string;
        season?: number;
        episode?: number;
        language: string;
        forced: "no" | "also" | "only";
        hearingImpaired: "no" | "also" | "only";
        minScore: number;
        cutoffScore: number;
        reason: string;
        existingScore: number | null;
      }> = [];
      // The sentinel is never scanned; a full target page may resume inside the current file.
      for (const [index, file] of files.slice(0, limit).entries()) {
        pagination.scannedFiles++;
        const audioLanguages = scoped
          ? scoped.audioLanguages
          : await effectiveLanguages(db, file.id, file.media_info);
        const wanted = audioLanguages
          ? await inventory.wanted(
              file.id,
              file.path,
              profile,
              audioLanguages,
              profileId ? "manual" : "representation"
            )
          : [];
        const wantedOffset = index === 0 ? targetOffset : 0;
        const context = wanted.length
          ? await resolveSubtitleSearchContext(db, file.id, file.path)
          : null;
        const entries = context
          ? wanted.slice(wantedOffset, wantedOffset + limit - targets.length)
          : [];
        for (const entry of entries) {
          targets.push({
            mediaFileAssetId: entry.mediaFileAssetId,
            mediaPath: entry.mediaPath,
            mediaTitle: context!.query.mediaTitle,
            ...(context!.query.season === undefined ? {} : { season: context!.query.season }),
            ...(context!.query.episode === undefined ? {} : { episode: context!.query.episode }),
            language: entry.requirement.language,
            forced: entry.requirement.forced,
            hearingImpaired: entry.requirement.hearingImpaired,
            minScore: entry.requirement.minScore,
            cutoffScore: entry.requirement.cutoffScore,
            reason: entry.reason,
            existingScore: entry.existingScore,
          });
        }
        const nextTargetOffset = context ? wantedOffset + entries.length : wanted.length;
        pagination.next =
          nextTargetOffset < wanted.length
            ? { fileOffset: fileOffset + index, targetOffset: nextTargetOffset }
            : index + 1 < files.length
              ? { fileOffset: fileOffset + index + 1, targetOffset: 0 }
              : null;
        if (targets.length >= limit) break;
      }
      if (
        pagination.next &&
        (pagination.next.fileOffset > MAX_TARGET_FILE_OFFSET ||
          pagination.next.targetOffset > MAX_TARGET_OFFSET)
      ) {
        pagination.next = null;
        pagination.bounded = true;
      }
      return {
        profile: { id: profile.id, name: profile.name },
        targets,
        pagination,
        ...(scoped ? { file: scoped.file } : {}),
      };
    }
  );

  app.post(
    "/subtitles/place",
    { schema: { body: subtitlePlaceBody, tags: ["studio"] } },
    async (req, reply) => {
      requireAdmin(req);
      const input = req.body as z.infer<typeof subtitlePlaceBody>;
      const media = await db
        .selectFrom("file_assets")
        .select(["id", "path"])
        .where("id", "=", input.mediaFileAssetId)
        .where("missing_since", "is", null)
        .executeTakeFirst();
      if (!media)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.media_file_asset_not_found_8e84ed85bc"),
          404
        );
      const jobId = await runtime.engine.enqueue(
        "subtitles.place",
        {
          mediaFileAssetId: media.id,
          requirement: requirementFrom(input),
          query: await queryFrom(db, input, media.path),
          // The job re-searches and rebinds this provider/ref pair at execution time; the client
          // cannot forge a score, language or path and make the engine place an arbitrary candidate.
          candidate: input.candidate,
        },
        {
          correlationId: req.id,
          resourceRef: `subtitle:${media.id}`,
          maxAttempts: 3,
          backoffBaseMs: 5_000,
        }
      );
      reply.code(202);
      return { jobId };
    }
  );

  app.get(
    "/subtitles/artifacts",
    { schema: { querystring: inventoryQuery, tags: ["studio"] } },
    async (req) => {
      authorizeAction(req, "READ_SEARCH");
      const { limit, offset, q, mediaFileAssetId } = req.query as z.infer<typeof inventoryQuery>;
      const scoped = mediaFileAssetId ? await scopedSubtitleFile(db, mediaFileAssetId) : null;
      const pattern = `%${q.toLowerCase().replace(/[!%_]/g, "!$&")}%`;
      const pageRows = await db
        .selectFrom("subtitle_artifacts")
        .innerJoin("file_assets", "file_assets.id", "subtitle_artifacts.media_file_asset_id")
        .select([
          "subtitle_artifacts.id",
          "subtitle_artifacts.media_file_asset_id as mediaFileAssetId",
          "file_assets.path as mediaPath",
          "subtitle_artifacts.language",
          "subtitle_artifacts.forced",
          "subtitle_artifacts.hearing_impaired as hearingImpaired",
          "subtitle_artifacts.kind",
          "subtitle_artifacts.origin",
          "subtitle_artifacts.parent_artifact_id as parentArtifactId",
          "subtitle_artifacts.path",
          "subtitle_artifacts.format",
          "subtitle_artifacts.score",
          "subtitle_artifacts.created_at as createdAt",
        ])
        .where("subtitle_artifacts.superseded_at", "is", null)
        .$if(!!scoped, (query) =>
          query.where("subtitle_artifacts.media_file_asset_id", "=", scoped!.file.id)
        )
        .$if(q.length > 0, (query) =>
          query.where(sql<boolean>`(
            lower(file_assets.path) like ${pattern} escape '!'
            or lower(coalesce(subtitle_artifacts.path, '')) like ${pattern} escape '!'
            or lower(subtitle_artifacts.language) like ${pattern} escape '!'
          )`)
        )
        .orderBy("subtitle_artifacts.created_at", "desc")
        .orderBy("subtitle_artifacts.id", "desc")
        .offset(offset)
        .limit(limit + 1)
        .execute();
      const rows = pageRows.slice(0, limit);
      const assetIds = [...new Set(rows.map((row) => row.mediaFileAssetId))];
      const [movieSlots, episodeSlots] = await Promise.all([
        assetIds.length
          ? db
              .selectFrom("movie_representation_files")
              .innerJoin(
                "movie_representations",
                "movie_representations.id",
                "movie_representation_files.representation_id"
              )
              .select([
                "movie_representation_files.file_asset_id as fileAssetId",
                "movie_representations.slot_key as slotKey",
              ])
              .where("movie_representation_files.file_asset_id", "in", assetIds)
              .execute()
          : Promise.resolve([]),
        assetIds.length
          ? db
              .selectFrom("episode_representation_files")
              .innerJoin(
                "episode_representations",
                "episode_representations.id",
                "episode_representation_files.representation_id"
              )
              .select([
                "episode_representation_files.file_asset_id as fileAssetId",
                "episode_representations.slot_key as slotKey",
              ])
              .where("episode_representation_files.file_asset_id", "in", assetIds)
              .execute()
          : Promise.resolve([]),
      ]);
      const slotByAsset = new Map<string, string>();
      for (const row of [...movieSlots, ...episodeSlots])
        if (!slotByAsset.has(row.fileAssetId)) slotByAsset.set(row.fileAssetId, row.slotKey);
      return {
        ...(scoped ? { file: scoped.file } : {}),
        pagination: { limit, offset, hasMore: pageRows.length > limit },
        artifacts: rows.map((row) => ({
          ...row,
          forced: Number(row.forced) === 1,
          hearingImpaired: Number(row.hearingImpaired) === 1,
          representationSlot: slotByAsset.get(row.mediaFileAssetId) ?? null,
        })),
      };
    }
  );

  app.get(
    "/subtitles/sync/preview",
    { schema: { querystring: previewQuery, tags: ["studio"] } },
    async (req) => {
      authorizeAction(req, "READ_SEARCH");
      const query = req.query as { artifactId: string; offsetMs: number };
      // VI059: cue text and the title's backdrop for a frame preview, never outside the privacy scope
      const artifact = await activeArtifact(db, query.artifactId);
      const hidden =
        (await isAdultFile(db, artifact.media_file_asset_id)) &&
        !(await privacyScope(req, db)).adult;
      const preview = await new SubtitleEngine(db).previewSync(query.artifactId, query.offsetMs, {
        cueText: !hidden,
      });
      return {
        ...preview,
        targetPath: synchronizedSubtitlePath(preview.sourcePath, query.offsetMs),
        cueTextHidden: hidden,
        backdropUrl: hidden ? null : await backdropForFile(db, artifact.media_file_asset_id),
      };
    }
  );

  // FE111: compare an external subtitle with the speech-to-text subtitle of the same file and
  // language; answers the fixed offset the guarded sync step below can apply. Read-only.
  const syncCheckQuery = z.object({ artifactId }).strict();
  app.get(
    "/subtitles/sync/check",
    { schema: { querystring: syncCheckQuery, tags: ["studio"] } },
    async (req) => {
      authorizeAction(req, "READ_SEARCH");
      const query = req.query as { artifactId: string };
      return checkSubtitleSync(db, query.artifactId);
    }
  );

  app.post(
    "/subtitles/sync",
    { schema: { body: syncBody, tags: ["studio"] } },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as { artifactId: string; offsetMs: number };
      const artifact = await activeArtifact(db, body.artifactId);
      if (artifact.kind !== "external" || !artifact.path)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.only_an_external_subtitle_can_3f6737fc28"),
          400
        );
      const jobId = await runtime.engine.enqueue("subtitles.sync", body, {
        correlationId: req.id,
        resourceRef: `subtitle:${body.artifactId}`,
        maxAttempts: 3,
        backoffBaseMs: 5_000,
      });
      reply.code(202);
      return { jobId };
    }
  );

  // Speech-to-text subtitle for one Movie/Series file (TODO 187); off until a service is configured.
  app.post(
    "/subtitles/transcribe",
    {
      schema: {
        body: postSubtitlesTranscribeBodySchema,
        tags: ["studio"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as { mediaFileAssetId: string; language: string };
      if (!(await readTranscriptionSettings(db)).endpoint)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.no_transcription_service_is_configured_3af82a6b54"),
          400
        );
      const media = await db
        .selectFrom("file_assets")
        .select("id")
        .where("id", "=", body.mediaFileAssetId)
        .where("missing_since", "is", null)
        .executeTakeFirst();
      if (!media)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.media_file_not_found_04309db133"),
          404
        );
      const jobId = await runtime.engine.enqueue("subtitles.transcribe", body, {
        correlationId: req.id,
        resourceRef: `file:${body.mediaFileAssetId}`,
        idempotencyKey: `transcribe:${body.mediaFileAssetId}:${body.language}`,
      });
      reply.code(202);
      return { jobId };
    }
  );

  app.post(
    "/subtitles/extract",
    { schema: { body: extractBody, tags: ["studio"] } },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as { artifactId: string };
      const artifact = await activeArtifact(db, body.artifactId);
      if (
        artifact.kind !== "embedded" ||
        artifact.stream_index === null ||
        !Number.isInteger(artifact.stream_index) ||
        artifact.stream_index < 0
      )
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.select_an_embedded_subtitle_stream_68db218a89"),
          400
        );
      const jobId = await runtime.engine.enqueue("subtitles.extract", body, {
        correlationId: req.id,
        resourceRef: `subtitle:${body.artifactId}`,
        maxAttempts: 3,
        backoffBaseMs: 5_000,
      });
      reply.code(202);
      return { jobId };
    }
  );

  app.post(
    "/subtitles/translate",
    { schema: { body: translationBody, tags: ["studio"] } },
    async (req, reply) => {
      requireAdmin(req);
      const body = req.body as z.infer<typeof translationBody>;
      const artifact = await activeArtifact(db, body.artifactId);
      if (artifact.kind !== "external" || !artifact.path)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.extract_an_embedded_stream_before_27b28fe675"),
          400
        );
      const format = (artifact.format ?? path.extname(artifact.path).slice(1))
        .replace(/^\./, "")
        .toLowerCase();
      if (format !== "srt" && format !== "vtt")
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.translation_currently_supports_external_srt_004c54dd4f"),
          400
        );
      if (artifact.language.toLowerCase() === body.targetLanguage.toLowerCase())
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.translation_target_language_must_differ_2e9d00f522"),
          400
        );
      const provider = await runtime.subtitleTranslation.find(body.providerId);
      if (!provider)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.translation_provider_not_found_b227f553c5"),
          404
        );
      if (!provider.enabled)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.select_an_enabled_translation_provider_a3a988b68d"),
          400
        );
      const jobId = await runtime.engine.enqueue(
        "subtitles.translate",
        { ...body, providerConfigRevision: provider.configRevision },
        {
          correlationId: req.id,
          resourceRef: `subtitle:${body.artifactId}`,
          // Provider requests are intentionally retried as one durable job. The provider configuration
          // version is pinned, so an endpoint edit fails clearly rather than changing egress on retry.
          maxAttempts: 3,
          backoffBaseMs: 30_000,
        }
      );
      reply.code(202);
      return { jobId };
    }
  );
}
