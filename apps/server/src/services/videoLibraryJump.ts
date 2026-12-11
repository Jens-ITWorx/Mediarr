import { isPostgresDb, sql, type Db } from "@mediarr/database";
import type { VideoLibraryJumpIndex, VideoLibraryJumpResult } from "@mediarr/contracts/requests/library";

const WS = "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

function safeInt(value: unknown): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("Unsafe jump aggregate value");
  return parsed;
}

export type JumpKind = "letter" | "decade";

export async function readVideoLibraryJumpIndex(
  db: Db,
  source: ReturnType<typeof sql>,
  kind: JumpKind,
  sort: "title" | "year",
  order: "asc" | "desc",
): Promise<VideoLibraryJumpIndex> {
  if ((kind === "letter") !== (sort === "title")) return { state: "unsupported", sort, order };

  const direction = order === "asc" ? "asc" : "desc";
  // Keep this byte-for-byte equivalent in ordering semantics to the listing query:
  // primary sort direction, then ascending title, then ascending identity.
  const ordinalSort = sort === "title"
    ? sql`v.sort_title ${sql.raw(direction)}, v.sort_title asc, v.identity_id asc`
    : sql`v.year ${sql.raw(direction)}, v.sort_title asc, v.identity_id asc`;
  const postgres = isPostgresDb(db);
  const yearText = postgres ? sql`v.year::text`
    // SQLite binds JavaScript numbers as REAL even for a whole year. Preserve those numeric
    // values while keeping textual decimals/exponents distinct from integer year evidence.
    : sql`case when typeof(v.year) in ('integer', 'real') and cast(v.year as integer) = v.year
      then cast(cast(v.year as integer) as text) else cast(v.year as text) end`;
  const integerYear = postgres
    ? sql`${yearText} ~ '^-?[0-9]+$'`
    : sql`((${yearText} <> '' and ${yearText} not glob '*[^0-9]*') or
      (substr(${yearText}, 1, 1) = '-' and length(${yearText}) > 1 and substr(${yearText}, 2) not glob '*[^0-9]*'))`;
  const normalizedYear = sql`ltrim(${yearText}, '0')`;
  // Source projections may expose a TEXT year (including UNION parameters). Only a proven
  // four-digit supported year reaches the cast; invalid/oversized input cannot throw or overflow.
  const decade = sql`case when ${yearText} is null or not (${integerYear}) then 'unknown'
    when length(${normalizedYear}) = 4 and ${normalizedYear} between '1800' and '2199'
      then cast(cast(cast(${normalizedYear} as integer) / 10 as integer) * 10 as text)
    else 'other' end`;
  const classify = kind === "letter"
    ? postgres
      ? sql`case when v.sort_title is null or btrim(v.sort_title, ${WS}) = '' then 'unknown' when substring(v.sort_title from 1 for 1) ~ '^[A-Za-z]$' then upper(substring(v.sort_title from 1 for 1)) when substring(v.sort_title from 1 for 1) ~ '^[0-9]$' then '0-9' else 'other' end`
      : sql`case when v.sort_title is null or trim(v.sort_title, ${WS}) = '' then 'unknown' when substr(v.sort_title, 1, 1) glob '[A-Za-z]' then upper(substr(v.sort_title, 1, 1)) when substr(v.sort_title, 1, 1) glob '[0-9]' then '0-9' else 'other' end`
    : decade;

  const result = await sql<{ token: string; count: number | string; first_offset: number | string; target_id: string; total: number | string }>`
    with ranked as (
      select v.identity_id, ${classify} as token,
        row_number() over (order by ${ordinalSort}) - 1 as ordinal
      from (${source}) v
    ), groups as (
      select token, count(*) as count, min(ordinal) as first_offset
      from ranked group by token
    ), targets as (
      select token, identity_id, row_number() over (partition by token order by ordinal) as rn
      from ranked
    )
    select g.token, g.count, g.first_offset, t.identity_id as target_id,
      (select count(*) from ranked) as total
    from groups g join targets t on t.token = g.token and t.rn = 1
    order by g.first_offset
  `.execute(db);

  const rows = result.rows;
  const total = rows.length
    ? safeInt(rows[0]!.total)
    : 0;
  const buckets = rows.map((row) => ({
    token: row.token,
    count: safeInt(row.count),
    firstOffset: safeInt(row.first_offset),
    targetId: row.target_id,
  }));
  const bucketTotal = buckets.reduce((sum, bucket) => sum + bucket.count, 0);
  if (buckets.length > 64 || !Number.isSafeInteger(bucketTotal) || bucketTotal !== total) {
    throw new Error("Invalid jump aggregate result");
  }
  return { state: "ready", kind, sort, order, total, buckets, complete: true };
}

export function resolveVideoLibraryJump(
  index: VideoLibraryJumpIndex | undefined,
  kind: JumpKind,
  token: string,
  limit: number,
): VideoLibraryJumpResult {
  if (!index || index.state !== "ready" || index.kind !== kind) {
    return { state: "unsupported", kind, token, offset: 0, firstOffset: null, targetId: null, count: null };
  }
  const bucket = index.buckets.find((entry) => entry.token === token);
  if (!bucket) return { state: "unavailable", kind, token, offset: 0, firstOffset: null, targetId: null, count: 0 };
  return {
    state: "positioned",
    kind,
    token,
    offset: Math.floor(bucket.firstOffset / limit) * limit,
    firstOffset: bucket.firstOffset,
    targetId: bucket.targetId,
    count: bucket.count,
  };
}
