import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  requestSchema_114b13e55b,
  postOwnershipReconcileBodySchema_275a,
  postOwnershipFindingsBodySchema,
  postOwnershipPlanDeletionBodySchema,
  postOwnershipReconcileBodySchema,
  getOwnershipPhysicalByIdParamsSchema,
} from "@mediarr/contracts/requests/ownership";
import type { Db, OwnershipOwnerKind } from "@mediarr/database";
import type { FastifyInstance, FastifyRequest } from "fastify";
import path from "node:path";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import {
  adultFileAssetIds,
  adultNotFound,
  isAdultRef,
  isAdultRootId,
  privacyScope,
} from "../services/adultScope.js";
import type { Runtime } from "../services/runtime.js";
import { normalizePastedPath, pathOwner } from "../services/pathOwner.js";
import { orphanInventoryKey, readOrphanInventory } from "../services/orphanInventory.js";

/**
 * Torrent Data Ownership Graph API (M29). Reconcile torrent-client state, inspect physical ownership,
 * and produce an ownership-aware DELETION PLAN. The planner never deletes and FAILS CLOSED when
 * ownership is uncertain — execution is downstream (File Operation Journal / Recycle / Tombstones).
 */
const OWNER_KINDS = ["torrent", "library", "import-source", "recycle", "tombstone"] as const;

