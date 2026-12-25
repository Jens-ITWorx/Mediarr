import type { ApiMessageDescriptor } from "@mediarr/contracts/core";
import { successDescriptor, type SuccessMessageKey } from "@mediarr/contracts/success-messages";
import { attentionListQuerySchema,attentionPageSchema,type AttentionPage } from "@mediarr/contracts";
import { projectAttentionIncident } from "./attentionActions.js";
import { randomUUID } from "node:crypto";
import type { Db, AttentionSeverity, AttentionState, RuntimeMode } from "@mediarr/database";
import { nowIso,isPostgresDb,sql } from "@mediarr/database";
import { EventLog, Outbox } from "@mediarr/jobs";
import { NotificationRouter, normalizeEvent } from "@mediarr/notifications";
import { sanitizeForEgress } from "@mediarr/networking";
import {
  explanationFor,
  readIncidentExplanation,
  type ExplainedIncidentKind,
  type IncidentExplanation,
} from "./incidentExplanations.js";
import { ADULT_REF_PREFIX, hidePrivateIncident, isPrivateCorrelation } from "./adultScope.js";
import { isReviewedMaintenanceOp } from "../effects/maintenance.js";
import { isReviewedConfigImportOp } from "../effects/observeConfigImport.js";
import { detectImportSilence } from "./importSilence.js";
import { accountExpiry, EXPIRY_WARNING_DAYS } from "./accountExpiry.js";
import { cookieExpiryState } from "./subtitleProviderAccess.js";

/**
 * Unified Operations Layer services (M35): global runtime modes, the deduplicated Attention Inbox,
 * the Health Coach (structured diagnosis + guided repair), and the Change Planner (impact + version
 * history + rollback). One coherent operational model — "what requires attention, why, and what can I
 * safely do about it?".
 */

export interface ModeSemantics {
  mode: RuntimeMode;
  allowsNewAcquisition: boolean;
  allowsBackground: boolean;
  allowsDestructive: boolean;
  allowsNewWork: boolean;
  impact: string[];
}

const MODE_SEMANTICS: Record<RuntimeMode, Omit<ModeSemantics, "mode">> = {
  normal: { allowsNewAcquisition: true, allowsBackground: true, allowsDestructive: true, allowsNewWork: true, impact: ["everything operates according to normal policy"] },
  paused: { allowsNewAcquisition: false, allowsBackground: true, allowsDestructive: true, allowsNewWork: true, impact: ["no new automatic acquisitions", "current downloads continue", "completed downloads may still import", "manual searches remain available"] },
  maintenance: { allowsNewAcquisition: false, allowsBackground: false, allowsDestructive: true, allowsNewWork: true, impact: ["scheduled/background jobs suppressed", "maintenance activity may still be explicitly invoked"] },
  safe: { allowsNewAcquisition: true, allowsBackground: true, allowsDestructive: false, allowsNewWork: true, impact: ["destructive automation disabled", "any workflow that would mutate/delete/recycle refuses or becomes plan-only", "read/search remain available"] },
  drain: { allowsNewAcquisition: false, allowsBackground: false, allowsDestructive: true, allowsNewWork: false, impact: ["no new work scheduled", "existing safe in-flight work allowed to complete"] },
};

export class RuntimeModeService {
  constructor(private readonly db: Db) {}
  async get(): Promise<RuntimeMode> {
    const row = await this.db.selectFrom("app_settings").select("value").where("key", "=", "runtime.mode").executeTakeFirst();
    const v = row?.value as RuntimeMode | undefined;
    return v && v in MODE_SEMANTICS ? v : "normal";
  }
  async semantics(mode?: RuntimeMode): Promise<ModeSemantics> { const m = mode ?? (await this.get()); return { mode: m, ...MODE_SEMANTICS[m] }; }
  describe(mode: RuntimeMode): string[] { return MODE_SEMANTICS[mode].impact; }
  async set(mode: RuntimeMode): Promise<void> {
    if (!(mode in MODE_SEMANTICS)) throw new Error(`unknown runtime mode ${mode}`);
    await this.db.updateTable("app_settings").set({ value: mode, updated_at: nowIso() }).where("key", "=", "runtime.mode").execute();
  }
  async observeStatus(): Promise<{ observe: boolean; since: string | null }> {
    const flag = await this.db.selectFrom("app_settings").select("value").where("key", "=", "runtime.denyAllSideEffects").executeTakeFirst();
    const since = await this.db.selectFrom("app_settings").select("value").where("key", "=", "runtime.shadowObserve.since").executeTakeFirst();
    return { observe: flag?.value === "1", since: flag?.value === "1" ? (since?.value ?? null) : null };
  }
  async setObserve(on: boolean): Promise<{ observe: boolean; since: string | null }> {
    const now = nowIso();
    await this.#upsert("runtime.denyAllSideEffects", on ? "1" : "0", now);
    if (on) await this.#upsert("runtime.shadowObserve.since", now, now);
    return this.observeStatus();
  }
  async #upsert(key: string, value: string, now: string): Promise<void> {
    const exists = await this.db.selectFrom("app_settings").select("key").where("key", "=", key).executeTakeFirst();
    if (exists) await this.db.updateTable("app_settings").set({ value, updated_at: now }).where("key", "=", key).execute();
    else await this.db.insertInto("app_settings").values({ key, value, updated_at: now }).execute();
  }
  async allowsDestructive(): Promise<boolean> { return (await this.semantics()).allowsDestructive; }
  async allowsNewAcquisition(): Promise<boolean> { return (await this.semantics()).allowsNewAcquisition; }
}

