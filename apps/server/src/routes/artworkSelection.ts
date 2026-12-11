import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { body, params, query } from "@mediarr/contracts/requests/artworkSelection";
import type { Db } from "@mediarr/database";
import { assertCapability } from "@mediarr/effects";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { createHash } from "node:crypto";
import type { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { adultNotFound, isAdultIdentity } from "../services/adultScope.js";
import {
  ArtworkSelectionService,
  type ArtworkDomain,
  type ArtworkKind,
} from "../services/artworkSelection.js";
import type { Runtime } from "../services/runtime.js";
import { SESSION_COOKIE, validateSession } from "../services/sessions.js";
import { lockWriteAuthority } from "../services/writeAuthority.js";
import { searchArtworkUrl } from "./artwork.js";
import { resolveLocalArtwork } from "../services/local-artwork.js";
import { imageSize } from "../services/imageSize.js";

const operation = "artwork.selection.apply";
const forbidden = () =>
  new AppError(
    ErrorCode.FORBIDDEN,
    applicationMessage("apiMessage.current_administrator_session_or_runtime_bb294583ca"),
    403
  );

function actorFor(req: FastifyRequest) {
  const actor = requireAdmin(req);
  const signed = req.cookies[SESSION_COOKIE];
  const unsigned = signed ? req.unsignCookie(signed) : null;
  const token = unsigned?.valid ? unsigned.value : null;
  if (!token) throw forbidden();
  return {
    actor: { id: actor.id, sessionHash: createHash("sha256").update(token).digest("hex") },
    token,
  };
}

export function registerArtworkSelectionRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime,
  options?: { now?: () => number }
): void {
  const service = new ArtworkSelectionService(db, runtime, options?.now);
  // Adult art never goes through the shared artwork surfaces, even inside the privacy scope.
  const assertNotAdult = async (id: string) => {
    if (await isAdultIdentity(db, id)) throw adultNotFound();
  };
  app.addHook("onClose", () => service.close());
  app.get(
    "/artwork/:domain/:id/selection",
    { schema: { params, querystring: query, tags: ["artwork"] } },
    async (req) => {
      requireAdmin(req);
      const { domain, id } = req.params as { domain: ArtworkDomain; id: string };
      await assertNotAdult(id);
      const { kind } = req.query as { kind: ArtworkKind };
      return service.state(domain, id, kind);
    }
  );
  app.get(
    "/artwork/:domain/:id/candidates",
    { schema: { params, querystring: query, tags: ["artwork"] } },
    async (req) => {
      const { actor } = actorFor(req);
      const { domain, id } = req.params as { domain: ArtworkDomain; id: string };
      await assertNotAdult(id);
      const { kind } = req.query as { kind: ArtworkKind };
      const result = await service.candidates(domain, id, kind, actor);
      return {
        ...result,
        candidates: result.candidates.map(({ url, ...candidate }) => ({
          ...candidate,
          previewUrl: searchArtworkUrl(db, url)!,
        })),
      };
    }
  );
  app.post(
    "/artwork/:domain/:id/selection",
    { schema: { params, body, tags: ["artwork"] } },
    async (req) => {
      const { actor, token } = actorFor(req);
      const { domain, id } = req.params as { domain: ArtworkDomain; id: string };
      await assertNotAdult(id);
      const authorize = async (trx: Db) => {
        try {
          await lockWriteAuthority(trx, actor.id, token, "artwork selection");
        } catch (error) {
          if (
            error &&
            typeof error === "object" &&
            "code" in error &&
            ["55P03", "40P01", "40001", "SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT"].includes(
              String(error.code)
            )
          )
            throw new AppError(
              ErrorCode.CONFLICT,
              applicationMessage("apiMessage.artwork_authority_changed_refresh_and_5f8deb0ec0"),
              409
            );
          throw error;
        }
        const assertCurrent = async () => {
          const session = await validateSession(trx, token);
          if (!session || session.user.id !== actor.id || session.user.role !== "admin")
            throw forbidden();
          const policy = await trx
            .selectFrom("app_settings")
            .select("value")
            .where("key", "=", "runtime.denyAllSideEffects")
            .executeTakeFirst();
          if (!policy || policy.value !== "0") throw forbidden();
        };
        await assertCurrent();
        const capability = await runtime.authorizeDatabaseMutation(trx, operation);
        await assertCurrent();
        if (!capability) throw forbidden();
        assertCapability(capability, "DB_MUTATE", operation);
      };
      return service.apply(domain, id, actor, req.body as z.infer<typeof body>, authorize, req.id);
    }
  );

  // OM035: the cover embedded in (or next to) the book's own file, read-only, shown beside the
  // OpenLibrary candidates with its resolution. It is never written anywhere.
  const embedded = async (id: string) => {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new AppError(ErrorCode.VALIDATION_FAILED, "Unknown book", 400);
    await assertNotAdult(id);
    const identity = await db.selectFrom("media_identities").select("kind").where("id", "=", id).executeTakeFirst();
    if (identity?.kind !== "work") throw new AppError(ErrorCode.NOT_FOUND, "Book not found", 404);
    return resolveLocalArtwork(db, id, runtime.workbench.roots()).catch(() => null);
  };
  app.get("/artwork/book/:id/embedded-cover", { schema: { tags: ["artwork"] } }, async (req) => {
    requireAdmin(req);
    const art = await embedded((req.params as { id: string }).id);
    if (!art) return { present: false as const, source: null, mediaType: null, width: null, height: null };
    const size = imageSize(art.bytes);
    return { present: true as const, source: art.source, mediaType: art.mediaType, width: size?.width ?? null, height: size?.height ?? null };
  });
  app.get("/artwork/book/:id/embedded-cover/image", { schema: { tags: ["artwork"] } }, async (req, reply) => {
    requireAdmin(req);
    const art = await embedded((req.params as { id: string }).id);
    if (!art) throw new AppError(ErrorCode.NOT_FOUND, "No embedded cover", 404);
    return reply.header("content-type", art.mediaType).header("cache-control", "private, max-age=300").header("x-content-type-options", "nosniff").send(art.bytes);
  });
}
