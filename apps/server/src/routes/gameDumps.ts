import { parseGameName } from "@mediarr/domain";
import { createHash } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { DatParseError, parseLogiqxDat } from "../services/gameDat.js";
import { hashGameDumps, importGameDat, listGameDats, readGameDumpChecks } from "../services/gameDumpCheck.js";
import { igdbPlatformSupported } from "../services/igdb.js";
import type { Runtime } from "../services/runtime.js";

const gameParams = z.object({ id: z.string().uuid() });
const MAX_DAT_BYTES = 48 * 1024 * 1024;

/**
 * OM091 + OM092 — games metadata review and dump verification.
 *
 * - `GET /games/igdb/unmatched`: the worklist of games without an IGDB link (read-only). Proposals
 *   and acceptance go through the existing guarded `/games/:id/artwork/search` and `/artwork`.
 * - DATs (No-Intro / Redump) are only ever supplied by the operator as a local file; nothing is
 *   downloaded. Import and hashing are guarded mutations (Mediarr's own rows; files are only read).
 */
export function registerGameDumpRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  const running = new Map<string, Promise<unknown>>();
  let queue: Promise<unknown> = Promise.resolve();

  app.get(
    "/games/igdb/unmatched",
    {
      schema: {
        tags: ["games"],
        querystring: z.object({
          offset: z.coerce.number().int().min(0).default(0),
          limit: z.coerce.number().int().min(1).max(100).default(20),
        }),
      },
    },
    async (req) => {
      requireAdmin(req);
      const { offset, limit } = req.query as { offset: number; limit: number };
      const base = db
        .selectFrom("games as g")
        .innerJoin("game_platforms as p", "p.id", "g.platform_id")
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom("external_aliases as a")
                .select("a.identity_id")
                .whereRef("a.identity_id", "=", "g.identity_id")
                .where("a.provider", "=", "igdb")
                .where("a.namespace", "=", "game")
            )
          )
        );
      const total = await base.select((eb) => eb.fn.countAll<number>().as("n")).executeTakeFirstOrThrow();
      const rows = await base
        .select(["g.identity_id as id", "g.title", "p.name as platform"])
        .orderBy("g.title")
        .orderBy("g.identity_id")
        .offset(offset)
        .limit(limit)
        .execute();
      const locked = new Set(
        rows.length === 0
          ? []
          : (
              await db
                .selectFrom("metadata_fields")
                .select("identity_id")
                .where("identity_id", "in", rows.map((row) => row.id))
                .where("field", "in", ["poster", "cover", "igdbArtwork"])
                .where("locked", "=", 1)
                .execute()
            ).map((row) => row.identity_id)
      );
      return {
        total: Number(total.n),
        offset,
        limit,
        games: rows.map((row) => ({
          ...row,
          displayTitle: parseGameName(row.title).title,
          searchable: igdbPlatformSupported(row.platform) && !locked.has(row.id),
          blocked: locked.has(row.id) ? "locked" : igdbPlatformSupported(row.platform) ? null : "platform",
        })),
      };
    }
  );

  app.get("/games/dats", { schema: { tags: ["games"] } }, async (req) => {
    requireAdmin(req);
    return { dats: await listGameDats(db) };
  });

  app.post(
    "/games/dats",
    {
      bodyLimit: MAX_DAT_BYTES + 64 * 1024,
      schema: {
        tags: ["games"],
        body: z.object({ fileName: z.string().max(255).nullable().optional(), content: z.string().min(1).max(MAX_DAT_BYTES) }),
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const mutation = await runtime.mutationGuard.authorize("games.dat.import", "mutate");
      if (!mutation.allowed) throw new AppError(ErrorCode.EFFECT_DENIED, mutation.reason, 403);
      const { fileName, content } = req.body as { fileName?: string | null; content: string };
      let parsed;
      try {
        parsed = parseLogiqxDat(content);
      } catch (error) {
        if (error instanceof DatParseError) return { ok: false as const, reason: error.message };
        throw error;
      }
      const dat = await importGameDat(db, parsed, {
        fileName: fileName ?? null,
        sha256: createHash("sha256").update(content).digest("hex"),
        importedBy: actor.id,
      });
      return { ok: true as const, dat };
    }
  );

  const gameExists = async (id: string) => {
    const game = await db.selectFrom("games").select("identity_id").where("identity_id", "=", id).executeTakeFirst();
    if (!game) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.game_not_found_96ba641b93"), 404);
  };

  app.get(
    "/games/:id/dump-check",
    { schema: { tags: ["games"], params: gameParams } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      await gameExists(id);
      return { ...(await readGameDumpChecks(db, id)), running: running.has(id) };
    }
  );

  app.post(
    "/games/:id/dump-check",
    { schema: { tags: ["games"], params: gameParams } },
    async (req, reply) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      await gameExists(id);
      const mutation = await runtime.mutationGuard.authorize("games.dump-check", "mutate");
      if (!mutation.allowed) throw new AppError(ErrorCode.EFFECT_DENIED, mutation.reason, 403);
      if (!running.has(id)) {
        // one game hashes at a time; the request returns at once and the page polls the result
        const work = queue.then(() => hashGameDumps(db, id)).catch(() => undefined).finally(() => running.delete(id));
        running.set(id, work);
        queue = work;
      }
      reply.code(202);
      return { running: true };
    }
  );
}