export type RiskClass = "read" | "acquire" | "mutate" | "destructive" | "schedule" | "maintenance";
export interface MutationDecision { allowed: boolean; planOnly: boolean; reason: string; reasonMessage?: ApiMessageDescriptor | undefined; mode: RuntimeMode; }
const acquireDenialMessages: Record<RuntimeMode, SuccessMessageKey> = {"normal":"successMessage.guard.acquire.normal","paused":"successMessage.guard.acquire.paused","maintenance":"successMessage.guard.acquire.maintenance","safe":"successMessage.guard.acquire.safe","drain":"successMessage.guard.acquire.drain"};
const scheduleDenialMessages: Record<RuntimeMode, SuccessMessageKey> = {"normal":"successMessage.guard.schedule.normal","paused":"successMessage.guard.schedule.paused","maintenance":"successMessage.guard.schedule.maintenance","safe":"successMessage.guard.schedule.safe","drain":"successMessage.guard.schedule.drain"};
const destructiveDenialMessages: Record<RuntimeMode, SuccessMessageKey> = {"normal":"successMessage.guard.destructive.normal","paused":"successMessage.guard.destructive.paused","maintenance":"successMessage.guard.destructive.maintenance","safe":"successMessage.guard.destructive.safe","drain":"successMessage.guard.destructive.drain"};
export class MutationGuard {
  constructor(private readonly modes: RuntimeModeService, private readonly denyAllSideEffects: () => Promise<boolean> = async () => false, private readonly scopedException: (op: string, risk: RiskClass) => Promise<boolean> = async () => false) {}
  async authorize(op: string, riskClass: RiskClass): Promise<MutationDecision> {
    const mode = await this.modes.get();
    if (riskClass === "read") return { allowed: true, planOnly: false, reason: "read", reasonMessage: successDescriptor("successMessage.guard.read"), mode };
    // D2b: own-bookkeeping pruning is permitted in every mode. Under DENY_ALL it stays default-closed
    // except for an op on the reviewed maintenance allowlist (effects/maintenance.ts).
    if (riskClass === "maintenance") {
      if (await this.denyAllSideEffects() && !isReviewedMaintenanceOp(op)) return { allowed: false, planOnly: false, reason: "observe profile — all side effects denied", reasonMessage: successDescriptor("successMessage.guard.observe"), mode };
      return { allowed: true, planOnly: false, reason: "allowed (reviewed bookkeeping maintenance)", reasonMessage: successDescriptor("successMessage.guard.maintenance"), mode };
    }
    // Migration configuration stays possible under DENY_ALL for the exact reviewed operations
    // in effects/observeConfigImport.ts. It is an ordinary mutation otherwise.
    const reviewedImport = riskClass === "mutate" && isReviewedConfigImportOp(op);
    if (!reviewedImport && await this.denyAllSideEffects() && !await this.scopedException(op, riskClass)) return { allowed: false, planOnly: riskClass === "destructive", reason: "observe profile — all side effects denied", reasonMessage: successDescriptor("successMessage.guard.observe"), mode };
    const sem = await this.modes.semantics(mode);
    switch (riskClass) {
      case "acquire": return { allowed: sem.allowsNewAcquisition, planOnly: false, reason: sem.allowsNewAcquisition ? "allowed" : `${mode} mode — new acquisition suppressed`, reasonMessage: successDescriptor(sem.allowsNewAcquisition ? "successMessage.guard.allowed" : acquireDenialMessages[mode]), mode };
      case "schedule": return { allowed: sem.allowsNewWork, planOnly: false, reason: sem.allowsNewWork ? "allowed" : `${mode} mode — no new work scheduled`, reasonMessage: successDescriptor(sem.allowsNewWork ? "successMessage.guard.allowed" : scheduleDenialMessages[mode]), mode };
      case "destructive": return { allowed: sem.allowsDestructive, planOnly: !sem.allowsDestructive, reason: sem.allowsDestructive ? "allowed" : `${mode} mode — destructive automation disabled (plan-only)`, reasonMessage: successDescriptor(sem.allowsDestructive ? "successMessage.guard.allowed" : destructiveDenialMessages[mode]), mode };
      case "mutate": return { allowed: true, planOnly: false, reason: "allowed", reasonMessage: successDescriptor("successMessage.guard.allowed"), mode };
    }
  }
  async allowsDestructive(op: string): Promise<boolean> { return (await this.authorize(op, "destructive")).allowed; }
}

