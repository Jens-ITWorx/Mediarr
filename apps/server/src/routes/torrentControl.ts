import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  params,
  putDownloadClientsByIdJobsByExternalIdCategoryBodySchema,
  putDownloadClientsByIdJobsByExternalIdSeedPolicyBodySchema,
  putDownloadClientsByIdJobsByExternalIdFilesBodySchema,
  getDownloadClientsByIdCapabilitiesParamsSchema,
} from "@mediarr/contracts/requests/torrentControl";
import type { Db } from "@mediarr/database";
import {
  toClientConfig,
  type CAPABILITY_KEYS,
  type DownloadClientAdapter,
} from "@mediarr/download-clients";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { assertClientJobVisible } from "../services/adultScope.js";
import type { Runtime } from "../services/runtime.js";
import { loadClient } from "./downloadClients.js";
import { downloadPauseControlParamsSchema, downloadPauseControlReadSchema, downloadPauseControlRequestSchema, downloadPauseControlReceiptSchema,
  downloadGlobalPauseQuerySchema, downloadGlobalPauseReviewSchema, downloadGlobalPauseRequestSchema, downloadGlobalPauseReceiptSchema } from "@mediarr/contracts";
import { authorizeByActionToken, DownloadPauseControl } from "../services/downloadPauseControl.js";
import { DownloadGlobalPause } from "../services/downloadGlobalPause.js";
import { DownloadRemoval, downloadRemovalRequestSchema } from "../services/downloadRemoval.js";
import { readFollowedPriority } from "../services/followedPriority.js";
import { validateToken } from "../services/tokens.js";

/**
 * Per-torrent control (§27/§28) — file selection, labels, move-completed, seed policy, trackers and
 * reannounce.
 *
 * Every route is capability-gated twice over: the ADAPTER must declare it can do the thing (a client
 * that cannot must not pretend to), and the mutation must obtain an EXTERNAL_MUTATION capability from
 * the central broker, so Safe Mode / Observe denies it exactly as it denies anything else.
 */

/**
 * Keyed by the CANONICAL capability names, so a renamed capability is a compile error here rather
 * than a route that silently stops gating (a string that matches nothing reads as `false`, which
 * would refuse everything, or worse, as `true` if the guard were inverted).
 */
type CapabilityKey = (typeof CAPABILITY_KEYS)[number];

function capabilityOf(adapter: DownloadClientAdapter, key: CapabilityKey): boolean {
  return adapter.capabilities[key] === true;
}

function requireSupport(adapter: DownloadClientAdapter, key: CapabilityKey, what: string): void {
  if (!capabilityOf(adapter, key)) {
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.does_not_support_7a4a35669a", {
        apiValue0: `${adapter.kind}`,
        apiValue1: `${what}`,
      }),
      400
    );
  }
}

