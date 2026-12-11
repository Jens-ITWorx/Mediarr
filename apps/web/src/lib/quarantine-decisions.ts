import { t } from "../i18n/messages.js";

export interface QuarantineDecision {
  id: string;
  grabId: string | null;
  originalPath: string;
  classification: string;
  resolvedAt: string;
  decision: "released" | "discarded";
  /** false once the download was imported — then the decision stands */
  reopenable: boolean;
}

/** OP122: what a recorded quarantine decision was, and why it can no longer be taken back. */
export function quarantineDecisionView(item: Pick<QuarantineDecision, "decision" | "reopenable">): {
  decision: string;
  locked: string | null;
} {
  return {
    decision: t(item.decision === "released" ? "quarantineDecisions.released" : "quarantineDecisions.discarded"),
    locked: item.reopenable ? null : t("quarantineDecisions.imported"),
  };
}
