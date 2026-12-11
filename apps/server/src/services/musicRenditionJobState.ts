import { z } from "zod";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { musicRenditionJobStateSchema } from "@mediarr/contracts";
import { musicRenditionAcquisitionPayload } from "./musicRenditionAcquisition.js";

const resultSchema = z
  .object({
    status: z.enum([
      "fulfilled",
      "partial",
      "no-winner",
      "degraded",
      "unconfigured",
      "failed",
      "blocked",
    ]),
    reason: z.string().max(4096).nullable(),
    winnerUsername: z.string().max(256).nullable(),
    fulfilledTracks: z.number().int().min(0).max(10_000),
  })
  .strict();
const suppressedSchema = z
  .object({ suppressed: z.literal(true), skipped: z.string().max(4096) })
  .strict();
const bounded = (db: Db, column: "payload" | "result") => {
  const bytes = isPostgresDb(db)
    ? sql<number>`octet_length(${sql.ref(column)})`
    : sql<number>`length(cast(${sql.ref(column)} as blob))`;
  return sql<string | null>`case when ${bytes} <= 4096 then ${sql.ref(column)} else null end`.as(
    column
  );
};

/** Historical job feedback only: no authority, availability or current physical-completion claim. */
export async function readMusicRenditionJobState(
  db: Db,
  target: {
    albumIdentityId: string;
    editionId: string;
    representationId: string;
  },
  totalTracks: number
) {
  const resourceRef = `music-rendition:${target.representationId}`;
  const row = await db
    .selectFrom("jobs")
    .select(["id", "status", "idempotency_key", "cancel_requested", "lease_expires_at"])
    .select(bounded(db, "payload"))
    .select(bounded(db, "result"))
    .where("type", "=", "music.rendition.acquire")
    .where("resource_ref", "=", resourceRef)
    .orderBy("queued_at", "desc")
    .orderBy("id", "desc")
    .limit(1)
    .executeTakeFirst();
  if (!row || !z.string().uuid().safeParse(row.id).success) return undefined;
  const held = () => ({
    id: row.id,
    status: "needs_review" as const,
    outcome: null,
    fulfilledTracks: null,
  });
  try {
    if (!row.payload || row.idempotency_key !== resourceRef) return held();
    const payload = musicRenditionAcquisitionPayload.parse(JSON.parse(row.payload));
    if (
      payload.target.albumIdentityId !== target.albumIdentityId ||
      payload.target.editionId !== target.editionId ||
      payload.target.representationId !== target.representationId
    )
      return held();
    if (
      row.status === "running" &&
      (!row.lease_expires_at || !(Date.parse(row.lease_expires_at) > Date.now()))
    )
      return held();
    const status =
      row.cancel_requested === 1 && ["queued", "running"].includes(row.status)
        ? "cancelling"
        : row.status;
    if (status !== "succeeded")
      return musicRenditionJobStateSchema.parse({
        id: row.id,
        status,
        outcome: null,
        fulfilledTracks: null,
      });
    if (!row.result) return held();
    const raw: unknown = JSON.parse(row.result);
    if (suppressedSchema.safeParse(raw).success)
      return {
        id: row.id,
        status: "succeeded" as const,
        outcome: "suppressed" as const,
        fulfilledTracks: null,
      };
    const result = resultSchema.parse(raw);
    if (
      result.fulfilledTracks > totalTracks ||
      (result.status === "fulfilled" && result.fulfilledTracks !== totalTracks)
    )
      return held();
    return {
      id: row.id,
      status: "succeeded" as const,
      outcome: result.status,
      fulfilledTracks: result.fulfilledTracks,
    };
  } catch {
    return held();
  }
}
