import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  filtersSchema,
  putImportListsByIdBodySchema_6453,
  postImportListsBodySchema_e920,
  postImportListsBodySchema_b570,
  putImportListsByIdBodySchema_cd94,
  getImportListsByIdPreviewQuerySchema,
  postImportListsBodySchema_2bbb,
  postImportListsBodySchema,
  postImportListsBodySchema_e4a2,
  putImportListsByIdBodySchema_90ab,
  putImportListsByIdBodySchema_9f3b,
  putImportListsByIdParamsSchema,
  postImportListsBodySchema_4dd1,
  postImportListsExclusionsBodySchema,
  postImportListsBodySchema_b9c9,
  putImportListsByIdBodySchema,
} from "@mediarr/contracts/requests/importLists";
import { lockQualityProfileReferences, nowIso, sql, type Db } from "@mediarr/database";
import {
  ListPreviewService,
  ListSyncEngine,
  TombstoneService,
  letterboxdWatchlistProfile,
  listRoutingProblem,
} from "@mediarr/metadata";
import { BlockedTargetError, HttpRequestError } from "@mediarr/networking";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { isAdultRef, mentionsAdultText, privacyScope } from "../services/adultScope.js";
import type { Runtime } from "../services/runtime.js";
import { latestImportListOutcomes } from "../services/importListOutcomes.js";
import { validateBookProfileAssignment } from "../services/policy.js";
import {
  LIST_REMOVAL_CHOICES,
  listRemovedItems,
  parseListRemovalChoice,
} from "../services/listRemovals.js";

/**
 * Import Lists API (§7–§10).
 *
 * Preview is a GET-shaped question — "what would this do?" — and is answered without writing
 * anything. Exclusions and tombstones are exposed because "why is this item not being added?" is the
 * question an operator actually asks, and an unexplained absence is indistinguishable from a bug.
 */

const DOMAINS = ["movie", "series", "book"] as const;
const MONITOR_MODES = ["all", "future-only", "none"] as const;
/** ST063: what happens when a title leaves the list — never a deletion */
const removalChoiceSchema = z.enum(LIST_REMOVAL_CHOICES);

function validatePublicListSource(kind: string, domain: string, url: unknown): void {
  if (kind !== "letterboxd-watchlist") return;
  if (domain !== "movie" || typeof url !== "string") {
    throw new AppError(ErrorCode.VALIDATION_FAILED, "Letterboxd public watchlists require a movie source and watchlist URL", 400);
  }
  try { letterboxdWatchlistProfile(url); }
  catch { throw new AppError(ErrorCode.VALIDATION_FAILED, "Use an unfiltered https://letterboxd.com/member/watchlist/ URL", 400); }
}

/** A list may only point at a folder and profile that its new titles can really be given. */
async function assertListRouting(
  db: Db,
  domain: string,
  targetRoot: string | null | undefined,
  qualityProfileId: string | null | undefined
): Promise<void> {
  const problem = await listRoutingProblem(db, {
    domain,
    target_root: targetRoot ?? null,
    quality_profile_id: qualityProfileId ?? null,
  });
  if (problem) throw new AppError(ErrorCode.CONFLICT, problem, 409);
  if (domain === "book" && qualityProfileId) await validateBookProfileAssignment(db, qualityProfileId);
}

