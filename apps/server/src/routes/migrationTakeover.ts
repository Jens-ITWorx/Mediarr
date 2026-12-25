import { addBlocklistEntry } from "@mediarr/acquisition";
import type { AppConfig } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  requestSchema_2b53c247bf,
  requestSchema_30b5d3cf8a,
  requestSchema_3ac039cd62,
  requestSchema_97dafcb7f2,
  requestSchema_a8e2e331b8,
  requestSchema_be51e37d8d,
  requestSchema_c580ca320a,
  getMigrationTakeoverResourcesQuerySchema,
  requestSchema_e428872b14,
  getMigrationTakeoverResourcesQuerySchema_08ab,
  getMigrationTakeoverResourcesQuerySchema_3c32,
  transitionBody,
} from "@mediarr/contracts/requests/migrationTakeover";
import { sql, type Db } from "@mediarr/database";
import { makeMediaTarget, RepresentationProfileRepository } from "@mediarr/domain";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { toClientConfig } from "@mediarr/download-clients";
import { MediaServerClient } from "@mediarr/integrations";
import { SafeHttpClient } from "@mediarr/networking";
import { buildIntegrationClient } from "./integrations.js";
import type { LibraryProbe } from "../services/cutoverConnections.js";
import { createBackup } from "../services/backup.js";
import { validateClientPaths } from "../services/clientPathValidation.js";
import type { CutoverPathValidator } from "../services/cutoverClientPaths.js";
import { cutoverChecklist, sourceReadiness } from "../services/cutoverReadiness.js";
import { loadClient } from "./downloadClients.js";
import {
  captureMigrationDiscoveryScope,
  captureMigrationScope,
  resolveMigrationScopeResource,
  type MigrationScope,
  type MigrationScopeResource,
} from "../services/migrationScope.js";
import { configuredLibraryRoots, MigrationTakeoverService } from "../services/migrationTakeover.js";
import type { Runtime } from "../services/runtime.js";

const SCOPE_DOMAINS = ["movie", "series", "music", "book", "audiobook"] as const;
/**
 * v1/v2 units plus the v3 units of the 2026-10-29 owner decisions: multi-season packs, Music
 * renditions and Book/Audiobook editions. Version rules are enforced by captureMigrationScope.
 */
const SCOPE_REF =
  /^(?:(?:movie|episode|music-rendition|book-edition|audiobook-edition):[0-9a-f-]{36}|season:[0-9a-f-]{36}:\d{1,4}|seasons:[0-9a-f-]{36}:\d{1,4}-\d{1,4})$/;
type CandidateItem = { resourceRef: string; representationSlot: string; title: string };
type TakeoverConfig = Pick<AppConfig, "dataDir"> & Partial<Pick<AppConfig, "mediaRoots">>;
const MULTI_SEASON_REF = /^seasons:([0-9a-f-]{36}):(\d{1,4})-(\d{1,4})$/;
const scopeBase = z.object({
  version: requestSchema_2b53c247bf,
  domain: z.enum(SCOPE_DOMAINS),
  rootFolderIds: requestSchema_c580ca320a,
});
const selection = z
  .object({ resourceRef: z.string().regex(SCOPE_REF), slotKey: requestSchema_e428872b14 })
  .strict();
const scope = z.union([
  scopeBase.extend({ selections: z.array(selection).min(1).max(100).optional() }).strict(),
  scopeBase.extend({
    version: z.literal(2),
    domain: z.literal("movie"),
    rootFolderIds: requestSchema_c580ca320a.length(1),
    selections: z.array(selection).length(0).optional(),
    newMovie: z.object({
      tmdbId: z.number().int().positive(),
      title: z.string().min(1).max(240),
      year: z.number().int().min(1000).max(9999),
      qualityProfileId: z.string().uuid(),
      representationProfileId: z.string().uuid(),
    }).strict(),
  }).strict(),
]);
const evidence = z.object({
  configurationReportIds: requestSchema_a8e2e331b8,
  fileReportIds: requestSchema_a8e2e331b8,
  backupName: requestSchema_be51e37d8d,
  donorsStopped: requestSchema_3ac039cd62,
  scope: scope.optional(),
});
const previewBody = z.object({
  target: requestSchema_30b5d3cf8a,
  evidence: evidence.optional(),
});

