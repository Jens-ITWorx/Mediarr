import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import { withRepresentationWrite } from "@mediarr/domain";
import { JobDeferredError, type JobContext } from "@mediarr/jobs";
import { NativeCollectionNotSentError, type NativeCollectionsPort, type NativeCollectionSnapshot } from "@mediarr/integrations";
import { mediaCollectionDigest as digest, mediaServerCollectionSourceSchema, readMediaServerCollectionSource, matchMediaServerCollectionMembers,
  planMediaServerCollectionMembership } from "./mediaServerCollectionSelection.js";

const sha = z.string().regex(/^[a-f0-9]{64}$/), nativeId = z.string().min(1).max(128), uuid = z.uuid();
const contextSchema = z.object({ kind: z.enum(["plex", "jellyfin"]), serverId: nativeId, accountId: nativeId, libraryId: nativeId, domain: z.enum(["movie", "series"]) }).strict();
const snapshotSchema = z.object({ context: contextSchema, id: nativeId, title: z.string().min(1).max(256), createdAt: z.string().min(1).max(64), itemIds: z.array(nativeId).min(1).max(100), revision: sha }).strict();
const selectionSchema = z.object({ version: z.literal(1), source: mediaServerCollectionSourceSchema, sourceRevision: sha, bindingRevision: sha, context: contextSchema,
  items: z.array(z.object({ identityId: uuid, title: z.string().min(1).max(512), tmdbId: z.string().regex(/^[1-9]\d{0,14}$/), remoteItemId: nativeId }).strict()).min(1).max(100), expiresAt: z.iso.datetime() }).strict();
