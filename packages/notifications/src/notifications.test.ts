import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { Outbox } from "@mediarr/jobs";
import {
  DigestBuilder,
  composeDigest,
  mutedRefCandidates,
  ESCALATE_AFTER_OCCURRENCES,
  NotificationRouter,
  inQuietHours,
  resourceLink,
  resourcePath,
  normalizeEvent,
  renderDigest,
  type NormalizedEvent,
  watchedFilterTarget,
} from "./index.js";

/**
 * Notification Intelligence (§7).
 *
 * The properties under test are the ones whose absence makes people mute the channel: internal
 * noise is dropped, equivalent failures group, retries do not duplicate, quiet hours defer routine
 * news but never a critical, and a digest stays bounded without hiding the one line that mattered.
 */

let ctx: TestDbContext;
const router = () => new NotificationRouter(ctx.handle.db);
const digests = () => new DigestBuilder(ctx.handle.db);

beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

async function makeTarget(enabled = true): Promise<string> {
  const id = randomUUID();
  await ctx.handle.db
    .insertInto("notification_targets")
    .values({
      id,
      kind: "webhook",
      name: "Test target",
      settings: JSON.stringify({ url: "https://hooks.example/secret-path" }),
      events: JSON.stringify(["*"]),
      enabled: enabled ? 1 : 0,
      created_at: nowIso(),
      updated_at: nowIso(),
      health: "unknown",
      last_success_at: null,
      last_failure_at: null,
      last_error: null,
      consecutive_failures: 0,
    } as never)
    .execute();
  return id;
}

async function makeRule(
  targetId: string,
  over: Partial<{
    eventClasses: string[];
    minSeverity: string;
    domains: string[];
    quietHours: string | null;
    bypassCritical: boolean;
    groupWindowSeconds: number;
    digest: boolean;
    enabled: boolean;
    priority: number;
    name: string;
  }> = {}
): Promise<string> {
  const id = randomUUID();
  await ctx.handle.db
    .insertInto("notification_rules")
    .values({
      id,
      target_id: targetId,
      name: over.name ?? "Rule",
      enabled: over.enabled === false ? 0 : 1,
      priority: over.priority ?? 100,
      event_classes: JSON.stringify(over.eventClasses ?? []),
      min_severity: over.minSeverity ?? "info",
      domains: JSON.stringify(over.domains ?? []),
      user_id: null,
      quiet_hours: over.quietHours ?? null,
      quiet_hours_bypass_critical: over.bypassCritical === false ? 0 : 1,
      group_window_seconds: over.groupWindowSeconds ?? 300,
      digest: over.digest ? 1 : 0,
      created_at: nowIso(),
      updated_at: nowIso(),
    })
    .execute();
  return id;
}

const event = (over: Partial<NormalizedEvent> = {}): NormalizedEvent => ({
  class: "IMPORT_FAILED",
  severity: "warning",
  domain: "movie",
  resourceRef: "movie:m1",
  representation: null,
  title: "Import failed",
  detail: "something went wrong",
  sourceEvent: "import.failed",
  correlationId: "corr-1",
  occurredAt: nowIso(),
  ...over,
});