export function registerMigrationTakeoverRoutes(
  app: FastifyInstance,
  db: Db,
  config: TakeoverConfig & Pick<AppConfig, "database"> & Partial<Pick<AppConfig, "allowPrivateHosts">>,
  runtime: Runtime
): void {
  const validateCutoverPaths: CutoverPathValidator = async (client) => {
    if (!runtime.clientRegistry.kinds().includes(client.kind))
      throw new Error("unsupported client kind");
    const row = await loadClient(db, client.id);
    if (row.enabled !== 1 || row.updated_at !== client.configuredAt)
      throw new Error("Download client configuration changed during the checklist");
    return validateClientPaths(
      runtime.clientRegistry.get(row.kind),
      toClientConfig(row, runtime.secretBox),
      { verifyNativeInventory: true, requireComplete: true }
    );
  };
  const http = new SafeHttpClient({ allowPrivateHosts: config.allowPrivateHosts ?? [] });
  const probe: LibraryProbe = async row => {
    const client = buildIntegrationClient(http, row, runtime.secretBox);
    if (!(client instanceof MediaServerClient)) return false;
    return (await client.libraries({ verifyResponse: true })).length > 0;
  };
  const service = new MigrationTakeoverService(db, config, validateCutoverPaths, probe);
  app.post("/migration/takeover/backup", { schema: { tags: ["migration"] } }, async (req) => {
    requireAdmin(req);
    // Recovery audit artifact only: no restore, pruning, donor mutation or library filesystem effects.
    return createBackup(db, config);
  });
  app.get("/migration/takeover", { schema: { tags: ["migration"] } }, async (req) => {
    requireAdmin(req);
    return { state: await service.state(), evidenceChoices: await service.evidenceChoices() };
  });
  // ST115/ST116: per donor app status and "ready to switch off" verdict (read-only).
  app.get("/migration/source-readiness", { schema: { tags: ["migration"] } }, async (req) => {
    requireAdmin(req);
    return sourceReadiness(db);
  });
  // ST117: cutover-day checklist for the live folders. Read-only; never transitions the takeover.
  app.get("/migration/cutover-checklist", { schema: { tags: ["migration"] } }, async (req) => {
    requireAdmin(req);
    return cutoverChecklist(db, config, validateCutoverPaths, Date.now(), probe);
  });
  app.get(
    "/migration/takeover/resources",
    {
      schema: {
        tags: ["migration"],
        querystring: z
          .object({
            q: getMigrationTakeoverResourcesQuerySchema,
            domain: z.enum(SCOPE_DOMAINS).optional(),
            roots: getMigrationTakeoverResourcesQuerySchema_08ab,
            offset: z.coerce.number().int().min(0).max(10000000).default(0),
            /** "1" lists Series season packs, "multi" contiguous multi-season runs (v3) */
            packs: getMigrationTakeoverResourcesQuerySchema_3c32,
          })
          .strict(),
      },
    },
    async (req) => {
      requireAdmin(req);
      const state = await service.state();
      const query = req.query as {
        q?: string;
        domain?: (typeof SCOPE_DOMAINS)[number];
        roots?: string;
        offset: number;
        packs: "0" | "1" | "multi";
      };
      if ((query.domain === undefined) !== (query.roots === undefined))
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.choose_domain_and_roots_together_0157108979"),
          400
        );
      // Candidate discovery grants no authority: capture mounted roots, then project eligible choices.
      const scope =
        query.domain && query.roots
          ? await captureMigrationDiscoveryScope(db, query.domain, query.roots.split(","), {
              configuredLibraryRoots: configuredLibraryRoots(config),
            })
          : state.mode === "partial"
            ? state.scope
            : undefined;
      if (!scope) return { items: [], nextOffset: null };
      const q = query.q?.trim() ?? "";
      if (scope.domain === "music" || scope.domain === "book" || scope.domain === "audiobook")
        return listV3Candidates(db, scope, q, query.offset, config);
      if (query.packs === "multi")
        return listMultiSeasonCandidates(db, scope, q, query.offset, config);
      if (query.packs === "1") {
        if (scope.domain !== "series") return { items: [], nextOffset: null };
        // season packs (2026-10-26 owner decision): reviewed explicitly, one season and slot each; each
        // candidate resolves every episode, so pages are smaller
        const seasons = await db
          .selectFrom("seasons")
          .innerJoin("series", "series.identity_id", "seasons.series_identity_id")
          .select([
            "series.identity_id as id",
            "series.title",
            "series.representation_profile_id as profileId",
            "seasons.season_number as season",
          ])
          .where("seasons.monitored", "=", 1)
          .where("series.monitored", "=", 1)
          .$if(scope.version === 2 || scope.version === 3, (builder) =>
            builder.where(
              sql<string>`'season:' || series.identity_id || ':' || seasons.season_number`,
              "in",
              (scope.selections ?? [])
                .map((s) => s.resourceRef)
                .filter((ref) => ref.startsWith("season:"))
                .concat([""])
            )
          )
          .where("series.title", "like", `%${q}%`)
          .orderBy("series.title")
          .orderBy("seasons.season_number")
          .orderBy("series.identity_id")
          .offset(query.offset)
          .limit(26)
          .execute();
        const packProfiles = new RepresentationProfileRepository(db);
        const packs: { resourceRef: string; representationSlot: string; title: string }[] = [];
        for (const row of seasons.slice(0, 25)) {
          const profile = await packProfiles.resolveForItem("series", row.profileId);
          for (const slot of profile?.slots ?? []) {
            const resourceRef = `season:${row.id}:${row.season}`;
            try {
              // a v2 scope re-resolves its pins; a discovery scope captures the pack's current shape
              const resolved =
                scope.version === 2 || scope.version === 3
                  ? await resolveMigrationScopeResource(db, scope, resourceRef, slot.key)
                  : (
                      await captureMigrationScope(db, {
                        version: 2,
                        domain: "series",
                        rootFolderIds: scope.rootFolderIds,
                        selections: [{ resourceRef, slotKey: slot.key }],
                      })
                    ).resourcePins![0]!;
              packs.push({
                resourceRef,
                representationSlot: slot.key,
                title: `${row.title} · Season ${row.season} pack (${resolved.episodeRefs?.length ?? 0} episodes) · ${slot.label}`,
              });
            } catch (error) {
              if (!(error instanceof AppError && error.code === ErrorCode.EFFECT_DENIED))
                throw error;
            }
          }
        }
        return { items: packs, nextOffset: seasons.length > 25 ? query.offset + 25 : null };
      }
      const candidates =
        scope.domain === "movie"
          ? await db
              .selectFrom("movies")
              .select(["identity_id as id", "title", "representation_profile_id as profileId"])
              .where("monitored", "=", 1)
              .$if(scope.version === 2 || scope.version === 3, (builder) =>
                builder.where(
                  "identity_id",
                  "in",
                  (scope.selections ?? []).map((s) => s.resourceRef.split(":")[1]!)
                )
              )
              .where("title", "like", `%${q}%`)
              .orderBy("title")
              .orderBy("identity_id")
              .offset(query.offset)
              .limit(101)
              .execute()
          : await db
              .selectFrom("episodes")
              .innerJoin("series", "series.identity_id", "episodes.series_identity_id")
              .select([
                "episodes.identity_id as id",
                "series.title",
                "series.representation_profile_id as profileId",
              ])
              .where("episodes.monitored", "=", 1)
              .where("series.monitored", "=", 1)
              .$if(scope.version === 2 || scope.version === 3, (builder) =>
                builder.where(
                  "episodes.identity_id",
                  "in",
                  (scope.selections ?? []).map((s) => s.resourceRef.split(":")[1]!)
                )
              )
              .where("series.title", "like", `%${q}%`)
              .orderBy("series.title")
              .orderBy("episodes.season_number")
              .orderBy("episodes.episode_number")
              .orderBy("episodes.identity_id")
              .offset(query.offset)
              .limit(101)
              .execute();
      const profiles = new RepresentationProfileRepository(db);
      const items: { resourceRef: string; representationSlot: string; title: string }[] = [];
      for (const item of candidates.slice(0, 100)) {
        const profile = await profiles.resolveForItem(scope.domain, item.profileId);
        for (const slot of profile?.slots ?? []) {
          const resourceRef = `${scope.domain === "movie" ? "movie" : "episode"}:${item.id}`;
          try {
            await resolveMigrationScopeResource(db, scope, resourceRef, slot.key);
            const episode =
              scope.domain === "series"
                ? await db
                    .selectFrom("episodes")
                    .select(["season_number", "episode_number"])
                    .where("identity_id", "=", item.id)
                    .executeTakeFirst()
                : null;
            items.push({
              resourceRef,
              representationSlot: slot.key,
              title: `${item.title}${episode ? ` · S${episode.season_number} E${episode.episode_number}` : ""} · ${slot.label}`,
            });
          } catch (error) {
            if (!(error instanceof AppError && error.code === ErrorCode.EFFECT_DENIED)) throw error;
          }
        }
      }
      return { items, nextOffset: candidates.length > 100 ? query.offset + 100 : null };
    }
  );
  const acquisition = requestSchema_97dafcb7f2;
  app.post(
    "/migration/takeover/acquire",
    { schema: { body: acquisition, tags: ["migration"] } },
    async (req) => {
      const actor = requireAdmin(req);
      const state = await service.state();
      if (state.mode !== "partial" || !state.scope)
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.scoped_acquisition_requires_active_partial_3386515c61"),
          503
        );
      const body = req.body as z.infer<typeof acquisition>;
      await resolveMigrationScopeResource(
        db,
        state.scope,
        body.resourceRef,
        body.representationSlot
      );
      const [kind, id, seasonText] = body.resourceRef.split(":");
      const episode =
        kind === "episode"
          ? await db
              .selectFrom("episodes")
              .select(["season_number", "episode_number"])
              .where("identity_id", "=", id!)
              .executeTakeFirstOrThrow()
          : null;
      const target = makeMediaTarget({
        domain: kind === "movie" ? "movie" : "series",
        identityId: id!,
        representationSlot: body.representationSlot,
        ...(episode
          ? { child: { season: episode.season_number, episode: episode.episode_number } }
          : kind === "season"
            ? { child: { season: Number(seasonText) } }
            : {}),
      });
      return runtime.migrationExecution.runResource(body.resourceRef, body.representationSlot, async () => {
        if (!body.skipFailedGrabId)
          return runtime.commands.requestAcquisitionSearch(target, req.id, "acquire.search");
        const grab = await db.selectFrom("grabs")
          .select(["id", "failure_reason", "external_client_job_id"])
          .where("id", "=", body.skipFailedGrabId)
          .where("resource_ref", "=", body.resourceRef)
          .where("representation_slot_key", "=", body.representationSlot)
          .where("status", "=", "failed")
          .where("import_plan_id", "is", null)
          .executeTakeFirst();
        const rejectedBeforeAdd = grab?.failure_reason === "deluge_url_fetch_rate_limited" ||
          grab?.failure_reason?.startsWith("client_rejected:");
        const provedAbsent = grab?.failure_reason === "proven_absent_by_external_id" &&
          grab.external_client_job_id !== null;
        if (kind !== "movie" || !grab || (!rejectedBeforeAdd && !provedAbsent))
          throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.partial_takeover_denied_466c322614", {
            apiValue0: "the failed release does not match the reviewed movie and representation",
          }), 409);
        const admission = await runtime.mutationGuard.authorize("acquire.search", "acquire");
        if (!admission.allowed)
          throw new AppError(ErrorCode.EFFECT_DENIED,
            applicationMessage("apiMessage.scoped_acquisition_requires_active_partial_3386515c61"), 503);
        const skippedRelease = await addBlocklistEntry(db, {
          grabId: grab.id,
          actor: actor.id,
          reason: "Exact failed release skipped for a scoped movie retry",
          expiresInDays: 1,
        });
        await runtime.events.append("acquisition.blocklist.added", {
          correlationId: req.id,
          resourceRef: body.resourceRef,
          payload: { ...skippedRelease, grabId: grab.id, by: actor.id },
        });
        const result = await runtime.commands.requestAcquisitionSearch(target, req.id, "acquire.search");
        return { ...result, skippedRelease };
      });
    }
  );
  app.post(
    "/migration/takeover/preview",
    { schema: { body: previewBody, tags: ["migration"] } },
    async (req) => {
      requireAdmin(req);
      const body = req.body as z.infer<typeof previewBody>;
      return service.preview(body.target, body.evidence);
    }
  );
  app.post(
    "/migration/takeover/transition",
    { schema: { body: transitionBody, tags: ["migration"] } },
    async (req) => {
      requireAdmin(req);
      const body = req.body as z.infer<typeof transitionBody>;
      return { state: await service.transition(body.reportId, body.expectedVersion, req.id) };
    }
  );
  app.post(
    "/migration/takeover/rollback",
    { schema: { body: transitionBody.omit({ reportId: true }), tags: ["migration"] } },
    async (req) => {
      requireAdmin(req);
      return {
        state: await service.rollback(
          (req.body as { expectedVersion: number }).expectedVersion,
          req.id
        ),
      };
    }
  );
}