export const mediaServerCollectionPreviewSchema = mediaServerCollectionSourceSchema.safeExtend({ ruleId: uuid.optional(), autoEnabled: z.boolean().default(false) });
export const mediaServerCollectionPublishSchema = z.object({ operationId: uuid }).strict();
export const mediaServerCollectionSweepSchema = z.object({ afterRuleId: uuid.optional() }).strict();
export interface MediaServerCollectionReads { native: (integrationId: string, priority?: "foreground" | "background") => Promise<NativeCollectionsPort> }
export interface MediaServerCollectionOptions extends MediaServerCollectionReads { authorize: (trx?: Db) => Promise<void> }
export type MediaServerCollectionEnqueue = (trx: Db, operationId: string, ruleId: string, actorId: string) => Promise<string>;
type Selection = z.infer<typeof selectionSchema>;
function conflict(message = "The current source or managed native collection changed; review it again"): never { throw new AppError(ErrorCode.CONFLICT, message, 409); }
function parse<T>(value: string | null, schema: z.ZodType<T>, max = 262144): T {
  if (value === null || Buffer.byteLength(value, "utf8") > max) return conflict();
  const result = schema.safeParse(JSON.parse(value)); if (!result.success) return conflict(); return result.data;
}
async function actor(db: Db, id: string) {
  let query = db.selectFrom("users").select(["id", "role", "disabled_at"]).where("id", "=", id);
  if (db.isTransaction && isPostgresDb(db)) query = query.forShare().noWait();
  const user = await query.executeTakeFirst();
  if (!user || user.role !== "admin" || user.disabled_at !== null) throw new AppError(ErrorCode.FORBIDDEN, "Current collection administrator is unavailable", 403);
}
async function configuration(db: Db, id: string) {
  let query = db.selectFrom("integrations").select(["id", "kind", "enabled", "updated_at", sql<string | null>`case when length(settings)<=65536 then settings else null end`.as("settings")]).where("id", "=", id);
  if (db.isTransaction && isPostgresDb(db)) query = query.forShare().noWait();
  const row = await query.executeTakeFirst();
  if (!row || row.enabled !== 1 || !["plex", "jellyfin"].includes(row.kind) || !row.settings) return conflict("Choose an enabled Plex or Jellyfin integration");
  return { kind: row.kind, revision: digest(row) };
}
async function rule(db: Db, id: string, lock = false) {
  let query = db.selectFrom("media_server_collection_rules").select(["id", "integration_id", "source_kind", "source_id", "domain", "library_id", "title", "actor_user_id", "revision", "config_revision", "policy_revision", "status", "remote_collection_id", "auto_enabled", "created_at", "updated_at",
    sql<string | null>`case when length(context_json)<=8192 then context_json else null end`.as("context_json"),
    sql<string | null>`case when length(ownership_json)<=262144 then ownership_json else null end`.as("ownership_json")]).where("id", "=", id);
  if (lock && isPostgresDb(db)) query = query.forUpdate().noWait();
  const row = await query.executeTakeFirst(); if (!row || !row.context_json || row.title.length > 256) return conflict(); return row;
}
function sourceFor(row: Awaited<ReturnType<typeof rule>>) {
  return mediaServerCollectionSourceSchema.parse({ sourceKind: row.source_kind, sourceId: row.source_id, domain: row.domain, libraryId: row.library_id });
}
function nativeIdentity(value: NativeCollectionSnapshot) { return { context: value.context, id: value.id, title: value.title, createdAt: value.createdAt }; }
function checkedSnapshot(value: NativeCollectionSnapshot) { return snapshotSchema.parse(value); }
async function owned(db: Db, current: NativeCollectionSnapshot, owner: Awaited<ReturnType<typeof rule>>) {
  const original = parse(owner.ownership_json, snapshotSchema);
  if (owner.remote_collection_id !== current.id || owner.title !== current.title || !current.title.includes(`[Mediarr ${owner.id}]`) || digest(nativeIdentity(original)) !== digest(nativeIdentity(current))) return conflict("The collection's current native ownership needs review");
  const creation = await db.selectFrom("media_server_collection_operations").select(["dispatched_at", sql<string | null>`case when length(native_after_json)<=262144 then native_after_json else null end`.as("native_after_json")])
    .where("rule_id", "=", owner.id).where("status", "=", "completed").where("native_before_json", "is", null).where("dispatched_at", "is not", null).orderBy("created_at").limit(1).executeTakeFirst();
  if (!creation?.native_after_json || digest(nativeIdentity(parse(creation.native_after_json, snapshotSchema))) !== digest(nativeIdentity(current))) return conflict("The original completed creation receipt is unavailable");
}
async function pending(db: Db, ruleId: string) {
  return db.selectFrom("media_server_collection_operations as op").innerJoin("jobs as j", "j.id", "op.job_id").select("op.id")
    .where("op.rule_id", "=", ruleId).where("op.status", "in", ["queued", "dispatching"]).where("j.status", "in", ["queued", "running"]).limit(1).executeTakeFirst();
}
function publicRule(row: Awaited<ReturnType<typeof rule>>) {
  return { id: row.id, integrationId: row.integration_id, sourceKind: row.source_kind, sourceId: row.source_id, domain: row.domain, libraryId: row.library_id,
    title: row.title, revision: row.revision, policyRevision: row.policy_revision, autoEnabled: row.auto_enabled === 1, status: row.status, updatedAt: row.updated_at };
}
type Receipt = { db: Db; actorId: string; actorKey: string; integrationId: string; configRevision: string; ruleId: string; old: Awaited<ReturnType<typeof rule>> | null;
  before: NativeCollectionSnapshot | null; selection: Selection; title: string; autoEnabled: boolean; expires: number };
const receipts = new Map<string, Receipt>();

