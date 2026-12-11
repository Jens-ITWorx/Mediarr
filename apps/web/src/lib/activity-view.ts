import type { ActivityAction, ActivityItem, ActivityPhase } from "@mediarr/contracts";
import { t } from "../i18n/messages.js";
import { compactDuration } from "./activity-row-hints.js";
import { addDays, todayLocal } from "./calendar.js";
import { displayDay } from "./format.js";
import { conceptIcon } from "./icon-dictionary.js";
import type { StateTone } from "../components/ui/index.js";

/**
 * Pure view helpers for the Activity Center (OP006, OP009, OP011, OP013, OP021). Kept out of the
 * page so the wording and the choices are testable without a browser.
 */

/** OP011: how long finished work took, from its start to its completion (or last update). */
export function activityDuration(item: Pick<ActivityItem, "startedAt" | "completedAt" | "updatedAt">): string | null {
  const start = Date.parse(item.startedAt);
  const end = Date.parse(item.completedAt ?? item.updatedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  if (end - start < 60_000) return t("activityView.underMinute");
  return compactDuration(end - start);
}

export interface ActivityOutcome {
  tone: StateTone;
  icon: string;
  label: string;
}

/** OP011: the result of a finished item as icon plus word, never colour alone. */
export function activityOutcome(phase: ActivityPhase): ActivityOutcome {
  switch (phase) {
    case "COMPLETED":
      return { tone: "success", icon: "check_circle", label: t("activityView.outcome.completed") };
    case "FAILED":
      return { tone: "danger", icon: "error", label: t("activityView.outcome.failed") };
    case "CANCELLED":
      return { tone: "neutral", icon: "block", label: t("activityView.outcome.cancelled") };
    case "BLOCKED":
      return { tone: "warning", icon: "pan_tool", label: t("activityView.outcome.blocked") };
    default:
      return { tone: "info", icon: "more_horiz", label: t("activityView.outcome.open") };
  }
}

/** OP009: evidence with a value stays in view; empty fields fold away together. */
export function splitEvidence<T extends { value: string | null }>(entries: readonly T[]): { filled: T[]; empty: T[] } {
  const filled: T[] = [];
  const empty: T[] = [];
  for (const entry of entries) (entry.value != null && entry.value.trim() !== "" ? filled : empty).push(entry);
  return { filled, empty };
}

export type LiveIndicatorState = "live" | "interrupted" | "idle";

/** OP006: the connection as one plain word, plus when the list last changed. */
export function liveIndicatorText(state: LiveIndicatorState): { tone: StateTone; label: string } {
  if (state === "live") return { tone: "success", label: t("activityView.live") };
  if (state === "interrupted") return { tone: "warning", label: t("activityView.reconnecting") };
  return { tone: "neutral", label: t("activityView.connecting") };
}

/**
 * OP020: a stop that the client has not confirmed yet, with how long ago it was asked when this
 * page sent it ("Stop requested · 40 s"); without that moment it says only that it is pending.
 */
export function stopPendingText(requestedAt: number | null | undefined, now: number = Date.now()): string {
  if (requestedAt == null || !Number.isFinite(requestedAt) || now < requestedAt) return t("activityView.stopPending");
  const seconds = Math.round((now - requestedAt) / 1000);
  const wait = seconds < 60 ? t("activityView.seconds", { value: seconds }) : compactDuration(now - requestedAt);
  return t("activityView.stopPendingFor", { wait });
}

/**
 * OP124: after the live stream comes back, how long the page was without it, so a refreshed list
 * does not silently hide a gap. Short blips (under 15 s) say nothing.
 */
export function reconnectedNotice(interruptedAt: number | null, now: number = Date.now()): string | null {
  if (interruptedAt == null) return null;
  const gap = now - interruptedAt;
  if (!Number.isFinite(gap) || gap < 15_000) return null;
  return t("activityView.reconnectedAfter", { duration: compactDuration(gap) });
}

/** OP013: a refused command names what was tried, on which item, and why the server said no. */
export function refusedCommandText(
  action: Pick<ActivityAction, "label"> | undefined,
  itemTitle: string | undefined,
  reason: string | null
): { title: string; body: string } {
  const title =
    action && itemTitle
      ? t("activityView.refused.title", { action: action.label, title: itemTitle })
      : t("activityCenter.command.refused");
  return { title, body: reason?.trim() ? reason : t("activityCenter.command.refusedHint") };
}

type PermissionInfo = NonNullable<NonNullable<ActivityItem["error"]>["permission"]>;

/** OP106: one sentence with the path's owner and mode and the user Mediarr runs as. */
export function permissionSummary(permission: PermissionInfo): string {
  const runsAs =
    permission.processUid != null
      ? t("permissionFix.runsAs", { uid: permission.processUid, gid: permission.processGid ?? "?" })
      : "";
  const owned =
    permission.ownerUid != null
      ? t("permissionFix.owned", {
          path: permission.path,
          uid: permission.ownerUid,
          gid: permission.ownerGid ?? "?",
          mode: permission.mode ?? "?",
        })
      : t("permissionFix.unreadable", { path: permission.path });
  return runsAs ? `${owned} ${runsAs}` : owned;
}

/** OP021: the page of the item a context filter is narrowed to, from a row that links to it. */
export function contextEntityHref(items: readonly Pick<ActivityItem, "entityRef" | "actions">[], entity: string): string | null {
  if (!entity) return null;
  for (const item of items) {
    if (item.entityRef !== entity) continue;
    const open = item.actions.find((action) => action.kind === "OPEN_ENTITY" && action.enabled && action.href);
    if (open?.href) return open.href;
  }
  return null;
}

export interface AfterCancel {
  title: string;
  entityRef: string;
  grabRef: string | null;
}

/** OP002: what a stopped item offers next; only an item that belongs to a title can be replaced. */
export function afterCancelFor(item: Pick<ActivityItem, "entityTitle" | "entityRef" | "grabRef">): AfterCancel | null {
  if (!item.entityRef) return null;
  return { title: item.entityTitle, entityRef: item.entityRef, grabRef: item.grabRef };
}

/** VI079: one fixed glyph per kind of event, so a long history scans by shape as well as by word. */
const PHASE_ICON: Record<ActivityPhase, string> = {
  SEARCHING: "search",
  DECIDING: "rule",
  QUEUED: "schedule",
  DISPATCHING: "send",
  DOWNLOADING: "download",
  RECONCILING: "sync",
  DOWNLOADED: "download_done",
  VERIFYING: "verified",
  IMPORTING: conceptIcon("import").icon,
  POST_PROCESSING: "tune",
  PUBLISHING: "publish",
  COMPLETED: "check_circle",
  FAILED: "error",
  CANCELLED: "cancel",
  BLOCKED: "block",
};

export function activityPhaseIcon(phase: ActivityPhase): string {
  return PHASE_ICON[phase] ?? "radio_button_unchecked";
}

/** VI080: the local calendar day of an event ("2026-11-06"); null for an unreadable time. */
export function activityDayKey(iso: string): string | null {
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return null;
  return displayDay(at);
}

/** VI080: "today", "yesterday" or the day itself, relative to now. */
export function activityDayKind(dayKey: string, now: Date = new Date()): "today" | "yesterday" | "date" {
  const today = todayLocal(now);
  const yesterday = addDays(today, -1);
  return dayKey === today ? "today" : dayKey === yesterday ? "yesterday" : "date";
}
