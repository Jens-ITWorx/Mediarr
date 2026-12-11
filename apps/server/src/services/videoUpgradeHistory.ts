import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError, ErrorCode, videoReplacementBindingSchema, videoUpgradeHistoryEntrySchema, videoUpgradeHistoryPageSchema, videoRecentUpgradesPageSchema, type ActivityItem, type VideoReplacementBinding, type VideoUpgradeHistoryEntry, type VideoUpgradeHistoryPage, type VideoRecentUpgradesPage } from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { projectVideoLibraryCards } from "./videoLibraryCards.js";
import type { VideoUpgradeHistoryCursor } from "./videoUpgradeHistoryCursor.js";

export interface VideoHistoryReadScope { key: string; adult: boolean }
const TTL = 30 * 60_000;
const cursorSchema = z.object({ version: z.literal(1), binding: z.string().regex(/^[a-f0-9]{64}$/), asOf: z.string().datetime(), watermark: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), at: z.string().datetime(), id: z.string().uuid(), parentId: z.string().uuid() }).strict();
type Cursor = z.infer<typeof cursorSchema>;
interface HistoryRow { id: string; kind: "movie" | "series"; parent_id: string; item_id: string; edition_id: string | null; slot_key: string; completed_at: string; completion: string; preimage: string; season_number: number | null; episode_number: number | null; episode_title: string | null }
function invalidCursor(): never { throw new AppError(ErrorCode.VALIDATION_FAILED, "The upgrade-history paging window is invalid or expired. Restart the list.", 400, { reason: "CURSOR_INVALID" }); }
const bindingOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function parseCursor(raw: string | undefined, codec: VideoUpgradeHistoryCursor, binding: string, now: Date): Cursor | null {
  if (!raw) return null;
  try { const value = cursorSchema.parse(codec.open(raw)); if (value.binding !== binding || Date.parse(value.asOf) > now.getTime() || now.getTime() - Date.parse(value.asOf) > TTL) return invalidCursor(); return value; } catch { return invalidCursor(); }
}
async function watermark(db: Db): Promise<number> {
  const row = await db.selectFrom("video_upgrade_admissions").select("sequence_value").where("grab_id", "=", "@video-history-sequence").where("record_kind", "=", "sequence").executeTakeFirst();
  const value = Number(row?.sequence_value);
  if (!row || !/^\d+$/.test(row.sequence_value ?? "") || !Number.isSafeInteger(value) || value < 0) throw new AppError(ErrorCode.CONFLICT, "Recorded upgrade history is unavailable", 409);
  return value;
}