interface RaiseIncidentBase {
  fingerprint: string;
  severity: AttentionSeverity;
  title: string;
  detail?: string | null;
  source: string;
  affected?: unknown;
  actions?: string[];
  /** The affected resource / correlation, when known; also read from `affected`. */
  resourceRef?: string | null;
  correlationId?: string | null;
}

/** Resource refs and correlation ids named by an incident (bounded walk of `affected`). */
function incidentEvidence(input: RaiseIncidentBase): { refs: string[]; correlations: string[] } {
  const refs: string[] = input.resourceRef ? [input.resourceRef] : [];
  const correlations: string[] = input.correlationId ? [input.correlationId] : [];
  let budget = 200;
  const walk = (value: unknown, key: string | null, depth: number): void => {
    if (budget-- <= 0 || depth > 4 || value === null || value === undefined) return;
    if (typeof value === "string") {
      if (value.startsWith(ADULT_REF_PREFIX)) refs.push(value);
      if (key === "correlationId") correlations.push(value);
      return;
    }
    if (Array.isArray(value)) for (const item of value) walk(item, key, depth + 1);
    else if (typeof value === "object")
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) walk(v, k, depth + 1);
  };
  walk(input.affected, null, 0);
  return { refs, correlations };
}

/** Listing scope: outside the adult privacy scope, privacy-scoped incidents are omitted. */
export interface AttentionScope {
  adult: boolean;
}

/**
 * A kind with a catalogued explanation may override it; any other kind must explain itself, so a
 * new routine failure cannot reach the inbox without what/why/impact/safety/attempted/next step.
 */
export type RaiseIncidentInput = RaiseIncidentBase &
  (
    | { kind: ExplainedIncidentKind; explanation?: IncidentExplanation }
    | { kind: string; explanation: IncidentExplanation }
  );

export class AttentionInbox {
  constructor(private readonly db: Db) {}