export function createMediaServerCollectionService(db: Db, options: MediaServerCollectionReads) {
  return {
    async list(integrationId: string) {
      await configuration(db, integrationId);
      const rows = await db.selectFrom("media_server_collection_rules").select(["id", "source_kind", "source_id", "domain", "library_id", "title", "revision", "policy_revision", "status", "auto_enabled", "updated_at"])
        .where("integration_id", "=", integrationId).orderBy("id").limit(51).execute();
      return { rules: rows.slice(0, 50).map(row => ({ id: row.id, sourceKind: row.source_kind, sourceId: row.source_id, domain: row.domain, libraryId: row.library_id, title: row.title, revision: row.revision, policyRevision: row.policy_revision, status: row.status, autoEnabled: row.auto_enabled === 1, updatedAt: row.updated_at })), incomplete: rows.length > 50 };
    },
    async status(id: string) {
      const row = await rule(db, id), op = await db.selectFrom("media_server_collection_operations as op").leftJoin("jobs as j", "j.id", "op.job_id")
        .select(["op.id", "op.status", "op.phase", "op.job_id", "op.reason_code", "op.updated_at", "j.status as job_status"])
        .where("op.rule_id", "=", id).orderBy("op.created_at", "desc").orderBy("op.id").limit(1).executeTakeFirst();
      const interrupted = op && ["queued", "dispatching"].includes(op.status) && (!op.job_status || !["queued", "running"].includes(op.job_status));
      return { ...publicRule(row), status: interrupted ? op.status === "dispatching" ? "uncertain" : "needs_review" : row.status,
        operation: op ? { id: op.id, status: interrupted ? op.status === "dispatching" ? "uncertain" : "needs_review" : op.status, phase: op.phase, jobId: op.job_id, reasonCode: interrupted ? "interrupted" : op.reason_code, updatedAt: op.updated_at } : null };
    },
    async preview(integrationId: string, input: unknown, actorId: string, actorKey: string, check: () => Promise<void>, signal?: AbortSignal, priority: "foreground" | "background" = "foreground") {
      await check(); await actor(db, actorId); const body = mediaServerCollectionPreviewSchema.parse(input), config = await configuration(db, integrationId);
      const old = body.ruleId ? await rule(db, body.ruleId) : null, ruleId = old?.id ?? randomUUID();
      if (old && (old.integration_id !== integrationId || ["uncertain", "dispatching", "retired"].includes(old.status) || await pending(db, old.id))) return conflict();
      const source = await readMediaServerCollectionSource(db, { sourceKind: body.sourceKind, sourceId: body.sourceId, domain: body.domain, libraryId: body.libraryId });
      let reasons = source.reasonCodes, before: NativeCollectionSnapshot | null = null;
      const native = await options.native(integrationId, priority); await check();
      const context = contextSchema.parse(await native.context(body.libraryId, body.domain, signal));
      if (context.kind !== config.kind || old && digest(parse(old.context_json, contextSchema)) !== digest(context)) return conflict();
      const catalog = await native.catalog(context, signal), selected = matchMediaServerCollectionMembers(source, catalog); reasons = [...new Set([...reasons, ...selected.reasonCodes])];
      if (old?.remote_collection_id) {
        try { before = checkedSnapshot(await native.read(context, old.remote_collection_id, signal)); await owned(db, before, old);
          if (before.itemIds.some(id => !catalog.some(item => item.id === id && item.tmdbId !== null))) reasons.push("native-current-member-unverified");
        } catch (error) { if (error instanceof AppError) throw error; reasons.push("native-member-limit-or-unavailable"); }
      }
      await check();
      if ((await configuration(db, integrationId)).revision !== config.revision || (await readMediaServerCollectionSource(db, source.source)).sourceRevision !== source.sourceRevision || old && (await rule(db, old.id)).revision !== old.revision) return conflict();
      const title = old?.title ?? `${source.title.slice(0, 140)} [Mediarr ${ruleId}]`;
      const desired = selected.items.map(item => item.remoteItemId).sort(), current = before?.itemIds ?? [];
      const unknownBefore = !!old?.remote_collection_id && before === null;
      const expires = Date.now() + 10 * 60_000;
      let previewToken: string | null = null;
      if (!reasons.length) {
        const selection = selectionSchema.parse({ version: 1, source: source.source, sourceRevision: source.sourceRevision, bindingRevision: selected.bindingRevision,
          context, items: selected.items, expiresAt: new Date(expires).toISOString() });
        for (const [key, receipt] of receipts) if (receipt.expires <= Date.now()) receipts.delete(key);
        while (receipts.size >= 32) receipts.delete(receipts.keys().next().value!);
        previewToken = randomUUID(); receipts.set(previewToken, { db, actorId, actorKey, integrationId, configRevision: config.revision, ruleId, old, before, selection, title, autoEnabled: body.autoEnabled, expires });
      }
      return { status: reasons.length ? "held" as const : "ready" as const, previewToken, expiresAt: previewToken ? new Date(expires).toISOString() : null,
        ruleId, source: source.source, sourceTitle: source.title, title, autoEnabled: body.autoEnabled, action: old ? "update" as const : "create" as const,
        reasonCodes: [...new Set(reasons)].sort(), memberCount: selected.items.length, currentMemberCount: unknownBefore ? null : current.length,
        additions: unknownBefore ? null : desired.filter(id => !current.includes(id)).length, removals: unknownBefore ? null : current.filter(id => !desired.includes(id)).length,
        members: reasons.length ? [] : selected.items.map(item => ({ identityId: item.identityId, title: item.title })) };
    },
    async enqueue(integrationId: string, token: string, actorId: string, actorKey: string, authorize: (trx: Db) => Promise<void>, enqueue: MediaServerCollectionEnqueue, check: () => Promise<void>, signal?: AbortSignal) {
      const receipt = receipts.get(token);
      if (!receipt || receipt.db !== db || receipt.integrationId !== integrationId || receipt.actorId !== actorId || receipt.actorKey !== actorKey || receipt.expires <= Date.now()) return conflict();
      await check(); signal?.throwIfAborted();
      const result = await db.transaction().execute(async trx => {
        await authorize(trx); return withRepresentationWrite(trx, async locked => {
          await actor(locked, actorId); if ((await configuration(locked, integrationId)).revision !== receipt.configRevision ||
            (await readMediaServerCollectionSource(locked, receipt.selection.source)).sourceRevision !== receipt.selection.sourceRevision) return conflict();
          const old = receipt.old ? await rule(locked, receipt.ruleId, true) : null;
          if (old && (old.revision !== receipt.old!.revision || old.policy_revision !== receipt.old!.policy_revision || ["uncertain", "dispatching", "retired"].includes(old.status) || await pending(locked, old.id))) return conflict();
          const now = nowIso(), revision = randomUUID(), operationId = randomUUID();
          const policyRevision = old && old.actor_user_id === actorId && old.source_kind === receipt.selection.source.sourceKind && old.source_id === receipt.selection.source.sourceId &&
            old.domain === receipt.selection.source.domain && old.library_id === receipt.selection.source.libraryId && old.config_revision === receipt.configRevision && old.auto_enabled === (receipt.autoEnabled ? 1 : 0) ? old.policy_revision : randomUUID();
          const values = { id: receipt.ruleId, integration_id: integrationId, source_kind: receipt.selection.source.sourceKind, source_id: receipt.selection.source.sourceId,
            domain: receipt.selection.source.domain, library_id: receipt.selection.source.libraryId, title: receipt.title, actor_user_id: actorId, revision, policy_revision: policyRevision,
            config_revision: receipt.configRevision, context_json: JSON.stringify(receipt.selection.context), status: "queued", remote_collection_id: old?.remote_collection_id ?? null,
            ownership_json: old?.ownership_json ?? null, auto_enabled: receipt.autoEnabled ? 1 : 0, created_at: old?.created_at ?? now, updated_at: now };
          await locked.insertInto("media_server_collection_rules").values(values).onConflict(oc => oc.column("id").doUpdateSet(values)).execute();
          await locked.insertInto("media_server_collection_operations").values({ id: operationId, rule_id: receipt.ruleId, actor_user_id: actorId, policy_revision: policyRevision,
            expected_rule_revision: revision, config_revision: receipt.configRevision, source_revision: receipt.selection.sourceRevision, selection_json: JSON.stringify(receipt.selection),
            status: "queued", phase: "reviewed", native_before_json: receipt.before ? JSON.stringify(receipt.before) : null, native_after_json: null, job_id: null, reason_code: null, dispatched_at: null, completed_at: null, created_at: now, updated_at: now }).execute();
          const jobId = await enqueue(locked, operationId, receipt.ruleId, actorId);
          await locked.updateTable("media_server_collection_operations").set({ job_id: jobId }).where("id", "=", operationId).execute();
          await authorize(locked); signal?.throwIfAborted(); return { jobId, ruleId: receipt.ruleId, operationId };
        });
      });
      receipts.delete(token); await check(); return result;
    },
    async disable(id: string, expectedRevision: string, actorId: string, retire: boolean, authorize: (trx: Db) => Promise<void>) {
      return db.transaction().execute(async trx => {
        await authorize(trx); await actor(trx, actorId); const current = await rule(trx, id, true); if (current.revision !== expectedRevision) return conflict();
        await trx.updateTable("media_server_collection_rules").set({ auto_enabled: 0, revision: randomUUID(), policy_revision: randomUUID(), status: retire ? "retired" : current.status, updated_at: nowIso() }).where("id", "=", id).execute();
        await authorize(trx); return publicRule(await rule(trx, id));
      });
    },
  };
}
export type MediaServerCollectionService = ReturnType<typeof createMediaServerCollectionService>;

