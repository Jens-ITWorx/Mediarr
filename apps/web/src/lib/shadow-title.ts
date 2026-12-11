/**
 * SN116: what Mediarr would have done for one title during Observe, from saved Shadow comparisons.
 * The parser fails closed: anything malformed is no answer, never an invented decision.
 */
export interface ShadowTitleDecision {
  comparedAt: string;
  occurredAt: string | null;
  itemTitle: string | null;
  status: string;
  reason: string | null;
  mediarrRelease: string | null;
  mediarrQuality: string | null;
  donorRelease: string | null;
}

export interface ShadowTitleAnswer {
  truncated: boolean;
  decisions: ShadowTitleDecision[];
}

const str = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);

export function parseShadowTitle(value: unknown): ShadowTitleAnswer | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as { truncated?: unknown; decisions?: unknown };
  if (typeof raw.truncated !== "boolean" || !Array.isArray(raw.decisions)) return null;
  const decisions: ShadowTitleDecision[] = [];
  for (const entry of raw.decisions) {
    if (!entry || typeof entry !== "object") return null;
    const e = entry as Record<string, unknown>;
    const comparedAt = str(e.comparedAt);
    const status = str(e.status);
    if (!comparedAt || !status) return null;
    decisions.push({
      comparedAt,
      status,
      occurredAt: str(e.occurredAt),
      itemTitle: str(e.itemTitle),
      reason: str(e.reason),
      mediarrRelease: str(e.mediarrRelease),
      mediarrQuality: str(e.mediarrQuality),
      donorRelease: str(e.donorRelease),
    });
  }
  return { truncated: raw.truncated, decisions };
}

export type ShadowTitleLineKey =
  | "shadowTitle.line.different"
  | "shadowTitle.line.same"
  | "shadowTitle.line.none"
  | "shadowTitle.line.blocked"
  | "shadowTitle.line.notCompared";

/** Which sentence describes one comparison; a winner the record does not name is never assumed. */
export function shadowTitleLineKey(decision: ShadowTitleDecision): ShadowTitleLineKey {
  if (decision.status === "different_release" && decision.mediarrRelease) return "shadowTitle.line.different";
  if (decision.status === "same_release" && (decision.mediarrRelease ?? decision.donorRelease)) return "shadowTitle.line.same";
  if (decision.status === "mediarr_no_candidate") return "shadowTitle.line.none";
  if (decision.status === "acquisition_blocked") return "shadowTitle.line.blocked";
  return "shadowTitle.line.notCompared";
}
