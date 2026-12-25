import { createHash, randomUUID } from "node:crypto";
import type { Db, NotificationRulesTable } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { sanitizeForEgress } from "@mediarr/networking";
import {
  ADULT_DOMAIN,
  EVENT_CLASSES,
  SEVERITY_RANK,
  type NormalizedEvent,
  type NotificationEventClass,
  type NotificationSeverity,
} from "./taxonomy.js";

/** The delivery-health verdict after one attempt — returned so callers can raise/clear Attention. */
export interface DeliveryHealth {
  health: "healthy" | "degraded" | "failing";
  consecutiveFailures: number;
  /** ST087: true when THIS failure paused the target (it was not paused before) */
  pausedNow?: boolean;
}

/** ST087: consecutive failures after which a target stops retrying until the operator resumes it. */
export const NOTIFICATION_PAUSE_AFTER_FAILURES = 5;

export interface RoutingDecision {
  ruleId: string;
  ruleName: string;
  targetId: string;
  action: "deliver" | "digest" | "defer" | "grouped";
  incidentId: string;
  occurrences: number;
  reason: string;
  deferredUntil: string | null;
}

export interface RoutingResult {
  event: NormalizedEvent;
  decisions: RoutingDecision[];
  rejected: { ruleId: string; ruleName: string; reason: string }[];
}

export interface NotificationMessagePayload {
  incidentId: string;
  eventClass: NotificationEventClass;
  severity: NotificationSeverity;
  title: string;
  body: string;
  occurrences: number;
  resourceRef: string | null;
  domain: string | null;
  occurredAt: string;
  correlationId: string | null;
}

type DeliveryState = "pending" | "delivering" | "delivered" | "dead";

function parseJsonArray(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function parseOutboxPayload(value: string): {
  incidentId: string | null;
  digestIncidentIds: string[];
} {
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    return {
      incidentId: typeof parsed.incidentId === "string" ? parsed.incidentId : null,
      digestIncidentIds: Array.isArray(parsed.digestIncidentIds)
        ? parsed.digestIncidentIds.filter((id): id is string => typeof id === "string")
        : [],
    };
  } catch {
    return { incidentId: null, digestIncidentIds: [] };
  }
}

/**
 * A quiet-hours window: `HH:MM-HH:MM`, optionally limited to ISO weekdays (1 = Monday) with
 * `@1,2,3,4,5` (ST082). A window that wraps past midnight belongs to the day it starts.
 */
export const QUIET_HOURS_WINDOW = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})(?:@([1-7](?:,[1-7]){0,6}))?$/;

export function inQuietHours(window: string, at: Date): boolean {
  const m = QUIET_HOURS_WINDOW.exec(window.trim());
  if (!m) return false;
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  const now = at.getHours() * 60 + at.getMinutes();
  const days = m[5] ? new Set(m[5].split(",").map(Number)) : null;
  const today = ((at.getDay() + 6) % 7) + 1;
  const yesterday = ((today + 5) % 7) + 1;
  const on = (day: number) => !days || days.has(day);
  if (start <= end) return now >= start && now < end && on(today);
  if (now >= start) return on(today);
  return now < end && on(yesterday);
}

export function quietHoursEnd(window: string, at: Date): string {
  const m = QUIET_HOURS_WINDOW.exec(window.trim());
  if (!m) return at.toISOString();
  const end = new Date(at);
  end.setHours(Number(m[3]), Number(m[4]), 0, 0);
  if (end.getTime() <= at.getTime()) end.setDate(end.getDate() + 1);
  return end.toISOString();
}

export function fingerprintFor(ruleId: string, event: NormalizedEvent): string {
  const scope = bundles(event) ? event.group!.ref : (event.resourceRef ?? event.domain ?? "global");
  return createHash("sha256").update(`${ruleId}|${event.class}|${scope}`).digest("hex");
}

/** FE067: good-news classes a "series I watch" rule narrows; failures always stay. */
export const WATCHED_ONLY_CLASSES: ReadonlySet<NotificationEventClass> = new Set([
  "ACQUISITION_STARTED",
  "ACQUISITION_COMPLETED",
  "IMPORT_COMPLETED",
]);
export const WATCHED_WINDOW_DAYS = 90;