describe("taxonomy normalizes rather than forwarding internal noise", () => {
  it("FE099 classifies actual download failures without turning unknown external outcomes into ordinary retry failures", () => {
    expect(normalizeEvent({ type: "download.failed", occurredAt: nowIso(), payload: { reason: "content_failure" } })?.class).toBe("ACQUISITION_FAILED");
    expect(normalizeEvent({ type: "download.failed", occurredAt: nowIso(), payload: { reason: "dispatch_unprovable" } })?.class).toBe("DOWNLOAD_RECONCILIATION_REQUIRED");
  });
  it("DROPS an internal job transition that no person asked about", () => {
    expect(normalizeEvent({ type: "job.started", occurredAt: nowIso() })).toBeNull();
    expect(normalizeEvent({ type: "media.analyze.finished", occurredAt: nowIso() })).toBeNull();
    expect(normalizeEvent({ type: "policy.evaluated", occurredAt: nowIso() })).toBeNull();
  });

  it("maps a completed import to IMPORT_COMPLETED with its domain", () => {
    const n = normalizeEvent({
      type: "import.completed",
      resourceRef: "movie:m1",
      occurredAt: nowIso(),
    })!;
    expect(n.class).toBe("IMPORT_COMPLETED");
    expect(n.domain).toBe("movie");
    expect(n.severity).toBe("info");
  });

  it("classifies an unsafe payload as CRITICAL, not as an ordinary import failure", () => {
    const n = normalizeEvent({
      type: "import.failed",
      occurredAt: nowIso(),
      payload: { reason: "unsafe_payload: executable in archive" },
    })!;
    expect(n.class).toBe("SUSPICIOUS_PAYLOAD");
    expect(n.severity).toBe("critical");
  });

  it("separates an unpack failure from a reconciliation-required outcome", () => {
    expect(
      normalizeEvent({
        type: "import.failed",
        occurredAt: nowIso(),
        payload: { reason: "unpack_extractor_unavailable" },
      })!.class
    ).toBe("UNPACK_FAILED");
    expect(
      normalizeEvent({
        type: "import.failed",
        occurredAt: nowIso(),
        payload: { reason: "unpack_needs_review: reconciliation" },
      })!.class
    ).toBe("DOWNLOAD_RECONCILIATION_REQUIRED");
  });

  it("notifies imports that do not run through a grab, with a title that says what arrived", () => {
    const cases = [
      ["soulseek.fulfilled", "album:a1", "IMPORT_COMPLETED", "music", "Album imported from Soulseek"],
      ["soulseek.partial", "album:a1", "IMPORT_COMPLETED", "music", "Album partly imported from Soulseek"],
      ["soulseek.failed", "album:a1", "IMPORT_FAILED", "music", "Soulseek album import failed"],
      ["podcast.episode.imported", "podcast-episode:e1", "IMPORT_COMPLETED", "podcast", "Podcast episode imported"],
      ["podcast.episode.failed", "podcast-episode:e1", "IMPORT_FAILED", "podcast", "Podcast episode import failed"],
      ["periodical.issue.imported", "periodical-issue:i1", "IMPORT_COMPLETED", "periodical", "Periodical issue imported"],
      ["periodical.issue.failed", "periodical-issue:i1", "IMPORT_FAILED", "periodical", "Periodical issue import failed"],
      ["creator.media.imported", "creator-media:c1", "IMPORT_COMPLETED", "creator", "Creator video imported"],
    ] as const;
    for (const [type, resourceRef, eventClass, domain, title] of cases) {
      const n = normalizeEvent({ type, resourceRef, occurredAt: nowIso(), payload: { reason: "feed returned 404" } })!;
      expect({ type, class: n.class, domain: n.domain, title: n.title }).toEqual({ type, class: eventClass, domain, title });
      expect(n.detail).toBe(eventClass === "IMPORT_FAILED" || type === "soulseek.partial" ? "feed returned 404" : null);
      expect(n.resourceRef).toBe(resourceRef);
    }
    // the operator's own exclusion and non-outcomes stay internal transitions
    for (const type of ["periodical.issue.blocked", "soulseek.no-winner", "soulseek.unconfigured", "creator.media.skipped"])
      expect(normalizeEvent({ type, occurredAt: nowIso() })).toBeNull();
    expect(resourcePath("periodical-issue:i1")).toBe("/periodicals");
    expect(resourcePath("creator-media:c1")).toBe("/creators");
  });

  it("derives the book domain from a book resource ref", () => {
    expect(
      normalizeEvent({
        type: "import.completed",
        resourceRef: "book-work:w1",
        occurredAt: nowIso(),
      })!.domain
    ).toBe("book");
  });

  it("carries the source event as provenance so a message can be traced back", () => {
    const n = normalizeEvent({ type: "import.completed", occurredAt: nowIso() })!;
    expect(n.sourceEvent).toBe("import.completed");
  });
});

