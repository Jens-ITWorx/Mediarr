import type { MessageKey } from "../i18n/messages.js";

/**
 * OP047: a row of the observed download queue that an old app (or nobody known) owns can be taken
 * over in Mediarr. The queue only asks the server for the row's handoff key and opens the existing
 * explicit adoption review with that download pre-selected; preview and apply stay there. Nothing
 * is adopted automatically and rows the operator does not choose stay with the old app.
 */

export type HandoffReason = "not_found" | "gone" | "client_disabled" | "owned" | "outside_window";
export type Handoff = { eligible: true; observationKey: string } | { eligible: false; reason: HandoffReason };

const REASONS: readonly HandoffReason[] = ["not_found", "gone", "client_disabled", "owned", "outside_window"];

/** Only an administrator, and only for a live row Mediarr does not already own. */
export function canOfferTakeover(
  job: { ownership: string; grabId: string | null; goneAt: string | null },
  isAdmin: boolean
): boolean {
  return isAdmin && job.ownership !== "mediarr" && job.grabId === null && job.goneAt === null;
}

/** A well-formed answer only; anything else is treated as a failed read. */
export function parseHandoff(value: unknown): Handoff | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (v.eligible === true && typeof v.observationKey === "string" && /^[a-f0-9]{64}$/.test(v.observationKey))
    return { eligible: true, observationKey: v.observationKey };
  if (v.eligible === false && typeof v.reason === "string" && (REASONS as readonly string[]).includes(v.reason))
    return { eligible: false, reason: v.reason as HandoffReason };
  return null;
}

/** The Migration page opens its adoption review with this download pre-selected. */
export function handoffHref(observationKey: string): string {
  return `/migration?adoptionObservation=${encodeURIComponent(observationKey)}#download-adoption`;
}

export function handoffReasonKey(reason: HandoffReason): MessageKey {
  switch (reason) {
    case "owned":
      return "takeOver.reason.owned";
    case "gone":
      return "takeOver.reason.gone";
    case "client_disabled":
      return "takeOver.reason.clientDisabled";
    case "outside_window":
      return "takeOver.reason.outsideWindow";
    default:
      return "takeOver.reason.notFound";
  }
}
