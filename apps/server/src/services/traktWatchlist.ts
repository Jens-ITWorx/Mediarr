import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, nowIso, type Db } from "@mediarr/database";
import { IdentityRepository } from "@mediarr/domain";
import { ListSyncEngine } from "@mediarr/metadata";
import { TraktWatchlistNotSentError, type TraktWatchlistPage } from "@mediarr/integrations";
import type { EnqueueOptions, JobContext } from "@mediarr/jobs";
import { materializeListSource } from "./listMaterialization.js";

export interface TraktWatchlistPort {
  current(transaction?: Db): Promise<boolean>;
  commit<T>(write: () => Promise<T>): Promise<T>;
  account(signal?: AbortSignal): Promise<{ accountUuid: string; linkRevision: string }>;
  page(kind: "movie" | "series", page: number, signal?: AbortSignal): Promise<TraktWatchlistPage>;
  add(item: { kind: "movie" | "series"; tmdbId: number; accountUuid: string }, beforeDispatch: () => Promise<void>, signal?: AbortSignal): Promise<{ added: boolean }>;
}
export type TraktWatchlistAccess = (signal?: AbortSignal) => Promise<TraktWatchlistPort | null>;
export type TraktWatchlistEnqueue = (trx: Db, type: string, payload: unknown, options: EnqueueOptions) => Promise<string>;
export interface TraktWatchlistOptions { open: TraktWatchlistAccess; authorize: (trx?: Db) => Promise<void> }
export interface TraktWatchlistSweepOptions extends TraktWatchlistOptions { enqueue: TraktWatchlistEnqueue }
export const traktWatchlistWitnessSchema = z.object({ settingsRevision: z.uuid(), accountUuid: z.string().min(16).max(128), linkRevision: z.string().min(1).max(128) });
export const traktWatchlistSweepSchema = traktWatchlistWitnessSchema.extend({ afterIdentityId: z.uuid().optional() }).strict();
export const traktWatchlistImportSchema = traktWatchlistWitnessSchema.extend({ kind: z.enum(["movie", "series"]) }).strict();
export const traktWatchlistPublishSchema = z.object({ operationId: z.uuid() }).strict();
export const traktWatchlistSaveSchema = z.object({ previewToken: z.uuid().optional(), expectedRevision: z.uuid().nullable(), incomingEnabled: z.boolean(), outgoingEnabled: z.boolean() }).strict()
  .refine(value => !value.incomingEnabled && !value.outgoingEnabled || !!value.previewToken, { message: "Review the current linked account first" });
