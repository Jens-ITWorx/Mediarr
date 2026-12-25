import type { Db } from "@mediarr/database";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { freshPrivacyScope, isAdultRootId, mentionsAdultText } from "../services/adultScope.js";
import { LOG_LEVELS, type LogEntry, type LogRing } from "../services/logRing.js";

const query = z
  .object({
    level: z.enum(LOG_LEVELS).default("info"),
    limit: z.coerce.number().int().min(1).max(2_000).default(500),
  })
  .strict();

/**
 * The log viewer (admin). Lines come from this process's in-memory ring, already redacted. An
 * administrator without access to private content gets no line that mentions it and, when such
 * content exists, no item identifiers (an id alone already says something exists).
 */
export function registerSystemLogRoutes(
  app: FastifyInstance,
  db: Db,
  ring: LogRing,
  roots: () => readonly { id: string; path: string; domain?: string | null }[]
): void {
  const read = async (req: FastifyRequest, input: z.infer<typeof query>) => {
    requireAdmin(req);
    const scope = await freshPrivacyScope(req, db);
    if (scope.adult) return ring.list({ minLevel: input.level, limit: input.limit, maskIds: false });
    const privateRoots = roots()
      .filter((root) => isAdultRootId(root.id) || root.domain === "adult")
      .map((root) => root.path);
    const hide = (entry: LogEntry) =>
      /adult/i.test(JSON.stringify(entry)) || privateRoots.some((root) => mentionsAdultText(entry, root));
    const maskIds = privateRoots.length > 0 || (await hasPrivateItems(db));
    return ring.list({ minLevel: input.level, limit: input.limit, hide, maskIds });
  };
  app.get("/system/logs", { schema: { querystring: query, tags: ["ops"] } }, async (req) => ({
    entries: await read(req, req.query as z.infer<typeof query>),
    capacity: ring.capacity,
  }));
  app.get("/system/logs/download", { schema: { querystring: query, tags: ["ops"] } }, async (req, reply) => {
    const entries = await read(req, req.query as z.infer<typeof query>);
    reply.header("content-disposition", 'attachment; filename="mediarr-log.ndjson"');
    reply.type("application/x-ndjson; charset=utf-8");
    return entries.map((entry) => JSON.stringify(entry)).join("\n") + (entries.length ? "\n" : "");
  });
}

async function hasPrivateItems(db: Db): Promise<boolean> {
  const [scene, studio, performer] = await Promise.all([
    db.selectFrom("adult_scenes").select("identity_id").limit(1).executeTakeFirst(),
    db.selectFrom("adult_studios").select("identity_id").limit(1).executeTakeFirst(),
    db.selectFrom("adult_performers").select("identity_id").limit(1).executeTakeFirst(),
  ]);
  return !!(scene || studio || performer);
}