export function registerImportListRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  const engine = new ListSyncEngine(db);
  const previews = new ListPreviewService(db);
  const tombstones = new TombstoneService(db);

  /** Every configured list with its schedule, health and last outcome. */
  app.get("/import-lists", { schema: { tags: ["import-lists"] } }, async (req) => {
    requireAdmin(req);
    const rows = await db.selectFrom("list_sources").selectAll().orderBy("name").execute();
    const counts = await db
      .selectFrom("list_items")
      .select((eb) => ["source_id", eb.fn.countAll<number>().as("count")])
      .groupBy("source_id")
      .execute();
    const countBySource = new Map(counts.map((row) => [row.source_id, Number(row.count)]));
    const removed = await db
      .selectFrom("list_items")
      .select((eb) => ["source_id", eb.fn.countAll<number>().as("count")])
      .where("absent_since", "is not", null)
      .groupBy("source_id")
      .execute();
    const removedBySource = new Map(removed.map((row) => [row.source_id, Number(row.count)]));
    // ST061: what each list's latest recorded run actually did
    const outcomes = await latestImportListOutcomes(
      db,
      rows.map((row) => row.id)
    );
    return {
      lists: rows.map((r) => ({
        id: r.id,
        name: r.name,
        kind: r.kind,
        domain: r.domain,
        url: r.url,
        enabled: Number(r.enabled) === 1,
        intervalMinutes: Number(r.interval_minutes),
        maxAdditionsPerRun: Number(r.max_additions_per_run ?? 25),
        lastRunAt: r.last_run_at,
        nextRunAt: r.next_run_at,
        lastError: r.last_error,
        health: r.health,
        itemsLastRun: Number(r.items_last_run),
        targetRoot: r.target_root,
        qualityProfileId: r.quality_profile_id,
        monitorMode: r.monitor_mode,
        filters: JSON.parse(r.filters) as unknown,
        tags: JSON.parse(r.tags) as unknown,
        knownItems: countBySource.get(r.id) ?? 0,
        onRemoval: parseListRemovalChoice(r.on_removal),
        removedItems: removedBySource.get(r.id) ?? 0,
        lastOutcome: outcomes.get(r.id) ?? null,
      })),
      /** the list KINDS actually backed by code — the UI offers only these */
      supportedKinds: runtime.listSourceKinds(),
      supportedDomains: DOMAINS,
    };
  });

  app.post(
    "/import-lists",
    {
      schema: {
        body: z.object({
          name: postImportListsBodySchema,
          kind: postImportListsBodySchema_2bbb,
          domain: z.enum(DOMAINS),
          url: postImportListsBodySchema_e920,
          intervalMinutes: postImportListsBodySchema_4dd1,
          /** ST062: new titles per sync run; the rest wait for later runs */
          maxAdditionsPerRun: z.number().int().min(1).max(1000).optional(),
          monitorMode: z.enum(MONITOR_MODES).default("all"),
          onRemoval: removalChoiceSchema.optional(),
          targetRoot: postImportListsBodySchema_b9c9,
          qualityProfileId: postImportListsBodySchema_b9c9,
          filters: filtersSchema.default({}),
          tags: postImportListsBodySchema_b570,
          enabled: postImportListsBodySchema_e4a2,
        }),
        tags: ["import-lists"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const b = req.body as {
        name: string;
        kind: string;
        domain: (typeof DOMAINS)[number];
        url?: string | null;
        intervalMinutes: number;
        maxAdditionsPerRun?: number;
        onRemoval?: (typeof LIST_REMOVAL_CHOICES)[number];
        monitorMode: string;
        targetRoot?: string | null;
        qualityProfileId?: string | null;
        filters: Record<string, unknown>;
        tags: string[];
        enabled: boolean;
      };
      if (!runtime.listSourceKinds().includes(b.kind)) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.no_adapter_is_registered_for_955aa47de1", {
            apiValue0: `${b.kind}`,
          }),
          400
        );
      }
      validatePublicListSource(b.kind, b.domain, b.url);
      await assertListRouting(db, b.domain, b.targetRoot, b.qualityProfileId);
      const id = await engine.createSource({
        name: b.name,
        kind: b.kind,
        domain: b.domain,
        ...(b.url ? { url: b.url } : {}),
        intervalMinutes: b.intervalMinutes,
        monitorMode: b.monitorMode,
        targetRoot: b.targetRoot || null,
        qualityProfileId: b.qualityProfileId ?? null,
        filters: b.filters,
        tags: b.tags,
        enabled: b.enabled,
      });
      if (b.maxAdditionsPerRun !== undefined)
        await db
          .updateTable("list_sources")
          .set({ max_additions_per_run: b.maxAdditionsPerRun })
          .where("id", "=", id)
          .execute();
      if (b.onRemoval !== undefined)
        await db
          .updateTable("list_sources")
          .set({ on_removal: b.onRemoval })
          .where("id", "=", id)
          .execute();
      reply.code(201);
      return { id };
    }
  );

  app.put(
    "/import-lists/:id",
    {
      schema: {
        params: putImportListsByIdParamsSchema,
        body: z.object({
          name: putImportListsByIdBodySchema,
          url: putImportListsByIdBodySchema_9f3b,
          enabled: putImportListsByIdBodySchema_cd94,
          intervalMinutes: putImportListsByIdBodySchema_90ab,
          maxAdditionsPerRun: z.number().int().min(1).max(1000).optional(),
          monitorMode: z.enum(MONITOR_MODES).optional(),
          onRemoval: removalChoiceSchema.optional(),
          targetRoot: postImportListsBodySchema_b9c9,
          qualityProfileId: postImportListsBodySchema_b9c9,
          filters: filtersSchema.optional(),
          tags: putImportListsByIdBodySchema_6453,
        }),
        tags: ["import-lists"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const b = req.body as Record<string, unknown>;
      const patch: Record<string, unknown> = { updated_at: nowIso() };
      if (b.name !== undefined) patch.name = b.name;
      if (b.url !== undefined) patch.url = b.url;
      if (b.enabled !== undefined) patch.enabled = b.enabled ? 1 : 0;
      if (b.intervalMinutes !== undefined) patch.interval_minutes = b.intervalMinutes;
      if (b.maxAdditionsPerRun !== undefined) patch.max_additions_per_run = b.maxAdditionsPerRun;
      if (b.monitorMode !== undefined) patch.monitor_mode = b.monitorMode;
      if (b.onRemoval !== undefined) patch.on_removal = b.onRemoval;
      if (b.targetRoot !== undefined) patch.target_root = b.targetRoot || null;
      if (b.qualityProfileId !== undefined) patch.quality_profile_id = b.qualityProfileId;
      if (b.filters !== undefined) patch.filters = JSON.stringify(b.filters);
      if (b.tags !== undefined) patch.tags = JSON.stringify(b.tags);
      await db.transaction().execute(async (trx) => {
        // Same lock order as a list run: the list first, then the profile it points at.
        await trx
          .updateTable("list_sources")
          .set({ name: sql.ref("name") })
          .where("id", "=", id)
          .execute();
        const current = await trx.selectFrom("list_sources").select(["kind", "domain", "url"]).where("id", "=", id).executeTakeFirst();
        if (current) {
          validatePublicListSource(current.kind, current.domain, b.url === undefined ? current.url : b.url);
          await assertListRouting(
            trx,
            current.domain,
            b.targetRoot as string | null | undefined,
            b.qualityProfileId as string | null | undefined
          );
        }
        await lockQualityProfileReferences(trx, [b.qualityProfileId as string | null | undefined]);
        const result = await trx
          .updateTable("list_sources")
          .set(patch)
          .where("id", "=", id)
          .executeTakeFirst();
        if (Number(result.numUpdatedRows) === 0)
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.list_not_found_7d553f54ae"),
            404
          );
      });
      return { id, updated: true };
    }
  );

  app.delete(
    "/import-lists/:id",
    { schema: { params: putImportListsByIdParamsSchema, tags: ["import-lists"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      // removing a list never touches the media it once added — that would be a deletion, not a
      // configuration change
      await db.deleteFrom("list_items").where("source_id", "=", id).execute();
      await db.deleteFrom("list_sources").where("id", "=", id).execute();
      return { id, deleted: true, mediaRemoved: false };
    }
  );

  /**
   * Preview the saved snapshot or explicitly fetch current remote contents. Both paths leave
   * snapshots, schedules and media unchanged, so a new disabled list can be reviewed before sync.
   */
  app.get(
    "/import-lists/:id/preview",
    {
      schema: {
        params: putImportListsByIdParamsSchema,
        querystring: getImportListsByIdPreviewQuerySchema,
        tags: ["import-lists"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const source = await db
        .selectFrom("list_sources")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirst();
      if (!source)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.list_not_found_7d553f54ae"),
          404
        );
      const refresh = (req.query as { refresh?: string }).refresh === "1";
      const items = refresh
        ? await runtime.listSync.fetchPreviewItems(source).catch((error: unknown) => {
            const message =
              error instanceof BlockedTargetError
                ? "This source is blocked by the network policy. Check the URL and the configured host allow-list."
                : error instanceof HttpRequestError && error.statusCode
                  ? `The source returned HTTP ${error.statusCode}. Check its URL and access requirements, then retry.`
                  : "The source could not be read as a list. Check that its URL is reachable and returns JSON or plain text, then retry.";
            throw new AppError(ErrorCode.VALIDATION_FAILED, message, 502);
          })
        : (
            await db
              .selectFrom("list_items")
              .selectAll()
              .where("source_id", "=", id)
              .where("absent_since", "is", null)
              .execute()
          ).map((i) => ({
            externalKey: i.external_key,
            title: i.title,
            ...(i.year != null ? { year: i.year } : {}),
          }));
      const result = await previews.evaluate(
        source,
        items,
        JSON.parse(source.filters) as Record<string, never>
      );
      return { ...result, input: refresh ? "remote" : "snapshot", evaluatedAt: nowIso() };
    }
  );

  /** ST063: titles that left this list and the removal choice applied to each (read-only). */
  app.get(
    "/import-lists/:id/removed",
    { schema: { params: putImportListsByIdParamsSchema, tags: ["import-lists"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const source = await db
        .selectFrom("list_sources")
        .select(["id", "on_removal"])
        .where("id", "=", id)
        .executeTakeFirst();
      if (!source)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.list_not_found_7d553f54ae"),
          404
        );
      return {
        onRemoval: parseListRemovalChoice(source.on_removal),
        items: await listRemovedItems(db, id),
      };
    }
  );

  /** Run the list now — an EXTERNAL fetch, so it goes through the job engine and its guard. */
  app.post(
    "/import-lists/:id/sync",
    { schema: { params: putImportListsByIdParamsSchema, tags: ["import-lists"] } },
    async (req, reply) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const jobId = await runtime.engine.enqueue("lists.sync", { sourceId: id });
      reply.code(202);
      return { queued: true, jobId, sourceId: id };
    }
  );

  // ---- exclusions + tombstones: why an item is NOT being added -------------

  app.get("/import-lists/exclusions", { schema: { tags: ["import-lists"] } }, async (req) => {
    requireAdmin(req);
    const rows = await db
      .selectFrom("list_exclusions")
      .selectAll()
      .orderBy("created_at", "desc")
      .execute();
    return {
      exclusions: rows.map((r) => ({
        id: r.id,
        sourceId: r.source_id,
        scope: r.source_id ? "list" : "global",
        title: r.title,
        year: r.year,
        reason: r.reason,
        createdAt: r.created_at,
      })),
    };
  });

  app.post(
    "/import-lists/exclusions",
    {
      schema: {
        body: postImportListsExclusionsBodySchema,
        tags: ["import-lists"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const b = req.body as {
        sourceId?: string | null;
        title: string;
        year?: number | null;
        externalKey?: string | null;
        reason: string;
      };
      const id = randomUUID();
      await db
        .insertInto("list_exclusions")
        .values({
          id,
          source_id: b.sourceId ?? null,
          external_key: b.externalKey ?? null,
          title: b.title,
          year: b.year ?? null,
          reason: b.reason,
          created_at: nowIso(),
          created_by: (req as { user?: { id?: string } }).user?.id ?? null,
        })
        .execute();
      reply.code(201);
      return { id };
    }
  );

  app.delete(
    "/import-lists/exclusions/:id",
    { schema: { params: putImportListsByIdParamsSchema, tags: ["import-lists"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      await db.deleteFrom("list_exclusions").where("id", "=", id).execute();
      return { id, deleted: true };
    }
  );

  /** Deliberate removals that a list must not undo. */
  app.get("/import-lists/tombstones", { schema: { tags: ["import-lists"] } }, async (req) => {
    requireAdmin(req);
    const all = await tombstones.list(200);
    // Removed adult items keep a tombstone (with their title): private outside the adult scope.
    const visible = (await privacyScope(req, db)).adult
      ? all
      : all.filter((tombstone) => !mentionsAdultText(tombstone, null));
    return {
      tombstones: visible,
      note: "Only a deliberate removal blocks a re-add. A tombstone recorded because storage was offline does not, because that means we could not see the file — not that it was unwanted.",
      // AU-J13: the web shows its own catalog text for this code
      noteCode: "deliberate_removal_only",
    };
  });

  app.post(
    "/import-lists/tombstones/:id/clear",
    { schema: { params: putImportListsByIdParamsSchema, tags: ["import-lists"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      if (!(await privacyScope(req, db)).adult) {
        const row = await db
          .selectFrom("deletion_tombstones")
          .select("resource_ref")
          .where("id", "=", id)
          .executeTakeFirst();
        if (isAdultRef(row?.resource_ref))
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.active_tombstone_not_found_ec7f7f26da"),
            404
          );
      }
      const cleared = await tombstones.clear(id);
      if (!cleared)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.active_tombstone_not_found_ec7f7f26da"),
          404
        );
      await runtime.events.append("deletion.tombstone.cleared", {
        correlationId: req.id,
        resourceRef: `tombstone:${id}`,
        payload: { id, clearedBy: (req as { user?: { id?: string } }).user?.id ?? null },
      });
      return { id, cleared: true };
    }
  );
}