type Witness = z.infer<typeof traktWatchlistWitnessSchema>;
const INTERNAL_KIND = "trakt-account-watchlist";
function conflict(): never { throw new AppError(ErrorCode.CONFLICT, "The Trakt account or watchlist policy changed; review the current account", 409); }
function unavailable(): never { throw new AppError(ErrorCode.CONFLICT, "Link a current Trakt account before configuring its watchlist", 409); }
async function policy(db: Db, lock = false) {
  let query = db.selectFrom("trakt_watchlist_settings").selectAll().where("id", "=", "linked");
  if (lock && isPostgresDb(db)) query = query.forUpdate().noWait();
  return query.executeTakeFirst();
}
async function actor(db: Db, actorId: string) {
  let query = db.selectFrom("users").select(["id", "role", "disabled_at"]).where("id", "=", actorId);
  if (db.isTransaction && isPostgresDb(db)) query = query.forShare().noWait();
  const row = await query.executeTakeFirst();
  if (!row || row.role !== "admin" || row.disabled_at !== null) throw new AppError(ErrorCode.FORBIDDEN, "Current watchlist administrator is unavailable", 403);
}
const witness = (row: { revision: string; account_uuid: string; link_revision: string }): Witness => ({ settingsRevision: row.revision, accountUuid: row.account_uuid, linkRevision: row.link_revision });
function same(row: Awaited<ReturnType<typeof policy>>, expected: Witness): row is NonNullable<typeof row> {
  return !!row && row.revision === expected.settingsRevision && row.account_uuid === expected.accountUuid && row.link_revision === expected.linkRevision;
}
function sourceSettings(expected: Witness) { return JSON.stringify(expected); }
async function connect(open: TraktWatchlistAccess, expected?: Witness, signal?: AbortSignal) {
  const port = await open(signal);
  if (!port) return unavailable();
  const account = await port.account(signal);
  if (expected && (account.accountUuid !== expected.accountUuid || account.linkRevision !== expected.linkRevision)) return conflict();
  return { port, account };
}
async function activePolicy(db: Db, ctx: JobContext, expected: Witness, options: TraktWatchlistOptions, direction?: "incoming" | "outgoing") {
  ctx.signal.throwIfAborted();
  if (!ctx.assertActive || !ctx.withActiveTransaction) throw new Error("Watchlist workers require durable execution fences");
  await ctx.assertActive(db.isTransaction ? db : undefined);
  await options.authorize(db.isTransaction ? db : undefined);
  const row = await policy(db, db.isTransaction);
  if (!same(row, expected) || direction === "incoming" && row.incoming_enabled !== 1 || direction === "outgoing" && row.outgoing_enabled !== 1) return conflict();
  await actor(db, row.actor_user_id);
  const job = await db.selectFrom("jobs").select(["actor_user_id", "status"]).where("id", "=", ctx.jobId).executeTakeFirst();
  if (!job || job.status !== "running" || job.actor_user_id !== row.actor_user_id) return conflict();
  ctx.signal.throwIfAborted();
  return row;
}