export async function runMediaServerCollectionPublish(db: Db, ctx: JobContext, options: MediaServerCollectionOptions) {
  const { operationId } = mediaServerCollectionPublishSchema.parse(ctx.payload);
  if (!ctx.withActiveTransaction || !ctx.assertActive) throw new Error("Collection publication requires durable execution fences");
  const transaction = ctx.withActiveTransaction.bind(ctx), active = ctx.assertActive.bind(ctx);
  const op = await db.selectFrom("media_server_collection_operations").select(["id", "rule_id", "actor_user_id", "policy_revision", "expected_rule_revision", "config_revision", "source_revision", "status", "job_id", "dispatched_at",
    sql<string | null>`case when length(selection_json)<=262144 then selection_json else null end`.as("selection_json"),
    sql<string | null>`case when length(native_before_json)<=262144 then native_before_json else null end`.as("native_before_json")]).where("id", "=", operationId).executeTakeFirst();
  if (!op || op.job_id !== ctx.jobId) return conflict();
  if (op.status !== "queued" || op.dispatched_at !== null) return { status: op.status, replayed: false };
  const selection = parse(op.selection_json, selectionSchema), initial = await rule(db, op.rule_id), integrationId = initial.integration_id;
  if (!integrationId) return conflict();
  let acknowledged = false, attempted = false, current: NativeCollectionSnapshot | null = null;
  const guard = async (connection: Db = db) => {
    await active(connection.isTransaction ? connection : undefined); await options.authorize(connection.isTransaction ? connection : undefined); await actor(connection, op.actor_user_id);
    const currentRule = await rule(connection, op.rule_id, connection.isTransaction), job = await connection.selectFrom("jobs").select(["actor_user_id", "status"]).where("id", "=", ctx.jobId).executeTakeFirst();
    if (!job || job.actor_user_id !== op.actor_user_id || job.status !== "running" || currentRule.integration_id !== integrationId || currentRule.revision !== op.expected_rule_revision || currentRule.policy_revision !== op.policy_revision || currentRule.actor_user_id !== op.actor_user_id ||
        currentRule.config_revision !== op.config_revision || ["uncertain", "retired"].includes(currentRule.status) || (await configuration(connection, integrationId)).revision !== op.config_revision ||
        (await readMediaServerCollectionSource(connection, selection.source)).sourceRevision !== selection.sourceRevision) return conflict();
    ctx.signal.throwIfAborted();
  };
  try {
    if (Date.parse(selection.expiresAt) <= Date.now()) return conflict("The collection review expired");
    await guard(); const native = await options.native(integrationId, "background");
    const context = contextSchema.parse(await native.context(selection.source.libraryId, selection.source.domain, ctx.signal));
    if (digest(context) !== digest(selection.context)) return conflict();
    const catalog = await native.catalog(context, ctx.signal), source = await readMediaServerCollectionSource(db, selection.source), matched = matchMediaServerCollectionMembers(source, catalog);
    if (matched.reasonCodes.length || matched.bindingRevision !== selection.bindingRevision || source.sourceRevision !== op.source_revision) return conflict();
    if (initial.remote_collection_id) {
      current = checkedSnapshot(await native.read(context, initial.remote_collection_id, ctx.signal)); await owned(db, current, initial);
      if (current.revision !== parse(op.native_before_json, snapshotSchema).revision || current.itemIds.some(id => !catalog.some(item => item.id === id && item.tmdbId))) return conflict();
    } else if (op.native_before_json !== null) return conflict();
    const desired = selection.items.map(item => item.remoteItemId).sort();
    const steps = current ? planMediaServerCollectionMembership(context.kind, current.itemIds, desired) : [{ action: "create" as const, itemIds: desired }];
    for (let index = 0; index < steps.length; index++) {
      const step = steps[index]!; await guard();
      const previous = current;
      const command = step.action === "create" ? { action: "create" as const, context, title: initial.title, itemIds: step.itemIds } :
        previous ? { action: step.action, expected: previous, itemIds: step.itemIds } : conflict();
      const result = await native.write(command, async () => {
        await transaction(trx => withRepresentationWrite(trx, async locked => {
          await guard(locked); const saved = await locked.selectFrom("media_server_collection_operations").select(["status", "dispatched_at"]).where("id", "=", operationId).executeTakeFirstOrThrow();
          if (!['queued', 'dispatching'].includes(saved.status)) return conflict();
          await locked.updateTable("media_server_collection_operations").set({ status: "dispatching", phase: step.action, dispatched_at: saved.dispatched_at ?? nowIso(), updated_at: nowIso() }).where("id", "=", operationId).execute();
          await locked.updateTable("media_server_collection_rules").set({ status: "dispatching", updated_at: nowIso() }).where("id", "=", initial.id).execute();
        }));
        await guard(); attempted = true;
      }, ctx.signal);
      acknowledged = true;
      if (previous && result.id !== previous.id) return conflict();
      current = checkedSnapshot(await native.read(context, result.id, ctx.signal));
      const expectedIds = step.action === "create" ? desired : step.action === "add" ? [...new Set([...previous!.itemIds, ...step.itemIds])].sort() : previous!.itemIds.filter(id => !step.itemIds.includes(id)).sort();
      if (current.title !== initial.title || digest(current.context) !== digest(context) || digest(current.itemIds.slice().sort()) !== digest(expectedIds) || previous && digest(nativeIdentity(current)) !== digest(nativeIdentity(previous))) return conflict();
      await transaction(trx => withRepresentationWrite(trx, async locked => {
        await guard(locked); await locked.updateTable("media_server_collection_operations").set({ native_after_json: JSON.stringify(current), updated_at: nowIso() }).where("id", "=", operationId).execute();
      }));
      await ctx.setProgress(index + 1, steps.length, "commands", step.action);
    }
    if (!current || digest(current.itemIds.slice().sort()) !== digest(desired)) return conflict();
    const finalCatalog = await native.catalog(context, ctx.signal), finalMatched = matchMediaServerCollectionMembers(await readMediaServerCollectionSource(db, selection.source), finalCatalog);
    if (finalMatched.reasonCodes.length || finalMatched.bindingRevision !== selection.bindingRevision) return conflict();
    await transaction(trx => withRepresentationWrite(trx, async locked => {
      await guard(locked); await locked.updateTable("media_server_collection_operations").set({ status: "completed", phase: "verified", native_after_json: JSON.stringify(current), completed_at: nowIso(), updated_at: nowIso() }).where("id", "=", operationId).execute();
      await locked.updateTable("media_server_collection_rules").set({ status: "ready", remote_collection_id: current!.id, ownership_json: JSON.stringify(current), updated_at: nowIso() }).where("id", "=", initial.id).execute();
    }));
    return { status: "completed", commands: steps.length, memberCount: desired.length };
  } catch (error) {
    const uncertain = acknowledged || attempted && !(error instanceof NativeCollectionNotSentError), status = uncertain ? "uncertain" : "needs_review";
    await transaction(async trx => {
      await trx.updateTable("media_server_collection_operations").set({ status, reason_code: uncertain ? "native-outcome-uncertain" : "current-evidence-or-dispatch-unavailable", updated_at: nowIso() })
        .where("id", "=", operationId).where("job_id", "=", ctx.jobId).where("status", "in", ["queued", "dispatching"]).execute();
      await trx.updateTable("media_server_collection_rules").set({ status, updated_at: nowIso() }).where("id", "=", initial.id).where("revision", "=", op.expected_rule_revision).execute();
    });
    ctx.signal.throwIfAborted(); if (error instanceof JobDeferredError) throw error; return { status };
  }
}

