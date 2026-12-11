import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { telegramCallbackUpdateSchema, type TelegramAdminSettings } from "@mediarr/contracts/requests/telegram-download-actions";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import type { HttpRequester } from "@mediarr/networking";
import { TelegramAdminClient, type NotificationMessage } from "@mediarr/integrations";
import { addBlocklistEntry } from "@mediarr/acquisition";
import type { JobContext } from "@mediarr/jobs";
import type { Runtime } from "./runtime.js";
import { openSettings } from "./secret-fields.js";
import { isAdultRef, isPrivateCorrelation } from "./adultScope.js";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const equal = (a: string, b: string) => {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};
const changed = () => new AppError(ErrorCode.CONFLICT, "The Telegram link or download changed. Review its current state in Mediarr.", 409);
const gone = () => new AppError(ErrorCode.NOT_FOUND, "Telegram action not found", 404);
const TTL = 24 * 60 * 60_000;
type Ports = Pick<Runtime, "secretBox" | "effectBrokerForDatabase" | "engine">;
type Authorize = (trx: Db) => Promise<void>;
export interface TelegramRetryProof { actionId: string; actorUserId: string; resourceRef: string; representationSlot: string; }

/** Opt-in private-chat delegation. A callback is a one-use intent, never a stored RPC to replay. */
export class TelegramDownloadActions {
  constructor(private readonly db: Db, private readonly runtime: Ports, private readonly http: HttpRequester,
    private readonly publicUrl: () => string | null) {}

