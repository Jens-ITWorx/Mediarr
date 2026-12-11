import { t } from "../i18n/messages.js";
export interface PolicyRepresentationExplanationContext {
  representationId: string | null;
  representationSlotKey: string | null;
  representationKind: "movie" | "episode" | null;
}

/** Operator-facing slot label. The canonical key remains visible even when a familiar HD/UHD name exists. */
export function formatPolicyRepresentationContext(
  context: PolicyRepresentationExplanationContext | null | undefined
): string | null {
  if (!context?.representationId) return null;
  const slot = context.representationSlotKey;
  if (!slot) return t("residual.representation_scope_f8c2fa");
  if (slot === "1080p") return "HD · 1080p";
  if (slot === "2160p") return "UHD · 2160p";
  return t("residual.slot_value0_6a0453", { value0: slot });
}