/**
 * One candidate's current pin. Under an active reviewed scope it re-resolves the pin; under a
 * discovery scope it captures the unit's current shape. Neither grants authority.
 */
async function candidatePin(
  db: Db,
  scope: MigrationScope,
  resourceRef: string,
  slotKey: string,
  config: TakeoverConfig
): Promise<MigrationScopeResource | null> {
  try {
    if (scope.selections?.length)
      return await resolveMigrationScopeResource(db, scope, resourceRef, slotKey);
    const captured = await captureMigrationScope(
      db,
      {
        version: 3,
        domain: scope.domain,
        rootFolderIds: scope.rootFolderIds,
        selections: [{ resourceRef, slotKey }],
      },
      { configuredLibraryRoots: configuredLibraryRoots(config) }
    );
    return captured.resourcePins![0]!;
  } catch (error) {
    if (error instanceof AppError && error.code === ErrorCode.EFFECT_DENIED) return null;
    throw error;
  }
}

/** Identity ids of the active scope's selections of one kind; null for a discovery scope. */
const inSelection = (scope: MigrationScope, prefix: string): string[] | null =>
  scope.selections?.length
    ? scope.selections
        .filter((selected) => selected.resourceRef.startsWith(prefix))
        .map((selected) => selected.resourceRef.split(":")[1]!)
    : null;

