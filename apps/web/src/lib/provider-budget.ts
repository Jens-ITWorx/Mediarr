/**
 * ST069: the live provider budget as a bar. The provider registry governs BACKGROUND requests with
 * a rolling one-minute budget (foreground requests preempt them), so the bar shows that
 * minute honestly — there is no daily counter to show — plus any active backoff.
 */
export interface ProviderGovernance {
  foregroundLastMinute: number;
  backgroundLastMinute: number;
  backgroundBudget: number;
  backoffMs: number;
}

export type ProviderBudgetView =
  | { kind: "unlimited"; used: number; backoffSeconds: number }
  | { kind: "metered"; used: number; limit: number; level: "ok" | "high" | "full"; backoffSeconds: number };

export function providerBudgetView(governance: ProviderGovernance): ProviderBudgetView {
  const used = Math.max(0, governance.backgroundLastMinute);
  const backoffSeconds = governance.backoffMs > 0 ? Math.ceil(governance.backoffMs / 1000) : 0;
  const limit = governance.backgroundBudget;
  if (!Number.isFinite(limit) || limit <= 0) return { kind: "unlimited", used, backoffSeconds };
  const ratio = used / limit;
  return { kind: "metered", used, limit, level: ratio >= 1 ? "full" : ratio >= 0.8 ? "high" : "ok", backoffSeconds };
}