  /** `adult` when the incident concerns an adult ref or a private (adult) correlation. */
  async #privacyScopeFor(input: RaiseIncidentBase): Promise<string | null> {
    const evidence = incidentEvidence(input);
    if (evidence.refs.some((ref) => ref.startsWith(ADULT_REF_PREFIX))) return "adult";
    for (const correlationId of evidence.correlations.slice(0, 10))
      if (await isPrivateCorrelation(this.db, correlationId)) return "adult";
    return null;
  }

  async raise(input: RaiseIncidentInput): Promise<string> {
    const safe = sanitizeForEgress(input).value;
    const privacy = await this.#privacyScopeFor(safe);
    const explained = explanationFor(safe.kind, safe.explanation);
    // Stored bounded and complete, exactly as it will be read back.
    const bounded = explained ? readIncidentExplanation(JSON.stringify(explained)) : null;
    const explanation = bounded ? JSON.stringify(bounded) : null;
    const now = nowIso();
    const open = await this.db.selectFrom("attention_incidents").selectAll().where("fingerprint", "=", safe.fingerprint).where("state", "=", "open").executeTakeFirst();
    if (open) {
      const occurrences = open.occurrences + 1;
      await this.db.updateTable("attention_incidents").set({ occurrences, last_seen_at: now, severity: safe.severity, title: safe.title, detail: safe.detail ?? open.detail, affected: safe.affected !== undefined ? JSON.stringify(safe.affected) : open.affected, ...(safe.actions !== undefined ? { actions: JSON.stringify(safe.actions) } : {}), explanation: explanation ?? open.explanation, updated_at: now, ...(privacy ? { privacy_scope: privacy } : {}) }).where("id", "=", open.id).execute();
      await this.#routeNotification(open.id, safe, occurrences, privacy ?? open.privacy_scope);
      return open.id;
    }
    const id = randomUUID();
    await this.db.insertInto("attention_incidents").values({ id, fingerprint: safe.fingerprint, kind: safe.kind, severity: safe.severity, title: safe.title, detail: safe.detail ?? null, source: safe.source, affected: safe.affected !== undefined ? JSON.stringify(safe.affected) : null, actions: JSON.stringify(safe.actions ?? []), occurrences: 1, first_seen_at: now, last_seen_at: now, state: "open", snoozed_until: null, resolved_at: null, updated_at: now, explanation, privacy_scope: privacy }).execute();
    await this.#routeNotification(id, safe, 1, privacy);
    return id;
  }

  async #routeNotification(incidentId: string, input: RaiseIncidentInput, occurrences: number, privacy: string | null): Promise<void> {
    if (input.source === "notifications") return;
    try {
      await this.#ensureNotificationSweepSchedule();
      // A privacy-scoped incident emits no title/detail and rides a private correlation, so the
      // event is hidden from shared lists and its notification is routed as the adult domain.
      const correlationId = privacy ? `attention-private:${incidentId}` : undefined;
      if (correlationId) await this.db.insertInto("privacy_correlations").values({ correlation_id: correlationId, scope: "adult", created_at: nowIso() }).onConflict((c) => c.column("correlation_id").doNothing()).execute();
      const payload = privacy ? { severity: input.severity, title: null, detail: null, source: input.source, occurrences, privacyScope: privacy } : { severity: input.severity, title: input.title, detail: input.detail ?? null, source: input.source, occurrences };
      const event = await new EventLog(this.db).append("attention.raised", { resourceRef: `attention:${incidentId}`, ...(correlationId ? { correlationId } : {}), payload });
      const base = normalizeEvent({ type: event.type, resourceRef: event.resourceRef, correlationId: event.correlationId, occurredAt: event.occurredAt, payload: event.payload as Record<string, unknown> });
      const normalized = base && privacy ? { ...base, domain: "adult", title: "Attention", detail: null, representation: null } : base;
      if (!normalized) return;
      const router = new NotificationRouter(this.db);
      const routed = await router.route(normalized);
      const outbox = new Outbox(this.db);
      for (const decision of routed.decisions) {
        if (decision.action !== "deliver") continue;
        const payload = await router.messageFor(decision.incidentId);
        if (!payload) continue;
        await outbox.enqueue("notification", { targetId: decision.targetId, message: { event: payload.eventClass, title: `Mediarr: ${payload.title}`, body: payload.body, resourceRef: payload.resourceRef, occurredAt: payload.occurredAt, severity: payload.severity }, incidentId: decision.incidentId }, { dedupeKey: `incident:${decision.incidentId}` });
      }
    } catch {
      // Attention persistence is primary; notification routing must never erase the incident.
    }
  }

  async #ensureNotificationSweepSchedule(): Promise<void> {
    const name = "notifications-sweep";
    const now = nowIso();
    const schedule = JSON.stringify({ kind: "interval", everyMs: 60_000 });
    const existing = await this.db.selectFrom("job_schedules").select(["name"]).where("name", "=", name).executeTakeFirst();
    if (existing) {
      await this.db.updateTable("job_schedules").set({ job_type: "notifications.sweep", schedule, payload: JSON.stringify(null), enabled: 1, updated_at: now }).where("name", "=", name).execute();
      return;
    }
    await this.db.insertInto("job_schedules").values({ name, job_type: "notifications.sweep", schedule, payload: JSON.stringify(null), enabled: 1, next_run_at: new Date(Date.now() + 60_000).toISOString(), last_enqueued_at: null, created_at: now, updated_at: now }).execute();
  }

  async recover(fingerprint: string): Promise<void> {
    const safeFingerprint=sanitizeForEgress(fingerprint).value,at=nowIso();
    await this.db.updateTable("attention_incidents").set({state:"resolved",resolved_at:at,snoozed_until:null,updated_at:at}).where("fingerprint","=",safeFingerprint).where("state","in",["open","snoozed"]).execute();
  }
  /** Current health evidence clears every older active finding, including snoozed records.
   * JSON membership keeps this one SQL statement independent of host parameter/500-row limits. */
  async recoverAbsent(source:string,active:readonly string[],observedBefore:string):Promise<void>{
    const activeJson=JSON.stringify(active),at=nowIso();
    const absent=isPostgresDb(this.db)
      ? sql<boolean>`not exists(select 1 from jsonb_array_elements_text(cast(${activeJson} as jsonb)) a(value) where a.value=attention_incidents.fingerprint)`
      : sql<boolean>`not exists(select 1 from json_each(${activeJson}) a where a.value=attention_incidents.fingerprint)`;
    await this.db.updateTable("attention_incidents").set({state:"resolved",resolved_at:at,snoozed_until:null,updated_at:at}).where("source","=",source).where("state","in",["open","snoozed"]).where("last_seen_at","<",observedBefore).where(absent).execute();
  }
  async resolve(id:string):Promise<void>{const at=nowIso();await this.db.updateTable("attention_incidents").set({state:"resolved",resolved_at:at,snoozed_until:null,updated_at:at}).where("id","=",id).where("state","in",["open","snoozed"]).execute();}
  async snooze(id: string, until: string): Promise<void> { await this.db.updateTable("attention_incidents").set({ state: "snoozed", snoozed_until: until, updated_at: nowIso() }).where("id", "=", id).where("state","in",["open","snoozed"]).execute(); }
  /** `scope` defaults closed: privacy-scoped (adult) incidents are listed only with `{ adult: true }`. */
  async list(filter: { state?: AttentionState; severity?: AttentionSeverity } = {}, scope: AttentionScope = { adult: false }) {
    let q = this.db.selectFrom("attention_incidents").selectAll();
    if (!scope.adult) q = q.where(hidePrivateIncident("attention_incidents.privacy_scope"));
    if (filter.state) q = q.where("state", "=", filter.state);
    if (filter.severity) q = q.where("severity", "=", filter.severity);
    const rows = await q.orderBy("severity").orderBy("last_seen_at", "desc").limit(500).execute();
    return rows.map((r) => sanitizeForEgress({ ...r, affected: r.affected ? JSON.parse(r.affected) : null, actions: JSON.parse(r.actions) as string[], state: r.state as AttentionState, explanation: readIncidentExplanation(r.explanation) ?? explanationFor(r.kind, undefined) }).value);
  }
  async counts(scope:AttentionScope={adult:false}):Promise<{critical:number;warning:number;info:number;open:number}>{
    const all=await this.countsAll(scope);return {critical:all.critical,warning:all.warning,info:all.info,open:all.open};
  }
  async countsAll(scope:AttentionScope={adult:false}){
    let query=this.db.selectFrom("attention_incidents");if(!scope.adult)query=query.where(hidePrivateIncident("attention_incidents.privacy_scope"));
    const row=await query.select([
      sql<number>`coalesce(sum(case when state='open' and severity='critical' then 1 else 0 end),0)`.as("critical"),
      sql<number>`coalesce(sum(case when state='open' and severity='warning' then 1 else 0 end),0)`.as("warning"),
      sql<number>`coalesce(sum(case when state='open' and severity='info' then 1 else 0 end),0)`.as("info"),
      sql<number>`coalesce(sum(case when state='open' then 1 else 0 end),0)`.as("open"),
      sql<number>`coalesce(sum(case when state='snoozed' then 1 else 0 end),0)`.as("snoozed"),
      sql<number>`coalesce(sum(case when state='resolved' then 1 else 0 end),0)`.as("resolved"),
    ]).executeTakeFirstOrThrow();
    return {critical:Number(row.critical),warning:Number(row.warning),info:Number(row.info),open:Number(row.open),snoozed:Number(row.snoozed),resolved:Number(row.resolved)};
  }
  async page(input:unknown,scope:AttentionScope={adult:false}):Promise<AttentionPage>{
    if(!this.db.isTransaction){const tx=this.db.transaction();return (isPostgresDb(this.db)?tx.setIsolationLevel("repeatable read"):tx).execute(trx=>new AttentionInbox(trx).page(input,scope));}
    const filter=attentionListQuerySchema.parse(input);
    let query=this.db.selectFrom("attention_incidents");if(!scope.adult)query=query.where(hidePrivateIncident("attention_incidents.privacy_scope"));
    let filtered=query;if(filter.state)filtered=filtered.where("state","=",filter.state);if(filter.severity)filtered=filtered.where("severity","=",filter.severity);
    const total=Number((await filtered.select(eb=>eb.fn.countAll<number>().as("n")).executeTakeFirstOrThrow()).n);
    const ordered=filter.state==="resolved"?filtered.orderBy("resolved_at","desc").orderBy("id")
      :filtered.orderBy(sql<number>`case severity when 'critical' then 0 when 'warning' then 1 else 2 end`).orderBy("first_seen_at").orderBy("id");
    const rows=await ordered.selectAll().offset(filter.offset).limit(filter.limit).execute();
    const notificationFailures=filter.includeNotificationFailures?await query.selectAll().where("state","=","open").where("kind","=","notification_delivery_failing").orderBy("first_seen_at").orderBy("id").limit(500).execute():undefined;
    return attentionPageSchema.parse({incidents:rows.map(projectAttentionIncident),...(notificationFailures?{notificationFailures:notificationFailures.map(projectAttentionIncident)}:{}),counts:await this.countsAll(scope),pagination:{offset:filter.offset,limit:filter.limit,total,hasMore:filter.offset+rows.length<total}});
  }

}