/** SQL filters private correlations AND capture-time/current shared-asset privacy before paging. */
function visibleProof(db: Db, adult: boolean) {
  if (adult) return sql<boolean>`true`;
  const preimage = isPostgresDb(db)
    ? sql`case when length(h.preimage)<=262144 and pg_input_is_valid(h.preimage,'jsonb') and h.preimage is json with unique keys then cast(h.preimage as jsonb) else '{}'::jsonb end`
    : sql`case when length(h.preimage)<=262144 and json_valid(h.preimage) then h.preimage else '{}' end`;
  const completion = isPostgresDb(db)
    ? sql`case when length(h.completion)<=65536 and pg_input_is_valid(h.completion,'jsonb') and h.completion is json with unique keys then cast(h.completion as jsonb) else '{}'::jsonb end`
    : sql`case when length(h.completion)<=65536 and json_valid(h.completion) then h.completion else '{}' end`;
  const assets = isPostgresDb(db)
    ? sql`select old.value->>'id' id from jsonb_array_elements(case when jsonb_typeof(${preimage}->'old')='array' then ${preimage}->'old' else '[]'::jsonb end) old(value) union select ${completion}->>'newAssetId'`
    : sql`select case when old.type='object' then json_extract(old.value,'$.id') else null end id from json_each(case when json_type(${preimage},'$.old')='array' then json_extract(${preimage},'$.old') else '[]' end) old union select json_extract(${completion},'$.newAssetId')`;
  const coherent = isPostgresDb(db)
    ? sql`jsonb_typeof(${preimage}->'old')='array'`
    : sql`json_type(${preimage},'$.old')='array' and not exists(select 1 from json_tree(${preimage}) node where node.key is not null group by node.parent,node.key having count(*)>1) and not exists(select 1 from json_tree(${completion}) node where node.key is not null group by node.parent,node.key having count(*)>1)`;
  return sql<boolean>`h.private_scope is null and ${coherent} and not exists(select 1 from privacy_correlations pc where pc.correlation_id=a.correlation_id) and not exists(select 1 from adult_scenes private_file where private_file.file_asset_id in (${assets}))`;
}
const currentOwner = sql<boolean>`((h.kind='movie' and h.item_id=h.parent_id and exists(select 1 from movies m where m.identity_id=h.parent_id)) or (h.kind='series' and exists(select 1 from episodes owner join series p on p.identity_id=owner.series_identity_id where owner.identity_id=h.item_id and owner.series_identity_id=h.parent_id)))`;
const projection = sql`h.id,h.kind,h.parent_id,h.item_id,h.edition_id,h.slot_key,h.completed_at,h.completion,case when length(h.preimage)<=262144 then h.preimage else '{}' end preimage,e.season_number,e.episode_number,e.title episode_title`;
/** Legacy/malformed capture stays unknown; never reconstruct filenames from mutable current assets. */
function replacementBinding(preimage: string, completion: string): VideoReplacementBinding {
  try {
    const before = JSON.parse(preimage) as { version?: unknown; oldSetComplete?: unknown; targetFileName?: unknown; old?: { id: unknown; fileName?: unknown; quality?: unknown }[] };
    const after = JSON.parse(completion) as { version?: unknown; verification?: unknown; newAssetId?: unknown; replacement?: unknown };
    const binding = videoReplacementBindingSchema.safeParse(after.replacement);
    if (!binding.success || binding.data.status !== "recorded" || after.version !== 1 || after.verification !== "journal-recorded" || before.version !== 1 || before.oldSetComplete !== true || !Array.isArray(before.old) ||
        after.newAssetId !== binding.data.newFile.assetId || before.targetFileName !== binding.data.newFile.fileName || before.old.length !== binding.data.oldFiles.length ||
        !binding.data.oldFiles.every(file => before.old!.some(old => old.id === file.assetId && old.fileName === file.fileName && old.quality === file.quality))) return { status: "unknown" };
    return binding.data;
  } catch { return { status: "unknown" }; }
}
function entry(row: HistoryRow): VideoUpgradeHistoryEntry {
  let value: unknown; try { value = JSON.parse(row.completion); } catch { throw new AppError(ErrorCode.CONFLICT, "Recorded upgrade evidence is malformed", 409); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AppError(ErrorCode.CONFLICT, "Recorded upgrade evidence is malformed", 409);
  const facts = value as { outcome?: unknown; reason?: unknown; before?: unknown; after?: unknown; policyDigest?: unknown; verification?: unknown };
  const parsed = videoUpgradeHistoryEntrySchema.safeParse({ id: row.id, kind: row.kind, parentId: row.parent_id, itemId: row.item_id, editionId: row.edition_id, slot: row.slot_key, episode: row.kind === "series" ? { id: row.item_id, seasonNumber: row.season_number, episodeNumber: row.episode_number, title: row.episode_title } : null, recordedAt: row.completed_at, outcome: facts.outcome, reason: facts.reason, before: facts.before, after: facts.after, policyDigest: facts.policyDigest, verification: facts.verification, replacement: replacementBinding(row.preimage, row.completion) });
  if (!parsed.success) throw new AppError(ErrorCode.CONFLICT, "Recorded upgrade evidence is malformed", 409);
  return parsed.data;
}
const before = (cursor: Cursor | null, recent: boolean) => cursor ? recent
  ? sql`and (h.completed_at<${cursor.at} or (h.completed_at=${cursor.at} and h.parent_id<${cursor.parentId}))`
  : sql`and (h.completed_at<${cursor.at} or (h.completed_at=${cursor.at} and h.id<${cursor.id}))` : sql``;
async function requireSubject(db: Db, kind: "movie" | "series", id: string): Promise<void> {
  const row = kind === "movie" ? await db.selectFrom("movies").select("identity_id").where("identity_id", "=", id).executeTakeFirst() : await db.selectFrom("series").select("identity_id").where("identity_id", "=", id).executeTakeFirst();
  if (!row) throw new AppError(ErrorCode.NOT_FOUND, "Video title not found", 404);
}

export async function readVideoUpgradeHistory(db: Db, input: { kind: "movie" | "series"; id: string; cursor?: string; limit?: number }, scope: VideoHistoryReadScope, codec: VideoUpgradeHistoryCursor, signal?: AbortSignal, now = new Date()): Promise<VideoUpgradeHistoryPage> {
  signal?.throwIfAborted();
  if (!db.isTransaction) { const tx = db.transaction(); return (isPostgresDb(db) ? tx.setIsolationLevel("repeatable read") : tx).execute(trx => readVideoUpgradeHistory(trx, input, scope, codec, signal, now)); }
  const limit = Math.min(25, Math.max(1, input.limit ?? 25)), binding = bindingOf(["history", input.kind, input.id, limit, scope.key]), cursor = parseCursor(input.cursor, codec, binding, now), asOf = cursor?.asOf ?? now.toISOString(), mark = cursor?.watermark ?? await watermark(db);
  await requireSubject(db, input.kind, input.id); signal?.throwIfAborted();
  const rows = (await sql<HistoryRow>`select ${projection} from video_upgrade_history h join video_upgrade_admissions a on a.grab_id=h.grab_id and a.record_kind='admission' left join episodes e on h.kind='series' and e.identity_id=h.item_id where h.entry_kind='replacement' and h.state='completed' and h.kind=${input.kind} and h.parent_id=${input.id} and h.commit_sequence<=${mark} and h.completed_at<=${asOf} and length(h.completion)<=65536 and ${currentOwner} and ${visibleProof(db, scope.adult)} ${before(cursor, false)} order by h.completed_at desc,h.id desc limit ${limit + 1}`.execute(db)).rows;
  signal?.throwIfAborted();
  const selected = rows.slice(0, limit), entries = selected.map(entry), last = selected[selected.length - 1], nextCursor = rows.length > limit && last ? codec.seal({ version: 1, binding, asOf, watermark: mark, at: last.completed_at, id: last.id, parentId: last.parent_id }) : null;
  return videoUpgradeHistoryPageSchema.parse({ kind: input.kind, id: input.id, cursor: input.cursor ?? null, nextCursor, complete: nextCursor === null, coverage: "captured-records-only", entries });
}

export async function readRecentVideoUpgrades(db: Db, input: { kind: "movie" | "series"; q?: string; days?: number; cursor?: string; limit?: number }, scope: VideoHistoryReadScope, codec: VideoUpgradeHistoryCursor, signal?: AbortSignal, now = new Date()): Promise<VideoRecentUpgradesPage> {
  signal?.throwIfAborted();
  if (!db.isTransaction) { const tx = db.transaction(); return (isPostgresDb(db) ? tx.setIsolationLevel("repeatable read") : tx).execute(trx => readRecentVideoUpgrades(trx, input, scope, codec, signal, now)); }
  const q = (input.q ?? "").trim(), days = input.days ?? 7, limit = Math.min(25, Math.max(1, input.limit ?? 25));
  const binding = bindingOf(["recent", input.kind, q, days, limit, scope.key]), cursor = parseCursor(input.cursor, codec, binding, now), asOf = cursor?.asOf ?? now.toISOString(), mark = cursor?.watermark ?? await watermark(db), since = new Date(Date.parse(asOf) - days * 86_400_000).toISOString();
  const titleSource = input.kind === "movie" ? sql`movies` : sql`series`, pattern = `%${q.toLowerCase().replace(/[!%_]/g, value => `!${value}`)}%`;
  const rows = (await sql<HistoryRow & { title: string; year: number | null; monitored: number }>`with eligible as (
    select h.id,h.parent_id,h.completed_at,row_number() over(partition by h.parent_id order by h.completed_at desc,h.id desc) parent_rank
    from video_upgrade_history h join video_upgrade_admissions a on a.grab_id=h.grab_id and a.record_kind='admission'
    where h.entry_kind='replacement' and h.state='completed' and h.verdict='upgraded' and h.kind=${input.kind} and h.commit_sequence<=${mark} and h.completed_at>=${since} and h.completed_at<=${asOf} and length(h.completion)<=65536 and ${currentOwner} and ${visibleProof(db, scope.adult)} and exists(select 1 from ${titleSource} filtered where filtered.identity_id=h.parent_id and lower(filtered.title) like ${pattern} escape '!')
  ) select ${projection},p.title,p.year,p.monitored from eligible latest join video_upgrade_history h on h.id=latest.id join ${titleSource} p on p.identity_id=h.parent_id left join episodes e on h.kind='series' and e.identity_id=h.item_id where latest.parent_rank=1 and lower(p.title) like ${pattern} escape '!' ${before(cursor, true)} order by h.completed_at desc,h.parent_id desc limit ${limit + 1}`.execute(db)).rows;
  signal?.throwIfAborted();
  const selected = rows.slice(0, limit), cards = await projectVideoLibraryCards(db, selected.map(row => ({ identity_id: row.parent_id, title: row.title, year: row.year, monitored: row.monitored })));
  signal?.throwIfAborted();
  const items = selected.map((row, index) => ({ card: cards[index]!, latestUpgrade: entry(row) }));
  if (items.some(item => item.latestUpgrade.outcome !== "upgraded")) throw new AppError(ErrorCode.CONFLICT, "Recorded upgrade proof no longer matches its classification", 409);
  const last = selected[selected.length - 1], nextCursor = rows.length > limit && last ? codec.seal({ version: 1, binding, asOf, watermark: mark, at: last.completed_at, id: last.id, parentId: last.parent_id }) : null;
  return videoRecentUpgradesPageSchema.parse({ kind: input.kind, q, window: { since, asOf }, cursor: input.cursor ?? null, nextCursor, complete: nextCursor === null, coverage: "captured-records-only", items });
}

/** Recheck returned entries outside the snapshot immediately before API exposure. No stale private read. */
export async function assertVideoUpgradeEntriesVisible(db: Db, ids: string[], scope: VideoHistoryReadScope): Promise<void> {
  if (!ids.length) return;
  const rows = await sql<{ id: string }>`select h.id from video_upgrade_history h join video_upgrade_admissions a on a.grab_id=h.grab_id and a.record_kind='admission' where h.id in (${sql.join(ids)}) and h.state='completed' and ${currentOwner} and ${visibleProof(db, scope.adult)}`.execute(db);
  if (new Set(rows.rows.map(row => row.id)).size !== new Set(ids).size) throw new AppError(ErrorCode.FORBIDDEN, "Upgrade-history read scope changed", 403);
}

/** Bounded Activity/MediaHistory enrichment; never treats a partial pack as its complete replacement. */
export async function readVideoReplacementHistory(db: Db, grabIds: readonly string[], adult: boolean) {
  type Summary = NonNullable<ActivityItem["replacementHistory"]>;
  const ids = [...new Set(grabIds)].slice(0, 100), result = new Map<string, Summary>(ids.map(id => [id, { status: "unknown" }]));
  if (!ids.length) return result;
  const rows = await sql<{ id: string; grab_id: string; preimage: string; completion: string; total: number | string; visible: number | boolean }>`with ranked as (
    select h.id,h.grab_id,case when length(h.preimage)<=262144 then h.preimage else '{}' end preimage,
      case when length(h.completion)<=65536 then h.completion else '{}' end completion,
      count(*) over(partition by h.grab_id) total,row_number() over(partition by h.grab_id order by h.id) position,
      case when ${currentOwner} and ${visibleProof(db, adult)} then 1 else 0 end visible
    from video_upgrade_history h join video_upgrade_admissions a on a.grab_id=h.grab_id and a.record_kind='admission'
    where h.grab_id in (${sql.join(ids)}) and h.entry_kind='replacement' and h.state='completed'
  ) select id,grab_id,preimage,completion,total,visible from ranked where position<=25 order by grab_id,id`.execute(db);
  const grouped = new Map<string, typeof rows.rows>();
  for (const row of rows.rows) { const group = grouped.get(row.grab_id) ?? []; group.push(row); grouped.set(row.grab_id, group); }
  const visibleIds: string[] = [];
  for (const [grabId, records] of grouped) {
    if (records.some(row => Number(row.total) > 25 || !(row.visible === 1 || row.visible === true))) continue;
    const entries = records.map(row => ({ historyId: row.id, binding: replacementBinding(row.preimage, row.completion) }));
    // One unavailable binding means the exact old/new set for this Activity row is unknown.
    if (entries.some(entry => entry.binding.status === "unknown")) continue;
    result.set(grabId, { status: "recorded", entries }); visibleIds.push(...records.map(row => row.id));
  }
  try { await assertVideoUpgradeEntriesVisible(db, visibleIds, { key: "activity", adult }); }
  catch (error) {
    if (!(error instanceof AppError) || error.statusCode !== 403) throw error;
    for (const id of ids) result.set(id, { status: "unknown" });
  }
  return result;
}
