import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  isSeerrLibraryToken,
  postTokensBodySchema,
  postTokensBodySchema_cc27,
  postTokensByIdRevokeParamsSchema,
} from "@mediarr/contracts/requests/tokens";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authorizeAction, requireAdmin } from "../plugins/auth.js";
import { issueToken, listTokens, revokeToken, type TokenScope } from "../services/tokens.js";

const SCOPES: TokenScope[] = [
  "calendar-feed",
  "compat:radarr",
  "compat:radarr-4k",
  "compat:radarr-library",
  "compat:sonarr",
  "compat:sonarr-4k",
  "compat:sonarr-library",
  "compat:lidarr",
  "metrics",
  "webhook-ingest",
  "release-push",
  "action:downloads-pause",
];

/** Scoped API token management (M13). Raw values are shown exactly once at issuance. */
export function registerTokenRoutes(app: FastifyInstance, db: Db): void {
  app.get("/tokens", { schema: { tags: ["tokens"] } }, async (req) => {
    requireAdmin(req);
    return { tokens: await listTokens(db) };
  });

  app.post(
    "/tokens",
    {
      schema: {
        body: z.object({
          name: postTokensBodySchema,
          scopes: z.array(z.enum(SCOPES as [TokenScope, ...TokenScope[]])).min(1),
          expiresInDays: postTokensBodySchema_cc27,
        }),
        tags: ["tokens"],
      },
    },
    async (req, reply) => {
      const user = authorizeAction(req, "SECURITY_CONTROL");
      const body = req.body as { name: string; scopes: TokenScope[]; expiresInDays: number };
      const restriction = await db.selectFrom("app_settings").select("value")
        .where("key", "=", "runtime.denyAllSideEffects").executeTakeFirst();
      if (restriction?.value === "1" && !isSeerrLibraryToken(body.scopes))
        throw new AppError(ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.runtime_is_in_deny_all_264f3c2bde"), 503);
      const { id, raw, expiresAt } = await issueToken(db, {
        userId: user.id,
        name: body.name,
        scopes: body.scopes,
        expiresInDays: body.expiresInDays,
      });
      reply.code(201);
      return { id, token: raw, scopes: body.scopes, expiresAt };
    }
  );

  app.post(
    "/tokens/:id/revoke",
    { schema: { params: postTokensByIdRevokeParamsSchema, tags: ["tokens"] } },
    async (req) => {
      authorizeAction(req, "SECURITY_CONTROL");
      const { id } = req.params as { id: string };
      const exists = await db
        .selectFrom("api_tokens")
        .select("id")
        .where("id", "=", id)
        .executeTakeFirst();
      if (!exists)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.token_not_found_0041eaf8e7", { apiValue0: `${id}` }),
          404
        );
      await revokeToken(db, id);
      return { ok: true as const };
    }
  );
}