export interface Diagnosis {
  id: string;
  problem: string;
  likelyCause: string;
  impact: string;
  dataSafety: string;
  evidence: Record<string, unknown>;
  attempted: string;
  recommended: string;
  retest: string;
  repair?: { kind: string; label: string; risk: "low" | "destructive" };
}

export class HealthCoach {
  constructor(private readonly db: Db) {}
  async diagnose(): Promise<Diagnosis[]> {
    const out: Diagnosis[] = [];
    const integrations = await this.db.selectFrom("integrations").select(["id", "kind", "name", "last_health"]).where("enabled", "=", 1).execute();
    for (const i of integrations) {
      const health = i.last_health ? (JSON.parse(i.last_health) as { ok?: boolean; detail?: string }) : null;
      if (health && health.ok === false) out.push({ id: `integration:${i.id}`, problem: `${i.name} (${i.kind}) is unreachable or rejecting requests`, likelyCause: /token|key|auth/i.test(health.detail ?? "") ? "credential rejected — check the API key/token" : "the service is down or the URL/port is wrong", impact: "operations that depend on this integration are degraded", dataSafety: "no media files were modified", evidence: { detail: health.detail ?? "unhealthy" }, attempted: "Mediarr recorded the last health check result", recommended: "verify the URL and credential, then retest", retest: `POST /api/v1/integrations/${i.id}/test`, repair: { kind: `retest-integration:${i.id}`, label: "Retest connection", risk: "low" } });
    }
    const clients = await this.db.selectFrom("download_clients").select(["id", "name", "kind", "settings"]).where("enabled", "=", 1).execute();
    for (const c of clients) {
      const settings = safe(c.settings);
      const mappings = Array.isArray(settings.pathMappings) ? settings.pathMappings : [];
      const hasValidMapping = mappings.some((mapping) => Boolean(mapping) && typeof mapping === "object" && typeof (mapping as Record<string, unknown>).remotePrefix === "string" && typeof (mapping as Record<string, unknown>).localPrefix === "string" && ((mapping as Record<string, unknown>).remotePrefix as string).trim().length > 0 && ((mapping as Record<string, unknown>).localPrefix as string).trim().length > 0);
      const blackholeOutput = (c.kind === "blackhole" && typeof settings.outputDir === "string" && settings.outputDir.trim().length > 0 ? settings.outputDir : null) ?? ((c.kind === "realdebrid" || c.kind === "getcomics") && typeof settings.downloadDir === "string" && settings.downloadDir.trim().length > 0 ? settings.downloadDir : null);
      if (!hasValidMapping && !blackholeOutput) out.push({ id: `path-mapping:${c.id}`, problem: `${c.name} download path may be unreachable`, likelyCause: "missing Remote Path Mapping between the client's save path and Mediarr's view", impact: "completed downloads cannot be imported until the path is reachable", dataSafety: "no media files were modified", evidence: { configuredMappings: mappings.length, mediarrSees: "(no valid mapping configured)" }, attempted: "Mediarr compared the client's reported path to its configured mappings", recommended: "configure a Remote Path Mapping, then retest", retest: "run a library integrity scan", repair: { kind: "configure-path-mapping", label: "Configure mapping", risk: "low" } });
    }
    // FE072: a paid client account (only where the client's API reports its end date) ending soon
    const expiring = await this.db.selectFrom("download_clients as c").innerJoin("download_client_health as h", "h.client_id", "c.id").select(["c.id", "c.name", "c.kind", "h.account_expires_at"]).where("c.enabled", "=", 1).where("h.account_expires_at", "is not", null).execute();
    for (const c of expiring) {
      const expiry = accountExpiry(c.account_expires_at, new Date());
      if (expiry.state !== "soon" && expiry.state !== "expired") continue;
      out.push({ id: `account-expiry:${c.id}`, problem: expiry.state === "expired" ? `${c.name} account has expired` : `${c.name} account ends in ${expiry.daysLeft} day(s)`, likelyCause: `the paid subscription reported by ${c.kind} ends on ${expiry.expiresAt.slice(0, 10)}`, impact: "downloads through this client stop when the subscription ends", dataSafety: "no media files were modified", evidence: { expiresAt: expiry.expiresAt, daysLeft: expiry.daysLeft, warningDays: EXPIRY_WARNING_DAYS }, attempted: "Mediarr read the account end date from the client's own connection test", recommended: "renew the subscription, then retest the client", retest: "the next download-client observation re-reads the date" });
    }
    // ST075: a pasted subtitle-provider cookie that ends within a day (or already ended). Only the
    // unsealed expiry date is read; the cookie itself is never opened here.
    const subtitleRows = await this.db.selectFrom("subtitle_providers").select(["id", "kind", "name", "settings", "enabled"]).where("enabled", "=", 1).execute();
    for (const row of subtitleRows) {
      const settings = safe(row.settings);
      const expiresAt = typeof settings.accessExpiresAt === "string" ? settings.accessExpiresAt : null;
      if (!settings.cookie || !expiresAt) continue;
      const state = cookieExpiryState(expiresAt, new Date());
      if (state !== "soon" && state !== "expired") continue;
      const day = new Date(expiresAt).toISOString().slice(0, 16).replace("T", " ");
      out.push({ id: `subtitle-cookie-expiry:${row.kind}`, problem: state === "expired" ? `The pasted cookie for ${row.name} has expired` : `The pasted cookie for ${row.name} expires within a day`, likelyCause: `the cookie is valid until ${day} UTC (${settings.accessExpirySource === "token" ? "read from the signed token inside it" : "as entered by an administrator"})`, impact: "subtitle searches through this provider fail silently once the cookie expires", dataSafety: "no media files were modified", evidence: { provider: row.kind, expiresAt: new Date(expiresAt).toISOString() }, attempted: "Mediarr compared the stored expiry date of the cookie with the current time", recommended: "sign in to the provider in a browser, copy a fresh cookie and paste it in Settings → Subtitles → Providers", retest: "the next operations sweep re-checks automatically" });
    }
    // FE057: followed episodes aired but nothing arrived for days — a quietly broken chain
    // A metadata provider whose stored key is refused keeps failing quietly: enrichment through it
    // stops while the other providers carry on. Name it, so the owner can replace or remove the key.
    const refusedProviders = await this.db
      .selectFrom("metadata_provider_health")
      .select(["provider", "consecutive_failures", "last_fail_at", "last_ok_at", "last_error"])
      .where("consecutive_failures", ">", 0)
      .execute();
    for (const p of refusedProviders) {
      if (!/rejected the configured credential/.test(p.last_error ?? "")) continue;
      if (p.last_ok_at && p.last_fail_at && p.last_ok_at > p.last_fail_at) continue;
      out.push({ id: `metadata-credential:${p.provider}`, problem: `${p.provider.toUpperCase()} refuses the configured API key`, likelyCause: "the stored key (or subscriber PIN) is invalid, expired or revoked", impact: `metadata and artwork from ${p.provider.toUpperCase()} are not refreshed; the other providers keep working`, dataSafety: "no media files were modified", evidence: { consecutiveFailures: p.consecutive_failures, lastFailAt: p.last_fail_at, lastOkAt: p.last_ok_at }, attempted: "Mediarr pauses requests with this key for six hours at a time", recommended: `enter a valid key in Settings → Metadata providers, or remove the stored credential${p.provider === "tvdb" ? "; TheTVDB needs a v4 key (36 characters, with dashes) and, for a subscriber key, its PIN — a v3 or TMDB key (32 characters) is refused" : ""}`, retest: "saving the credential retries at once" });
    }
    const silence = await detectImportSilence(this.db);
    if (silence) out.push({ id: "import-silence:episodes", problem: `Nothing imported for ${silence.windowDays} days while ${silence.missingAired} followed episodes aired`, likelyCause: silence.likelyCause, impact: "new episodes are not arriving in the library", dataSafety: "no media files were modified", evidence: { missingAired: silence.missingAired, sample: silence.sample, lastEpisodeImportAt: silence.lastEpisodeImportAt }, attempted: "Mediarr compared aired, monitored episodes with the files that arrived", recommended: "check indexers, the download client and Activity, then run a search for the missing episodes", retest: "the next operations sweep re-checks automatically" });
    return sanitizeForEgress(out).value;
  }
}