const previews = new Map<string, { db: Db; actorId: string; actorKey: string; expectedRevision: string | null; accountUuid: string; linkRevision: string; expires: number }>();
function publicPolicy(row: Awaited<ReturnType<typeof policy>>) {
  return row ? { revision: row.revision, incomingEnabled: row.incoming_enabled === 1, outgoingEnabled: row.outgoing_enabled === 1,
    enabledAt: row.enabled_at, updatedAt: row.updated_at, movieSourceId: row.movie_source_id, seriesSourceId: row.series_source_id } :
    { revision: null, incomingEnabled: false, outgoingEnabled: false, enabledAt: null, updatedAt: null, movieSourceId: null, seriesSourceId: null };
}
export function createTraktWatchlistService(db: Db, options: { open: TraktWatchlistAccess }) {
  return {
    async status() {
      const row = await policy(db);
      const operations = await db.selectFrom("trakt_watchlist_operations").select(["id", "settings_revision", "identity_id", "kind", "status", "reason_code", "created_at", "updated_at", "job_id"])
        .orderBy("created_at", "desc").orderBy("id").limit(51).execute();
      const jobIds = operations.flatMap(operation => operation.job_id ? [operation.job_id] : []);
      const jobs = new Map((jobIds.length ? await db.selectFrom("jobs").select(["id", "status"]).where("id", "in", jobIds).execute() : []).map(job => [job.id, job.status]));
      const items = [];
      for (const operation of operations.slice(0, 50)) {
        const jobStatus = operation.job_id ? jobs.get(operation.job_id) : null;
        const interrupted = ["queued", "dispatching"].includes(operation.status) &&
          (operation.settings_revision !== row?.revision || !jobStatus || !["queued", "running"].includes(jobStatus));
        items.push({ id: operation.id, identityId: operation.identity_id, kind: operation.kind, status: interrupted ? operation.status === "dispatching" ? "uncertain" : "needs_review" : operation.status,
          reasonCode: interrupted ? "interrupted" : operation.reason_code, createdAt: operation.created_at, updatedAt: operation.updated_at, jobId: operation.job_id });
      }
      return { ...publicPolicy(row), operations: items, incomplete: operations.length > 50 };
    },
    async preview(actorId: string, actorKey: string, assertCurrent: () => Promise<void>, signal?: AbortSignal) {
      await assertCurrent();
      const before = await policy(db), { account } = await connect(options.open, undefined, signal);
      await assertCurrent();
      if ((await policy(db))?.revision !== before?.revision) return conflict();
      for (const [key, value] of previews) if (value.expires <= Date.now()) previews.delete(key);
      while (previews.size >= 32) previews.delete(previews.keys().next().value!);
      const previewToken = randomUUID(), expires = Date.now() + 10 * 60_000;
      previews.set(previewToken, { db, actorId, actorKey, expectedRevision: before?.revision ?? null, ...account, expires });
      return { previewToken, expiresAt: new Date(expires).toISOString(), ...publicPolicy(before), accountChanged: !!before && (before.account_uuid !== account.accountUuid || before.link_revision !== account.linkRevision) };
    },
    async save(input: z.infer<typeof traktWatchlistSaveSchema>, actorId: string, actorKey: string, authorize: (trx: Db) => Promise<void>, enqueue: TraktWatchlistEnqueue, assertCurrent: () => Promise<void>, signal?: AbortSignal) {
      const parsed = traktWatchlistSaveSchema.parse(input), token = parsed.previewToken ? previews.get(parsed.previewToken) : null;
      await assertCurrent();
      if (parsed.incomingEnabled || parsed.outgoingEnabled) {
        if (!token || token.db !== db || token.actorId !== actorId || token.actorKey !== actorKey || token.expires <= Date.now() || token.expectedRevision !== parsed.expectedRevision) return conflict();
      }
      const connection = token ? await connect(options.open, { settingsRevision: parsed.expectedRevision ?? randomUUID(), accountUuid: token.accountUuid, linkRevision: token.linkRevision }, signal) : null;
      const apply = async () => db.transaction().execute(async trx => {
        await authorize(trx); await actor(trx, actorId);
        const old = await policy(trx, true);
        if ((old?.revision ?? null) !== parsed.expectedRevision) return conflict();
        if (!old && !token) return conflict();
        if (connection && !await connection.port.current(trx)) return conflict();
        const revision = randomUUID(), now = nowIso(), accountUuid = token?.accountUuid ?? old!.account_uuid, linkRevision = token?.linkRevision ?? old!.link_revision;
        const expected = { settingsRevision: revision, accountUuid, linkRevision };
        const sources: { movie: string | null; series: string | null } = { movie: old?.movie_source_id ?? null, series: old?.series_source_id ?? null };
        for (const kind of ["movie", "series"] as const) {
          if (!sources[kind] && parsed.incomingEnabled) sources[kind] = await new ListSyncEngine(trx).createSource({ name: `Linked Trakt watchlist (${kind})`, kind: INTERNAL_KIND, domain: kind, settings: expected, enabled: true, monitorMode: "all" });
          const sourceId = sources[kind];
          if (sourceId) {
            const changed = await trx.updateTable("list_sources").set({ settings: sourceSettings(expected), enabled: parsed.incomingEnabled ? 1 : 0,
              next_run_at: "9999-12-31T00:00:00.000Z", updated_at: now }).where("id", "=", sourceId).where("kind", "=", INTERNAL_KIND).where("domain", "=", kind).executeTakeFirst();
            if (Number(changed.numUpdatedRows) !== 1) return conflict();
          }
        }
        const values = { id: "linked", revision, account_uuid: accountUuid, link_revision: linkRevision, actor_user_id: actorId,
          incoming_enabled: parsed.incomingEnabled ? 1 : 0, outgoing_enabled: parsed.outgoingEnabled ? 1 : 0,
          enabled_at: old?.outgoing_enabled === 1 && old.account_uuid === accountUuid && old.link_revision === linkRevision ? old.enabled_at : now,
          updated_at: now, movie_source_id: sources.movie, series_source_id: sources.series };
        await trx.insertInto("trakt_watchlist_settings").values(values).onConflict(oc => oc.column("id").doUpdateSet(values)).execute();
        if (parsed.incomingEnabled || parsed.outgoingEnabled) await enqueue(trx, "trakt.watchlist-sweep", expected, { actorUserId: actorId, maxAttempts: 1, resourceRef: "trakt-watchlist", idempotencyKey: `trakt-watchlist-save:${revision}` });
        await authorize(trx); if (connection && !await connection.port.current(trx)) return conflict();
        return publicPolicy(await policy(trx));
      });
      const result = connection ? await connection.port.commit(apply) : await apply();
      if (parsed.previewToken) previews.delete(parsed.previewToken);
      await assertCurrent();
      return result;
    },
    async enqueueSync(authorize: (trx: Db) => Promise<void>, enqueue: TraktWatchlistEnqueue) {
      return db.transaction().execute(async trx => {
        await authorize(trx); const row = await policy(trx, true);
        if (!row || row.incoming_enabled !== 1 && row.outgoing_enabled !== 1) return conflict();
        await actor(trx, row.actor_user_id);
        return { jobId: await enqueue(trx, "trakt.watchlist-sweep", witness(row), { actorUserId: row.actor_user_id, maxAttempts: 1, resourceRef: "trakt-watchlist", idempotencyKey: `trakt-watchlist-sync:${row.revision}` }) };
      });
    },
  };
}