  #webhookUrl(targetId: string): string {
    const raw = this.publicUrl();
    if (!raw) throw new AppError(ErrorCode.CONFLICT, "Configure Mediarr's public HTTPS URL before enabling Telegram administration", 409);
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw changed();
    return `${url.href.replace(/\/$/, "")}/api/v1/telegram/download-actions/${targetId}/callback`;
  }
  async #writer(db: Db) {
    if (!db.isTransaction) throw new Error("Telegram action requires an owning transaction");
    if (!isPostgresDb(db)) {
      await db.insertInto("app_settings").values({ key: "telegram.actions.lock", value: "1", updated_at: nowIso() })
        .onConflict((oc) => oc.column("key").doNothing()).execute();
      await db.updateTable("app_settings").set({ value: sql<string>`value` }).where("key", "=", "telegram.actions.lock").execute();
    }
  }
  async #actor(db: Db, id: string) {
    let query = db.selectFrom("users").select(["id", "role", "disabled_at"]).where("id", "=", id);
    if (db.isTransaction && isPostgresDb(db)) query = query.forShare().noWait();
    const actor = await query.executeTakeFirst();
    if (!actor || actor.role !== "admin" || actor.disabled_at !== null) throw new AppError(ErrorCode.FORBIDDEN, "Current Telegram owner is no longer an administrator", 403);
  }
  async #target(db: Db, id: string) {
    let query = db.selectFrom("notification_targets").selectAll().where("id", "=", id);
    if (db.isTransaction && isPostgresDb(db)) query = query.forShare().noWait();
    const target = await query.executeTakeFirst();
    if (!target || target.kind !== "telegram" || !this.runtime.secretBox) throw gone();
    const settings = openSettings(target.settings, this.runtime.secretBox);
    const botToken = settings.botToken, chatId = settings.chatId;
    if (typeof botToken !== "string" || typeof chatId !== "string" || !/^[1-9]\d{0,15}$/.test(chatId)) {
      throw new AppError(ErrorCode.CONFLICT, "Telegram administration requires a configured bot and numeric private chat", 409);
    }
    return { target, botToken, chatId, binding: hash([target.id, target.kind, target.enabled,
      Object.entries(settings).sort(([a], [b]) => a.localeCompare(b))]) };
  }
  async #link(db: Db, id: string) {
    let query = db.selectFrom("telegram_admin_links").selectAll().where("target_id", "=", id);
    if (db.isTransaction && isPostgresDb(db)) query = query.forUpdate().noWait();
    return query.executeTakeFirst();
  }
  #secret(link: { webhook_secret: string }) {
    if (!this.runtime.secretBox || !link.webhook_secret.startsWith("enc:v1:")) throw changed();
    return this.runtime.secretBox.decrypt(link.webhook_secret);
  }
  #nonce(id: string, link: { webhook_secret: string }) {
    const signature = createHmac("sha256", this.#secret(link)).update(`mediarr-telegram-action-v1:${id}`).digest().subarray(0, 16).toString("base64url");
    return `tg1:${id}.${signature}`;
  }
  async #normal(db: Db, action: "retry" | "block" | "configure") {
    if (db.isTransaction && isPostgresDb(db)) await db.selectFrom("app_settings").select("key")
      .where("key", "in", ["runtime.mode", "runtime.denyAllSideEffects"]).forShare().noWait().execute();
    const grant = await this.runtime.effectBrokerForDatabase(db).authorize(action === "retry" ? "ACQUISITION" : action === "configure" ? "EXTERNAL_MUTATION" : "DB_MUTATE", `telegram.${action}`);
    return grant.granted && grant.mode === "normal";
  }
  async read(targetId: string, actorId: string): Promise<TelegramAdminSettings> {
    await this.#actor(this.db, actorId);
    const current = await this.#target(this.db, targetId), link = await this.#link(this.db, targetId);
    return { targetId, revision: hash([current.binding, link?.revision ?? null]), enabled: link?.enabled === 1,
      ownedByCurrentActor: !link || link.actor_user_id === actorId,
      telegramUserId: link?.telegram_user_id ?? null, chatId: current.chatId,
      webhookState: !link ? "not-configured" : link.enabled !== 1 ? "disabled" : link.target_binding !== current.binding
        ? "configuration-changed" : link.webhook_state,
      webhookUrl: this.publicUrl() ? this.#webhookUrl(targetId) : null, scope: "private-chat-current-admin-failed-grab" };
  }

  async configure(targetId: string, actorId: string, input: { enabled: boolean; telegramUserId: string; expectedRevision: string }, authorize: Authorize) {
    return this.db.transaction().execute(async (trx) => {
      await this.#writer(trx); await authorize(trx); await this.#actor(trx, actorId);
      const current = await this.#target(trx, targetId), prior = await this.#link(trx, targetId);
      if (hash([current.binding, prior?.revision ?? null]) !== input.expectedRevision) throw changed();
      if (prior?.enabled === 1 && prior.actor_user_id !== actorId) throw changed();
      if (!/^[1-9]\d{0,15}$/.test(input.telegramUserId)) throw changed();
      if (!(await this.#normal(trx, "configure"))) throw new AppError(ErrorCode.EFFECT_DENIED, "Telegram administration is held by the current runtime mode", 503);
      const revision = randomUUID(), now = nowIso();
      const link = { target_id: targetId, actor_user_id: actorId, telegram_user_id: input.telegramUserId,
        chat_id: current.chatId, enabled: input.enabled ? 1 : 0, revision, target_binding: current.binding,
        webhook_url: this.#webhookUrl(targetId), webhook_secret: !input.enabled && prior
          ? prior.webhook_secret : this.runtime.secretBox!.encrypt(randomBytes(32).toString("base64url")),
        webhook_state: "pending" as const, created_at: prior?.created_at ?? now, updated_at: now };
      await trx.insertInto("telegram_admin_links").values(link).onConflict((oc) => oc.column("target_id").doUpdateSet(link)).execute();
      await trx.updateTable("telegram_download_actions").set({ state: "refused", reason: "link-changed", consumed_at: now })
        .where("target_id", "=", targetId).where("state", "=", "ready").execute();
      const job = input.enabled ? await this.runtime.engine.enqueueInTransaction(trx, "telegram.configure-webhook", { targetId, revision },
        { actorUserId: actorId, resourceRef: `notification-target:${targetId}`, idempotencyKey: `telegram-webhook:${targetId}:${revision}` }) : null;
      await authorize(trx);
      return { targetId, jobId: job?.id ?? null, enabled: input.enabled };
    });
  }

  async configureWebhook(ctx: JobContext) {
    const payload = ctx.payload as { targetId?: unknown; revision?: unknown };
    if (typeof payload.targetId !== "string" || typeof payload.revision !== "string" || !ctx.assertActive) throw changed();
    const assertCurrent = async () => {
      await ctx.assertActive!(); ctx.signal.throwIfAborted();
      const link = await this.#link(this.db, payload.targetId as string);
      const current = await this.#target(this.db, payload.targetId as string);
      const job = await this.db.selectFrom("jobs").select(["type", "actor_user_id", "resource_ref"]).where("id", "=", ctx.jobId).executeTakeFirst();
      if (!link || link.enabled !== 1 || link.revision !== payload.revision || link.target_binding !== current.binding ||
          current.target.enabled !== 1 || job?.type !== "telegram.configure-webhook" || job.actor_user_id !== link.actor_user_id ||
          job.resource_ref !== `notification-target:${link.target_id}` || link.webhook_url !== this.#webhookUrl(link.target_id)) throw changed();
      await this.#actor(this.db, link.actor_user_id);
      if (!(await this.#normal(this.db, "configure"))) throw new AppError(ErrorCode.EFFECT_DENIED, "Telegram webhook changes are held", 503);
      return { link, current };
    };
    const { link, current } = await assertCurrent();
    const client = new TelegramAdminClient(this.http, current.botToken);
    const active = async () => { await assertCurrent(); };
    await client.identity(active); await client.privateChat(link.chat_id, active);
    // Mark unknown BEFORE the write: a lost response must never generate usable controls.
    await this.db.transaction().execute(async (trx) => {
      await this.#writer(trx); await ctx.assertActive!(trx);
      const latest = await this.#link(trx, link.target_id);
      if (latest?.revision !== link.revision) throw changed();
      await trx.updateTable("telegram_admin_links").set({ webhook_state: "unknown" }).where("target_id", "=", link.target_id).execute();
    });
    const grant = await this.runtime.effectBrokerForDatabase(this.db).require("EXTERNAL_MUTATION", "telegram.setWebhook");
    await client.configureWebhook(grant, link.webhook_url, this.#secret(link), active);
    const proof = await client.webhook(active);
    if (proof.url !== link.webhook_url) throw changed();
    await this.db.transaction().execute(async (trx) => {
      await this.#writer(trx); await ctx.assertActive!(trx);
      const latest = await this.#link(trx, link.target_id), target = await this.#target(trx, link.target_id);
      await this.#actor(trx, link.actor_user_id);
      if (latest?.revision !== link.revision || target.binding !== link.target_binding || !(await this.#normal(trx, "configure"))) throw changed();
      await trx.updateTable("telegram_admin_links").set({ webhook_state: "registered", updated_at: nowIso() }).where("target_id", "=", link.target_id).execute();
    });
    return { registered: true };
  }

  async #source(db: Db, grabId: string) {
    let query = db.selectFrom("grabs").selectAll().where("id", "=", grabId);
    if (db.isTransaction && isPostgresDb(db)) query = query.forShare().noWait();
    const grab = await query.executeTakeFirst();
    if (!grab || grab.status !== "failed" || !grab.resource_ref || isAdultRef(grab.resource_ref) ||
        await isPrivateCorrelation(db, grab.correlation_id) || grab.import_plan_id !== null) throw changed();
    if (!/^(movie|episode|season|book-work|book-edition|audiobook-edition|comic-issue|comic-volume):[0-9a-f-]{36}$/i.test(grab.resource_ref)) throw changed();
    let clients = db.selectFrom("download_clients").selectAll().where("id", "=", grab.download_client_id ?? "");
    if (db.isTransaction && isPostgresDb(db)) clients = clients.forShare().noWait();
    const client = await clients.executeTakeFirst();
    if (!client || client.enabled !== 1) throw changed();
    const settings = openSettings(client.settings, this.runtime.secretBox);
    const binding = hash([grab.id, grab.resource_ref, grab.status, grab.release_title, grab.indexer_id, grab.download_client_id,
      grab.external_client_job_id, grab.failure_reason, grab.correlation_id, grab.representation_slot_id,
      grab.representation_slot_key, grab.representation_slot, grab.import_plan_id,
      { ...client, settings: Object.entries(settings).sort(([a], [b]) => a.localeCompare(b)) }]);
    return { grab, binding };
  }

  /** Runtime invokes this inside the existing scoped notification outbox delivery, never on GET. */
  async buttons(targetId: string, incidentId: string | undefined, message: NotificationMessage) {
    if (!incidentId || !["ACQUISITION_FAILED", "DOWNLOAD_STALLED"].includes(message.event)) return [];
    return this.db.transaction().execute(async (trx) => {
      await this.#writer(trx);
      const link = await this.#link(trx, targetId);
      if (!link || link.enabled !== 1 || link.webhook_state !== "registered") return [];
      try {
        await this.#actor(trx, link.actor_user_id);
        const current = await this.#target(trx, targetId);
        if (link.target_binding !== current.binding || current.target.enabled !== 1 || current.target.paused_at ||
            link.webhook_url !== this.#webhookUrl(targetId) || !(await this.#normal(trx, "block"))) return [];
        const incident = await trx.selectFrom("notification_incidents").selectAll().where("id", "=", incidentId).where("target_id", "=", targetId).executeTakeFirst();
        if (!incident || incident.privacy_scope === "adult" || !incident.correlation_id || !incident.resource_ref ||
            incident.resource_ref !== message.resourceRef || incident.event_class !== message.event) return [];
        const events = await trx.selectFrom("events").select(sql<string | null>`case when length(payload) <= 32768 then payload else null end`.as("payload")).where("type", "=", "download.failed")
          .where("correlation_id", "=", incident.correlation_id).where("resource_ref", "=", incident.resource_ref)
          .where("occurred_at", ">=", incident.first_seen_at).where("occurred_at", "<=", incident.last_seen_at).limit(21).execute();
        if (!events.length || events.length > 20) return [];
        const ids = new Set(events.map((event) => { try { return event.payload ? (JSON.parse(event.payload) as { grabId?: unknown }).grabId : null; } catch { return null; } }));
        if (ids.size !== 1) return [];
        const grabId = [...ids][0]; if (typeof grabId !== "string") return [];
        const source = await this.#source(trx, grabId);
        if (source.grab.correlation_id !== incident.correlation_id || source.grab.resource_ref !== incident.resource_ref) return [];
        const expired = await trx.selectFrom("telegram_download_actions").select("id").where("expires_at", "<", nowIso())
          .where((eb) => eb.or([eb("state", "!=", "queued"), eb.not(eb.exists(eb.selectFrom("jobs")
            .select("jobs.id").whereRef("jobs.id", "=", "telegram_download_actions.job_id").where("jobs.status", "in", ["queued", "running"])))]))
          .limit(100).execute();
        if (expired.length) await trx.deleteFrom("telegram_download_actions").where("id", "in", expired.map((row) => row.id)).execute();
        const count = await trx.selectFrom("telegram_download_actions").select((eb) => eb.fn.countAll<number>().as("n")).executeTakeFirstOrThrow();
        if (Number(count.n) >= 10_000) return [];
        const buttons: { text: string; callbackData: string }[] = [];
        for (const action of ["retry", "block"] as const) {
          if (action === "retry" && (!source.grab.representation_slot_key || !(await this.#normal(trx, "retry")))) continue;
          let row = await trx.selectFrom("telegram_download_actions").selectAll().where("target_id", "=", targetId)
            .where("incident_id", "=", incidentId).where("grab_id", "=", grabId).where("action", "=", action)
            .where("link_revision", "=", link.revision).where("source_binding", "=", source.binding).executeTakeFirst();
          if (!row) {
            const id = randomUUID(), now = nowIso();
            await trx.insertInto("telegram_download_actions").values({ id, nonce_hash: hash(this.#nonce(id, link)), target_id: targetId,
              actor_user_id: link.actor_user_id, link_revision: link.revision, incident_id: incidentId, grab_id: grabId,
              source_binding: source.binding, action, state: "ready", job_id: null, reason: null, created_at: now,
              expires_at: new Date(Date.now() + TTL).toISOString(), consumed_at: null }).execute();
            row = await trx.selectFrom("telegram_download_actions").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
          }
          if (row.state === "ready" && row.expires_at > nowIso()) buttons.push({ text: action === "retry" ? "Opnieuw proberen" : "Blokkeren", callbackData: this.#nonce(row.id, link) });
        }
        return buttons;
      } catch (error) { if (error instanceof AppError) return []; throw error; }
    });
  }

  /** Valid webhook envelopes are acknowledged even when held. No held click can execute later. */
  async callback(targetId: string, secretHeader: string | undefined, raw: unknown) {
    const parsed = telegramCallbackUpdateSchema.safeParse(raw);
    if (!secretHeader) throw gone();
    return this.db.transaction().execute(async (trx) => {
      await this.#writer(trx);
      const link = await this.#link(trx, targetId);
      if (!link || !equal(this.#secret(link), secretHeader)) throw gone();
      // Old pending non-callback updates are acknowledged without action; never replayed later.
      if (!parsed.success) return { ok: true as const, accepted: false };
      const callback = parsed.data.callback_query;
      const id = callback.data.slice(4, 40);
      let query = trx.selectFrom("telegram_download_actions").selectAll().where("id", "=", id).where("target_id", "=", targetId);
      if (isPostgresDb(trx)) query = query.forUpdate().noWait();
      const row = await query.executeTakeFirst();
      if (!row || !equal(row.nonce_hash, hash(callback.data)) || !equal(this.#nonce(id, link), callback.data) ||
          String(callback.from.id) !== link.telegram_user_id || String(callback.message.chat.id) !== link.chat_id) return { ok: true as const, accepted: false };
      if (row.state !== "ready") return { ok: true as const, accepted: false };
      const refuse = async (reason: string) => {
        await trx.updateTable("telegram_download_actions").set({ state: "refused", consumed_at: nowIso(), reason }).where("id", "=", row.id).execute();
        return { ok: true as const, accepted: false };
      };
      try {
        if (row.action !== "retry" && row.action !== "block") return refuse("unsupported-action");
        if (row.expires_at <= nowIso() || link.enabled !== 1 || link.webhook_state !== "registered" ||
            row.actor_user_id !== link.actor_user_id || row.link_revision !== link.revision) return refuse("link-or-action-expired");
        await this.#actor(trx, link.actor_user_id);
        const current = await this.#target(trx, targetId);
        if (current.binding !== link.target_binding || current.target.enabled !== 1 || current.target.paused_at ||
            link.webhook_url !== this.#webhookUrl(targetId)) return refuse("configuration-changed");
        if (!(await this.#normal(trx, row.action))) return refuse("mode-blocked");
        const source = await this.#source(trx, row.grab_id);
        if (source.binding !== row.source_binding) return refuse("download-changed");
        if (row.action === "block") {
          await addBlocklistEntry(trx, { grabId: source.grab.id, actor: link.actor_user_id, reason: "Explicitly blocked through linked Telegram administration" });
          await trx.updateTable("telegram_download_actions").set({ state: "done", consumed_at: nowIso() }).where("id", "=", row.id).execute();
          return { ok: true as const, accepted: true };
        }
        if (!source.grab.representation_slot_key) return refuse("unknown-canonical-slot");
        const job = await this.runtime.engine.enqueueInTransaction(trx, "acquire.search", { resourceRef: source.grab.resource_ref!,
          representationSlot: source.grab.representation_slot_key, telegramActionId: row.id },
          { actorUserId: link.actor_user_id, resourceRef: source.grab.resource_ref!, correlationId: randomUUID(),
            idempotencyKey: `telegram-download:${row.id}` });
        await trx.updateTable("telegram_download_actions").set({ state: "queued", job_id: job.id, consumed_at: nowIso() }).where("id", "=", row.id).execute();
        return { ok: true as const, accepted: true };
      } catch (error) { if (error instanceof AppError) return refuse("current-authority-or-source-unavailable"); throw error; }
    });
  }

  async answer(targetId: string, queryId: string, accepted: boolean): Promise<void> {
    const active = async () => {
      const link = await this.#link(this.db, targetId), current = await this.#target(this.db, targetId);
      if (!link || link.enabled !== 1 || link.target_binding !== current.binding || current.target.enabled !== 1) throw changed();
      await this.#actor(this.db, link.actor_user_id);
      if (!(await this.#normal(this.db, "configure"))) throw changed();
      return current;
    };
    const current = await active();
    const grant = await this.runtime.effectBrokerForDatabase(this.db).require("EXTERNAL_MUTATION", "telegram.answerCallbackQuery");
    await new TelegramAdminClient(this.http, current.botToken).answer(grant, queryId, accepted, async () => { await active(); });
  }

  /** Called at worker start and at the existing native beforeGrab fence, never a new scheduler. */
  async assertRetryCurrent(actionId: string, ctx: JobContext): Promise<TelegramRetryProof> {
    if (!ctx.assertActive) throw changed();
    await ctx.assertActive(); ctx.signal.throwIfAborted();
    const action = await this.db.selectFrom("telegram_download_actions").selectAll().where("id", "=", actionId).executeTakeFirst();
    if (!action || action.action !== "retry" || action.state !== "queued" || action.job_id !== ctx.jobId || action.expires_at <= nowIso()) throw changed();
    const link = await this.#link(this.db, action.target_id), target = await this.#target(this.db, action.target_id);
    const job = await this.db.selectFrom("jobs").select(["type", "resource_ref", "actor_user_id", "payload"]).where("id", "=", ctx.jobId).executeTakeFirst();
    if (!link || link.enabled !== 1 || link.webhook_state !== "registered" || link.revision !== action.link_revision ||
        link.actor_user_id !== action.actor_user_id || link.target_binding !== target.binding || target.target.enabled !== 1 || target.target.paused_at ||
        link.webhook_url !== this.#webhookUrl(link.target_id) || job?.type !== "acquire.search" || job.actor_user_id !== action.actor_user_id) throw changed();
    await this.#actor(this.db, action.actor_user_id);
    if (!(await this.#normal(this.db, "retry"))) throw changed();
    const source = await this.#source(this.db, action.grab_id);
    if (source.binding !== action.source_binding || !source.grab.representation_slot_key || job.resource_ref !== source.grab.resource_ref) throw changed();
    const payload = JSON.parse(job.payload) as { resourceRef?: unknown; representationSlot?: unknown; telegramActionId?: unknown };
    if (payload.telegramActionId !== action.id || payload.resourceRef !== source.grab.resource_ref || payload.representationSlot !== source.grab.representation_slot_key) throw changed();
    return { actionId, actorUserId: action.actor_user_id, resourceRef: source.grab.resource_ref!, representationSlot: source.grab.representation_slot_key };
  }

  async finishRetry(actionId: string, ctx: JobContext) {
    if (!ctx.assertActive) throw changed();
    await this.db.transaction().execute(async (trx) => {
      await this.#writer(trx); await ctx.assertActive!(trx);
      await trx.updateTable("telegram_download_actions").set({ state: "done" }).where("id", "=", actionId)
        .where("action", "=", "retry").where("state", "=", "queued").where("job_id", "=", ctx.jobId).execute();
    });
  }
}