export interface ChangeImpact {
  area: string;
  before: unknown;
  after: unknown;
  affectedEntities: { value: number; confidence: "known" | "estimated" | "unknown" };
  existingFiles: { value: number; confidence: "known" | "estimated" | "unknown" };
  estimatedOps: { hardlinkPreservingMoves: number | null; crossDeviceCopies: number | null; collisions: number | null; confidence: "estimated" | "unknown" };
  estimatedDataMovementBytes: { value: number | null; confidence: "estimated" | "unknown" };
  rollback: { possible: boolean; note: string };
  /** Policy changes: how the Hunt's upgrade targets change (search impact, not file movement). */
  searches?: {
    scope?: "bounded-current-video-candidates";
    scanned?: number; scanLimit?: 400; unknownBefore?: number; unknownAfter?: number;
    upgradeTargetsBefore: number;
    upgradeTargetsAfter: number;
    newlyEligible: number;
    noLongerEligible: number;
    complete: boolean;
    sampleNewlyEligible: string[];
    sampleNoLongerEligible: string[];
  };
  /** Representation profile changes: per-slot realized representations, files and new wants. */
  representation?: {
    domain: string;
    governedItems: number;
    slots: {
      key: string;
      change: "added" | "removed" | "changed" | "unchanged";
      changedFields: string[];
      representations: number;
      withFiles: number;
      newlyWanted: number;
    }[];
    newlyWanted: number;
    filesInRemovedSlots: number;
  };
  /** Naming changes: how the rename projection changes over the scanned library items. */
  naming?: {
    itemsScanned: number;
    complete: boolean;
    filesScanned: number;
    renamesBefore: number;
    renamesAfter: number;
    targetsChanged: number;
    needsReviewAfter: number;
    sample: { resourceRef: string; currentPath: string; proposedPath: string | null }[];
  };
}