async function providerId(db: Db, identityId: string, kind: "movie" | "series") {
  const table = kind === "movie" ? "movies" : "series";
  const entity = await db.selectFrom(table).innerJoin("media_identities as mi", "mi.id", `${table}.identity_id`)
    .select("mi.id").where("mi.id", "=", identityId).where("mi.kind", "=", kind).executeTakeFirst();
  if (!entity) return null;
  const aliases = await db.selectFrom("external_aliases").select(["value", "verified_at"]).where("identity_id", "=", identityId)
    .where("provider", "=", "tmdb").where("namespace", "=", kind).limit(2).execute();
  const value = aliases.length === 1 && aliases[0]!.verified_at ? aliases[0]!.value : "";
  if (!/^[1-9]\d{0,14}$/.test(value) || !Number.isSafeInteger(Number(value))) return null;
  const owners = await new IdentityRepository(db).findByExternalAlias("tmdb", kind, value);
  const conflict = await db.selectFrom("identity_conflicts").select("id").where("provider", "=", "tmdb").where("namespace", "=", kind)
    .where("value", "=", value).where("status", "=", "open").limit(1).executeTakeFirst();
  return owners.length === 1 && owners[0] === identityId && !conflict ? value : null;
}
/** Called within the canonical library-add transaction; importing our own feed does not call it. */
export async function enqueueTraktWatchlistAddition(trx: Db, item: { identityId: string; kind: "movie" | "series" }, enqueue: TraktWatchlistEnqueue) {
  if (!trx.isTransaction) throw new Error("Watchlist additions require the owning library transaction");
  const row = await policy(trx, true);
  if (!row || row.outgoing_enabled !== 1) return null;
  const owner = await trx.selectFrom("users").select(["role", "disabled_at"]).where("id", "=", row.actor_user_id).executeTakeFirst();
  // A revoked integration owner holds external publication, not the caller's local library add.
  if (!owner || owner.role !== "admin" || owner.disabled_at !== null) return null;
  await actor(trx, row.actor_user_id);
  const existing = await trx.selectFrom("trakt_watchlist_operations").select("id").where("settings_revision", "=", row.revision).where("identity_id", "=", item.identityId).executeTakeFirst();
  if (existing) return existing.id;
  const id = randomUUID(), value = await providerId(trx, item.identityId, item.kind), now = nowIso();
  // A policy save is not an item-specific reconciliation grant. Preserve prior native outcomes,
  // including unknown ones, across policy revisions instead of silently replaying an old attempt.
  if (value) {
    const prior = await trx.selectFrom("trakt_watchlist_operations").select("id").where("identity_id", "=", item.identityId)
      .where("account_uuid", "=", row.account_uuid).where("link_revision", "=", row.link_revision).where("provider_id", "=", value)
      .where("status", "in", ["queued", "dispatching", "completed", "uncertain"]).limit(1).executeTakeFirst();
    if (prior) return prior.id;
  }
  await trx.insertInto("trakt_watchlist_operations").values({ id, settings_revision: row.revision, account_uuid: row.account_uuid, link_revision: row.link_revision,
    identity_id: item.identityId, kind: item.kind, provider_id: value ?? "", status: value ? "queued" : "needs_review", job_id: null, reason_code: value ? null : "exact-provider-identity-required",
    dispatched_at: null, completed_at: null, created_at: now, updated_at: now }).execute();
  if (value) {
    const jobId = await enqueue(trx, "trakt.watchlist-publish", { operationId: id }, { actorUserId: row.actor_user_id, maxAttempts: 1, resourceRef: `trakt-watchlist:${item.identityId}`, idempotencyKey: `trakt-watchlist-publish:${id}` });
    await trx.updateTable("trakt_watchlist_operations").set({ job_id: jobId }).where("id", "=", id).execute();
  }
  return id;
}

