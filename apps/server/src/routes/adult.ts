import {
  AdultLibraryError,
  AdultRepository,
  StashDbClient,
  StashDbError,
  importStashScene,
  stashSceneDate,
  type StashScene,
} from "@mediarr/adult";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  postPerformersBodySchema,
  requestSchema_36395cfef2,
  deleteItemsByIdFileQuerySchema,
  putSettingsBodySchema,
  postStudiosBodySchema,
  postStashdbScenesBodySchema,
  putItemsByIdMonitoredBodySchema,
  getStashdbSearchQuerySchema,
  getItemsQuerySchema,
  postItemsBodySchema,
  requestSchema_ec29ef3386,
} from "@mediarr/contracts/requests/adult";
import { nowIso, type Db } from "@mediarr/database";
import { REDACTED_SECRET } from "@mediarr/metadata";
import { SafeHttpClient, type HttpRequester } from "@mediarr/networking";
import type { FastifyInstance } from "fastify";
import { authorizeAction } from "../plugins/auth.js";
import {
  adultEnabled,
  invalidateAdultEnabledCache,
  requireAdult,
  setAdultEnabled,
} from "../services/adultScope.js";
import type { Runtime } from "../services/runtime.js";

/**
 * Adult domain API (master TODO 258/259). Every route lives in this one encapsulated plugin whose
 * onRequest hook answers 404 unless the caller holds the `adult` permission and the domain is
 * enabled, so a route that forgets its own check still fails closed. Only the settings surface is
 * reachable while the domain is disabled, and still only with the permission.
 */
