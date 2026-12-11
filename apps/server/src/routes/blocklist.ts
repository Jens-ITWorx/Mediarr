import {
  addBlocklistEntry,
  BlocklistError,
  listBlocklist,
  removeBlocklistEntry,
} from "@mediarr/acquisition";
import { AppError, ErrorCode } from "@mediarr/contracts";
import {
  requestSchema_1711b84ae5,
  deleteBlocklistByIdParamsSchema,
  requestSchema_3793e6b9a0,
  requestSchema_7f57c15016,
} from "@mediarr/contracts/requests/blocklist";
import { sql, type Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import {
  adultNotFound,
  hideAdultRef,
  hidePrivateCorrelation,
  isAdultRef,
  isPrivateCorrelation,
  privacyScope,
  registerPrivateCorrelation,
} from "../services/adultScope.js";
import type { Runtime } from "../services/runtime.js";

const RESOURCE_REF = /^[a-z][a-z0-9-]*:[^\s]{1,200}$/;

/** Display label for movie/episode refs; other domains show their ref. Also used by /downloads. */
export async function resourceLabels(
  db: Db,
  refs: string[]
): Promise<Map<string, { title: string; href: string | null }>> {
  const out = new Map<string, { title: string; href: string | null }>();
  const movieIds = refs.filter((r) => r.startsWith("movie:")).map((r) => r.slice(6));
  const episodeIds = refs.filter((r) => r.startsWith("episode:")).map((r) => r.slice(8));
  if (movieIds.length) {
    const rows = await db
      .selectFrom("movies")
      .select(["identity_id", "title", "year"])
      .where("identity_id", "in", movieIds)
      .execute();
    for (const m of rows)
      out.set(`movie:${m.identity_id}`, {
        title: m.year ? `${m.title} (${m.year})` : m.title,
        href: `/movie/${m.identity_id}`,
      });
  }
  if (episodeIds.length) {
    const rows = await db
      .selectFrom("episodes")
      .innerJoin("series", "series.identity_id", "episodes.series_identity_id")
      .select([
        "episodes.identity_id",
        "episodes.season_number",
        "episodes.episode_number",
        "series.title",
        "series.identity_id as series_id",
      ])
      .where("episodes.identity_id", "in", episodeIds)
      .execute();
    for (const e of rows)
      out.set(`episode:${e.identity_id}`, {
        title: `${e.title} S${String(e.season_number).padStart(2, "0")}E${String(e.episode_number).padStart(2, "0")}`,
        href: `/series/${e.series_id}`,
      });
  }
  return out;
}

/**
 * Radarr/Sonarr-class Blocklist (ledger #269): list blocked releases, block one by grab or title,
 * and remove an entry so the release may be selected again. Mutations are admin-only, audited as
 * events, and stay blocked under Observe/deny-all by the central effect guard.
 */
export function registerBlocklistRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  /** Private when the ref is adult or the grab ran under a private (adult) correlation. */
  const grabIsPrivate = async (grabId: string): Promise<boolean | null> => {
    const grab = await db
      .selectFrom("grabs")
      .select(["resource_ref", "correlation_id"])
      .where("id", "=", grabId)
      .executeTakeFirst();
    if (!grab) return null;
    return isAdultRef(grab.resource_ref) || (await isPrivateCorrelation(db, grab.correlation_id));
  };
  /** Resolves an entry id to its privacy, or null when it does not exist. */
  const entryIsPrivate = async (entryId: string): Promise<boolean | null> => {
    const [kind, id] = entryId.split(/:(.*)/s, 2) as [string, string | undefined];
    if (!id) return null;
    if (kind === "grab") return grabIsPrivate(id);
    const row = await db
      .selectFrom("release_blocklist")
      .select(["resource_ref", "grab_id"])
      .where("id", "=", id)
      .where("source", "=", "manual")
      .executeTakeFirst();
    if (!row) return null;
    return (
      isAdultRef(row.resource_ref) ||
      (row.grab_id !== null && (await grabIsPrivate(row.grab_id)) === true)
    );
  };
  /** Keeps the audit event out of shared feeds when it concerns the private domain. */
  const audit = async (
    type: "acquisition.blocklist.added" | "acquisition.blocklist.removed",
    correlationId: string,
    payload: Record<string, unknown>,
    isPrivate: boolean
  ) => {
    if (isPrivate) await registerPrivateCorrelation(db, correlationId);
    await runtime.events.append(type, { correlationId, payload });
  };

  app.get(
    "/blocklist",
    {
      schema: {
        querystring: z
          .object({
            resourceRef: z.string().trim().regex(RESOURCE_REF).optional(),
            q: z.string().trim().max(200).optional(),
            source: z.enum(["failed_grab", "manual"]).optional(),
            /** OP091: only blocks recorded before this instant ("older than a year") */
            before: z.string().datetime().optional(),
            limit: z.coerce.number().int().min(1).max(500).default(100),
            offset: z.coerce.number().int().min(0).max(100_000).default(0),
          })
          .strict(),
        tags: ["blocklist"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const q = req.query as {
        resourceRef?: string;
        q?: string;
        source?: "failed_grab" | "manual";
        before?: string;
        limit: number;
        offset: number;
      };
      const adult = (await privacyScope(req, db)).adult;
      // Outside the privacy scope an adult ref filter is indistinguishable from an unknown one.
      if (!adult && isAdultRef(q.resourceRef)) throw adultNotFound();
      const page = await listBlocklist(db, {
        ...q,
        ...(adult
          ? {}
          : {
              grabFilters: [
                hideAdultRef("grabs.resource_ref"),
                hidePrivateCorrelation("grabs.correlation_id"),
              ],
              manualFilters: [
                hideAdultRef("release_blocklist.resource_ref"),
                sql<boolean>`(release_blocklist.grab_id is null or not exists (select 1 from grabs pg join privacy_correlations pc on pc.correlation_id = pg.correlation_id where pg.id = release_blocklist.grab_id))`,
              ],
            }),
      });
      const names = await resourceLabels(db, [...new Set(page.entries.map((e) => e.resourceRef))]);
      return {
        total: page.total,
        offset: q.offset,
        limit: q.limit,
        entries: page.entries.map((e) => ({
          ...e,
          resourceTitle: names.get(e.resourceRef)?.title ?? e.resourceRef,
          resourceHref: names.get(e.resourceRef)?.href ?? null,
        })),
      };
    }
  );

  const addBody = z.union([
    requestSchema_7f57c15016,
    z
      .object({
        resourceRef: z.string().trim().regex(RESOURCE_REF),
        releaseTitle: requestSchema_3793e6b9a0,
        reason: requestSchema_1711b84ae5,
        expiresInDays: z.number().int().min(1).max(365).optional(),
      })
      .strict(),
  ]);

  app.post("/blocklist", { schema: { body: addBody, tags: ["blocklist"] } }, async (req, reply) => {
    const user = requireAdmin(req);
    const body = req.body as z.infer<typeof addBody>;
    const adult = (await privacyScope(req, db)).adult;
    const isPrivate =
      "grabId" in body ? await grabIsPrivate(body.grabId) : isAdultRef(body.resourceRef);
    // Unknown grab and out-of-scope private grab/ref answer identically.
    if (isPrivate === null || (isPrivate && !adult)) throw adultNotFound();
    try {
      const result = await addBlocklistEntry(db, { ...body, actor: user.id });
      await audit(
        "acquisition.blocklist.added",
        req.id,
        { id: result.id, created: result.created, by: user.id },
        isPrivate
      );
      reply.code(result.created ? 201 : 200);
      return result;
    } catch (error) {
      if (error instanceof BlocklistError)
        throw error.code === "not_found"
          ? adultNotFound()
          : new AppError(ErrorCode.VALIDATION_FAILED, error.message, 400);
      throw error;
    }
  });

  app.delete(
    "/blocklist/:id",
    {
      schema: {
        params: deleteBlocklistByIdParamsSchema,
        tags: ["blocklist"],
      },
    },
    async (req) => {
      const user = requireAdmin(req);
      const { id } = req.params as { id: string };
      const isPrivate = await entryIsPrivate(id);
      // Unknown, already removed and out-of-scope private entries all answer the same 404.
      if (isPrivate === null || (isPrivate && !(await privacyScope(req, db)).adult))
        throw adultNotFound();
      const removed = await removeBlocklistEntry(db, id, user.id);
      if (!removed) throw adultNotFound();
      await audit("acquisition.blocklist.removed", req.id, { id, by: user.id }, isPrivate);
      return { id, removed: true as const };
    }
  );
}
