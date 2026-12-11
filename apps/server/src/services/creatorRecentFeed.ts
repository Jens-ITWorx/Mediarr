import { createHash } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { CREATOR_RECENT_CURSOR_TTL_MS, creatorRecentQuerySchema, creatorRecentResponseSchema, type CreatorRecentItem } from "@mediarr/contracts/requests/creator-recent";
import { nowIso, sql, type Db } from "@mediarr/database";
import { artworkPresence } from "../routes/artwork.js";
import { freshPrivacyScope } from "./adultScope.js";
import { SESSION_COOKIE } from "./sessions.js";

const cursorSchema = z.strictObject({ version: z.literal(1), scope: z.string().length(64), limit: z.number().int().min(1).max(50), startedAt: z.iso.datetime(), date: z.iso.datetime().nullable(), id: z.string().uuid() });
function invalidCursor(): never {
  throw new AppError(ErrorCode.VALIDATION_FAILED, "The recent-media paging window is invalid or expired. Refresh the timeline.", 400, { reason: "CURSOR_INVALID" });
}

/** The only accepted publication shapes are canonical UTC timestamps and date-only values.
 * Calendar checks run after digit checks, so corrupt text can never reach a PostgreSQL integer cast.
 * Unknown/corrupt dates stay reachable in the final identity-ordered group. No full catalog fetch.
 */
export function creatorPublicationSortSql() {
  const raw = sql<string>`media.published_at`;
  const date = sql<string>`(case when length(${raw}) = 10 then ${raw} || 'T00:00:00.000Z' else ${raw} end)`;
  const digits = [1,2,3,4,6,7,9,10,12,13,15,16,18,19,21,22,23].map(position => sql<boolean>`substr(${date}, ${sql.lit(position)}, 1) between '0' and '9'`);
  const year = sql<number>`cast(substr(${date}, 1, 4) as integer)`;
  const maxDay = sql<number>`case when substr(${date}, 6, 2) in ('04','06','09','11') then 30 when substr(${date}, 6, 2) = '02' then case when (${year} % 400 = 0 or (${year} % 4 = 0 and ${year} % 100 <> 0)) then 29 else 28 end else 31 end`;
  return sql<string | null>`case when length(${date}) = 24 and ${sql.join(digits, sql` and `)}
    and substr(${date},5,1) = '-' and substr(${date},8,1) = '-' and substr(${date},11,1) = 'T'
    and substr(${date},14,1) = ':' and substr(${date},17,1) = ':' and substr(${date},20,1) = '.' and substr(${date},24,1) = 'Z'
    then case when substr(${date},6,2) between '01' and '12' and substr(${date},9,2) between '01' and '31'
      and cast(substr(${date},9,2) as integer) <= ${maxDay}
      and substr(${date},12,2) between '00' and '23' and substr(${date},15,2) between '00' and '59' and substr(${date},18,2) between '00' and '59'
      then ${date} else null end else null end`;
}

/** Pure current-session reads; unlike validateSession this does not update activity or remove sessions. */
export async function currentCreatorReadScope(req: FastifyRequest, db: Db): Promise<string> {
  const actor = req.sessionUser;
  const signed = req.cookies[SESSION_COOKIE];
  const unsigned = signed ? req.unsignCookie(signed) : null;
  const token = unsigned?.valid ? unsigned.value : null;
  const row = actor && token ? await db.selectFrom("sessions").innerJoin("users", "users.id", "sessions.user_id")
    .select(["users.id", "users.role", "users.disabled_at", "sessions.expires_at"])
    .where("sessions.token_hash", "=", createHash("sha256").update(token).digest("hex")).executeTakeFirst() : null;
  if (!actor || !row || row.id !== actor.id || row.role !== actor.role || row.disabled_at !== null || row.expires_at <= nowIso() || req.raw.aborted)
    throw new AppError(ErrorCode.UNAUTHENTICATED, applicationMessage("apiMessage.active_session_is_no_longer_8bc5bd3de1"), 401);
  const privacy = await freshPrivacyScope(req, db);
  return createHash("sha256").update(JSON.stringify([token, actor.id, row.role, privacy.adult])).digest("hex");
}