export async function runTraktWatchlistSweep(db: Db, ctx: JobContext, options: TraktWatchlistSweepOptions) {
  const expected = traktWatchlistSweepSchema.parse(ctx.payload), row = await activePolicy(db, ctx, expected, options);
  const { port } = await connect(options.open, expected, ctx.signal);
  await activePolicy(db, ctx, expected, options);
  if (row.incoming_enabled === 1 && !expected.afterIdentityId) for (const kind of ["movie", "series"] as const) {
    await ctx.enqueueChild("trakt.watchlist-import", { ...witness(row), kind }, { actorUserId: row.actor_user_id, maxAttempts: 1, resourceRef: `trakt-watchlist-import:${kind}`, idempotencyKey: `trakt-watchlist-import:${ctx.jobId}:${kind}`, timeoutMs: 600_000 });
  }
  if (row.outgoing_enabled !== 1) return { queued: 0 };
  let query = db.selectFrom("media_identities as mi").select(["mi.id", "mi.kind"]).where("mi.kind", "in", ["movie", "series"])
    .where("mi.created_at", ">=", row.enabled_at).where(eb => eb.not(eb.exists(eb.selectFrom("list_items as li").innerJoin("list_sources as ls", "ls.id", "li.source_id")
      .select("li.id").whereRef("li.resolved_identity_id", "=", "mi.id").where("ls.kind", "=", INTERNAL_KIND))))
    .where(eb => eb.not(eb.exists(eb.selectFrom("trakt_watchlist_operations as op").select("op.id")
      .whereRef("op.identity_id", "=", "mi.id").where(inner => inner.or([
        inner("op.settings_revision", "=", row.revision),
        inner.and([inner("op.account_uuid", "=", row.account_uuid), inner("op.link_revision", "=", row.link_revision),
          inner("op.status", "in", ["queued", "dispatching", "completed", "uncertain"])]),
      ])))));
  if (expected.afterIdentityId) query = query.where("mi.id", ">", expected.afterIdentityId);
  const items = await query.orderBy("mi.id").limit(26).execute(); let queued = 0;
  for (const item of items.slice(0, 25)) {
    if (item.kind !== "movie" && item.kind !== "series") continue;
    if (!await port.current()) return conflict();
    await ctx.withActiveTransaction!(async trx => {
      await activePolicy(trx, ctx, expected, options, "outgoing");
      await enqueueTraktWatchlistAddition(trx, { identityId: item.id, kind: item.kind === "movie" ? "movie" : "series" }, options.enqueue);
    }); queued++;
  }
  if (items.length > 25) await ctx.enqueueChild("trakt.watchlist-sweep", { ...witness(row), afterIdentityId: items[24]!.id },
    { actorUserId: row.actor_user_id, maxAttempts: 1, idempotencyKey: `trakt-watchlist-tail:${ctx.jobId}`, resourceRef: "trakt-watchlist" });
  return { queued, continued: items.length > 25 };
}