export async function registerAdultRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Pick<
    Runtime,
    | "authorizeDatabaseMutation"
    | "metadataCredentials"
    | "metadataGovernor"
    | "monitor"
    | "commands"
  >,
  options: { stashDbHttp?: HttpRequester } = {}
): Promise<void> {
  app.addHook("onRequest", async (req) => {
    const settings = req.routeOptions.url?.startsWith("/api/v1/adult/settings") === true;
    await requireAdult(req, db, { allowDisabled: settings });
  });

  // StashDB: the owner's key is sealed in the provider credential store; requests are governed.
  runtime.metadataGovernor.setPolicy("stashdb", {
    minIntervalMs: 1000,
    foregroundPerMinute: 40,
    backgroundPerMinute: 15,
  });
  const http = options.stashDbHttp ?? new SafeHttpClient({ allowPrivateHosts: [] });
  const governed: HttpRequester = {
    request: (url, requestOptions) =>
      runtime.metadataGovernor.schedule("stashdb", "foreground", () =>
        http.request(url, requestOptions)
      ),
  };
  const stashdb = new StashDbClient(governed, () =>
    runtime.metadataCredentials.resolve("stashdb", STASHDB_KEY)
  );
  const stashStatus = async () => {
    const [status] = await runtime.metadataCredentials.status("stashdb", [STASHDB_KEY]);
    return { configured: status?.configured === true, source: status?.source ?? null };
  };
  // StashDB failures carry no key or search term (StashDbError guarantees it).
  const stashed = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof StashDbError)
        throw new AppError(
          error.kind === "not_configured" ? ErrorCode.VALIDATION_FAILED : ErrorCode.INTERNAL,
          error.message,
          error.kind === "not_configured" ? 400 : error.kind === "rate_limited" ? 429 : 502
        );
      throw error;
    }
  };

  app.get("/settings", { schema: { tags: ["adult"] } }, async (req) => {
    authorizeAction(req, "ADMIN_CONFIGURATION");
    return { enabled: await adultEnabled(db), stashdb: await stashStatus() };
  });

  app.put(
    "/settings",
    {
      schema: {
        body: putSettingsBodySchema,
        tags: ["adult"],
      },
    },
    async (req) => {
      authorizeAction(req, "ADMIN_CONFIGURATION");
      const body = req.body as { enabled?: boolean; stashdbApiKey?: string };
      await db.transaction().execute(async (trx) => {
        if (!(await runtime.authorizeDatabaseMutation(trx, "adult.settings")))
          throw new AppError(
            ErrorCode.EFFECT_DENIED,
            applicationMessage("apiMessage.settings_changes_are_disabled_in_3eefe19a34"),
            503
          );
        if (body.enabled !== undefined) await setAdultEnabled(trx, body.enabled);
      });
      if (body.enabled !== undefined) invalidateAdultEnabledCache(); // after commit (D15)
      if (body.stashdbApiKey !== undefined && body.stashdbApiKey !== REDACTED_SECRET)
        await runtime.metadataCredentials.set("stashdb", {
          [STASHDB_KEY]: body.stashdbApiKey.trim(),
        });
      req.log.warn(
        {
          actorId: req.sessionUser?.id,
          ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
          stashdbKeyChanged:
            body.stashdbApiKey !== undefined && body.stashdbApiKey !== REDACTED_SECRET,
        },
        "adult settings changed"
      );
      return { enabled: await adultEnabled(db), stashdb: await stashStatus() };
    }
  );

  app.post("/settings/stashdb-test", { schema: { tags: ["adult"] } }, async (req) => {
    authorizeAction(req, "ADMIN_CONFIGURATION");
    const me = await stashed(() => stashdb.testKey());
    return { ok: true as const, account: me.name };
  });

  // -- manual library (slice 1) --------------------------------------------------------------
  const repo = new AdultRepository(db);
  const id = requestSchema_ec29ef3386;
  const mutate = async <T>(op: string, work: (trx: Db) => Promise<T>): Promise<T> =>
    db.transaction().execute(async (trx) => {
      if (!(await runtime.authorizeDatabaseMutation(trx, op)))
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.library_changes_are_disabled_in_4521b18d0e"),
          503
        );
      return work(trx);
    });
  // Library errors carry no titles beyond what the caller sent; map them to plain HTTP codes.
  const mapped = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof AdultLibraryError)
        throw new AppError(
          error.code === "not_found"
            ? ErrorCode.NOT_FOUND
            : error.code === "conflict"
              ? ErrorCode.CONFLICT
              : ErrorCode.VALIDATION_FAILED,
          error.message,
          error.code === "not_found" ? 404 : error.code === "conflict" ? 409 : 400
        );
      throw error;
    }
  };

  app.get(
    "/items",
    {
      schema: {
        querystring: getItemsQuerySchema,
        tags: ["adult"],
      },
    },
    async (req) => {
      authorizeAction(req, "READ_SEARCH");
      const q = req.query as {
        kind?: "scene" | "movie";
        studio?: string;
        performer?: string;
        wanted?: "true" | "false";
        limit: number;
        offset: number;
      };
      return repo.listItems({
        ...(q.kind ? { kind: q.kind } : {}),
        ...(q.studio ? { studioIdentityId: q.studio } : {}),
        ...(q.performer ? { performerIdentityId: q.performer } : {}),
        ...(q.wanted ? { wanted: q.wanted === "true" } : {}),
        limit: q.limit,
        offset: q.offset,
      });
    }
  );

  app.get("/items/:id", { schema: { params: id, tags: ["adult"] } }, async (req) => {
    authorizeAction(req, "READ_SEARCH");
    return mapped(() => repo.item((req.params as { id: string }).id));
  });

  app.post(
    "/items",
    {
      schema: {
        body: postItemsBodySchema,
        tags: ["adult"],
      },
    },
    async (req, reply) => {
      authorizeAction(req, "ACQUIRE_MUTATE");
      const body = req.body as Parameters<AdultRepository["createItem"]>[0];
      const created = await mapped(() =>
        mutate("adult.library", (trx) => new AdultRepository(trx).createItem(body))
      );
      reply.code(201);
      return repo.item(created);
    }
  );

  app.put(
    "/items/:id/monitored",
    {
      schema: {
        params: id,
        body: putItemsByIdMonitoredBodySchema,
        tags: ["adult"],
      },
    },
    async (req) => {
      authorizeAction(req, "ACQUIRE_MUTATE");
      const { monitored } = req.body as { monitored: boolean };
      return mapped(() =>
        mutate("adult.library", (trx) =>
          new AdultRepository(trx).setMonitored((req.params as { id: string }).id, monitored)
        )
      );
    }
  );

  app.delete("/items/:id", { schema: { params: id, tags: ["adult"] } }, async (req) => {
    authorizeAction(req, "ACQUIRE_MUTATE");
    await mapped(() =>
      mutate("adult.library", (trx) =>
        new AdultRepository(trx).deleteItem((req.params as { id: string }).id)
      )
    );
    return { ok: true as const };
  });

  /**
   * Remove an item's file through the deletion journal (recycle bin, pinned identity). Keep
   * monitoring: the item is wanted again. Stop monitoring: unmonitored with a tombstone so follows
   * and the wanted sweep never re-acquire it.
   */
  app.delete(
    "/items/:id/file",
    {
      schema: {
        params: id,
        querystring: deleteItemsByIdFileQuerySchema,
        tags: ["adult"],
      },
    },
    async (req) => {
      authorizeAction(req, "ACQUIRE_MUTATE");
      const identityId = (req.params as { id: string }).id;
      const stopMonitoring =
        (req.query as { stopMonitoring: "true" | "false" }).stopMonitoring === "true";
      const item = await mapped(() => repo.item(identityId));
      if (!item.fileAssetId)
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.this_item_has_no_file_c45bca73f0"),
          409
        );
      const result = await runtime.commands.recycleAttachmentFile(
        "adult-scene",
        identityId,
        {
          stopMonitoring,
          title: item.title,
          expectedFileIds: [item.fileAssetId],
          createdBy: req.sessionUser?.id ?? null,
        },
        req.id
      );
      return { ...result, item: await repo.item(identityId) };
    }
  );

  app.get("/studios", { schema: { tags: ["adult"] } }, async (req) => {
    authorizeAction(req, "READ_SEARCH");
    return { studios: await repo.listStudios() };
  });

  app.post(
    "/studios",
    {
      schema: {
        body: postStudiosBodySchema,
        tags: ["adult"],
      },
    },
    async (req, reply) => {
      authorizeAction(req, "ACQUIRE_MUTATE");
      const body = req.body as {
        name: string;
        parentIdentityId?: string | null;
        url?: string | null;
      };
      const created = await mapped(() =>
        mutate("adult.library", (trx) => new AdultRepository(trx).createStudio(body))
      );
      reply.code(201);
      return repo.studio(created);
    }
  );

  // -- StashDB search and add (slice 4) -------------------------------------------------------
  app.get(
    "/stashdb/search",
    {
      schema: {
        querystring: getStashdbSearchQuerySchema,
        tags: ["adult"],
      },
    },
    async (req) => {
      authorizeAction(req, "READ_SEARCH");
      const { type, q } = req.query as { type: "scene" | "performer" | "studio"; q: string };
      if (type === "scene") {
        const scenes = await stashed(() => stashdb.searchScenes(q));
        return { scenes: scenes.map(sceneView) };
      }
      if (type === "performer")
        return { performers: await stashed(() => stashdb.searchPerformers(q)) };
      return { studios: await stashed(() => stashdb.searchStudios(q)) };
    }
  );

  app.post(
    "/stashdb/scenes",
    {
      schema: {
        body: postStashdbScenesBodySchema,
        tags: ["adult"],
      },
    },
    async (req, reply) => {
      authorizeAction(req, "ACQUIRE_MUTATE");
      const body = req.body as { stashdbId: string; monitored: boolean };
      const scene = await stashed(() => stashdb.findScene(body.stashdbId));
      if (!scene)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.stashdb_has_no_such_scene_bfdc4431a5"),
          404
        );
      const created = await mapped(() =>
        mutate("adult.library", (trx) =>
          importStashScene(new AdultRepository(trx), scene, body.monitored)
        )
      );
      reply.code(201);
      return repo.item(created);
    }
  );

  // -- follow studios and performers (slice 5) ------------------------------------------------
  // A follow is a monitorable source on the shared MonitorEngine (kind adult-studio/-performer);
  // the StashDB provider lists the newest scenes and onAcquire turns them into wanted items.
  const followable = async (kind: "studio" | "performer", identityId: string) => {
    const row =
      kind === "studio"
        ? await db
            .selectFrom("adult_studios")
            .select(["identity_id", "name", "stashdb_id"])
            .where("identity_id", "=", identityId)
            .executeTakeFirst()
        : await db
            .selectFrom("adult_performers")
            .select(["identity_id", "name", "stashdb_id"])
            .where("identity_id", "=", identityId)
            .executeTakeFirst();
    if (!row)
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.not_found_e3ebaa16dd"),
        404
      );
    if (!row.stashdb_id)
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.only_a_studio_or_performer_7a09d5f419"),
        400
      );
    return row;
  };
  const followSource = (kind: "studio" | "performer", identityId: string) =>
    db
      .selectFrom("monitorable_sources")
      .select(["id", "mode", "paused"])
      .where("kind", "=", `adult-${kind}`)
      .where("identity_ref", "=", identityId)
      .executeTakeFirst();
  for (const kind of ["studio", "performer"] as const) {
    app.get(`/${kind}s/:id/follow`, { schema: { params: id, tags: ["adult"] } }, async (req) => {
      authorizeAction(req, "READ_SEARCH");
      const source = await followSource(kind, (req.params as { id: string }).id);
      return { followed: Boolean(source), mode: source?.mode ?? null };
    });
    app.put(
      `/${kind}s/:id/follow`,
      {
        schema: {
          params: id,
          body: requestSchema_36395cfef2,
          tags: ["adult"],
        },
      },
      async (req) => {
        authorizeAction(req, "ACQUIRE_MUTATE");
        const identityId = (req.params as { id: string }).id;
        const body = req.body as { mode: "auto_future" | "review"; includeBackCatalogue: boolean };
        const row = await followable(kind, identityId);
        const existing = await followSource(kind, identityId);
        if (existing) {
          // An existing follow takes the newly chosen mode.
          if (existing.mode !== body.mode)
            await mutate("adult.follow", (trx) =>
              trx
                .updateTable("monitorable_sources")
                .set({ mode: body.mode, updated_at: nowIso() })
                .where("id", "=", existing.id)
                .execute()
            );
          return { followed: true, mode: body.mode, sourceId: existing.id };
        }
        // Admission first; the MonitorEngine then writes through its own connection (it cannot
        // join a caller transaction, and SQLite's single connection would otherwise deadlock).
        await mutate("adult.follow", async () => undefined);
        const sourceId = await runtime.monitor.createSource({
          kind: `adult-${kind}`,
          provider: "stashdb",
          locator: `${kind}:${row.stashdb_id}`,
          label: row.name,
          identityRef: identityId,
          mode: body.mode,
          pollIntervalSeconds: 12 * 60 * 60,
          // new releases from now on; the back catalogue is a separate, paged history walk
          startAtNow: true,
        });
        if (body.includeBackCatalogue)
          await runtime.monitor.requestBackfill(sourceId, { kind: "all", mode: body.mode });
        return { followed: true, mode: body.mode, sourceId };
      }
    );
    app.delete(`/${kind}s/:id/follow`, { schema: { params: id, tags: ["adult"] } }, async (req) => {
      authorizeAction(req, "ACQUIRE_MUTATE");
      const identityId = (req.params as { id: string }).id;
      await mutate("adult.follow", (trx) =>
        trx
          .deleteFrom("monitorable_sources")
          .where("kind", "=", `adult-${kind}`)
          .where("identity_ref", "=", identityId)
          .execute()
      );
      return { followed: false };
    });
  }

  app.get("/performers", { schema: { tags: ["adult"] } }, async (req) => {
    authorizeAction(req, "READ_SEARCH");
    return { performers: await repo.listPerformers() };
  });

  app.post(
    "/performers",
    {
      schema: {
        body: postPerformersBodySchema,
        tags: ["adult"],
      },
    },
    async (req, reply) => {
      authorizeAction(req, "ACQUIRE_MUTATE");
      const body = req.body as { name: string; disambiguation?: string | null; aliases?: string[] };
      const created = await mapped(() =>
        mutate("adult.library", (trx) => new AdultRepository(trx).createPerformer(body))
      );
      reply.code(201);
      return { identityId: created };
    }
  );
}

const STASHDB_KEY = "STASHDB_API_KEY";

function sceneView(scene: StashScene) {
  return {
    stashdbId: scene.id,
    title: scene.title ?? "",
    releaseDate: stashSceneDate(scene),
    studio: scene.studio?.name ?? null,
    performers: (scene.performers ?? []).map((p) => p.as ?? p.performer.name),
    durationSeconds: scene.duration ?? null,
    imageUrl: scene.images?.[0]?.url ?? null,
  };
}