export function registerTorrentControlRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  const pauseControl = new DownloadPauseControl(db, runtime);
  app.get("/downloads/:grabId/pause-control", { schema: { params: downloadPauseControlParamsSchema, response: { 200: downloadPauseControlReadSchema }, tags: ["download-clients"] } },
    req => pauseControl.read(req, (req.params as { grabId: string }).grabId));
  app.post("/downloads/:grabId/pause-control", { schema: { params: downloadPauseControlParamsSchema, body: downloadPauseControlRequestSchema,
    response: { 200: downloadPauseControlReceiptSchema }, tags: ["download-clients"] } },
    req => pauseControl.apply(req, (req.params as { grabId: string }).grabId, downloadPauseControlRequestSchema.parse(req.body)));
  // A stuck download leaves the client through its own proven job; optional block and new search.
  const removal = new DownloadRemoval(db, runtime);
  app.post("/downloads/:grabId/remove", { schema: { params: downloadPauseControlParamsSchema, body: downloadRemovalRequestSchema, tags: ["download-clients"] } },
    req => removal.remove(req, (req.params as { grabId: string }).grabId, downloadRemovalRequestSchema.parse(req.body ?? {})));
  // FE101: one reviewed global pause/resume replayed through the per-download path above.
  const globalPause = new DownloadGlobalPause(db, pauseControl);
  app.get("/downloads/pause-all", { schema: { querystring: downloadGlobalPauseQuerySchema, response: { 200: downloadGlobalPauseReviewSchema }, tags: ["download-clients"] } },
    req => globalPause.review(req, (req.query as { action: "pause" | "resume" }).action));
  app.post("/downloads/pause-all", { schema: { body: downloadGlobalPauseRequestSchema, response: { 200: downloadGlobalPauseReceiptSchema }, tags: ["download-clients"] } },
    req => globalPause.apply(req, downloadGlobalPauseRequestSchema.parse(req.body)));
  // FE012: read-only "what you follow first" suggestions; applying one uses the guarded priority route below.
  app.get("/downloads/followed-priority", { schema: { tags: ["download-clients"] } }, async req => {
    requireAdmin(req);
    return readFollowedPriority(db);
  });
  /** A job of an adult grab (or an adult category) does not exist outside the adult privacy scope. */
  const jobVisible = async (req: FastifyRequest) => {
    const { id, externalId } = req.params as z.infer<typeof params>;
    await assertClientJobVisible(req, db, id, externalId);
  };
  /** Resolve a configured client + its adapter, or fail with a stable API error. */
  async function resolve(id: string) {
    const row = await loadClient(db, id);
    const adapter = runtime.clientRegistry.get(row.kind);
    return { adapter, config: toClientConfig(row, runtime.secretBox) };
  }

  /** Mint the EXTERNAL_MUTATION capability, or refuse — this is where Observe stops the request. */
  async function authorize(op: string) {
    const grant = await runtime.effectBroker.authorize("EXTERNAL_MUTATION", op);
    if (!grant.granted) {
      throw new AppError(
        ErrorCode.EFFECT_DENIED,
        grant.reason ?? "side effects are suppressed in the current runtime mode",
        503
      );
    }
    return grant.capability;
  }

  /** What this client can actually do — the UI renders from this, never from the client's kind. */
  app.get(
    "/download-clients/:id/capabilities",
    {
      schema: {
        params: getDownloadClientsByIdCapabilitiesParamsSchema,
        tags: ["download-clients"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { adapter } = await resolve(id);
      return { kind: adapter.kind, capabilities: adapter.capabilities };
    }
  );

  /** Files inside one job, with their current Mediarr-level priority and progress. */
  app.get(
    "/download-clients/:id/jobs/:externalId/files",
    { schema: { params, tags: ["download-clients"] }, preHandler: jobVisible },
    async (req) => {
      requireAdmin(req);
      const { id, externalId } = req.params as z.infer<typeof params>;
      const { adapter, config } = await resolve(id);
      requireSupport(adapter, "reportsFiles", "listing the files in a job");
      return { files: await adapter.getFiles!(config, externalId) };
    }
  );

  /**
   * Change per-file priorities. Partial updates are merged onto the client's current values by the
   * adapter — sending only what changed would silently deselect everything else.
   */
  app.put(
    "/download-clients/:id/jobs/:externalId/files",
    {
      schema: {
        params,
        body: putDownloadClientsByIdJobsByExternalIdFilesBodySchema,
        tags: ["download-clients"],
      },
      preHandler: jobVisible,
    },
    async (req) => {
      requireAdmin(req);
      const { id, externalId } = req.params as z.infer<typeof params>;
      const body = req.body as {
        priorities: { index: number; priority: "skip" | "low" | "normal" | "high" }[];
      };
      const { adapter, config } = await resolve(id);
      requireSupport(adapter, "supportsFilePriorities", "per-file selection");
      const unsupported = body.priorities.find(
        (update) => !adapter.capabilities.supportedFilePriorities.includes(update.priority)
      );
      if (unsupported) {
        const normalization = adapter.capabilities.filePriorityNormalization[unsupported.priority];
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          normalization?.warning ??
            `${adapter.kind} does not support ${unsupported.priority} file priority`,
          400
        );
      }
      const cap = await authorize("download.setFilePriorities");
      await adapter.setFilePriorities!(cap, config, externalId, body.priorities);
      return { files: await adapter.getFiles!(config, externalId) };
    }
  );

  /** Tracker detail for diagnosing a stalled or unregistered torrent. */
  app.get(
    "/download-clients/:id/jobs/:externalId/trackers",
    { schema: { params, tags: ["download-clients"] }, preHandler: jobVisible },
    async (req) => {
      requireAdmin(req);
      const { id, externalId } = req.params as z.infer<typeof params>;
      const { adapter, config } = await resolve(id);
      requireSupport(adapter, "reportsTrackers", "tracker detail");
      return { trackers: await adapter.getTrackers!(config, externalId) };
    }
  );

  app.post(
    "/download-clients/:id/jobs/:externalId/reannounce",
    { schema: { params, tags: ["download-clients"] }, preHandler: jobVisible },
    async (req) => {
      requireAdmin(req);
      const { id, externalId } = req.params as z.infer<typeof params>;
      const { adapter, config } = await resolve(id);
      requireSupport(adapter, "supportsReannounce", "reannounce");
      const cap = await authorize("download.reannounce");
      await adapter.reannounce!(cap, config, externalId);
      return { reannounced: true };
    }
  );

  /**
   * OP028: "Download first" — move one queued job to the top of its client's queue (or back to
   * normal) where the client supports it. An external mutation: guarded by the effect broker and
   * refused under Observe like every other per-job control.
   */
  app.post(
    "/download-clients/:id/jobs/:externalId/priority",
    {
      schema: {
        params,
        body: z.object({ priority: z.enum(["top", "normal"]) }).strict(),
        tags: ["download-clients"],
      },
      preHandler: jobVisible,
    },
    async (req) => {
      requireAdmin(req);
      const { id, externalId } = req.params as z.infer<typeof params>;
      const { priority } = req.body as { priority: "top" | "normal" };
      const { adapter, config } = await resolve(id);
      requireSupport(adapter, "supportsSetPriority", "queue priority");
      const cap = await authorize("download.setPriority");
      await adapter.setPriority!(cap, config, externalId, priority);
      return { priority };
    }
  );

  app.put(
    "/download-clients/:id/jobs/:externalId/category",
    {
      schema: {
        params,
        body: putDownloadClientsByIdJobsByExternalIdCategoryBodySchema,
        tags: ["download-clients"],
      },
      preHandler: jobVisible,
    },
    async (req) => {
      requireAdmin(req);
      const { id, externalId } = req.params as z.infer<typeof params>;
      const { category } = req.body as { category: string | null };
      const { adapter, config } = await resolve(id);
      // Filing a job under a category at ADD time and relabelling an existing one are
      // different abilities; a client can have the first without the second.
      requireSupport(adapter, "supportsSetCategory", "relabelling an existing job");
      const cap = await authorize("download.setCategory");
      await adapter.setCategory!(cap, config, externalId, category);
      return { category };
    }
  );

  /**
   * Seed policy. `removeAtRatio` DELETES the torrent when the ratio is reached, so it is only ever
   * sent when explicitly requested — setting a ratio alone never implies it.
   */
  app.put(
    "/download-clients/:id/jobs/:externalId/seed-policy",
    {
      schema: {
        params,
        body: putDownloadClientsByIdJobsByExternalIdSeedPolicyBodySchema,
        tags: ["download-clients"],
      },
      preHandler: jobVisible,
    },
    async (req) => {
      requireAdmin(req);
      const { id, externalId } = req.params as z.infer<typeof params>;
      const body = req.body as { stopRatio: number | null; removeAtRatio?: boolean };
      const { adapter, config } = await resolve(id);
      requireSupport(adapter, "supportsSeedPolicy", "seed policy");
      const cap = await authorize("download.setSeedPolicy");
      await adapter.setSeedPolicy!(cap, config, externalId, {
        stopRatio: body.stopRatio,
        ...(body.removeAtRatio !== undefined ? { removeAtRatio: body.removeAtRatio } : {}),
      });
      return { stopRatio: body.stopRatio, removeAtRatio: body.removeAtRatio === true };
    }
  );
}