export async function runTraktWatchlistImport(db: Db, ctx: JobContext, options: TraktWatchlistOptions) {
  const expected = traktWatchlistImportSchema.parse(ctx.payload), row = await activePolicy(db, ctx, expected, options, "incoming");
  const sourceId = expected.kind === "movie" ? row.movie_source_id : row.series_source_id;
  if (!sourceId) return conflict();
  const { port } = await connect(options.open, expected, ctx.signal);
  const guard = async (trx: Db = db) => {
    const current = await activePolicy(trx, ctx, expected, options, "incoming");
    if (!await port.current(trx.isTransaction ? trx : undefined) || (expected.kind === "movie" ? current.movie_source_id : current.series_source_id) !== sourceId) return conflict();
    const source = await trx.selectFrom("list_sources").selectAll().where("id", "=", sourceId).executeTakeFirst();
    if (!source || source.kind !== INTERNAL_KIND || source.domain !== expected.kind || source.enabled !== 1 || source.settings !== sourceSettings(witness(current)) ||
        source.monitor_mode !== "all" || source.target_root !== null || source.quality_profile_id !== null || source.filters !== "{}" || source.tags !== "[]") return conflict();
  };
  const engine = new ListSyncEngine(db);
  engine.register({ kind: INTERNAL_KIND, fetchItems: async () => {
    await guard(); const first = await port.page(expected.kind, 1, ctx.signal), pages = [first];
    for (let page = 2; page <= first.pageCount; page++) {
      await guard(); const next = await port.page(expected.kind, page, ctx.signal);
      if (next.total !== first.total || next.pageCount !== first.pageCount || next.limit !== first.limit) return conflict();
      pages.push(next);
    }
    const items = pages.flatMap(page => page.items);
    if (items.length !== first.total || new Set(items.map(item => item.traktId)).size !== items.length) return conflict();
    const keys = items.map(item => item.tmdbId === null ? `trakt:${item.traktId}` : `tmdb:${item.tmdbId}`);
    if (new Set(keys).size !== keys.length) return conflict();
    const actual = await port.account(ctx.signal);
    if (actual.accountUuid !== expected.accountUuid || actual.linkRevision !== expected.linkRevision) return conflict();
    await guard(); return items.map((item, index) => ({ externalKey: keys[index]!, title: item.title, ...(item.year === null ? {} : { year: item.year }) }));
  } });
  await port.commit(() => engine.sync(sourceId, { signal: ctx.signal }));
  const result = await port.commit(() => materializeListSource(db, sourceId, { signal: ctx.signal, assertActive: guard }));
  // Held additions continue through the same bounded materializer; ambiguous items cannot create a busy loop.
  if (result.held > 0 && result.added > 0) await ctx.enqueueChild("trakt.watchlist-import", expected,
    { actorUserId: row.actor_user_id, maxAttempts: 1, idempotencyKey: `trakt-watchlist-import-tail:${ctx.jobId}`, resourceRef: `trakt-watchlist-import:${expected.kind}`, timeoutMs: 600_000 });
  await guard();
  return { sourceId, added: result.added, monitored: result.monitored, existing: result.existing, held: result.held, skipped: result.skipped };
}