export function registerOwnershipRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  // R12: an orphan scan may only walk Mediarr's OWN managed library roots — never an arbitrary
  // caller-supplied filesystem path (that would be an admin-triggered directory-traversal / info
  // disclosure). Requested roots are resolved and must be a managed root or a descendant of one.
  const managedRoots = [runtime.libraryRoots.movie, runtime.libraryRoots.series]
    .filter(Boolean)
    .map((r) => path.resolve(r));
  const constrainRoots = (requested: string[]): string[] => {
    return requested.map((r) => {
      const resolved = path.resolve(r);
      const ok = managedRoots.some(
        (root) => resolved === root || resolved.startsWith(root + path.sep)
      );
      if (!ok) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.root_is_outside_mediarr_s_7620c5fbcb", {
            apiValue0: `${r}`,
          }),
          400
        );
      }
      return resolved;
    });
  };

  /** True when `candidate` is the adult library root or lies inside it. */
  const underAdultRoot = (candidate: string): boolean => {
    const resolved = path.resolve(candidate);
    return runtime.workbench
      .roots()
      .filter((root) => isAdultRootId(root.id))
      .some((root) => {
        const relative = path.relative(path.resolve(root.path), resolved);
        const escapes = relative === ".." || relative.startsWith(`..${path.sep}`);
        return relative === "" || (!escapes && !path.isAbsolute(relative));
      });
  };

  /**
   * Adult-domain ownership evidence (ADULT_DOMAIN_PLAN): torrents for an adult ref or an adult
   * category, and every physical file claimed by an adult ref, an adult-bound file asset or such a
   * torrent. Null inside the adult privacy scope, where nothing is hidden.
   */
  const adultOwnership = async (
    req: FastifyRequest
  ): Promise<{ torrentIds: Set<string>; physicalIds: Set<string>; paths: Set<string> } | null> => {
    if ((await privacyScope(req, db)).adult) return null;
    const adultFiles = await adultFileAssetIds(db);
    const torrents = await db
      .selectFrom("owned_torrents")
      .select(["id", "hash", "mediarr_ref", "category"])
      .where((eb) =>
        eb.or([eb("mediarr_ref", "like", "adult-%"), eb("category", "like", "mediarr-adult%")])
      )
      .execute();
    const torrentIds = new Set(torrents.map((t) => t.id));
    const ownerRefs = new Set<string>([...adultFiles, ...torrents.flatMap((t) => [t.id, t.hash])]);
    const claims = await db
      .selectFrom("ownership_claims")
      .select(["physical_file_id", "owner_ref", "path"])
      .execute();
    const physicalIds = new Set(
      claims
        .filter((c) => isAdultRef(c.owner_ref) || ownerRefs.has(c.owner_ref))
        .map((c) => c.physical_file_id)
    );
    const paths = new Set(
      claims.filter((c) => physicalIds.has(c.physical_file_id)).map((c) => c.path)
    );
    return { torrentIds, physicalIds, paths };
  };

  const torrentSchema = requestSchema_114b13e55b;

  /** Reconcile a batch of torrents (from a qBittorrent-class client) into the graph. */
  app.post(
    "/ownership/reconcile",
    {
      schema: {
        // R12: `full` marks a COMPLETE snapshot for `clientId`, so torrents removed from the client
        // are deactivated (stale-owner cleanup) rather than lingering as phantom owners forever.
        body: z.object({
          torrents: z.array(torrentSchema),
          full: postOwnershipReconcileBodySchema,
          clientId: postOwnershipReconcileBodySchema_275a,
        }),
        tags: ["ownership"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const { torrents, full, clientId } = req.body as {
        torrents: Parameters<typeof runtime.ownership.ingestTorrent>[0][];
        full: boolean;
        clientId?: string;
      };
      if (full && !clientId) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.a_full_snapshot_reconcile_requires_083d890df0"),
          400
        );
      }
      const jobId = await runtime.engine.enqueue("ownership.reconcile", {
        torrents,
        ...(full && clientId ? { full, clientId } : {}),
      });
      reply.code(202);
      return { queued: true, jobId, count: torrents.length };
    }
  );

  /** Ownership-aware deletion plan: proves whether another owner still needs the bytes. */
  app.post(
    "/ownership/plan-deletion",
    {
      schema: {
        body: z.object({
          ownerKind: z.enum(OWNER_KINDS),
          ownerRef: postOwnershipPlanDeletionBodySchema,
        }),
        tags: ["ownership"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { ownerKind, ownerRef } = req.body as {
        ownerKind: OwnershipOwnerKind;
        ownerRef: string;
      };
      const hidden = await adultOwnership(req);
      if (hidden) {
        const adultFiles = await adultFileAssetIds(db);
        if (isAdultRef(ownerRef) || adultFiles.has(ownerRef) || hidden.torrentIds.has(ownerRef))
          throw adultNotFound();
      }
      return runtime.ownership.planDeletion({ ownerKind, ownerRef });
    }
  );

  // TODO 128: torrents the tracker no longer knows, and torrents whose data vanished from disk.
  async function torrentFindings(hiddenTorrents: ReadonlySet<string> = new Set()) {
    const allTorrentRows = await db
      .selectFrom("owned_torrents as t")
      .leftJoin("download_clients as c", "c.id", "t.client_id")
      .select(["t.id", "t.name", "t.state", "t.tracker", "t.missing", "c.name as clientName"])
      .where((eb) => eb.or([eb("t.state", "=", "unregistered"), eb("t.missing", "=", 1)]))
      .where((eb) => eb.or([eb("t.state", "is", null), eb("t.state", "!=", "removed")]))
      .orderBy("t.name")
      .limit(500)
      .execute();
    const torrentRows = allTorrentRows.filter((row) => !hiddenTorrents.has(row.id));
    const finding = (row: (typeof torrentRows)[number]) => ({
      torrentId: row.id,
      name: row.name,
      client: row.clientName ?? null,
    });
    return {
      unregisteredTorrents: torrentRows
        .filter((row) => row.state === "unregistered")
        .map((row) => ({ ...finding(row), trackerMessage: row.tracker })),
      missingDataTorrents: torrentRows
        .filter((row) => Number(row.missing) === 1 && row.state !== "unregistered")
        .map(finding),
    };
  }

  /** Database-only torrent findings (no filesystem walk), readable under Observe. */
  app.get("/ownership/torrent-findings", { schema: { tags: ["ownership"] } }, async (req) => {
    requireAdmin(req);
    const hidden = await adultOwnership(req);
    const brokenHardlinks = (await runtime.ownership.detectBrokenHardlinks())
      .filter(
        (entry) =>
          !hidden || (!hidden.paths.has(entry.libraryPath) && !hidden.paths.has(entry.torrentPath))
      )
      .map((entry) => ({
        libraryFile: path.basename(entry.libraryPath),
        torrentFile: path.basename(entry.torrentPath),
        sizeBytes: entry.sizeBytes,
        wasteBytes: entry.wasteBytes,
      }));
    return {
      brokenHardlinks,
      wasteBytes: brokenHardlinks.reduce((sum, entry) => sum + entry.wasteBytes, 0),
      ...(await torrentFindings(hidden?.torrentIds)),
    };
  });

  /**
   * Ownership findings: broken hardlinks (duplicate-copy waste) + orphans under given roots.
   * S13 — the orphan walk is unbounded filesystem work, so it never runs inside this request: the
   * route queues (or reuses) a bounded `ownership.orphans` job and returns the LAST COMPLETED
   * result for the same roots together with the scan's status.
   */
  app.post(
    "/ownership/findings",
    {
      schema: {
        body: postOwnershipFindingsBodySchema,
        tags: ["ownership"],
      },
    },
    async (req) => {
      requireAdmin(req); // R12: findings walk the filesystem — admin only
      const { roots, refresh } = req.body as { roots: string[]; refresh?: boolean };
      const safeRoots = [...new Set(constrainRoots(roots))].sort(); // R12: only managed roots
      const allHardlinks = await runtime.ownership.detectBrokenHardlinks();
      const hidden = await adultOwnership(req);
      let allOrphans: { path: string; sizeBytes: number }[] = [];
      let orphanScan: Record<string, unknown> | undefined;
      if (safeRoots.length) {
        const key = orphanInventoryKey(safeRoots);
        const recent = await db
          .selectFrom("jobs")
          .select(["id", "status", "result", "finished_at"])
          .where("type", "=", "ownership.orphans")
          .where("idempotency_key", "=", key)
          .orderBy("queued_at", "desc")
          .limit(10)
          .execute();
        const active = recent.find((job) => job.status === "queued" || job.status === "running");
        const last = recent.find((job) => job.status === "succeeded" && job.result);
        const result = readOrphanInventory(last?.result, safeRoots);
        if (result) allOrphans = result.orphans;
        const stale =
          !result ||
          !last?.finished_at ||
          Date.now() - Date.parse(last.finished_at) > 5 * 60_000;
        const previousJobId = result?.nextCursor && !refresh ? last?.id : null;
        let jobId = active?.id ?? null;
        if (!active && (refresh || stale || previousJobId)) {
          jobId = await runtime.engine.enqueue(
            "ownership.orphans",
            { roots: safeRoots, previousJobId },
            { idempotencyKey: key, correlationId: req.id }
          );
        }
        const unavailablePaths = (result?.unavailablePaths ?? []).filter((entry) =>
          !hidden || (!hidden.paths.has(entry.path) && !underAdultRoot(entry.path))
        );
        const unavailableCount = hidden
          ? (result && result.unavailableCount > result.unavailablePaths.length ? null : unavailablePaths.length)
          : (result?.unavailableCount ?? 0);
        orphanScan = {
          status: jobId ? (active?.status === "running" ? "running" : "queued") : "idle",
          jobId,
          completedAt: last?.finished_at ?? null,
          complete: result?.complete ?? null,
          examined: result?.examined ?? 0,
          truncated: Boolean(result?.truncatedOrphans || result?.nextCursor),
          unavailableCount,
          unavailablePaths,
        };
      }
      const brokenHardlinks = hidden
        ? allHardlinks.filter(
            (entry) => !hidden.paths.has(entry.libraryPath) && !hidden.paths.has(entry.torrentPath)
          )
        : allHardlinks;
      // S10: outside the adult scope an orphan under the adult root or on a hidden path is withheld.
      const orphans = hidden
        ? allOrphans.filter((entry) => !hidden.paths.has(entry.path) && !underAdultRoot(entry.path))
        : allOrphans;
      return {
        brokenHardlinks,
        orphans,
        ...(orphanScan ? { orphanScan } : {}),
        wasteBytes: brokenHardlinks.reduce((a, b) => a + b.wasteBytes, 0),
        ...(await torrentFindings(hidden?.torrentIds)),
      };
    }
  );

  /** SN055: a pasted path → the title that owns that library file (read-only, admins only). */
  app.get(
    "/ownership/path",
    { schema: { querystring: z.object({ path: z.string().min(1).max(4096) }), tags: ["ownership"] } },
    async (req) => {
      requireAdmin(req);
      const normalized = normalizePastedPath((req.query as { path: string }).path);
      // not an absolute, single-line path: nothing can own it
      if (!normalized) return { path: null, owner: { state: "not-found" as const } };
      return { path: normalized, owner: await pathOwner(db, normalized, await privacyScope(req, db)) };
    }
  );

  /** Classify + list the owners of a physical file. */
  app.get(
    "/ownership/physical/:id",
    { schema: { params: getOwnershipPhysicalByIdParamsSchema, tags: ["ownership"] } },
    async (req) => {
      requireAdmin(req); // R12: physical-ownership detail is admin-only
      const { id } = req.params as { id: string };
      const pf = await db
        .selectFrom("physical_files")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirst();
      if (!pf)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.physical_file_not_found_30b607e6d1"),
          404
        );
      if ((await adultOwnership(req))?.physicalIds.has(id)) throw adultNotFound();
      return {
        physicalFile: pf,
        classification: await runtime.ownership.classify(id),
        owners: await runtime.ownership.ownersOf(id),
      };
    }
  );
}