export async function runMediaServerCollectionSweep(db: Db, ctx: JobContext, options: MediaServerCollectionOptions & { enqueue: MediaServerCollectionEnqueue }) {
  const payload = mediaServerCollectionSweepSchema.parse(ctx.payload);
  if (!ctx.withActiveTransaction || !ctx.assertActive) throw new Error("Collection policy sweep requires durable execution fences");
  const active = ctx.assertActive.bind(ctx), transaction = ctx.withActiveTransaction.bind(ctx);
  await active(); await options.authorize();
  let query = db.selectFrom("media_server_collection_rules").select("id").where("auto_enabled", "=", 1);
  if (payload.afterRuleId) query = query.where("id", ">", payload.afterRuleId);
  const rows = await query.orderBy("id").limit(11).execute(); let queued = 0, held = 0;
  for (const item of rows.slice(0, 10)) {
    ctx.signal.throwIfAborted(); const current = await rule(db, item.id);
    if (!current.integration_id || ["uncertain", "dispatching", "retired"].includes(current.status) || await pending(db, current.id)) { held++; continue; }
    const integrationId = current.integration_id;
    const recordState = async (status: "held" | "ready", sourceRevision?: string) => {
      try {
        await transaction(trx => withRepresentationWrite(trx, async locked => {
          await active(locked); await options.authorize(locked); await actor(locked, current.actor_user_id);
          const fresh = await rule(locked, current.id, true);
          if (fresh.revision !== current.revision || fresh.policy_revision !== current.policy_revision || fresh.auto_enabled !== 1 || fresh.actor_user_id !== current.actor_user_id) return;
          if (status === "ready" && ((await configuration(locked, integrationId)).revision !== current.config_revision ||
            (await readMediaServerCollectionSource(locked, sourceFor(current))).sourceRevision !== sourceRevision)) return;
          await locked.updateTable("media_server_collection_rules").set({ status, updated_at: nowIso() }).where("id", "=", current.id).where("revision", "=", current.revision).execute();
        }));
      } catch (error) { ctx.signal.throwIfAborted(); if (error instanceof JobDeferredError) throw error; }
    };
    const check = async (connection: Db = db) => {
      await active(connection.isTransaction ? connection : undefined); await options.authorize(connection.isTransaction ? connection : undefined); await actor(connection, current.actor_user_id);
      const fresh = await rule(connection, current.id, connection.isTransaction);
      if (fresh.auto_enabled !== 1 || fresh.policy_revision !== current.policy_revision || fresh.integration_id !== integrationId || fresh.actor_user_id !== current.actor_user_id ||
        fresh.config_revision !== current.config_revision || (await configuration(connection, integrationId)).revision !== current.config_revision || digest(sourceFor(fresh)) !== digest(sourceFor(current))) return conflict();
    };
    try {
      await check(); const service = createMediaServerCollectionService(db, options), actorKey = `policy:${current.id}:${current.policy_revision}`;
      const preview = await service.preview(integrationId, { ...sourceFor(current), ruleId: current.id, autoEnabled: true }, current.actor_user_id, actorKey, () => check(), ctx.signal, "background");
      if (!preview.previewToken) { await recordState("held"); held++; continue; }
      if (preview.additions === 0 && preview.removals === 0) {
        if (current.status === "held") await recordState("ready", receipts.get(preview.previewToken)?.selection.sourceRevision);
        receipts.delete(preview.previewToken); continue;
      }
      await service.enqueue(integrationId, preview.previewToken, current.actor_user_id, actorKey, trx => check(trx), options.enqueue, () => check(), ctx.signal); queued++;
    } catch (error) { ctx.signal.throwIfAborted(); if (error instanceof JobDeferredError) throw error; await recordState("held"); held++; }
  }
  if (rows.length > 10) await ctx.enqueueChild("media-collections.sweep", { afterRuleId: rows[9]!.id }, { resourceRef: "media-collection-policy", maxAttempts: 1, idempotencyKey: `media-collection-tail:${ctx.jobId}` });
  return { queued, held, continued: rows.length > 10 };
}