/** FE067: the series an event is about (episode, season or series ref), or null. */
export function watchedFilterTarget(
  event: Pick<NormalizedEvent, "class" | "resourceRef" | "group">
): { kind: "episode" | "series"; id: string } | null {
  if (!WATCHED_ONLY_CLASSES.has(event.class)) return null;
  for (const ref of [event.resourceRef, event.group?.ref]) {
    if (!ref) continue;
    const episode = /^episode:([A-Za-z0-9-]{1,64})$/.exec(ref);
    if (episode) return { kind: "episode", id: episode[1]! };
    const series = /^(?:series|season|seasons):([A-Za-z0-9-]{1,64})(?::.*)?$/.exec(ref);
    if (series) return { kind: "series", id: series[1]! };
  }
  return null;
}

/** SN089: the refs a title mute may be keyed on: the event's own ref and its title group. */
export function mutedRefCandidates(event: Pick<NormalizedEvent, "resourceRef" | "group">): string[] {
  return [...new Set([event.resourceRef, event.group?.ref].filter((ref): ref is string => Boolean(ref)))];
}

/** FE066 / SN088: classes whose events of one title bundle into one notification. */
export const BUNDLED_CLASSES: ReadonlySet<NotificationEventClass> = new Set(["IMPORT_COMPLETED"]);

/** Whether this event bundles per title (it carries a resolved title group and a bundled class). */
export function bundles(event: NormalizedEvent): boolean {
  return Boolean(event.group) && BUNDLED_CLASSES.has(event.class);
}

const BUNDLE_UNITS: Record<string, [string, string]> = {
  series: ["episode", "episodes"],
  music: ["track", "tracks"],
};

/**
 * The bundled title: "Severance: 12 episodes imported". The unit follows the incident's domain;
 * anything else is counted as imports.
 */
export function bundledTitle(title: string, domain: string | null, occurrences: number): string {
  const [one, many] = BUNDLE_UNITS[domain ?? ""] ?? ["import", "imports"];
  return `${title}: ${occurrences} ${occurrences === 1 ? one : many} imported`;
}

/**
 * A delivered warning incident that keeps recurring inside its grouping window escalates once to
 * critical at this many occurrences and is delivered again, so a persistent problem is not hidden
 * behind the grouping that keeps a noisy one quiet.
 */
export const ESCALATE_AFTER_OCCURRENCES = 10;

// Detail pages where the ref carries the page's own id; otherwise the domain's library page.
const DOMAIN_LINKS: Record<string, (id: string) => string> = {
  movie: (id) => `/movie/${id}`,
  series: (id) => `/series/${id}`,
  "podcast-show": (id) => `/podcasts/${id}`,
  artist: (id) => `/music/artists/${id}`,
  "book-work": (id) => `/books/${id}`,
  episode: () => "/series",
  album: () => "/music",
  "music-rendition": () => "/music",
  "book-edition": () => "/books",
  "audiobook-edition": (id) => `/audiobooks/${id}`,
  "podcast-episode": () => "/podcasts",
  "comic-issue": () => "/comics",
  "periodical-issue": () => "/periodicals",
  "creator-media": () => "/creators",
  // SN087: an incident opens its own row in the attention list, which lights up on arrival
  attention: (id) => `/operations#attention-${id}`,
};

/** An actionable link into Mediarr for a notification's resource (null without a public URL). */
export function resourceLink(publicUrl: string | null | undefined, resourceRef: string | null | undefined): string | null {
  if (!publicUrl) return null;
  const base = publicUrl.replace(/\/+$/, "");
  return `${base}${resourcePath(resourceRef)}`;
}

/** The same-origin app path for a notification's resource (always a path; `/activity` fallback). */
export function resourcePath(resourceRef: string | null | undefined): string {
  const match = resourceRef ? /^([a-z-]+):([A-Za-z0-9-]{1,64})$/.exec(resourceRef) : null;
  return match && DOMAIN_LINKS[match[1]!] ? DOMAIN_LINKS[match[1]!]!(match[2]!) : "/activity";
}

export class NotificationRouter {
  constructor(private readonly db: Db) {}

  /** App setting that opts adult-domain events into notification fan-out (off by default). */
  static readonly ADULT_NOTIFICATIONS_KEY = "adult.notifications";