export async function runTraktWatchlistPublish(db: Db, ctx: JobContext, options: TraktWatchlistOptions) {
  const { operationId } = traktWatchlistPublishSchema.parse(ctx.payload);
  const operation = await db.selectFrom("trakt_watchlist_operations").selectAll().where("id", "=", operationId).executeTakeFirst();
  if (!operation || operation.job_id !== ctx.jobId) return conflict();
  if (operation.status !== "queued" || operation.dispatched_at !== null) return { status: operation.status, replayed: false };
  if (operation.kind !== "movie" && operation.kind !== "series") return conflict();
  const kind = operation.kind, expected = { settingsRevision: operation.settings_revision, accountUuid: operation.account_uuid, linkRevision: operation.link_revision };
  await activePolicy(db, ctx, expected, options, "outgoing");
  const { port } = await connect(options.open, expected, ctx.signal);
  const guard = async (trx: Db = db) => {
    await activePolicy(trx, ctx, expected, options, "outgoing");
    if (!await port.current(trx.isTransaction ? trx : undefined) || await providerId(trx, operation.identity_id, kind) !== operation.provider_id) return conflict();
    const current = await trx.selectFrom("trakt_watchlist_operations").select(["status", "job_id"]).where("id", "=", operationId).executeTakeFirst();
    if (!current || current.job_id !== ctx.jobId || !["queued", "dispatching"].includes(current.status)) return conflict();
  };
  let dispatched = false;
  try {
    await guard();
    const result = await port.add({ kind, tmdbId: Number(operation.provider_id), accountUuid: expected.accountUuid }, async () => {
      await ctx.withActiveTransaction!(async trx => {
        await guard(trx); const changed = await trx.updateTable("trakt_watchlist_operations").set({ status: "dispatching", dispatched_at: nowIso(), updated_at: nowIso() })
          .where("id", "=", operationId).where("status", "=", "queued").where("dispatched_at", "is", null).executeTakeFirst();
        if (Number(changed.numUpdatedRows) !== 1) return conflict();
      });
      await guard(); dispatched = true;
    }, ctx.signal);
    await port.commit(() => ctx.withActiveTransaction!(async trx => {
      await guard(trx); await trx.updateTable("trakt_watchlist_operations").set({ status: "completed", completed_at: nowIso(), updated_at: nowIso(), reason_code: result.added ? "added" : "already-present" })
        .where("id", "=", operationId).where("status", "=", "dispatching").execute();
    }));
    return { status: "completed", added: result.added };
  } catch (error) {
    const notSent = error instanceof TraktWatchlistNotSentError || !dispatched;
    if (ctx.withActiveTransaction) await ctx.withActiveTransaction(async trx => {
      await trx.updateTable("trakt_watchlist_operations").set({ status: notSent ? "needs_review" : "uncertain", updated_at: nowIso(), reason_code: notSent ? "not-sent" : "native-outcome-uncertain" })
        .where("id", "=", operationId).where("job_id", "=", ctx.jobId).where("status", "in", ["queued", "dispatching"]).execute();
    });
    ctx.signal.throwIfAborted();
    return { status: notSent ? "needs_review" : "uncertain" };
  }
}

/** Non-secret witness useful to central scheduler admission; missing policy means opt-out. */
export async function currentTraktWatchlistWitness(db: Db) {
  const row = await policy(db);
  return row && (row.incoming_enabled === 1 || row.outgoing_enabled === 1) ? { ...witness(row), actorUserId: row.actor_user_id } : null;
}

/** Indexed, page-sized historical source projection. Unlinking never erases where a title came from. */
export async function projectTraktWatchlistSources(db: Db, targets: readonly { kind: "movie" | "series"; id: string }[]): Promise<Map<string, { kind: "trakt-watchlist"; sourceId: string }[]>> {
  if (targets.length > 100) throw new Error("Watchlist source projection is limited to the current Wanted page");
  const requested = new Set(targets.map(target => `${target.kind}:${target.id}`));
  const ids = [...new Set(targets.map(target => target.id))];
  if (!ids.length) return new Map();
  // One representative source per exact owner is enough for a truthful source marker. Aggregate
  // before returning rows so arbitrarily many historical policies cannot enlarge a Wanted response.
  const rows = await db.selectFrom("list_items as li").innerJoin("list_sources as ls", "ls.id", "li.source_id")
    .select(["li.resolved_identity_id", "ls.domain", eb => eb.fn.min<string>("ls.id").as("source_id")])
    .where("li.resolved_identity_id", "in", ids).where("ls.kind", "=", INTERNAL_KIND).where("ls.domain", "in", ["movie", "series"])
    .groupBy(["li.resolved_identity_id", "ls.domain"]).execute();
  const result = new Map<string, { kind: "trakt-watchlist"; sourceId: string }[]>();
  for (const row of rows) {
    const key = `${row.domain}:${row.resolved_identity_id}`;
    if (requested.has(key) && row.source_id) result.set(key, [{ kind: "trakt-watchlist", sourceId: row.source_id }]);
  }
  return result;
}