export function creatorRecentStatus(row: { file_asset_id: string | null; currentFileId: string | null; missingSince: string | null; wanted: number; live_status: string | null }): CreatorRecentItem["status"] {
  if (row.file_asset_id !== null) return row.currentFileId === null || row.missingSince !== null ? "recorded-missing" : "on-disk";
  if (row.wanted === 1) return "wanted";
  if (row.wanted !== 0) return "unknown";
  if (row.live_status === "is_live") return "live";
  if (row.live_status === "is_upcoming") return "upcoming";
  return "discovered";
}

export async function readCreatorRecentFeed(db: Db, query: unknown, currentScope: () => Promise<string>, clock: () => string = nowIso, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const input = creatorRecentQuerySchema.parse(query);
  const scope = await currentScope();
  signal?.throwIfAborted();
  const readAt = clock();
  let cursor: z.infer<typeof cursorSchema> | null = null;
  if (input.cursor) {
    try { cursor = cursorSchema.parse(JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8"))); } catch { invalidCursor(); }
    const age = Date.parse(readAt) - Date.parse(cursor!.startedAt);
    if (cursor!.scope !== scope || cursor!.limit !== input.limit || age < 0 || age > CREATOR_RECENT_CURSOR_TTL_MS) invalidCursor();
  }
  const startedAt = cursor?.startedAt ?? readAt;
  const published = creatorPublicationSortSql();
  let request = db.selectFrom("creator_media as media")
    .innerJoin("creators as creator", "creator.identity_id", "media.creator_identity_id")
    .innerJoin("media_identities as media_identity", "media_identity.id", "media.identity_id")
    .innerJoin("media_identities as creator_identity", "creator_identity.id", "creator.identity_id")
    .leftJoin("file_assets as current_file", "current_file.id", "media.file_asset_id")
    .select(["media.identity_id", "media.title", "media.duration_seconds", "media.content_kind", "media.wanted", "media.live_status", "media.file_asset_id", "creator.identity_id as creatorId", "creator.name as creatorName", "current_file.id as currentFileId", "current_file.missing_since as missingSince"])
    .select(published.as("publication"))
    .where("media_identity.kind", "=", "creator-media").where("creator_identity.kind", "=", "creator")
    .where("media.created_at", "<=", startedAt);
  if (cursor) request = request.where(cursor.date === null
    ? sql<boolean>`${published} is null and media.identity_id > ${cursor.id}`
    : sql<boolean>`(${published} is null or ${published} < ${cursor.date} or (${published} = ${cursor.date} and media.identity_id > ${cursor.id}))`);
  signal?.throwIfAborted();
  const rows = await request.orderBy(sql`case when ${published} is null then 1 else 0 end`).orderBy(published, "desc").orderBy("media.identity_id", "asc").limit(input.limit + 1).execute();
  signal?.throwIfAborted();
  const page = rows.slice(0, input.limit);
  const posters = await artworkPresence(db, page.map(row => row.identity_id), "poster");
  signal?.throwIfAborted();
  if (await currentScope() !== scope) throw new AppError(ErrorCode.UNAUTHENTICATED, applicationMessage("apiMessage.active_session_is_no_longer_8bc5bd3de1"), 401);
  signal?.throwIfAborted();
  const last = page.at(-1);
  return creatorRecentResponseSchema.parse({
    scope: "registered-creators", order: "publication-desc-id-asc-unknown-last", readAt, windowStartedAt: startedAt, pageSize: input.limit,
    items: page.map(row => ({ id: row.identity_id, title: row.title, creator: { id: row.creatorId, name: row.creatorName }, publishedAt: row.publication,
      durationSeconds: typeof row.duration_seconds === "number" && Number.isFinite(row.duration_seconds) && row.duration_seconds >= 0 ? row.duration_seconds : null,
      contentKind: row.content_kind, status: creatorRecentStatus(row), artworkUrl: posters.has(row.identity_id) ? `/api/v1/artwork/poster/${row.identity_id}` : null })),
    nextCursor: rows.length > input.limit && last ? Buffer.from(JSON.stringify({ version: 1, scope, limit: input.limit, startedAt, date: last.publication, id: last.identity_id })).toString("base64url") : null,
  });
}