  async route(event: NormalizedEvent, now = new Date()): Promise<RoutingResult> {
    const safeEvent = await this.#privacyClassified(sanitizeForEgress(event).value);
    const adult = safeEvent.domain === ADULT_DOMAIN;
    const adultOptIn = adult && (await this.#setting(NotificationRouter.ADULT_NOTIFICATIONS_KEY)) === "1";
    const rules = await this.db
      .selectFrom("notification_rules")
      .innerJoin("notification_targets", "notification_targets.id", "notification_rules.target_id")
      .select([
        "notification_rules.id as id",
        "notification_rules.target_id as target_id",
        "notification_rules.name as name",
        "notification_rules.enabled as enabled",
        "notification_rules.priority as priority",
        "notification_rules.event_classes as event_classes",
        "notification_rules.min_severity as min_severity",
        "notification_rules.domains as domains",
        "notification_rules.user_id as user_id",
        "notification_rules.quiet_hours as quiet_hours",
        "notification_rules.quiet_hours_bypass_critical as quiet_hours_bypass_critical",
        "notification_rules.group_window_seconds as group_window_seconds",
        "notification_rules.digest as digest",
        "notification_rules.watched_series_only as watched_series_only",
        "notification_targets.enabled as target_enabled",
      ])
      .orderBy("notification_rules.priority")
      .orderBy("notification_rules.id")
      .execute();

    const decisions: RoutingDecision[] = [];
    const rejected: { ruleId: string; ruleName: string; reason: string }[] = [];
    // SN089: a title the operator muted from a notification stays quiet on every rule
    const mute = rules.length > 0 ? await this.#activeMute(safeEvent, now) : null;
    if (mute) {
      const reason = mute.mutedUntil ? `this title is muted until ${mute.mutedUntil}` : "this title is muted";
      for (const rule of rules) rejected.push({ ruleId: rule.id, ruleName: rule.name, reason });
      return { event: safeEvent, decisions, rejected };
    }

    for (const rule of rules) {
      const reject = (reason: string): void => {
        rejected.push({ ruleId: rule.id, ruleName: rule.name, reason });
      };
      if (Number(rule.enabled) !== 1) {
        reject("rule is disabled");
        continue;
      }
      if (Number(rule.target_enabled) !== 1) {
        reject("target is disabled");
        continue;
      }
      const classes = parseJsonArray(rule.event_classes);
      if (classes.length > 0 && !classes.includes(safeEvent.class)) {
        reject(`event class ${safeEvent.class} is not in this rule's classes`);
        continue;
      }
      const min = (rule.min_severity as NotificationSeverity) ?? "info";
      if (SEVERITY_RANK[safeEvent.severity] < (SEVERITY_RANK[min] ?? 0)) {
        reject(`severity ${safeEvent.severity} is below the rule's minimum ${min}`);
        continue;
      }
      const domains = parseJsonArray(rule.domains);
      if (domains.length > 0 && (!safeEvent.domain || !domains.includes(safeEvent.domain))) {
        reject(`domain ${safeEvent.domain ?? "none"} is not in this rule's domains`);
        continue;
      }
      // An adult event is delivered only by a rule that names the domain explicitly (an empty
      // "all domains" rule never matches it) and only while the owner opted in.
      if (adult && !domains.includes(ADULT_DOMAIN)) {
        reject("adult-domain events need a rule that names the adult domain explicitly");
        continue;
      }
      if (adult && !adultOptIn) {
        reject("adult-domain notifications are off");
        continue;
      }
      // FE067: news about a series nobody watched in three months stays quiet on this rule
      if (Number(rule.watched_series_only) === 1 && (await this.#quietForUnwatched(safeEvent, now))) {
        reject(`nobody watched this series in the last ${WATCHED_WINDOW_DAYS} days`);
        continue;
      }
      // FE125: a rule that belongs to a person (a housemate's own channel) never carries an adult
      // event unless that person holds the adult permission right now, whatever its filters say.
      if (adult && rule.user_id && !(await this.#personMaySeeAdult(rule.user_id))) {
        reject("adult-domain events never go to a person without the adult privacy scope");
        continue;
      }
      decisions.push(await this.#applyGrouping(rule as unknown as NotificationRulesTable, safeEvent, now));
    }

    return { event: safeEvent, decisions, rejected };
  }

  /** SN089: the active mute covering the event's ref or its title group, if any. */
  async #activeMute(event: NormalizedEvent, now: Date): Promise<{ mutedUntil: string | null } | null> {
    const refs = mutedRefCandidates(event);
    if (refs.length === 0) return null;
    const rows = await this.db
      .selectFrom("notification_title_mutes")
      .select(["muted_until"])
      .where("resource_ref", "in", refs)
      .execute();
    const at = now.toISOString();
    const active = rows.find((row) => row.muted_until === null || row.muted_until > at);
    return active ? { mutedUntil: active.muted_until } : null;
  }

  /**
   * An event whose correlation is registered as private (an adult flow without an adult ref) is
   * re-classified as the adult domain with the generic class label and no detail.
   */
  async #privacyClassified(event: NormalizedEvent): Promise<NormalizedEvent> {
    const generic = (): NormalizedEvent => ({
      ...event,
      domain: ADULT_DOMAIN,
      representation: null,
      title: EVENT_CLASSES[event.class].label,
      detail: null,
      // a private title never names its group
      group: undefined,
    });
    if (event.domain === ADULT_DOMAIN || event.resourceRef?.startsWith("adult-")) return generic();
    if (!event.correlationId) return event;
    const privateCorrelation = await this.db
      .selectFrom("privacy_correlations")
      .select("correlation_id")
      .where("correlation_id", "=", event.correlationId)
      .executeTakeFirst();
    return privateCorrelation ? generic() : event;
  }

  /**
   * FE067: true when the event is series news and an enabled media server reports play states but
   * none for this series in the window. Without any play evidence at all nothing is suppressed:
   * unknown is never "not watched".
   */
  async #quietForUnwatched(event: NormalizedEvent, now: Date): Promise<boolean> {
    const target = watchedFilterTarget(event);
    if (!target) return false;
    const seriesId =
      target.kind === "series"
        ? target.id
        : (
            await this.db
              .selectFrom("episodes")
              .select("series_identity_id")
              .where("identity_id", "=", target.id)
              .executeTakeFirst()
          )?.series_identity_id;
    if (!seriesId) return false;
    const anyEvidence = await this.db
      .selectFrom("media_server_play_states as ws")
      .innerJoin("integrations as wi", "wi.id", "ws.integration_id")
      .select("ws.file_asset_id")
      .where("wi.enabled", "=", 1)
      .limit(1)
      .executeTakeFirst();
    if (!anyEvidence) return false;
    const since = new Date(now.getTime() - WATCHED_WINDOW_DAYS * 86_400_000).toISOString();
    const recent = await this.db
      .selectFrom("media_server_play_states as ws")
      .innerJoin("integrations as wi", "wi.id", "ws.integration_id")
      .innerJoin("episode_file_mappings as m", "m.file_asset_id", "ws.file_asset_id")
      .innerJoin("episodes as e", "e.identity_id", "m.episode_identity_id")
      .select("ws.file_asset_id")
      .where("wi.enabled", "=", 1)
      .where("ws.played", "=", 1)
      .where("ws.last_played_at", ">=", since)
      .where("e.series_identity_id", "=", seriesId)
      .limit(1)
      .executeTakeFirst();
    return !recent;
  }

  /** FE125: an enabled account with the explicit adult permission (re-read, never from a session). */
  async #personMaySeeAdult(userId: string): Promise<boolean> {
    const user = await this.db
      .selectFrom("users")
      .select(["disabled_at"])
      .where("id", "=", userId)
      .executeTakeFirst();
    if (!user || user.disabled_at) return false;
    const granted = await this.db
      .selectFrom("user_permissions")
      .select("permission")
      .where("user_id", "=", userId)
      .where("permission", "=", "adult")
      .executeTakeFirst();
    return Boolean(granted);
  }