/** Music renditions, Book editions per wanted format and Audiobook editions (v3 domains). */
async function listV3Candidates(
  db: Db,
  scope: MigrationScope,
  q: string,
  offset: number,
  config: TakeoverConfig
): Promise<{ items: CandidateItem[]; nextOffset: number | null }> {
  const items: CandidateItem[] = [];
  if (scope.domain === "music") {
    const selected = inSelection(scope, "music-rendition:");
    const rows = await db
      .selectFrom("music_representations as representation")
      .innerJoin("album_editions as edition", "edition.id", "representation.edition_id")
      .innerJoin("album_groups as album", "album.identity_id", "edition.album_group_identity_id")
      .select([
        "representation.id as id",
        "representation.slot_key as slot",
        "album.title as title",
        "edition.name as edition",
      ])
      .where("album.monitored", "=", 1)
      .$if(selected !== null, (builder) =>
        builder.where("representation.id", "in", [...selected!, ""])
      )
      .where("album.title", "like", `%${q}%`)
      .orderBy("album.title")
      .orderBy("representation.id")
      .offset(offset)
      .limit(26)
      .execute();
    for (const row of rows.slice(0, 25)) {
      const resourceRef = `music-rendition:${row.id}`;
      const pin = await candidatePin(db, scope, resourceRef, row.slot, config);
      if (pin)
        items.push({
          resourceRef,
          representationSlot: pin.slotKey,
          title: `${row.title}${row.edition ? ` (${row.edition})` : ""} · ${pin.trackRefs?.length ?? 0} tracks · ${pin.slotKey}`,
        });
    }
    return { items, nextOffset: rows.length > 25 ? offset + 25 : null };
  }
  if (scope.domain === "book") {
    const selected = inSelection(scope, "book-edition:");
    const rows = await db
      .selectFrom("book_editions")
      .innerJoin("works", "works.identity_id", "book_editions.work_identity_id")
      .select([
        "book_editions.id as id",
        "book_editions.work_identity_id as workId",
        "book_editions.edition_name as edition",
        "works.title as title",
      ])
      .where("book_editions.kind", "=", "ebook")
      .where("book_editions.monitored", "=", 1)
      .where("works.monitored", "=", 1)
      .$if(selected !== null, (builder) =>
        builder.where("book_editions.id", "in", [...selected!, ""])
      )
      .where("works.title", "like", `%${q}%`)
      .orderBy("works.title")
      .orderBy("book_editions.id")
      .offset(offset)
      .limit(26)
      .execute();
    for (const row of rows.slice(0, 25)) {
      // only formats the work currently wants are offered; none means nothing to acquire
      const targets = await db
        .selectFrom("book_format_targets")
        .select("format")
        .where("work_identity_id", "=", row.workId)
        .where("monitored", "=", 1)
        .where((eb) => eb.or([eb("edition_id", "is", null), eb("edition_id", "=", row.id)]))
        .execute();
      for (const format of [...new Set(targets.map((t) => t.format.toLowerCase()))].sort()) {
        const resourceRef = `book-edition:${row.id}`;
        const pin = await candidatePin(db, scope, resourceRef, format, config);
        if (pin)
          items.push({
            resourceRef,
            representationSlot: format,
            title: `${row.title}${row.edition ? ` (${row.edition})` : ""} · ${format.toUpperCase()}`,
          });
      }
    }
    return { items, nextOffset: rows.length > 25 ? offset + 25 : null };
  }
  const selected = inSelection(scope, "audiobook-edition:");
  const rows = await db
    .selectFrom("audiobook_editions")
    .leftJoin("works", "works.identity_id", "audiobook_editions.work_identity_id")
    .select([
      "audiobook_editions.identity_id as id",
      "audiobook_editions.subtitle as subtitle",
      "works.title as title",
    ])
    .where("audiobook_editions.monitored", "=", 1)
    .$if(selected !== null, (builder) =>
      builder.where("audiobook_editions.identity_id", "in", [...selected!, ""])
    )
    .where((eb) =>
      eb.or([
        eb("works.title", "like", `%${q}%`),
        eb("audiobook_editions.subtitle", "like", `%${q}%`),
      ])
    )
    .orderBy("works.title")
    .orderBy("audiobook_editions.identity_id")
    .offset(offset)
    .limit(26)
    .execute();
  for (const row of rows.slice(0, 25)) {
    const resourceRef = `audiobook-edition:${row.id}`;
    const pin = await candidatePin(db, scope, resourceRef, "audiobook", config);
    if (pin)
      items.push({
        resourceRef,
        representationSlot: pin.slotKey,
        title: `${row.title ?? row.subtitle ?? row.id}${row.title && row.subtitle ? ` (${row.subtitle})` : ""} · Audiobook`,
      });
  }
  return { items, nextOffset: rows.length > 25 ? offset + 25 : null };
}