export class ChangePlanner {
  constructor(private readonly db: Db) {}
  async planRootChange(input: { domain: string; oldRoot: string; newRoot: string }): Promise<ChangeImpact> {
    const norm = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "");
    const oldRoot = norm(input.oldRoot);
    const files = await this.db.selectFrom("file_assets").select(["path", "size_bytes"]).where("missing_since", "is", null).execute();
    const affected = files.filter((f) => norm(f.path).startsWith(oldRoot + "/"));
    return { area: "root-folder", before: { root: input.oldRoot }, after: { root: input.newRoot }, affectedEntities: { value: affected.length, confidence: "known" }, existingFiles: { value: affected.length, confidence: "known" }, estimatedOps: { hardlinkPreservingMoves: affected.length, crossDeviceCopies: null, collisions: 0, confidence: "estimated" }, estimatedDataMovementBytes: { value: null, confidence: "unknown" }, rollback: { possible: affected.length === 0, note: affected.length === 0 ? "no files affected — trivially reversible" : "files will be relocated; rollback requires moving them back and is planned, not a config restore" } };
  }
  async recordChange(input: { area: string; actor?: string | null; before: unknown; after: unknown; reason?: string | null; rollback?: unknown; status?: "planned" | "applied" }): Promise<{ id: string; version: number }> {
    const last = await this.db.selectFrom("config_changes").select(["config_version"]).orderBy("config_version", "desc").executeTakeFirst();
    const version = (last?.config_version ?? 0) + 1;
    const id = randomUUID();
    const now = nowIso();
    await this.db.insertInto("config_changes").values({ id, area: input.area, actor: input.actor ?? null, before: JSON.stringify(input.before), after: JSON.stringify(input.after), reason: input.reason ?? null, config_version: version, rollback: input.rollback !== undefined ? JSON.stringify(input.rollback) : null, status: input.status ?? "applied", created_at: now, applied_at: input.status === "planned" ? null : now }).execute();
    return { id, version };
  }
  async history(limit = 100) { return this.db.selectFrom("config_changes").selectAll().orderBy("config_version", "desc").limit(limit).execute(); }
}

function safe(json: string): Record<string, unknown> {
  try { const v = JSON.parse(json) as unknown; return v && typeof v === "object" ? (v as Record<string, unknown>) : {}; } catch { return {}; }
}