  async #setting(key: string): Promise<string | null> {
    const row = await this.db.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirst();
    return row?.value ?? null;
  }

  async #applyGrouping(
    rule: NotificationRulesTable,
    event: NormalizedEvent,
    now: Date
  ): Promise<RoutingDecision> {
    const fingerprint = fingerprintFor(rule.id, event);
    const windowMs = Math.max(0, Number(rule.group_window_seconds)) * 1000;
    const iso = now.toISOString();

    const existing = await this.db
      .selectFrom("notification_incidents")
      .selectAll()
      .where("fingerprint", "=", fingerprint)
      .orderBy("last_seen_at", "desc")
      .executeTakeFirst();

    if (existing && now.getTime() - new Date(existing.first_seen_at).getTime() <= windowMs) {
      const delivery = existing.delivered_at ? "delivered" : await this.#deliveryState(existing.id);
      let deliveredAt = existing.delivered_at;
      if (!deliveredAt && delivery === "delivered") {
        deliveredAt = nowIso();
        await this.#markDeliveredNow(existing.id, deliveredAt);
      }
      const occurrences = Number(existing.occurrences) + 1;
      const quietNow = rule.quiet_hours && inQuietHours(rule.quiet_hours, now);
      const escalationDue =
        deliveredAt !== null &&
        existing.severity === "warning" &&
        occurrences >= ESCALATE_AFTER_OCCURRENCES &&
        (!quietNow || Number(rule.quiet_hours_bypass_critical) === 1);
      await this.db
        .updateTable("notification_incidents")
        .set({ occurrences, last_seen_at: iso, detail: event.detail })
        .where("id", "=", existing.id)
        .execute();
      // One-shot and race-free: only the router whose conditional update flips warning → critical
      // delivers the escalation. A threshold reached during quiet hours escalates on a later
      // occurrence outside them.
      const escalate =
        escalationDue &&
        Number(
          (
            await this.db
              .updateTable("notification_incidents")
              .set({ severity: "critical" })
              .where("id", "=", existing.id)
              .where("severity", "=", "warning")
              .executeTakeFirst()
          ).numUpdatedRows ?? 0
        ) === 1;
      const deferred = existing.deferred_until && new Date(existing.deferred_until).getTime() > now.getTime();
      const digestPending = Number(existing.digest_pending) === 1;
      const inFlight = delivery === "pending" || delivery === "delivering";
      // Repeated events retain the original hold. Only the same critical quiet-hours bypass
      // used for a first occurrence may release it; clear the hold so the sweep cannot resend it.
      if (!deliveredAt && !inFlight && (deferred || digestPending) && quietNow && event.severity === "critical" && Number(rule.quiet_hours_bypass_critical) === 1) {
        await this.db.updateTable("notification_incidents")
          .set({ severity: "critical", deferred_until: null, digest_pending: 0 })
          .where("id", "=", existing.id)
          .execute();
        return {
          ruleId: rule.id,
          ruleName: rule.name,
          targetId: rule.target_id,
          action: "deliver",
          incidentId: existing.id,
          occurrences,
          reason: "critical severity bypasses quiet hours",
          deferredUntil: null,
        };
      }
      if (!deliveredAt && deferred)
        return {
          ruleId: rule.id,
          ruleName: rule.name,
          targetId: rule.target_id,
          action: "defer",
          incidentId: existing.id,
          occurrences,
          reason: bundles(event)
            ? `bundled with ${occurrences - 1} earlier import(s) of this title; sent when the window closes`
            : "grouped into an incident held until quiet hours end",
          deferredUntil: existing.deferred_until,
        };
      if (!deliveredAt && digestPending)
        return {
          ruleId: rule.id,
          ruleName: rule.name,
          targetId: rule.target_id,
          action: "digest",
          incidentId: existing.id,
          occurrences,
          reason: "grouped into an incident held for the next digest",
          deferredUntil: existing.deferred_until,
        };
      // An existing direct or digest Outbox row already owns delivery. Re-entering the direct
      // path while it is delivering would create another row (pending-only enqueue coalescing).
      if (!deliveredAt && inFlight)
        return {
          ruleId: rule.id,
          ruleName: rule.name,
          targetId: rule.target_id,
          action: "grouped",
          incidentId: existing.id,
          occurrences,
          reason: "grouped into an incident whose delivery is already in flight",
          deferredUntil: existing.deferred_until,
        };
      if (escalate)
        return {
          ruleId: rule.id,
          ruleName: rule.name,
          targetId: rule.target_id,
          action: "deliver",
          incidentId: existing.id,
          occurrences,
          reason: `escalated to critical: ${occurrences} occurrences, still recurring after it was delivered`,
          deferredUntil: null,
        };
      return {
        ruleId: rule.id,
        ruleName: rule.name,
        targetId: rule.target_id,
        action: deliveredAt ? "grouped" : "deliver",
        incidentId: existing.id,
        occurrences,
        reason: deliveredAt
          ? `grouped into an incident already delivered ${occurrences - 1} occurrence(s) ago`
          : delivery === "dead"
            ? "previous delivery dead-lettered; this occurrence may create a fresh bounded delivery"
            : "grouped into an undelivered incident",
        deferredUntil: existing.deferred_until,
      };
    }

    const descriptor = EVENT_CLASSES[event.class];
    const quiet = rule.quiet_hours && inQuietHours(rule.quiet_hours, now);
    const bypass = event.severity === "critical" && Number(rule.quiet_hours_bypass_critical) === 1;
    const digest = Number(rule.digest) === 1 && descriptor.digestEligible;

    let action: RoutingDecision["action"] = "deliver";
    let reason = "matched; delivering now";
    let deferredUntil: string | null = null;

    if (quiet && !bypass) {
      action = "defer";
      deferredUntil = quietHoursEnd(rule.quiet_hours!, now);
      reason = `quiet hours ${rule.quiet_hours} — deferred until the window closes`;
    } else if (quiet && bypass) {
      reason = "critical severity bypasses quiet hours";
    } else if (digest) {
      action = "digest";
      reason = "held for the next digest (class is digest-eligible)";
    } else if (bundles(event) && windowMs > 0) {
      // FE066 / SN088: imports of one title arriving together become one notification
      action = "defer";
      deferredUntil = new Date(now.getTime() + windowMs).toISOString();
      reason = `bundling imports of this title for ${Math.round(windowMs / 1000)}s before sending one notification`;
    }
    const bundled = bundles(event);

    const id = randomUUID();
    await this.db
      .insertInto("notification_incidents")
      .values({
        id,
        fingerprint,
        rule_id: rule.id,
        target_id: rule.target_id,
        event_class: event.class,
        severity: event.severity,
        domain: event.domain,
        resource_ref: bundled ? event.group!.ref : event.resourceRef,
        title: bundled ? event.group!.title : event.title,
        detail: event.detail,
        occurrences: 1,
        first_seen_at: iso,
        last_seen_at: iso,
        delivered_at: null,
        digest_pending: action === "digest" ? 1 : 0,
        deferred_until: deferredUntil,
        correlation_id: event.correlationId,
        privacy_scope: event.domain === ADULT_DOMAIN ? ADULT_DOMAIN : null,
      })
      .execute();

    return {
      ruleId: rule.id,
      ruleName: rule.name,
      targetId: rule.target_id,
      action,
      incidentId: id,
      occurrences: 1,
      reason,
      deferredUntil,
    };
  }

  /**
   * A legacy caller may still invoke this immediately after Outbox enqueue. Delivery truth now comes
   * from the durable Outbox row: pending/delivering/dead work is never promoted to delivered merely
   * because it was queued. A genuinely delivered row is reconciled; no-Outbox callers retain the old
   * explicit acknowledgement behavior.
   */
  async markDelivered(incidentId: string): Promise<{ alreadyDelivered: boolean }> {
    const row = await this.db
      .selectFrom("notification_incidents")
      .select(["delivered_at"])
      .where("id", "=", incidentId)
      .executeTakeFirst();
    if (row?.delivered_at) return { alreadyDelivered: true };
    const delivery = await this.#deliveryState(incidentId);
    if (delivery === "pending" || delivery === "delivering" || delivery === "dead") {
      return { alreadyDelivered: false };
    }
    await this.#markDeliveredNow(incidentId, nowIso());
    return { alreadyDelivered: false };
  }

  async #markDeliveredNow(incidentId: string, at: string): Promise<void> {
    await this.db
      .updateTable("notification_incidents")
      .set({ delivered_at: at, digest_pending: 0, deferred_until: null })
      .where("id", "=", incidentId)
      .execute();
  }

  async #deliveryState(incidentId: string): Promise<DeliveryState | null> {
    const direct = await this.db
      .selectFrom("outbox")
      .select(["status"])
      .where("kind", "=", "notification")
      .where("dedupe_key", "=", `incident:${incidentId}`)
      .orderBy("created_at", "desc")
      .executeTakeFirst();
    if (direct) return direct.status as DeliveryState;

    const candidates = await this.db
      .selectFrom("outbox")
      .select(["payload", "status"])
      .where("kind", "=", "notification")
      .orderBy("created_at", "desc")
      .limit(100)
      .execute();
    for (const row of candidates) {
      const parsed = parseOutboxPayload(row.payload);
      if (parsed.digestIncidentIds.includes(incidentId)) return row.status as DeliveryState;
    }
    return null;
  }

  /** Incidents whose quiet-hours deferral elapsed and do not already have bounded Outbox work. */
  async dueDeferred(now = new Date()): Promise<{ id: string; targetId: string }[]> {
    const rows = await this.db
      .selectFrom("notification_incidents")
      .select(["id", "target_id"])
      .where("delivered_at", "is", null)
      .where("deferred_until", "is not", null)
      .where("deferred_until", "<=", now.toISOString())
      .execute();
    const due: { id: string; targetId: string }[] = [];
    for (const row of rows) {
      const delivery = await this.#deliveryState(row.id);
      if (delivery === "delivered") {
        await this.#markDeliveredNow(row.id, nowIso());
        continue;
      }
      if (delivery === "pending" || delivery === "delivering" || delivery === "dead") continue;
      due.push({ id: row.id, targetId: row.target_id });
    }
    return due;
  }

  async messageFor(incidentId: string): Promise<NotificationMessagePayload | null> {
    const row = await this.db
      .selectFrom("notification_incidents")
      .selectAll()
      .where("id", "=", incidentId)
      .executeTakeFirst();
    if (!row) return null;
    const occurrences = Number(row.occurrences);
    const bundle =
      BUNDLED_CLASSES.has(row.event_class as NotificationEventClass) &&
      typeof row.resource_ref === "string" &&
      row.resource_ref.startsWith("series:");
    return sanitizeForEgress({
      incidentId: row.id,
      eventClass: row.event_class as NotificationEventClass,
      severity: row.severity as NotificationSeverity,
      title: bundle
        ? bundledTitle(row.title, row.domain, occurrences)
        : occurrences > 1
          ? `${row.title} (${occurrences}×)`
          : row.title,
      body: row.detail ?? EVENT_CLASSES[row.event_class as NotificationEventClass].meaning,
      occurrences,
      resourceRef: row.resource_ref,
      domain: row.domain,
      occurredAt: row.last_seen_at,
      correlationId: row.correlation_id,
    }).value;
  }

  /** ST087: the operator resumes a paused target; it starts from a clean failure count. */
  async resumeTarget(targetId: string): Promise<boolean> {
    const result = await this.db
      .updateTable("notification_targets")
      .set({ paused_at: null, consecutive_failures: 0, health: "unknown", updated_at: nowIso() })
      .where("id", "=", targetId)
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0) > 0;
  }

  async recordDelivery(
    targetId: string,
    outcome: { ok: boolean; error?: string }
  ): Promise<DeliveryHealth> {
    const iso = nowIso();
    if (outcome.ok) {
      await this.db
        .updateTable("notification_targets")
        // a proven delivery (normally a test while paused) also lifts an ST087 pause
        .set({
          health: "healthy",
          last_success_at: iso,
          last_error: null,
          consecutive_failures: 0,
          paused_at: null,
        })
        .where("id", "=", targetId)
        .execute();
      return { health: "healthy", consecutiveFailures: 0 };
    }
    const row = await this.db
      .selectFrom("notification_targets")
      .select(["consecutive_failures", "paused_at"])
      .where("id", "=", targetId)
      .executeTakeFirst();
    const failures = Number(row?.consecutive_failures ?? 0) + 1;
    const pausedNow = !row?.paused_at && failures >= NOTIFICATION_PAUSE_AFTER_FAILURES;
    await this.db
      .updateTable("notification_targets")
      .set({
        health: failures >= 3 ? "failing" : "degraded",
        last_failure_at: iso,
        last_error: sanitizeForEgress(outcome.error ?? "delivery failed").value,
        consecutive_failures: failures,
        ...(pausedNow ? { paused_at: iso } : {}),
      })
      .where("id", "=", targetId)
      .execute();
    return {
      health: failures >= 3 ? "failing" : "degraded",
      consecutiveFailures: failures,
      ...(pausedNow ? { pausedNow: true } : {}),
    };
  }
}
