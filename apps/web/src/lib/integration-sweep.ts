import { t } from "../i18n/messages.js";

/** FE102: one line of the "Test everything" result. */
export interface IntegrationSweepLine {
  id: string;
  name: string;
  outcome: "ok" | "failed" | "skipped";
  detail: string | null;
  /** what to do about a failure, in one sentence */
  step: string | null;
}

export interface IntegrationTestResult {
  ok: boolean;
  detail?: string;
  status?: { state: string };
}

/** The repair step for a failed connection test. */
export function integrationRepairStep(result: IntegrationTestResult | null, error: string | null): string {
  if (result?.status?.state === "auth-failed") return t("integrationSweep.step.auth");
  if (error && /timed? ?out|ECONN|ENOTFOUND|EAI_AGAIN|unreachable|refused/i.test(error))
    return t("integrationSweep.step.unreachable");
  if (result && !result.ok && /401|403|unauthori[sz]ed|forbidden|api key/i.test(result.detail ?? ""))
    return t("integrationSweep.step.auth");
  return t("integrationSweep.step.generic");
}

export function sweepLine(
  row: { id: string; name: string; enabled: boolean },
  result: IntegrationTestResult | null,
  error: string | null
): IntegrationSweepLine {
  if (!row.enabled)
    return { id: row.id, name: row.name, outcome: "skipped", detail: t("integrationSweep.disabled"), step: null };
  if (result?.ok) return { id: row.id, name: row.name, outcome: "ok", detail: result.detail ?? null, step: null };
  return {
    id: row.id,
    name: row.name,
    outcome: "failed",
    detail: error ?? result?.detail ?? null,
    step: integrationRepairStep(result, error),
  };
}

export function sweepSummary(lines: readonly IntegrationSweepLine[]): string {
  const ok = lines.filter((line) => line.outcome === "ok").length;
  const failed = lines.filter((line) => line.outcome === "failed").length;
  const skipped = lines.filter((line) => line.outcome === "skipped").length;
  return t("integrationSweep.summary", { ok, failed, skipped });
}
