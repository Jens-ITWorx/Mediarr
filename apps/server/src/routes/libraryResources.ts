import type { FastifyInstance } from "fastify";
import type { Db } from "@mediarr/database";
import { z } from "zod";
import { authorizeAction } from "../plugins/auth.js";
import { LIBRARY_RESOURCE_DOMAINS, lookupLibraryResourcesPartial } from "../services/libraryResources.js";
import { relatedForRefs } from "../services/mediaRelations.js";

const querySchema = z
  .object({
    q: z.string().trim().min(2).max(200),
    limit: z.coerce.number().int().min(1).max(12).default(6),
    domains: z
      .string()
      .min(1)
      .max(100)
      .transform((value) => value.split(","))
      .pipe(z.array(z.enum(LIBRARY_RESOURCE_DOMAINS)).min(1).max(9))
      .optional(),
  })
  .strict();
export function registerLibraryResourceRoutes(app: FastifyInstance, db: Db): void {
  app.get(
    "/library/resources",
    { schema: { tags: ["library"], querystring: querySchema } },
    async (req, reply) => {
      authorizeAction(req, "READ_SEARCH");
      const query = req.query as z.infer<typeof querySchema>;
      reply.header("Cache-Control", "no-store");
      const result = await lookupLibraryResourcesPartial(db, {
        ...query,
        domains: query.domains ?? LIBRARY_RESOURCE_DOMAINS,
      });
      // SN109: a hit with linked media carries them, so the result can say "+ book, soundtrack"
      const related = await relatedForRefs(
        db,
        result.items.flatMap((item) => (item.resourceRef ? [item.resourceRef] : []))
      ).catch(() => new Map<string, { ref: string; title: string; route: string | null }[]>());
      const items = result.items.map((item) => {
        const links = item.resourceRef ? related.get(item.resourceRef) : undefined;
        return links?.length
          ? { ...item, related: links.map(({ ref, title, route }) => ({ ref, title, route })) }
          : item;
      });
      // SN044: a domain that did not answer is named; it is absent when every domain answered
      return result.unavailable.length ? { ...result, items } : { items };
    }
  );
}