/**
 * Multi-season packs (2026-10-29 decision 3, adoption/import only): one candidate per maximal run
 * of at least two contiguous monitored seasons and per slot. The picker may narrow the range; the
 * preview then pins exactly the chosen seasons.
 */
async function listMultiSeasonCandidates(
  db: Db,
  scope: MigrationScope,
  q: string,
  offset: number,
  config: TakeoverConfig
): Promise<{
  items: (CandidateItem & { seasons: number[]; episodesBySeason: Record<string, number> })[];
  nextOffset: number | null;
}> {
  if (scope.domain !== "series") return { items: [], nextOffset: null };
  const selected = inSelection(scope, "seasons:");
  const series = await db
    .selectFrom("series")
    .select(["identity_id as id", "title", "representation_profile_id as profileId"])
    .where("monitored", "=", 1)
    .$if(selected !== null, (builder) => builder.where("identity_id", "in", [...selected!, ""]))
    .where("title", "like", `%${q}%`)
    .orderBy("title")
    .orderBy("identity_id")
    .offset(offset)
    .limit(26)
    .execute();
  const profiles = new RepresentationProfileRepository(db);
  const items: (CandidateItem & {
    seasons: number[];
    episodesBySeason: Record<string, number>;
  })[] = [];
  for (const row of series.slice(0, 25)) {
    // monitored episodes per season, so the picker can show the count of a narrowed range
    const episodesBySeason: Record<string, number> = {};
    for (const episode of await db
      .selectFrom("episodes")
      .select("season_number")
      .where("series_identity_id", "=", row.id)
      .where("monitored", "=", 1)
      .execute())
      episodesBySeason[String(episode.season_number)] =
        (episodesBySeason[String(episode.season_number)] ?? 0) + 1;
    const seasons = (
      await db
        .selectFrom("seasons")
        .select("season_number")
        .where("series_identity_id", "=", row.id)
        .where("monitored", "=", 1)
        .orderBy("season_number")
        .execute()
    ).map((season) => season.season_number);
    const runs: number[][] = [];
    for (const number of seasons) {
      const last = runs.at(-1);
      if (last && last.at(-1)! + 1 === number) last.push(number);
      else runs.push([number]);
    }
    const profile = await profiles.resolveForItem("series", row.profileId);
    for (const run of runs.filter((candidate) => candidate.length >= 2)) {
      // an active scope lists exactly its reviewed ranges; discovery offers the whole run
      const ranges: (readonly [number, number])[] =
        selected !== null
          ? (scope.selections ?? [])
              .map((s) => MULTI_SEASON_REF.exec(s.resourceRef))
              .filter((m): m is RegExpExecArray => m !== null && m[1] === row.id)
              .map((m) => [Number(m[2]), Number(m[3])] as const)
              .filter(([first, last]) => first >= run[0]! && last <= run.at(-1)!)
          : [[run[0]!, run.at(-1)!] as const];
      for (const [first, last] of ranges)
        for (const slot of profile?.slots ?? []) {
          const resourceRef = `seasons:${row.id}:${first}-${last}`;
          const pin = await candidatePin(db, scope, resourceRef, slot.key, config);
          if (pin)
            items.push({
              resourceRef,
              representationSlot: slot.key,
              seasons: run,
              episodesBySeason,
              title: `${row.title} · Seasons ${first}–${last} pack (${pin.episodeRefs?.length ?? 0} episodes) · ${slot.label}`,
            });
        }
    }
  }
  return { items, nextOffset: series.length > 25 ? offset + 25 : null };
}
