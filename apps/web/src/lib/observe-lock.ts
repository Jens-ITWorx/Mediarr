/**
 * VI122: every action that Observe blocks looks the same — a lock, the reason, and where the mode is
 * changed. Disabled reasons come from many panels, so the shared Button recognises an Observe reason
 * by its words (English "Observe", Dutch "Observeren", or the raw SHADOW_OBSERVE profile) and adds
 * the same pointer to the place that governs the mode.
 */
const OBSERVE_REASON = /SHADOW_OBSERVE|\bObserve(?:ren)?\b|\bObserveren/;

export function isObserveReason(reason: string | null | undefined): boolean {
  return typeof reason === "string" && OBSERVE_REASON.test(reason);
}

/** The reason with the mode pointer appended once; any other reason is returned unchanged. */
export function observeLockTooltip(reason: string | undefined, where: string): string | undefined {
  if (!reason || !isObserveReason(reason)) return reason;
  return reason.includes(where) ? reason : `${reason} ${where}`;
}
