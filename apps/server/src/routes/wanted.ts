import { projectTraktWatchlistSources } from "../services/traktWatchlist.js";
import {
  requestSchema_54b3db798a,
  requestSchema_7eba37493a,
  requestSchema_859ac76604,
} from "@mediarr/contracts/requests/wanted";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { listWanted, WANTED_DOMAINS, WANTED_SORTS } from "../services/wanted.js";
import { activeTransfersByRef } from "../services/activeTransfers.js";
import { qualitySummary } from "../services/libraryQualitySummary.js";
export function registerWantedRoutes(app: FastifyInstance, db: Db): void {
  /**
   * SN009: the Start quality card, read only when asked for. Bounded and cached server-side
   * (see libraryQualitySummary.ts); `refresh=1` recomputes. Read-only, no database writes.
   */
  const qualityQuery = z.object({ refresh: z.enum(["0", "1"]).optional() }).strict();
  app.get("/library/quality-summary", { schema: { tags: ["library"], querystring: qualityQuery } }, async (request) => {
    const { refresh } = qualityQuery.parse(request.query);
    return qualitySummary(db, { refresh: refresh === "1" });
  });

  const query = z
    .object({
      state: requestSchema_54b3db798a,
      domain: z.enum(WANTED_DOMAINS).optional(),
      q: requestSchema_859ac76604,
      cursor: requestSchema_7eba37493a,
      limit: z.coerce.number().int().min(1).max(100).default(50),
      // FS117: longest-missing order (Missing state only; ignored for cutoff, echoed as `sort`)
      sort: z.enum(WANTED_SORTS).optional(),
    })
    .strict();
  app.get("/wanted", { schema: { tags: ["library"], querystring: query } }, async (request) => {
    const result = await listWanted(db, query.parse(request.query));
    const sources = await projectTraktWatchlistSources(db, result.items.flatMap(item => item.searchTitlesTarget ? [item.searchTitlesTarget] : []));
    // FS119 — an item that is already downloading says so instead of "file missing"
    const transfers = await activeTransfersByRef(
      db,
      result.items.flatMap((item) => (item.resourceRef ? [item.resourceRef] : []))
    );
    // VI082: when the automatic search round runs next and when it last ran
    const round = await db
      .selectFrom("job_schedules")
      .select(["next_run_at", "last_enqueued_at", "enabled"])
      .where("name", "=", "hunt-tick")
      .executeTakeFirst();
    // FS124: which campaign the next round serves and how many titles it searches at most — the
    // same fairness order hunt.tick uses (least recently serviced active campaign first)
    const campaign = round
      ? await db
          .selectFrom("campaigns")
          .select(["name", "type", "batch_size"])
          .where("state", "=", "active")
          .orderBy((eb) => eb.fn.coalesce("last_serviced_at", eb.val("0000")), "asc")
          .limit(1)
          .executeTakeFirst()
      : undefined;
    return {
      ...result,
      searchRound: round
        ? {
            nextAt: round.enabled === 1 ? round.next_run_at : null,
            lastAt: round.last_enqueued_at,
            campaign: campaign
              ? { name: campaign.name, type: campaign.type, batchSize: campaign.batch_size }
              : null,
          }
        : null,
      items: result.items.map((item) => ({
        ...item,
        sources: item.searchTitlesTarget ? sources.get(`${item.searchTitlesTarget.kind}:${item.searchTitlesTarget.id}`) ?? [] : [],
        activeTransfer: item.resourceRef ? (transfers.get(item.resourceRef) ?? null) : null,
      })),
    };
  });
}
