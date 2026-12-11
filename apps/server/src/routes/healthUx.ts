import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { RegisteredRoot } from "@mediarr/storage";
import { requireAdmin } from "../plugins/auth.js";
import { isAdultRootId, privacyScope } from "../services/adultScope.js";
import { readSecretAges } from "../services/secretAges.js";
import { listLoginAttempts } from "../services/loginRateLimit.js";
import { explainVanished, vanishedEvidence } from "../services/vanishedFiles.js";

const fileParams = z.object({ id: z.string().min(1).max(200) }).strict();

/**
 * Read-only health and self-repair answers (ST092 secret ages, FE080 vanished files). Nothing here
 * mutates; secret values and file paths never leave the server through these routes.
 */
export function registerHealthUxRoutes(
  app: FastifyInstance,
  db: Db,
  roots: () => RegisteredRoot[]
): void {
  /** ST092: how old each stored indexer/client/integration secret is (age only, admin-only). */
  app.get("/security/secret-ages", { schema: { tags: ["security"] } }, async (req) => {
    requireAdmin(req);
    return readSecretAges(db);
  });

  /** ST093: recent failed sign-ins per address/account with any active lock (admin-only, read only). */
  app.get("/security/login-attempts", { schema: { tags: ["security"] } }, async (req) => {
    requireAdmin(req);
    return { attempts: await listLoginAttempts(db) };
  });

  /** FE080: the likely cause of a vanished file and safe recovery steps (no paths, no effects). */
  app.get(
    "/files/:id/vanished",
    { schema: { params: fileParams, tags: ["library"] } },
    async (req) => {
      const { id } = req.params as z.infer<typeof fileParams>;
      const adult = (await privacyScope(req, db)).adult;
      const visibleRoots = roots().filter((root) => adult || !isAdultRootId(root.id));
      if (!adult) {
        const privateFile = await db
          .selectFrom("adult_scenes")
          .select("identity_id")
          .where("file_asset_id", "=", id)
          .executeTakeFirst();
        const file = await db.selectFrom("file_assets").select("path").where("id", "=", id).executeTakeFirst();
        const norm = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
        const underAdultRoot =
          file &&
          roots()
            .filter((root) => isAdultRootId(root.id))
            .some((root) => {
              const prefix = norm(root.path);
              const target = norm(file.path);
              return prefix && (target === prefix || target.startsWith(`${prefix}/`));
            });
        if (privateFile || underAdultRoot)
          throw new AppError(ErrorCode.NOT_FOUND, "File not found", 404);
      }
      const evidence = await vanishedEvidence(
        db,
        id,
        visibleRoots.filter((root) => root.kind === "library").map((root) => root.path)
      );
      if (!evidence) throw new AppError(ErrorCode.NOT_FOUND, "File not found", 404);
      return explainVanished(evidence);
    }
  );
}
