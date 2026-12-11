import type { ActivityDetail } from "@mediarr/contracts";
import { t } from "../i18n/messages.js";

/**
 * OP016 — a half-finished import in the Activity detail: "3 of 7 steps done" with an honest answer
 * to "can this be resumed, and how?". Mediarr has exactly one durable resume path for a grab's
 * import: the import job (import.grab) through the job engine. The import reconciler re-enqueues it
 * on each download poll for a completed grab — at most 3 failed or cancelled attempts, 15 minutes
 * apart — and an execution a crash interrupted is retired by the interrupted-import sweep first.
 * A plan that needs review, was invalidated or was cancelled is never resumed automatically; the
 * view then says why instead of offering a button that cannot work.
 */
export type ResumeState =
  | "running"
  | "interrupted"
  | "retrying"
  | "exhausted"
  | "operatorCancelled"
  | "review"
  | "replan"
  | "unknown";

export interface ResumeView {
  state: ResumeState;
  headline: string;
  explanation: string;
  /** the existing place to look at the evidence ("workbench" = Workbench repair for this item) */
  link: "workbench" | null;
}

const IMPORT_JOB = "import.grab";
/** importReconciler defaults (maxFailedImports) — the runtime does not override them */
export const AUTOMATIC_IMPORT_ATTEMPTS = 3;

export function journalResumeView(
  journal: ActivityDetail["journal"],
  subjobs: ActivityDetail["subjobs"]
): ResumeView | null {
  if (!journal) return null;
  const total = journal.operationCount;
  const finished = journal.status === "completed" && journal.failedOperations === 0 && (total == null || journal.completedOperations >= total);
  if (finished || journal.status === "planned" && journal.completedOperations === 0) return null;
  const headline = t("activityResume.headline", {
    done: journal.completedOperations,
    total: total ?? t("activityResume.totalUnknown"),
  });
  const imports = subjobs.filter((job) => job.type === IMPORT_JOB);
  const view = (state: ResumeState, link: ResumeView["link"] = null): ResumeView => ({
    state,
    headline,
    explanation: t(`activityResume.${state}`, { attempts: AUTOMATIC_IMPORT_ATTEMPTS, status: journal.status }),
    link,
  });
  if (journal.status === "needs_review") return view("review", "workbench");
  if (journal.status === "invalidated") return view("replan");
  if (imports.some((job) => job.status === "queued" || job.status === "running")) return view("running");
  if (journal.status === "executing") return view("interrupted");
  if (journal.status === "cancelled") return view("operatorCancelled");
  if (journal.status === "failed") {
    const stopped = imports.filter((job) => job.status === "failed" || job.status === "cancelled").length;
    if (imports.some((job) => job.status === "cancelled")) return view("operatorCancelled");
    return view(stopped >= AUTOMATIC_IMPORT_ATTEMPTS ? "exhausted" : "retrying");
  }
  return view("unknown");
}
