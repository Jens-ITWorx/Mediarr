import type { ApiMessageDescriptor } from "@mediarr/contracts/core";
import { t } from "../i18n/messages.js";
/**
 * Client contract for the generic Library Integrity repair-plan executor (master TODO 340):
 * `/integrity/repairs/*`. Shapes mirror apps/server/src/services/integrityRepairExecutor.ts.
 */
import type { StateTone } from "../components/ui/index.js";

export type RepairPlanStatus = "planned" | "executing" | "completed" | "refused" | "failed";
export type RepairStepStatus =
  "pending" | "running" | "done" | "already_done" | "refused" | "failed";

export interface RepairClassView {
  id: string;
  label: string;
  labelMessage?: ApiMessageDescriptor;
  description: string;
  descriptionMessage?: ApiMessageDescriptor;
  effect: string;
  listsFindings: boolean;
}

export interface RepairFinding {
  target: Record<string, unknown>;
  title: string;
  detail: string;
  detailMessage?: ApiMessageDescriptor;
}

export interface RepairStepView {
  ordinal: number;
  kind: string;
  description: string;
  descriptionMessage?: ApiMessageDescriptor;
  preconditions: Record<string, unknown>;
  status: RepairStepStatus;
  attempts: number;
  result: Record<string, unknown> | null;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface RepairPlanView {
  id: string;
  findingClass: string;
  status: RepairPlanStatus;
  title: string;
  titleMessage?: ApiMessageDescriptor;
  summary: Record<string, unknown>;
  resourceRef: string | null;
  evidenceRevision: string;
  createdAt: string;
  updatedAt: string;
  reviewedAt: string | null;
  completedAt: string | null;
  jobId: string | null;
  /** the plan's durable job is queued or running */
  jobActive: boolean;
  refusal: string | null;
  steps: RepairStepView[];
}

export interface RepairDryRun {
  findingClass: string;
  title: string;
  titleMessage?: ApiMessageDescriptor;
  summary: Record<string, unknown>;
  resourceRef: string | null;
  evidenceRevision: string;
  readOnly: true;
  canExecute: boolean;
  executionDeniedReason: string | null;
  executionDeniedMessage?: ApiMessageDescriptor;
  steps: Pick<RepairStepView, "ordinal" | "kind" | "description" | "descriptionMessage" | "preconditions">[];
}

const PLAN_STATUS: Record<RepairPlanStatus, { label: string; tone: StateTone }> = {
  planned: { get label() { return t("residual.reviewed_not_run_aa8074"); }, tone: "info" },
  executing: { get label() { return t("residual.running_f4ccae"); }, tone: "importing" },
  completed: { get label() { return t("residual.completed_22a970"); }, tone: "success" },
  refused: { get label() { return t("blocklistPanel.refused"); }, tone: "warning" },
  failed: { get label() { return t("residual.failed_can_resume_69d087"); }, tone: "danger" },
};

const STEP_STATUS: Record<RepairStepStatus, { label: string; tone: StateTone }> = {
  pending: { get label() { return t("seriesDetailPage.pending"); }, tone: "neutral" },
  running: { get label() { return t("residual.running_f4ccae"); }, tone: "importing" },
  done: { get label() { return t("verifiedMusicAddProgress.done"); }, tone: "success" },
  already_done: { get label() { return t("residual.already_done_f58d44"); }, tone: "success" },
  refused: { get label() { return t("blocklistPanel.refused"); }, tone: "warning" },
  failed: { get label() { return t("downloadAdoptionBatch.failed"); }, tone: "danger" },
};

export const planStatus = (status: RepairPlanStatus) => PLAN_STATUS[status];
export const stepStatus = (status: RepairStepStatus) => STEP_STATUS[status];

/** True while the plan's job may still change it (the UI keeps polling). */
export const planIsActive = (plan: Pick<RepairPlanView, "status">) => plan.status === "executing";

/** A failed plan, or an executing one whose job is no longer queued/running (interrupted). */
export const planNeedsResume = (plan: Pick<RepairPlanView, "status" | "jobActive">) =>
  plan.status === "failed" || (plan.status === "executing" && !plan.jobActive);

/** A plan the operator can (re)start with its token: never-run, interrupted or failed. */
export const planCanRun = (plan: Pick<RepairPlanView, "status">) =>
  plan.status === "planned" || plan.status === "executing" || plan.status === "failed";

/** Precondition flags shown as a checklist; the evidence revision hash is not operator text. */
export function preconditionLines(preconditions: Record<string, unknown>): string[] {
  return Object.entries(preconditions)
    .filter(([key]) => key !== "revision")
    .map(([key, value]) => {
      const labels = {
        absenceRequired: "integrityRepairPlans.absenceRequired",
        unreferencedRequired: "integrityRepairPlans.unreferencedRequired",
        verifiedFlac: "integrityRepairPlans.verifiedFlac",
        verifiedAudio: "integrityRepairPlans.verifiedAudio",
        fullDecodeCorruption: "integrityRepairPlans.fullDecodeCorruption",
        canonicalIdentityPreserved: "integrityRepairPlans.canonicalIdentityPreserved",
        matchingRecycleRequired: "integrityRepairPlans.matchingRecycleRequired",
        relativePath: "residual.relative_path_06e878",
        sizeBytes: "residual.size_bytes_13f244",
        owner: "residual.owner_4c1029",
        freshFullDecodeCorruption: "residual.fresh_full_decode_corruption_a8da6b",
        singleOwner: "residual.single_owner_54520e",
        integration: "residual.integration_eb92cc",
        fileCount: "residual.file_count_d2dfdb",
        filesPresent: "residual.files_present_85dbbd",
        serverSeesMediarrPaths: "residual.server_sees_mediarr_paths_951f4c",
        bothPresent: "residual.both_present_fa3d0b",
        distinctFiles: "residual.distinct_files_9a0cf8",
        differOnlyByCase: "residual.differ_only_by_case_30cad4",
        insideLibraryRoot: "residual.inside_library_root_147905",
      } as const;
      const label = Object.prototype.hasOwnProperty.call(labels, key)
        ? t(labels[key as keyof typeof labels])
        : key.replace(/([A-Z])/g, " $1").toLowerCase();
      return value === true ? label : `${label}: ${String(value)}`;
    });
}


/** Authored guidance for the bounded built-in repairs; custom plugin diagnostics remain opaque. */
export function boundedRepairPresentation(findingClass: string) {
  if (findingClass === "corruption.audiobook-part-recycle") return {
    detail: t("integrityRepairPlans.audiobookRepairDetail"),
    held: t("integrityRepairPlans.boundedRepairHeld"),
  };
  if (findingClass === "corruption.music-rendition-recycle") return {
    detail: t("integrityRepairPlans.musicRepairDetail"),
    held: t("integrityRepairPlans.boundedRepairHeld"),
  };
  if (findingClass === "stale-record.forget-absent-unreferenced") return {
    detail: t("integrityRepairPlans.absentRecordDetail"),
    held: t("integrityRepairPlans.boundedRepairHeld"),
  };
  if (findingClass === "corruption.podcast-recycle") return {
    detail: t("integrityRepairPlans.podcastRepairDetail"),
    held: t("integrityRepairPlans.boundedRepairHeld"),
  };
  return null;
}
