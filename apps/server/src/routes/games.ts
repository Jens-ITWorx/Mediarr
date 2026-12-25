import path from "node:path";
import { parseGameName } from "@mediarr/domain";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  postGamesByIdArtworkSearchBodySchema,
  getGamesByIdParamsSchema,
  getGamesQuerySchema,
  putGamesMetadataCredentialsBodySchema,
  postGamesByIdArtworkBodySchema,
  requestSchema_ec29ef3386,
} from "@mediarr/contracts/requests/games";
import { nowIso, type Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { LIBRETRO_SETTING, libretroEnabled } from "../services/libretroBoxart.js";
import { detailActivity } from "../services/detailActivity.js";
import { gameCoverUrls } from "../services/gameCover.js";
import { IGDB_KEYS, IgdbArtworkService, parseIgdbGameInfo } from "../services/igdb.js";
import { gamePlaytimeForCanonicalGame } from "../services/gamePlaytime.js";
import { groupFranchises } from "../services/gameFranchises.js";
import { libraryDiskSizeSql } from "../services/library-disk-size.js";
import type { Runtime } from "../services/runtime.js";
import { switchPart } from "../services/switchGames.js";
import { searchArtworkUrl } from "./artwork.js";
import { gameScreenshotSources } from "../services/gameScreenshots.js";
import { currentVideoComparisonScope } from "../services/videoComparisonAccess.js";

/** A Switch file as a part of its game: the base game, an update or a named DLC. */
function partOf(filePath: string | null) {
  const content = switchPart(filePath);
  if (!content || !filePath) return null;
  return {
    kind: content.kind,
    version: content.version,
    name: parseGameName(path.basename(filePath, path.extname(filePath))).title,
  };
}

export function registerGamesRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  // OM095 (owner decision 2026-11-11): opt-in libretro box art for games without any image.
  app.get("/games/libretro-boxart", { schema: { tags: ["games"] } }, async (req) => {
    requireAdmin(req);
    return { enabled: await libretroEnabled(db) };
  });
  app.put(
    "/games/libretro-boxart",
    { schema: { body: z.object({ enabled: z.boolean() }).strict(), tags: ["games"] } },
    async (req) => {
      requireAdmin(req);
      const { enabled } = req.body as { enabled: boolean };
      const value = enabled ? "1" : "0";
      const now = nowIso();
      await db
        .insertInto("app_settings")
        .values({ key: LIBRETRO_SETTING, value, updated_at: now })
        .onConflict((conflict) => conflict.column("key").doUpdateSet({ value, updated_at: now }))
        .execute();
      return { enabled };
    }
  );
  const igdb = new IgdbArtworkService(db, runtime.metadataCredentials);
  app.addHook("onClose", () => igdb.close());
  const gameParams = requestSchema_ec29ef3386;
  // Wishlist metadata is an operator intention, never evidence of an owned/acquired game.
  const wishlistBody = z.object({ reviewToken: z.string().uuid() }).strict();
  app.get("/games/wishlist/platforms", { schema: { tags: ["games"] } }, async (req) => {
    requireAdmin(req);
    return igdb.wishlistPlatforms();
  });
  app.post(
    "/games/wishlist/search",
    {
      schema: {
        tags: ["games"],
        body: z
          .object({
            platformId: z.string().min(1).max(200),
            query: z.string().trim().min(1).max(200),
          })
          .strict(),
      },
    },
    async (req) => {
      requireAdmin(req);
      const body = req.body as { platformId: string; query: string };
      try {
        return await igdb.searchWishlist(body.platformId, body.query);
      } catch {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          "Game search could not be completed. Check the platform and IGDB configuration.",
          409
        );
      }
    }
  );
  app.post(
    "/games/wishlist",
    { schema: { tags: ["games"], body: wishlistBody } },
    async (req, reply) => {
      requireAdmin(req);
      try {
        const id = await igdb.addWishlist(
          (req.body as { reviewToken: string }).reviewToken,
          currentAdminDatabaseWrite(req, runtime, "games.wishlist.add")
        );
        reply.code(201);
        return { id, acquisitionSupported: false };
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError(
          ErrorCode.CONFLICT,
          "The reviewed game cannot be added. Check existing links and search again.",
          409
        );
      }
    }
  );
  app.get(
    "/games/wishlist",
    {
      schema: {
        tags: ["games"],
        querystring: z
          .object({
            offset: z.coerce.number().int().min(0).max(100_000).default(0),
            limit: z.coerce.number().int().min(1).max(100).default(50),
          })
          .strict(),
      },
    },
    async (req) => {
      const { offset, limit } = req.query as { offset: number; limit: number };
      const rows = await db
        .selectFrom("games as g")
        .innerJoin("game_platforms as p", "p.id", "g.platform_id")
        .innerJoin("metadata_fields as w", (join) =>
          join
            .onRef("w.identity_id", "=", "g.identity_id")
            .on("w.field", "=", "gameWishlist")
            .on("w.source_provider", "=", "igdb")
            .on("w.stale", "=", 0)
        )
        .innerJoin("external_aliases as a", (join) =>
          join
            .onRef("a.identity_id", "=", "g.identity_id")
            .on("a.provider", "=", "igdb")
            .on("a.namespace", "=", "game")
            .onRef("a.value", "=", "w.source_id")
        )
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom("external_aliases as other")
                .select("other.id")
                .where("other.provider", "=", "igdb")
                .where("other.namespace", "=", "game")
                .whereRef("other.value", "=", "a.value")
                .whereRef("other.identity_id", "!=", "g.identity_id")
            )
          )
        )
        .select([
          "g.identity_id as id",
          "g.title",
          "g.monitored",
          "p.id as platformId",
          "p.name as platform",
          "a.value as providerId",
        ])
        .orderBy("g.title")
        .orderBy("g.identity_id")
        .offset(offset)
        .limit(limit + 1)
        .execute();
      const games = await Promise.all(
        rows.slice(0, limit).map(async (row) => {
          const info = await db
            .selectFrom("metadata_fields")
            .select("value")
            .where("identity_id", "=", row.id)
            .where("field", "=", "igdbInfo")
            .executeTakeFirst();
          return {
            ...row,
            monitored: Boolean(row.monitored),
            releaseDate: parseIgdbGameInfo(info?.value)?.releaseDate ?? null,
          };
        })
      );
      return { games, offset, limit, hasMore: rows.length > limit, acquisitionSupported: false };
    }
  );
  app.put(
    "/games/:id/monitor",
    {
      schema: {
        tags: ["games"],
        params: gameParams,
        body: z.object({ monitored: z.boolean() }).strict(),
      },
    },
    async (req) => {
      requireAdmin(req);
      const id = (req.params as { id: string }).id;
      const monitored = (req.body as { monitored: boolean }).monitored;
      const authorize = currentAdminDatabaseWrite(req, runtime, "games.monitor", id);
      const result = await db.transaction().execute(async (trx) => {
        await authorize(trx);
        return trx
          .updateTable("games")
          .set({ monitored: monitored ? 1 : 0 })
          .where("identity_id", "=", id)
          .executeTakeFirst();
      });
      if (Number(result.numUpdatedRows) !== 1)
        throw new AppError(ErrorCode.NOT_FOUND, "Game not found.", 404);
      return { id, monitored, acquisitionSupported: false };
    }
  );
  app.get("/games/metadata/status", async () => ({
    configured: await runtime.metadataCredentials.isConfigured("igdb", IGDB_KEYS),
    encryptionAvailable: Boolean(runtime.secretBox),
  }));
  app.put(
    "/games/metadata/credentials",
    {
      schema: {
        body: putGamesMetadataCredentialsBodySchema,
      },
    },
    async (req) => {
      requireAdmin(req);
      if (!runtime.secretBox)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.credential_encryption_is_unavailable_cbb91de2b0"),
          503
        );
      const body = req.body as { clientId: string; clientSecret: string };
      await runtime.metadataCredentials.set("igdb", {
        IGDB_CLIENT_ID: body.clientId,
        IGDB_CLIENT_SECRET: body.clientSecret,
      });
      igdb.clear();
      return { ok: true, configured: true };
    }
  );
  app.post(
    "/games/:id/artwork/search",
    {
      schema: {
        params: gameParams,
        body: postGamesByIdArtworkSearchBodySchema,
      },
    },
    async (req) => {
      requireAdmin(req);
      try {
        const result = await igdb.search(
          (req.params as { id: string }).id,
          (req.body as { query: string }).query
        );
        return {
          candidates: result.candidates.map((candidate) => ({
            ...candidate,
            posterUrl: searchArtworkUrl(db, candidate.posterUrl),
          })),
        };
      } catch (error) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          error instanceof Error && !("url" in error)
            ? error.message
            : "IGDB request failed. Check provider setup and retry.",
          409
        );
      }
    }
  );
  app.post(
    "/games/:id/artwork",
    { schema: { params: gameParams, body: postGamesByIdArtworkBodySchema } },
    async (req) => {
      requireAdmin(req);
      try {
        await igdb.apply(
          (req.params as { id: string }).id,
          (req.body as { reviewToken: string }).reviewToken
        );
        return { ok: true };
      } catch (error) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          error instanceof Error && !("url" in error)
            ? error.message
            : "IGDB request failed. Search and review again.",
          409
        );
      }
    }
  );
  // OM101: owned games grouped by their reviewed IGDB franchise, across platforms (read-only).
  app.get("/games/franchises", { schema: { tags: ["games"] } }, async () => {
    const rows = await db
      .selectFrom("games as g")
      .innerJoin("game_platforms as p", "p.id", "g.platform_id")
      .leftJoin("metadata_fields as m", (join) =>
        join.onRef("m.identity_id", "=", "g.identity_id").on("m.field", "=", "igdbInfo")
      )
      .select(["g.identity_id as id", "g.title as title", "p.name as platform", "m.value as info"])
      .limit(20_000)
      .execute();
    return groupFranchises(
      rows.map((row) => ({
        id: row.id,
        title: parseGameName(row.title).title,
        platform: row.platform,
        info: parseIgdbGameInfo(row.info),
      }))
    );
  });

  app.get(
    "/games",
    {
      schema: {
        tags: ["games"],
        querystring: getGamesQuerySchema,
      },
    },
    async (req) => {
      const { query, platform, offset, limit, sort, order } = req.query as {
        query?: string;
        platform?: string;
        offset: number;
        limit: number;
        sort?: "size";
        order?: "asc" | "desc";
      };
      const size = libraryDiskSizeSql("game", "g.identity_id");
      const rowsQuery = db
        .selectFrom("games as g")
        .innerJoin("game_platforms as p", "p.id", "g.platform_id")
        .select(["g.identity_id as id", "g.title", "p.id as platformId", "p.name as platform"]);
      const all = (
        sort === "size"
          ? await rowsQuery.select(size.as("sizeBytes")).execute()
          : (await rowsQuery.execute()).map((row) => ({ ...row, sizeBytes: null }))
      ).map((row) => ({
        ...row,
        sizeBytes: row.sizeBytes === null ? null : Number(row.sizeBytes),
        parsed: parseGameName(row.title),
      }));
      // People search and browse by the title on the card, not by the file name behind it
      // ("0022 - Super Mario 64 DS", "Legend of Zelda, The"); the file name still matches too.
      const needle = query?.toLowerCase();
      const found = needle
        ? all.filter(
            (row) =>
              row.parsed.title.toLowerCase().includes(needle) || row.title.toLowerCase().includes(needle)
          )
        : all;
      // OM093 — per-platform counts for the tabs (title filter applied, platform filter not)
      const platformCounts = new Map<string, number>();
      for (const row of found)
        platformCounts.set(row.platformId, (platformCounts.get(row.platformId) ?? 0) + 1);
      const selected = platform ? found.filter((row) => row.platformId === platform) : found;
      const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
      const direction = order === "desc" ? -1 : 1;
      selected.sort(
        (a, b) =>
          (sort === "size" && a.sizeBytes !== b.sizeBytes
            ? a.sizeBytes === null
              ? 1
              : b.sizeBytes === null
                ? -1
                : (a.sizeBytes - b.sizeBytes) * direction
            : 0) ||
          collator.compare(a.parsed.title, b.parsed.title) ||
          a.id.localeCompare(b.id)
      );
      const page = selected.slice(offset, offset + limit);
      const pageSizes = new Map(
        page.length
          ? (
              await db
                .selectFrom("games as g")
                .select("g.identity_id as id")
                .select(size.as("sizeBytes"))
                .where("g.identity_id", "in", page.map((row) => row.id))
                .execute()
            ).map((row) => [row.id, row.sizeBytes] as const)
          : []
      );
      const rows = page.map((row) => ({ ...row, sizeBytes: pageSizes.get(row.id) ?? null }));
      const covers = await gameCoverUrls(
        db,
        rows.map((game) => game.id)
      );
      const games = await Promise.all(
        rows.map(async ({ parsed, ...game }) => {
          const editions = await db
            .selectFrom("game_editions as e")
            .leftJoin("file_assets as f", "f.id", "e.file_asset_id")
            .select([
              "e.id",
              "e.file_asset_id",
              "e.directory_path",
              "e.directory_size_bytes",
              "e.region",
              "f.size_bytes",
              "f.path",
            ])
            .where("e.game_identity_id", "=", game.id)
            .execute();
          // AU-J01: the stored title is the file name; the card reads the cleaned title, and a region
          // packed into the name counts as one when no edition records its own.
          const editionRegions = editions
            .map((e) => e.region?.trim())
            .filter((r): r is string => Boolean(r));
          return {
            ...game,
            displayTitle: parsed.title,
            languages: parsed.languages,
            // OM096: the card names its regions instead of edition and location counts
            regions: [...new Set(editionRegions.length ? editionRegions : parsed.regions)].sort(),
            sizeBytes: game.sizeBytes === null ? null : Number(game.sizeBytes),
            posterUrl: covers.get(game.id) ?? null,
            editionCount: editions.length,
            // Files that extend the game rather than being another copy of it (Switch)
            updateCount: editions.filter((e) => switchPart(e.path)?.kind === "update").length,
            dlcCount: editions.filter((e) => switchPart(e.path)?.kind === "dlc").length,
            fileCount: editions.filter((e) => e.file_asset_id !== null).length,
            locationCount: editions.filter(
              (e) => e.file_asset_id !== null || e.directory_path !== null
            ).length,
            totalBytes: editions.reduce(
              (sum, e) => sum + Number(e.size_bytes ?? e.directory_size_bytes ?? 0),
              0
            ),
          };
        })
      );
      return {
        games,
        total: selected.length,
        platforms: (
          await db.selectFrom("game_platforms").select(["id", "name"]).orderBy("name").execute()
        ).map((p) => ({
          ...p,
          count: platformCounts.get(p.id) ?? 0,
        })),
        offset,
        limit,
      };
    }
  );
  app.get(
    "/games/:id",
    { schema: { tags: ["games"], params: getGamesByIdParamsSchema } },
    async (req) => {
      const scope = await currentVideoComparisonScope(req, db);
      const { id } = req.params as { id: string };
      const row = await db
        .selectFrom("games as g")
        .innerJoin("game_platforms as p", "p.id", "g.platform_id")
        .select([
          "g.identity_id as id",
          "g.title",
          "g.monitored",
          "p.id as platformId",
          "p.name as platform",
        ])
        .select(libraryDiskSizeSql("game", "g.identity_id").as("sizeBytes"))
        .where("g.identity_id", "=", id)
        .executeTakeFirst();
      if (!row)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.game_not_found_96ba641b93"),
          404
        );
      const editions = await db
        .selectFrom("game_editions as e")
        .leftJoin("file_assets as f", "f.id", "e.file_asset_id")
        .select([
          "e.id",
          "e.region",
          "e.revision",
          "e.disc_number",
          "e.directory_path",
          "e.directory_size_bytes",
          "e.file_asset_id",
          "f.path",
          "f.size_bytes",
          "f.missing_since",
        ])
        .where("e.game_identity_id", "=", id)
        .orderBy("e.id")
        .execute();
      const covers = await gameCoverUrls(db, [id]);
      // OM097: description, genre, developer and year from the reviewed IGDB match, if any.
      const info = await db
        .selectFrom("metadata_fields")
        .select("value")
        .where("identity_id", "=", id)
        .where("field", "=", "igdbInfo")
        .executeTakeFirst();
      const screenshots = (await gameScreenshotSources(db, id)).flatMap(imageId => {
        const thumbnailUrl = searchArtworkUrl(db, `https://images.igdb.com/igdb/image/upload/t_screenshot_med/${imageId}.jpg`);
        const fullUrl = searchArtworkUrl(db, `https://images.igdb.com/igdb/image/upload/t_1080p/${imageId}.jpg`);
        return thumbnailUrl && fullUrl ? [{ thumbnailUrl, fullUrl }] : [];
      });
      const result = {
        playtime: gamePlaytimeForCanonicalGame(row.id),
        screenshots,
        activity: await detailActivity(db, [`game:${id}`]),
        info: parseIgdbGameInfo(info?.value),
        game: {
          ...row,
          // AU-J01: readable title next to the stored file-name title
          displayTitle: parseGameName(row.title).title,
          sizeBytes: row.sizeBytes === null ? null : Number(row.sizeBytes),
          monitored: Boolean(row.monitored),
          posterUrl: covers.get(id) ?? null,
        },
        editions: editions.map((e) => ({
          id: e.id,
          region: e.region,
          revision: e.revision,
          discNumber: e.disc_number,
          part: partOf(e.path ?? null),
          path: e.path ?? e.directory_path,
          kind: e.directory_path ? "directory" : "file",
          sizeBytes:
            (e.file_asset_id !== null && e.directory_path !== null) || e.directory_path === ""
              ? null
              : e.missing_since || (e.file_asset_id && !e.path)
                ? 0
                : (e.size_bytes ?? e.directory_size_bytes) !== null &&
                    Number(e.size_bytes ?? e.directory_size_bytes) >= 0
                  ? Number(e.size_bytes ?? e.directory_size_bytes)
                  : null,
          missing: e.directory_path
            ? null
            : Boolean(e.missing_since || (e.file_asset_id && !e.path)),
          availability: e.missing_since || (e.file_asset_id && !e.path) ? "missing" : "observed",
        })),
      };
      if ((await currentVideoComparisonScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current game read authority changed", 403);
      return result;
    }
  );
}