describe("rule matching is deterministic and inspectable", () => {
  it("routes a matching event and names the rule that did it", async () => {
    const target = await makeTarget();
    const ruleId = await makeRule(target, { name: "Admin failures", minSeverity: "warning" });
    const result = await router().route(event());
    expect(result.decisions).toHaveLength(1);
    expect(result.decisions[0]!.ruleId).toBe(ruleId);
    expect(result.decisions[0]!.action).toBe("deliver");
  });

  it("REJECTS a non-matching rule with the reason, so routing can be debugged", async () => {
    const target = await makeTarget();
    await makeRule(target, { minSeverity: "critical", name: "Critical only" });
    const result = await router().route(event({ severity: "warning" }));
    expect(result.decisions).toEqual([]);
    expect(result.rejected[0]!.reason).toMatch(/below the rule's minimum critical/);
  });

  it("filters by event class", async () => {
    const target = await makeTarget();
    await makeRule(target, { eventClasses: ["QUARANTINED"] });
    expect((await router().route(event({ class: "IMPORT_FAILED" }))).decisions).toEqual([]);
    expect(
      (await router().route(event({ class: "QUARANTINED", severity: "critical" }))).decisions
    ).toHaveLength(1);
  });

  it("filters by domain", async () => {
    const target = await makeTarget();
    await makeRule(target, { domains: ["book"] });
    expect((await router().route(event({ domain: "movie" }))).decisions).toEqual([]);
    expect((await router().route(event({ domain: "book" }))).decisions).toHaveLength(1);
  });

  it("never routes through a DISABLED target even when the rule is enabled", async () => {
    const target = await makeTarget(false);
    await makeRule(target);
    const result = await router().route(event());
    expect(result.decisions).toEqual([]);
    expect(result.rejected[0]!.reason).toMatch(/target is disabled/);
  });

  it("skips a disabled rule", async () => {
    const target = await makeTarget();
    await makeRule(target, { enabled: false });
    expect((await router().route(event())).decisions).toEqual([]);
  });

  it("evaluates rules in a deterministic order", async () => {
    const target = await makeTarget();
    await makeRule(target, { priority: 200, name: "second" });
    await makeRule(target, { priority: 10, name: "first" });
    const result = await router().route(event());
    expect(result.decisions.map((d) => d.ruleName)).toEqual(["first", "second"]);
  });
});

describe("dedupe and grouping", () => {
  it("collapses equivalent events inside the window into ONE incident", async () => {
    const target = await makeTarget();
    await makeRule(target, { groupWindowSeconds: 300 });
    const first = await router().route(event());
    for (let i = 0; i < 9; i++) await router().route(event());

    const incidents = await ctx.handle.db
      .selectFrom("notification_incidents")
      .selectAll()
      .execute();
    // ten failures, ONE incident — not ten messages
    expect(incidents).toHaveLength(1);
    expect(Number(incidents[0]!.occurrences)).toBe(10);
    expect(first.decisions[0]!.incidentId).toBe(incidents[0]!.id);
  });

  it("does not group a DIFFERENT subject into the same incident", async () => {
    const target = await makeTarget();
    await makeRule(target);
    await router().route(event({ resourceRef: "movie:a" }));
    await router().route(event({ resourceRef: "movie:b" }));
    expect(
      await ctx.handle.db.selectFrom("notification_incidents").selectAll().execute()
    ).toHaveLength(2);
  });

  it("starts a new incident once the grouping window has passed", async () => {
    const target = await makeTarget();
    await makeRule(target, { groupWindowSeconds: 60 });
    const now = new Date();
    await router().route(event(), now);
    await router().route(event(), new Date(now.getTime() + 61_000));
    expect(
      await ctx.handle.db.selectFrom("notification_incidents").selectAll().execute()
    ).toHaveLength(2);
  });

  it("reports a repeat of an ALREADY DELIVERED incident as grouped, not as a new delivery", async () => {
    const target = await makeTarget();
    await makeRule(target);
    const first = await router().route(event());
    await router().markDelivered(first.decisions[0]!.incidentId);
    const second = await router().route(event());
    expect(second.decisions[0]!.action).toBe("grouped");
    expect(second.decisions[0]!.occurrences).toBe(2);
  });
});

describe("escalation and actionable links", () => {
  it("escalates a delivered, still-recurring warning once to critical and delivers it again", async () => {
    const target = await makeTarget();
    await makeRule(target, { groupWindowSeconds: 3600 });
    const first = await router().route(event());
    await router().markDelivered(first.decisions[0]!.incidentId);
    const actions: string[] = [];
    for (let i = 2; i <= ESCALATE_AFTER_OCCURRENCES + 2; i++)
      actions.push((await router().route(event())).decisions[0]!.action);
    // occurrences 2..9 group, 10 escalates and delivers, 11+ group again
    expect(actions.filter((action) => action === "deliver")).toHaveLength(1);
    expect(actions[ESCALATE_AFTER_OCCURRENCES - 2]).toBe("deliver");
    const message = await router().messageFor(first.decisions[0]!.incidentId);
    expect(message).toMatchObject({ severity: "critical", occurrences: ESCALATE_AFTER_OCCURRENCES + 2 });
  });

  it("links a notification to its resource only when a public URL is configured", () => {
    const id = "0b5f0f8e-6a52-4c1b-9a43-5d3c1b2a9e10";
    expect(resourceLink("https://mediarr.example/", `movie:${id}`)).toBe(
      `https://mediarr.example/movie/${id}`
    );
    // SN087: an incident opens its own row on the Operations attention list
    expect(resourceLink("https://mediarr.example", `attention:${id}`)).toBe(
      `https://mediarr.example/operations#attention-${id}`
    );
    expect(resourceLink("https://mediarr.example", "unknown:x")).toBe("https://mediarr.example/activity");
    expect(resourceLink("https://mediarr.example", "movie:../../etc")).toBe(
      "https://mediarr.example/activity"
    );
    expect(resourceLink(null, `movie:${id}`)).toBeNull();
  });
});

describe("delivery idempotence — an Outbox retry must not duplicate a user notification", () => {
  it("reports the second markDelivered as already delivered", async () => {
    const target = await makeTarget();
    await makeRule(target);
    const routed = await router().route(event());
    const id = routed.decisions[0]!.incidentId;
    expect((await router().markDelivered(id)).alreadyDelivered).toBe(false);
    expect((await router().markDelivered(id)).alreadyDelivered).toBe(true);
    expect((await router().markDelivered(id)).alreadyDelivered).toBe(true);
  });
});

describe("quiet hours", () => {
  it.each([
    ["digest", "pending"], ["digest", "delivering"],
    ["direct", "pending"], ["direct", "delivering"],
  ] as const)("critical repeats retain the existing %s delivery owner while %s", async (mode, status) => {
    const target = await makeTarget();
    await makeRule(target, { quietHours: "22:00-07:00", digest: mode === "digest" });
    const first = await router().route(event({ severity: "info" }), new Date("2026-01-01T21:59:00"));
    const incidentId = first.decisions[0]!.incidentId;
    const outboxId = await new Outbox(ctx.handle.db).enqueue("notification", {
      targetId: target,
      message: { event: mode === "digest" ? "DIGEST" : "IMPORT_FAILED" },
      ...(mode === "digest" ? { digestIncidentIds: [incidentId] } : { incidentId }),
    }, { dedupeKey: mode === "digest" ? `digest:${target}:fixture` : `incident:${incidentId}` });
    await ctx.handle.db.updateTable("outbox").set({ status }).where("id", "=", outboxId).execute();
    const repeat = await router().route(event({ severity: "critical" }), new Date("2026-01-01T22:00:00"));
    expect(repeat.decisions[0]).toMatchObject({
      action: mode === "digest" ? "digest" : "grouped", incidentId, occurrences: 2,
    });
    const incident = await ctx.handle.db.selectFrom("notification_incidents")
      .select(["digest_pending", "delivered_at", "deferred_until"])
      .where("id", "=", incidentId).executeTakeFirstOrThrow();
    expect(incident).toEqual({ digest_pending: mode === "digest" ? 1 : 0, delivered_at: null, deferred_until: null });
    expect(await router().dueDeferred(new Date("2026-01-02T08:00:00"))).toEqual([]);
  });

  it.each(["info", "critical"] as const)("keeps grouped %s occurrences deferred when critical bypass is disabled", async (severity) => {
    const target = await makeTarget();
    await makeRule(target, { quietHours: "22:00-07:00", bypassCritical: false });
    const first = await router().route(event({ severity }), new Date("2026-01-01T23:30:00"));
    const second = await router().route(event({ severity }), new Date("2026-01-01T23:31:00"));
    expect(second.decisions[0]).toMatchObject({
      action: "defer", incidentId: first.decisions[0]!.incidentId, occurrences: 2,
      deferredUntil: first.decisions[0]!.deferredUntil,
    });
  });

  it("a grouped critical bypass clears the old hold and records critical severity", async () => {
    const target = await makeTarget();
    await makeRule(target, { quietHours: "22:00-07:00", digest: true });
    const first = await router().route(event({ severity: "info" }), new Date("2026-01-01T23:30:00"));
    const second = await router().route(event({ severity: "critical" }), new Date("2026-01-01T23:31:00"));
    expect(second.decisions[0]).toMatchObject({ action: "deliver", incidentId: first.decisions[0]!.incidentId, deferredUntil: null });
    const incident = await ctx.handle.db.selectFrom("notification_incidents").select(["severity", "deferred_until", "digest_pending"]).where("id", "=", first.decisions[0]!.incidentId).executeTakeFirstOrThrow();
    expect(incident).toEqual({ severity: "critical", deferred_until: null, digest_pending: 0 });
    expect(await router().dueDeferred(new Date("2026-01-02T08:00:00"))).toEqual([]);
  });

  it("handles a window that wraps past midnight", () => {
    expect(inQuietHours("22:00-07:00", new Date("2026-01-01T23:30:00"))).toBe(true);
    expect(inQuietHours("22:00-07:00", new Date("2026-01-01T03:00:00"))).toBe(true);
    expect(inQuietHours("22:00-07:00", new Date("2026-01-01T12:00:00"))).toBe(false);
  });

  it("ST082: limits a window to weekdays, an overnight one by the day it starts", () => {
    // 2026-01-02 is a Friday, 2026-01-03 a Saturday, 2026-01-04 a Sunday
    const weekdays = "23:00-07:00@1,2,3,4,5";
    expect(inQuietHours(weekdays, new Date("2026-01-02T23:30:00"))).toBe(true);
    expect(inQuietHours(weekdays, new Date("2026-01-03T03:00:00"))).toBe(true); // Friday night
    expect(inQuietHours(weekdays, new Date("2026-01-03T23:30:00"))).toBe(false);
    expect(inQuietHours(weekdays, new Date("2026-01-04T03:00:00"))).toBe(false); // Saturday night
    expect(inQuietHours("09:00-17:00@6,7", new Date("2026-01-03T10:00:00"))).toBe(true);
    expect(inQuietHours("09:00-17:00@6,7", new Date("2026-01-02T10:00:00"))).toBe(false);
  });

  it("DEFERS a routine event during quiet hours with a concrete delivery time", async () => {
    const target = await makeTarget();
    await makeRule(target, { quietHours: "22:00-07:00" });
    const at = new Date("2026-01-01T23:30:00");
    const routed = await router().route(event({ severity: "info" }), at);
    expect(routed.decisions[0]!.action).toBe("defer");
    expect(routed.decisions[0]!.deferredUntil).toBeTruthy();
    expect(routed.decisions[0]!.reason).toMatch(/quiet hours/);
  });

  it("lets a CRITICAL event through quiet hours — deferring a quarantine is not courtesy", async () => {
    const target = await makeTarget();
    await makeRule(target, { quietHours: "22:00-07:00" });
    const routed = await router().route(
      event({ class: "QUARANTINED", severity: "critical" }),
      new Date("2026-01-01T23:30:00")
    );
    expect(routed.decisions[0]!.action).toBe("deliver");
    expect(routed.decisions[0]!.reason).toMatch(/critical severity bypasses/);
  });

  it("honours a rule that explicitly disables the critical bypass", async () => {
    const target = await makeTarget();
    await makeRule(target, { quietHours: "22:00-07:00", bypassCritical: false });
    const routed = await router().route(
      event({ severity: "critical" }),
      new Date("2026-01-01T23:30:00")
    );
    expect(routed.decisions[0]!.action).toBe("defer");
  });

  it("surfaces a deferred incident once the window has elapsed", async () => {
    const target = await makeTarget();
    await makeRule(target, { quietHours: "22:00-07:00" });
    await router().route(event({ severity: "info" }), new Date("2026-01-01T23:30:00"));
    expect(await router().dueDeferred(new Date("2026-01-02T02:00:00"))).toEqual([]);
    const due = await router().dueDeferred(new Date("2026-01-02T08:00:00"));
    expect(due).toHaveLength(1);
    expect(due[0]!.targetId).toBe(target);
  });
});

describe("digest stays bounded and preserves severity", () => {
  it.each(["pending", "delivering", "dead"] as const)("only in-flight digests block a new digest (%s)", async (status) => {
    const target = await makeTarget();
    await makeRule(target, { digest: true });
    await router().route(event());
    const original = (await digests().build(target))!;
    const outboxId = await new Outbox(ctx.handle.db).enqueue("notification", {
      targetId: target, message: { event: "DIGEST" }, digestIncidentIds: original.incidentIds,
    });
    await ctx.handle.db.updateTable("outbox").set({ status }).where("id", "=", outboxId).execute();
    const next = await digests().build(target);
    if (status === "dead") {
      expect(next?.incidentIds).toEqual(original.incidentIds);
      const incident = await ctx.handle.db.selectFrom("notification_incidents").select(["delivered_at", "digest_pending"]).where("id", "=", original.incidentIds[0]!).executeTakeFirstOrThrow();
      expect(incident).toEqual({ delivered_at: null, digest_pending: 1 });
    } else {
      expect(next).toBeNull();
    }
  });

  it("keeps repeats inside the grouping window in one pending digest", async () => {
    const target = await makeTarget();
    await makeRule(target, { digest: true });
    const first = await router().route(event(), new Date("2026-01-01T12:00:00"));
    const second = await router().route(event(), new Date("2026-01-01T12:01:00"));
    expect(second.decisions[0]).toMatchObject({ action: "digest", incidentId: first.decisions[0]!.incidentId, occurrences: 2 });
    const digest = await digests().build(target);
    expect(digest).toMatchObject({ totalIncidents: 1, totalOccurrences: 2 });
  });

  it("holds digest-eligible events instead of delivering each one", async () => {
    const target = await makeTarget();
    await makeRule(target, { digest: true, groupWindowSeconds: 0 });
    for (let i = 0; i < 5; i++) await router().route(event({ resourceRef: `movie:${i}` }));
    const digest = (await digests().build(target))!;
    expect(digest.totalIncidents).toBe(5);
  });

  it("caps the listed items and SUMMARIZES the overflow rather than truncating silently", async () => {
    const target = await makeTarget();
    await makeRule(target, { digest: true, groupWindowSeconds: 0 });
    for (let i = 0; i < 20; i++) await router().route(event({ resourceRef: `movie:${i}` }));
    const digest = (await digests().build(target, { maxLines: 5 }))!;
    expect(digest.lines).toHaveLength(5);
    expect(digest.overflow).toBe(15);
    expect(digest.overflowSummary).toMatch(/15 more/);
    expect(digest.totalIncidents).toBe(20);
  });

  it("puts the highest severity first so the cap cannot hide it", async () => {
    const target = await makeTarget();
    await makeRule(target, { digest: true, groupWindowSeconds: 0 });
    for (let i = 0; i < 10; i++) {
      await router().route(event({ resourceRef: `movie:${i}`, severity: "info" }));
    }
    await router().route(
      event({ resourceRef: "movie:urgent", class: "ATTENTION_REQUIRED", severity: "critical" })
    );
    const digest = (await digests().build(target, { maxLines: 3 }))!;
    expect(digest.highestSeverity).toBe("critical");
    expect(digest.lines[0]!.severity).toBe("critical");
  });

  it("returns null when there is nothing pending — an empty digest is noise", async () => {
    expect(await digests().build(await makeTarget())).toBeNull();
  });

  it("links to Activity and Attention and never contains a secret", async () => {
    const target = await makeTarget();
    await makeRule(target, { digest: true, groupWindowSeconds: 0 });
    await router().route(event());
    const digest = (await digests().build(target))!;
    const rendered = renderDigest(digest);
    expect(digest.links.map((l) => l.path)).toEqual(["/activity", "/operations"]);
    // the target's webhook URL is a secret and must never reach the message body
    expect(JSON.stringify(digest) + rendered.body).not.toContain("secret-path");
  });

  it("clears pending state once delivered, so the next digest starts clean", async () => {
    const target = await makeTarget();
    await makeRule(target, { digest: true, groupWindowSeconds: 0 });
    await router().route(event());
    const digest = (await digests().build(target))!;
    await digests().markDelivered(digest.incidentIds);
    expect(await digests().build(target)).toBeNull();
    expect(await digests().pendingTargets()).toEqual([]);
  });
});

describe("messages carry no secret", () => {
  it("builds a message from incident evidence only", async () => {
    const target = await makeTarget();
    await makeRule(target);
    const routed = await router().route(event());
    const message = (await router().messageFor(routed.decisions[0]!.incidentId))!;
    expect(message.title).toBe("Import failed");
    expect(JSON.stringify(message)).not.toContain("secret-path");
  });

  it("shows the occurrence count once an incident has repeated", async () => {
    const target = await makeTarget();
    await makeRule(target);
    const routed = await router().route(event());
    await router().route(event());
    const message = (await router().messageFor(routed.decisions[0]!.incidentId))!;
    expect(message.title).toMatch(/2×/);
  });

  it("sanitizes event evidence before incident persistence and rendered delivery", async () => {
    const target = await makeTarget();
    await makeRule(target);
    const routed = await router().route(
      event({
        title: "Import failed with Bearer INCIDENT_BEARER",
        detail:
          "request https://user:INCIDENT_PASSWORD@example.invalid/?token=INCIDENT_QUERY failed",
      })
    );
    const incident = await ctx.handle.db
      .selectFrom("notification_incidents")
      .selectAll()
      .where("id", "=", routed.decisions[0]!.incidentId)
      .executeTakeFirstOrThrow();
    const message = await router().messageFor(incident.id);
    for (const canary of ["INCIDENT_BEARER", "INCIDENT_PASSWORD", "INCIDENT_QUERY"]) {
      expect(JSON.stringify(incident)).not.toContain(canary);
      expect(JSON.stringify(message)).not.toContain(canary);
    }
  });
});

describe("delivery health", () => {
  it("marks a target healthy on success and clears the error", async () => {
    const target = await makeTarget();
    await router().recordDelivery(target, { ok: false, error: "boom" });
    await router().recordDelivery(target, { ok: true });
    const row = await ctx.handle.db
      .selectFrom("notification_targets")
      .selectAll()
      .where("id", "=", target)
      .executeTakeFirstOrThrow();
    expect(row.health).toBe("healthy");
    expect(row.last_error).toBeNull();
    expect(Number(row.consecutive_failures)).toBe(0);
  });

  it("escalates degraded to failing after repeated failures", async () => {
    const target = await makeTarget();
    await router().recordDelivery(target, { ok: false, error: "boom" });
    let row = await ctx.handle.db
      .selectFrom("notification_targets")
      .selectAll()
      .where("id", "=", target)
      .executeTakeFirstOrThrow();
    expect(row.health).toBe("degraded");

    await router().recordDelivery(target, { ok: false, error: "boom" });
    await router().recordDelivery(target, { ok: false, error: "boom" });
    row = await ctx.handle.db
      .selectFrom("notification_targets")
      .selectAll()
      .where("id", "=", target)
      .executeTakeFirstOrThrow();
    expect(row.health).toBe("failing");
    expect(Number(row.consecutive_failures)).toBe(3);
  });

  it("never persists credentials quoted by a delivery error", async () => {
    const target = await makeTarget();
    await router().recordDelivery(target, {
      ok: false,
      error: "SMTP postgres://mailer:DELIVERY_PASSWORD@db.invalid/queue failed",
    });
    const row = await ctx.handle.db
      .selectFrom("notification_targets")
      .select("last_error")
      .where("id", "=", target)
      .executeTakeFirstOrThrow();
    expect(row.last_error).not.toContain("DELIVERY_PASSWORD");
    expect(row.last_error).toContain("[REDACTED]");
  });
});

// Grouping is a read-modify-write on a shared row, so it is exercised on BOTH dialects.
for (const dialect of await testDialects()) {
  describe(`notification grouping (durable concurrency) [${dialect.name}]`, () => {
    let dctx: TestDbContext;
    beforeEach(async () => {
      dctx = await dialect.create();
    });
    afterEach(async () => {
      await dctx.cleanup();
    });

    it("keeps one incident under a burst of equivalent events", async () => {
      const db = dctx.handle.db;
      const targetId = randomUUID();
      await db
        .insertInto("notification_targets")
        .values({
          id: targetId,
          kind: "webhook",
          name: "T",
          settings: "{}",
          events: JSON.stringify(["*"]),
          enabled: 1,
          created_at: nowIso(),
          updated_at: nowIso(),
          health: "unknown",
          last_success_at: null,
          last_failure_at: null,
          last_error: null,
          consecutive_failures: 0,
        } as never)
        .execute();
      await db
        .insertInto("notification_rules")
        .values({
          id: randomUUID(),
          target_id: targetId,
          name: "R",
          enabled: 1,
          priority: 100,
          event_classes: "[]",
          min_severity: "info",
          domains: "[]",
          user_id: null,
          quiet_hours: null,
          quiet_hours_bypass_critical: 1,
          group_window_seconds: 600,
          digest: 0,
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();

      const r = new NotificationRouter(db);
      for (let i = 0; i < 12; i++) {
        await r.route({
          class: "PROVIDER_UNHEALTHY",
          severity: "warning",
          domain: null,
          resourceRef: null,
          representation: null,
          title: "Provider unhealthy",
          detail: "timeout",
          sourceEvent: "provider.unhealthy",
          correlationId: null,
          occurredAt: nowIso(),
        });
      }
      const incidents = await db.selectFrom("notification_incidents").selectAll().execute();
      expect(incidents).toHaveLength(1);
      expect(Number(incidents[0]!.occurrences)).toBe(12);
    });
  });
}

describe("imports of one title bundle into one notification (FE066 / SN088)", () => {
  const imported = (episode: string): NormalizedEvent =>
    event({
      class: "IMPORT_COMPLETED",
      severity: "info",
      domain: "series",
      resourceRef: `episode:${episode}`,
      title: "Import completed",
      detail: null,
      sourceEvent: "import.completed",
      group: { ref: "series:s1", title: "Severance", unit: "episode" },
    });

  it("holds the first import for the window and folds the season into one incident", async () => {
    const target = await makeTarget();
    await makeRule(target, { groupWindowSeconds: 900 });
    const now = new Date("2026-11-10T12:00:00.000Z");
    const first = await router().route(imported("e1"), now);
    expect(first.decisions[0]).toMatchObject({ action: "defer" });
    expect(first.decisions[0]!.deferredUntil).toBe("2026-11-10T12:15:00.000Z");
    for (let i = 2; i <= 12; i++) {
      const next = await router().route(imported(`e${i}`), new Date(now.getTime() + i * 1000));
      // never a push per episode while the bundle is open
      expect(next.decisions[0]!.action).toBe("defer");
    }
    const incidents = await ctx.handle.db.selectFrom("notification_incidents").selectAll().execute();
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({ resource_ref: "series:s1", title: "Severance" });
    expect(await router().dueDeferred(new Date(now.getTime() + 60_000))).toEqual([]);
    const due = await router().dueDeferred(new Date(now.getTime() + 16 * 60_000));
    expect(due).toHaveLength(1);
    const message = await router().messageFor(due[0]!.id);
    expect(message?.title).toBe("Severance: 12 episodes imported");
  });

  it("keeps an ungrouped import and other classes as they were", async () => {
    const target = await makeTarget();
    await makeRule(target, { groupWindowSeconds: 900 });
    const plain = await router().route(
      event({ class: "IMPORT_COMPLETED", severity: "info", resourceRef: "movie:m9" })
    );
    expect(plain.decisions[0]!.action).toBe("deliver");
    const failure = await router().route(
      event({ group: { ref: "series:s1", title: "Severance", unit: "episode" } })
    );
    expect(failure.decisions[0]!.action).toBe("deliver");
  });

  it("never names the title of a private import", async () => {
    const target = await makeTarget();
    await makeRule(target, { groupWindowSeconds: 900 });
    await router().route({ ...imported("e1"), correlationId: null, resourceRef: "adult-scene:x1" });
    const incident = await ctx.handle.db
      .selectFrom("notification_incidents")
      .selectAll()
      .executeTakeFirst();
    // an adult event needs an explicit adult rule; with none nothing is recorded, and never the title
    expect(incident?.title ?? "").not.toContain("Severance");
  });
});

describe("FE067: news only for series somebody watches", () => {
  it("finds the series behind episode, season and series refs, only for good-news classes", () => {
    expect(watchedFilterTarget({ class: "IMPORT_COMPLETED", resourceRef: "episode:e1", group: undefined })).toEqual({ kind: "episode", id: "e1" });
    expect(watchedFilterTarget({ class: "ACQUISITION_STARTED", resourceRef: "season:s1:2", group: undefined })).toEqual({ kind: "series", id: "s1" });
    expect(watchedFilterTarget({ class: "IMPORT_FAILED", resourceRef: "episode:e1", group: undefined })).toBeNull();
    expect(watchedFilterTarget({ class: "IMPORT_COMPLETED", resourceRef: "movie:m1", group: undefined })).toBeNull();
  });

  it("holds back an unwatched series only when play evidence exists, and never a failure", async () => {
    const db = ctx.handle.db;
    const at = nowIso();
    const series = async (id: string) => {
      for (const [identity, kind] of [[id, "series"], [`${id}-e1`, "episode"]] as const)
        await db.insertInto("media_identities").values({ id: identity, kind, created_at: at, updated_at: at }).execute();
      await db
        .insertInto("series")
        .values({ identity_id: id, title: id, sort_title: id, year: null, monitored: 1, status: "continuing", monitor_policy: null, representation_profile_id: null, added_at: at, updated_at: at })
        .execute();
      await db
        .insertInto("episodes")
        .values({ identity_id: `${id}-e1`, series_identity_id: id, season_number: 1, episode_number: 1, absolute_number: null, title: null, air_date: null, monitored: 1, updated_at: at })
        .execute();
    };
    await series("watched");
    await series("idle");
    const target = await makeTarget();
    const rule = await makeRule(target, { name: "Watched only" });
    await db.updateTable("notification_rules").set({ watched_series_only: 1 }).where("id", "=", rule).execute();
    const news = (ref: string) => event({ class: "IMPORT_COMPLETED", severity: "info", domain: "series", resourceRef: ref, correlationId: null });

    // no media server evidence at all: unknown is never "not watched"
    expect((await router().route(news("episode:idle-e1"))).decisions).toHaveLength(1);

    await db
      .insertInto("integrations")
      .values({ id: "plex", kind: "plex", name: "Plex", settings: "{}", enabled: 1, last_health: null, last_health_at: null, created_at: at, updated_at: at })
      .execute();
    await db
      .insertInto("file_assets")
      .values({ id: "f1", path: "/tv/w.mkv", size_bytes: 1, mtime: null, media_info: null, discovered_at: at, verified_at: null, missing_since: null, created_at: at, updated_at: at } as never)
      .execute();
    await db.insertInto("episode_file_mappings").values({ episode_identity_id: "watched-e1", file_asset_id: "f1" }).execute();
    await db
      .insertInto("media_server_play_states")
      .values({ integration_id: "plex", file_asset_id: "f1", played: 1, last_played_at: at, observed_at: at, file_size_bytes: 1, file_mtime: null })
      .execute();

    const idle = await router().route(news("episode:idle-e1"));
    expect(idle.decisions).toHaveLength(0);
    expect(idle.rejected[0]!.reason).toMatch(/nobody watched/);
    expect((await router().route(news("episode:watched-e1"))).decisions).toHaveLength(1);
    expect((await router().route(event({ class: "IMPORT_FAILED", resourceRef: "episode:idle-e1", correlationId: null }))).decisions).toHaveLength(1);
  });
});

describe("FE125: adult events never reach a person without the adult scope", () => {
  async function person(id: string, adult: boolean, disabled = false) {
    await ctx.handle.db
      .insertInto("users")
      .values({ id, username: id, password_hash: "x", role: "user", created_at: nowIso(), updated_at: nowIso(), disabled_at: disabled ? nowIso() : null })
      .execute();
    if (adult)
      await ctx.handle.db
        .insertInto("user_permissions")
        .values({ user_id: id, permission: "adult", granted_by: null, granted_at: nowIso() })
        .execute();
  }

  it("rejects a housemate's adult rule even when the owner opted in and the rule names the domain", async () => {
    await ctx.handle.db
      .insertInto("app_settings")
      .values({ key: NotificationRouter.ADULT_NOTIFICATIONS_KEY, value: "1", updated_at: nowIso() })
      .execute();
    await person("housemate", false);
    await person("owner", true);
    await person("former", true, true);
    const target = await makeTarget();
    for (const [name, user] of [["Housemate", "housemate"], ["Owner", "owner"], ["Former", "former"], ["Shared", null]] as const) {
      const rule = await makeRule(target, { domains: ["adult"], name });
      await ctx.handle.db.updateTable("notification_rules").set({ user_id: user }).where("id", "=", rule).execute();
    }
    const result = await router().route(event({ domain: "adult", resourceRef: "adult-scene:x1", correlationId: null }));
    expect(result.rejected.filter((entry) => /privacy scope/.test(entry.reason)).map((entry) => entry.ruleName).sort()).toEqual(["Former", "Housemate"]);
    expect(result.decisions.map((decision) => decision.ruleName).sort()).toEqual(["Owner", "Shared"]);
  });
});

describe("SN089: a muted title stays quiet on every rule", () => {
  async function mute(ref: string, until: string | null): Promise<void> {
    await ctx.handle.db
      .insertInto("notification_title_mutes")
      .values({ id: randomUUID(), resource_ref: ref, title: "Severance", muted_until: until, privacy_scope: null, created_at: nowIso() })
      .execute();
  }

  it("rejects every rule for a muted ref or title group and records no incident", async () => {
    const target = await makeTarget();
    await makeRule(target, { name: "One" });
    await makeRule(target, { name: "Two" });
    await mute("series:s1", null);
    const byGroup = await router().route(
      event({ resourceRef: "episode:e1", group: { ref: "series:s1", title: "Severance", unit: "episode" } })
    );
    expect(byGroup.decisions).toEqual([]);
    expect(byGroup.rejected.map((r) => r.reason)).toEqual(["this title is muted", "this title is muted"]);
    const byRef = await router().route(event({ resourceRef: "series:s1" }));
    expect(byRef.decisions).toEqual([]);
    expect(await ctx.handle.db.selectFrom("notification_incidents").selectAll().execute()).toEqual([]);
    // another title is untouched
    expect((await router().route(event({ resourceRef: "movie:m2" }))).decisions).toHaveLength(2);
  });

  it("lets the title through again once a timed mute has passed", async () => {
    const target = await makeTarget();
    await makeRule(target);
    const now = new Date("2026-11-10T12:00:00.000Z");
    await mute("movie:m1", "2026-12-10T12:00:00.000Z");
    const muted = await router().route(event(), now);
    expect(muted.decisions).toEqual([]);
    expect(muted.rejected[0]!.reason).toBe("this title is muted until 2026-12-10T12:00:00.000Z");
    const later = await router().route(event(), new Date("2026-12-11T00:00:00.000Z"));
    expect(later.decisions).toHaveLength(1);
  });

  it("names the candidate refs once each", () => {
    expect(mutedRefCandidates({ resourceRef: "series:s1", group: { ref: "series:s1", title: "x", unit: "episode" } })).toEqual(["series:s1"]);
    expect(mutedRefCandidates({ resourceRef: null })).toEqual([]);
  });
});

describe("SN090: digests compose from rows without touching the database", () => {
  it("builds the same bounded digest the sweep would send", () => {
    const rows = Array.from({ length: 3 }, (_, i) => ({
      id: `i${i}`,
      event_class: "IMPORT_COMPLETED",
      severity: i === 2 ? "warning" : "info",
      title: `Title ${i}`,
      occurrences: i + 1,
      resource_ref: `movie:m${i}`,
      first_seen_at: `2026-11-09T0${i}:00:00.000Z`,
    }));
    const digest = composeDigest("t1", rows, { maxLines: 2, now: new Date("2026-11-10T00:00:00.000Z") })!;
    expect(digest.lines.map((l) => l.title)).toEqual(["Title 2", "Title 1"]);
    expect(digest.overflow).toBe(1);
    expect(digest.since).toBe("2026-11-09T00:00:00.000Z");
    expect(renderDigest(digest).title).toContain("3 item(s)");
    expect(composeDigest("t1", [])).toBeNull();
  });
});
