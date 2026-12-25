import { randomUUID } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { ARR_APPS } from "../services/migrationSourceReadiness.js";
import type { Runtime } from "../services/runtime.js";
import {
  forgetSourceLink,
  keepSourceLink,
  listSourceLinks,
  updateSourceLink,
} from "../services/sourceLinks.js";
import { listMissingSourceItems, reviewMissingSourceItem } from "../services/sourceFollow.js";
import { discardLocalSourceLinks, readLocalSourceLinks } from "../services/localSourceLinks.js";

const pathMappings = z.array(z.object({ from: z.string().min(1).max(1024), to: z.string().min(1).max(1024) }).strict()).max(50);
const keepInput = z.object({
  app: z.enum(ARR_APPS),
  url: z.url().max(512),
  apiKey: z.string().regex(/^[\x21-\x7e]{1,256}$/),
  pathMappings: pathMappings.optional(),
}).strict();
const patchInput = z.object({ enabled: z.boolean().optional(), pathMappings: pathMappings.optional() }).strict();
const idParams = z.object({ id: z.string().uuid() }).strict();
const syncInput = z.object({ linkId: z.string().uuid().optional() }).strict();
const localKeepInput = z.object({
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
  confirm: z.literal(true),
}).strict();

/**
 * Kept source links (owner decision 2026-12-16): an opted-in donor app whose key Mediarr keeps,
 * sealed, so `migration.source-sync` repeats the reviewed import every six hours until takeover.
 * Keys are write-only: no route ever returns one.
 */
export function registerSourceLinkRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  app.get("/migration/source-links", { schema: { tags: ["migration"] } }, async (req, reply) => {
    requireAdmin(req);
    reply.header("cache-control", "no-store");
    return { links: await listSourceLinks(db) };
  });

  app.post("/migration/source-links", { schema: { body: keepInput, tags: ["migration"] } }, async (req) => {
    requireAdmin(req);
    const body = req.body as z.infer<typeof keepInput>;
    return { link: await keepSourceLink(db, runtime.secretBox, body) };
  });

  // Keys a local administrator prepared on the server (readLocalSourceLinks): the review shows only
  // apps and addresses; keeping them requires the reviewed revision. No key crosses the browser.
  app.get("/migration/source-links/local", { schema: { tags: ["migration"] } }, async (req, reply) => {
    requireAdmin(req);
    reply.header("cache-control", "no-store");
    return { review: (await readLocalSourceLinks())?.review ?? null };
  });

  app.post("/migration/source-links/local", { schema: { body: localKeepInput, tags: ["migration"] } }, async (req) => {
    requireAdmin(req);
    const { expectedRevision } = req.body as z.infer<typeof localKeepInput>;
    const local = await readLocalSourceLinks();
    if (!local || local.review.revision !== expectedRevision)
      throw new AppError(ErrorCode.CONFLICT, "The prepared source keys expired or changed. Review them again.", 409);
    const kept = [];
    for (const link of local.stage.links) kept.push(await keepSourceLink(db, runtime.secretBox, link));
    await discardLocalSourceLinks();
    return { links: kept };
  });

  app.patch("/migration/source-links/:id", { schema: { params: idParams, body: patchInput, tags: ["migration"] } }, async (req) => {
    requireAdmin(req);
    const { id } = req.params as z.infer<typeof idParams>;
    return { link: await updateSourceLink(db, id, req.body as z.infer<typeof patchInput>) };
  });

  app.delete("/migration/source-links/:id", { schema: { params: idParams, tags: ["migration"] } }, async (req) => {
    requireAdmin(req);
    const { id } = req.params as z.infer<typeof idParams>;
    await forgetSourceLink(db, id);
    return { forgotten: id };
  });

  app.post("/migration/source-links/sync", { schema: { body: syncInput, tags: ["migration"] } }, async (req) => {
    requireAdmin(req);
    const { linkId } = req.body as z.infer<typeof syncInput>;
    if (linkId && !(await db.selectFrom("source_links").select("id").where("id", "=", linkId).executeTakeFirst()))
      throw new AppError(ErrorCode.NOT_FOUND, "Source link not found.", 404);
    const jobId = await runtime.engine.enqueue(
      "migration.source-sync",
      linkId ? { linkId } : {},
      { idempotencyKey: `source-sync:manual:${linkId ?? "all"}:${randomUUID()}`, correlationId: req.id }
    );
    return { jobId };
  });
}

const reviewInput = z.object({
  sourceApp: z.enum(ARR_APPS),
  sourceLocation: z.string().min(1).max(512),
  itemKey: z.string().min(1).max(256),
  decision: z.enum(["keep", "unmonitor"]),
}).strict();

/**
 * Items a kept source no longer lists (owner rule 2026-12-16): never removed automatically; an
 * admin keeps them as they are or stops monitoring them.
 */
export function registerSourceItemRoutes(app: FastifyInstance, db: Db): void {
  app.get("/migration/source-items/missing", { schema: { tags: ["migration"] } }, async (req, reply) => {
    requireAdmin(req);
    reply.header("cache-control", "no-store");
    return { items: await listMissingSourceItems(db) };
  });

  app.post("/migration/source-items/review", { schema: { body: reviewInput, tags: ["migration"] } }, async (req) => {
    requireAdmin(req);
    const body = req.body as z.infer<typeof reviewInput>;
    await reviewMissingSourceItem(db, body);
    return { reviewed: body.itemKey, decision: body.decision };
  });
}
