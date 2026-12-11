import {
  libraryTagCreateSchema,
  libraryTagsParamsSchema,
  libraryTagsSaveSchema,
  type LibraryTagsSnapshot,
} from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { requireAdmin } from "../plugins/auth.js";
import {
  createLibraryTag,
  getLibraryTagCatalog,
  getLibraryTags,
  saveLibraryTags,
} from "../services/library-tags.js";

export function registerLibraryTagsRoutes(app: FastifyInstance, db: Db): void {
  app.get("/library/tag-catalog", { schema: { tags: ["library"] } }, () =>
    getLibraryTagCatalog(db)
  );
  const schema = { params: libraryTagsParamsSchema, tags: ["library"] };
  const params = (value: unknown) => value as { domain: LibraryTagsSnapshot["domain"]; id: string };
  app.get("/library/:domain/:id/tags", { schema }, async (req) => {
    const { domain, id } = params(req.params);
    return getLibraryTags(db, domain, id);
  });
  app.put(
    "/library/:domain/:id/tags",
    { schema: { ...schema, body: libraryTagsSaveSchema } },
    async (req) => {
      requireAdmin(req);
      const { domain, id } = params(req.params);
      const { expectedRevision, tagIds } = req.body as {
        expectedRevision: string;
        tagIds: number[];
      };
      return saveLibraryTags(db, domain, id, expectedRevision, tagIds);
    }
  );
  app.post(
    "/library/:domain/:id/tags/catalog",
    { schema: { ...schema, body: libraryTagCreateSchema } },
    async (req, reply) => {
      requireAdmin(req);
      const { domain, id } = params(req.params);
      const { expectedRevision, label } = req.body as { expectedRevision: string; label: string };
      const created = await createLibraryTag(db, domain, id, expectedRevision, label);
      reply.code(201);
      return created;
    }
  );
}
