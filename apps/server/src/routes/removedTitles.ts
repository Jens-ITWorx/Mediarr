import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { WAVE1_ROUTE_AUTHORIZATION, authorizeAction } from "../plugins/auth.js";

/**
 * SN062: a detail address whose title is gone explains itself — when it was removed, by whom and
 * why — from Mediarr's own deletion tombstones. Read-only. Only public library kinds are answered
 * (private Adult items never appear here), and a title Mediarr has no record for says so instead
 * of guessing.
 */
export const REMOVED_TITLE_REF =
  /^(movie|series|episode|book-work|audiobook-edition|artist|album|comic|game|podcast|periodical):[0-9a-f-]{36}$/i;
const querySchema = z.object({ ref: z.string().regex(REMOVED_TITLE_REF) });

export interface RemovedTitle {
  ref: string;
  removed: {
    title: string;
    year: number | null;
    reason: string;
    at: string;
    /** the username of the person who removed it; null when the record names no person */
    by: string | null;
    /** a removal that still keeps lists from adding it back */
    blocksReacquire: boolean;
  } | null;
}

export async function lookupRemovedTitle(db: Db, ref: string): Promise<RemovedTitle> {
  const normalized = ref.toLowerCase();
  const id = normalized.slice(normalized.indexOf(":") + 1);
  const row = await db
    .selectFrom("deletion_tombstones")
    .leftJoin("users", "users.id", "deletion_tombstones.created_by")
    .select([
      "deletion_tombstones.title",
      "deletion_tombstones.year",
      "deletion_tombstones.reason",
      "deletion_tombstones.created_at",
      "deletion_tombstones.blocks_reacquire",
      "deletion_tombstones.resource_ref",
      "users.username",
    ])
    .where((eb) =>
      eb.or([
        eb("deletion_tombstones.resource_ref", "=", normalized),
        eb("deletion_tombstones.identity_id", "=", id),
      ])
    )
    .orderBy("deletion_tombstones.created_at", "desc")
    .limit(1)
    .executeTakeFirst();
  // a tombstone found through the identity alone must still be of a public kind
  if (!row || (row.resource_ref && /^adult-/i.test(row.resource_ref))) return { ref: normalized, removed: null };
  return {
    ref: normalized,
    removed: {
      title: row.title,
      year: row.year,
      reason: row.reason,
      at: row.created_at,
      by: row.username ?? null,
      blocksReacquire: row.blocks_reacquire === 1,
    },
  };
}

export function registerRemovedTitleRoutes(app: FastifyInstance, db: Db): void {
  app.get("/library/removed", { schema: { querystring: querySchema, tags: ["library"] } }, async (req) => {
    authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.interactiveSearch.read);
    return lookupRemovedTitle(db, (req.query as z.infer<typeof querySchema>).ref);
  });
}
