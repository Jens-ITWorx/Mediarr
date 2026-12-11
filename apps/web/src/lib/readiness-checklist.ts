/**
 * OP117: the restore/rebuild readiness preflight as a checklist. Each check is clear, needs
 * attention, or is only partially evaluated ("bounded"); a bounded check is never shown as clear.
 */
export type ReadinessCheckState = "clear" | "attention" | "bounded";
export type ReadinessCheckKey = "bindings" | "unregistered" | "gaps" | "roots";

export interface ReadinessCheckInput {
  categories: {
    actionableExistingBinding: { count: number; reviewRequired: number; evaluation: { truncated: boolean } };
    reviewOnlyUnregistered: { count: number; evaluation: { truncated: boolean } };
    representationGaps: { count: number; truncated: boolean };
    unsupportedOrUnavailableRoots: { count: number };
  };
  handoffs: { repairs: string; representationGaps: string; unregisteredMedia: string; integrity: string };
}

export interface ReadinessCheck {
  key: ReadinessCheckKey;
  state: ReadinessCheckState;
  /** Where to resolve it; null when the check is clear. */
  fixHref: string | null;
}

function state(count: number, truncated: boolean): ReadinessCheckState {
  if (truncated) return "bounded";
  return count > 0 ? "attention" : "clear";
}

export function readinessChecklist(data: ReadinessCheckInput): ReadinessCheck[] {
  const c = data.categories;
  const rows: Array<[ReadinessCheckKey, ReadinessCheckState, string]> = [
    [
      "bindings",
      state(c.actionableExistingBinding.count + c.actionableExistingBinding.reviewRequired, c.actionableExistingBinding.evaluation.truncated),
      data.handoffs.repairs,
    ],
    ["unregistered", state(c.reviewOnlyUnregistered.count, c.reviewOnlyUnregistered.evaluation.truncated), data.handoffs.unregisteredMedia],
    ["gaps", state(c.representationGaps.count, c.representationGaps.truncated), data.handoffs.representationGaps],
    ["roots", state(c.unsupportedOrUnavailableRoots.count, false), data.handoffs.integrity],
  ];
  return rows.map(([key, value, href]) => ({ key, state: value, fixHref: value === "clear" ? null : href }));
}