/**
 * FE101 (owner decision 2026-11-11): action webhooks with their own revocable token, limited to
 * pausing or resuming all downloads (for example from Home Assistant). The token's owner must still
 * be an administrator; the request then runs the same review and apply as the "Pause all" button,
 * so Observe, the effect broker and every per-download identity check still apply. Outside the
 * session-auth prefix, like the calendar feed; at most one call per token every ten seconds.
 */
export function registerActionWebhooks(app: FastifyInstance, db: Db, runtime: Runtime): void {
  const globalPause = new DownloadGlobalPause(db, new DownloadPauseControl(db, runtime));
  const lastCall = new Map<string, number>();
  const bearer = (req: FastifyRequest): string => {
    const header = String(req.headers["authorization"] ?? "");
    return header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  };
  for (const action of ["pause", "resume"] as const) {
    app.post(`/webhooks/downloads/${action}`, { schema: { hide: true } }, async (req) => {
      const token = await validateToken(db, bearer(req), "action:downloads-pause", req.ip);
      if (!token) throw new AppError(ErrorCode.UNAUTHENTICATED, "A valid action token is required", 401);
      const now = Date.now();
      if (now - (lastCall.get(token.id) ?? 0) < 10_000)
        throw new AppError(ErrorCode.RATE_LIMITED, "Wait a few seconds before calling this webhook again", 429);
      lastCall.set(token.id, now);
      const owner = await db.selectFrom("users").select(["id", "username", "role"]).where("id", "=", token.user_id).executeTakeFirst();
      if (!owner) throw new AppError(ErrorCode.UNAUTHENTICATED, "A valid action token is required", 401);
      req.sessionUser = { id: owner.id, username: owner.username, role: owner.role };
      // Each download re-checks its actor; with no session cookie, that is this token and its owner.
      const raw = bearer(req);
      authorizeByActionToken(req, async () => {
        const current = await validateToken(db, raw, "action:downloads-pause", req.ip);
        if (!current) return null;
        const user = await db.selectFrom("users").select(["id", "username", "role"]).where("id", "=", current.user_id).executeTakeFirst();
        return user ? { id: user.id, username: user.username, role: user.role } : null;
      });
      const review = await globalPause.review(req, action);
      const applied = await globalPause.apply(req, {
        action,
        items: review.items.map((item) => ({ grabId: item.grabId, snapshot: item.snapshot, reviewedAt: item.reviewedAt })),
      });
      req.log.warn({ tokenId: token.id, action, downloads: applied.results.length }, "action webhook applied");
      return { action, results: applied.results, notApplicable: review.notApplicable, truncated: review.truncated };
    });
  }
}
