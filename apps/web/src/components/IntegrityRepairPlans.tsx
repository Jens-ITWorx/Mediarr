import { applicationDisplayMessage } from "../i18n/application-message.js";
import { useSession } from "../auth.js";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiRequestError, api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import {
  boundedRepairPresentation,
  planIsActive,
  planNeedsResume,
  planStatus,
  preconditionLines,
  stepStatus,
  type RepairClassView,
  type RepairDryRun,
  type RepairFinding,
  type RepairPlanView,
} from "../lib/integrity-repair.js";
import { Button, SectionLabel, StateChip } from "./ui/index.js";
import { t } from "../i18n/messages.js";

const errorText = (error: unknown, fallback: string) =>
  error instanceof ApiRequestError ? error.message : fallback;

const useRepairScope = () => {
  const session = useSession();
  return [session.data?.user.id ?? null, session.data?.features?.adult === true];
};
const repairError = (plan: RepairPlanView, reason: string) =>
  boundedRepairPresentation(plan.findingClass)?.held ?? reason;

/** Per-step status list of a stored plan (shared by the review flow and the recent-plans list). */
function PlanSteps({ plan }: { plan: RepairPlanView }) {
  return (
    <ol className="mt-1 space-y-1">
      {plan.steps.map((step) => {
        const status = stepStatus(step.status);
        return (
          <li key={step.ordinal} className="flex flex-wrap items-baseline gap-2">
            <StateChip tone={status.tone}>{status.label}</StateChip>
            <span>{applicationDisplayMessage(step.description, step.descriptionMessage)}</span>
            {step.attempts > 1 && <span className="text-ink-3">{t("integrityRepairPlans.attempts", { attempts: step.attempts })}</span>}
            {step.error && <span className="text-warning">· {repairError(plan, step.error)}</span>}
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Review → dry-run preview → reviewed plan → execute, for one finding of any registered class.
 * The single-use review token returned when the plan is created stays in component state only. It
 * is required for the plan's first run, within 24 hours of the review; a started plan that failed
 * or was interrupted resumes without it (every remaining step re-checks its own evidence).
 */
export function RepairPlanFlow({
  findingClass,
  target,
  label,
}: {
  findingClass: string;
  target: Record<string, unknown>;
  label: string;
}) {
  const qc = useQueryClient();
  const scope = useRepairScope();
  const [open, setOpen] = useState(false);
  const [reviewed, setReviewed] = useState<{ planId: string; token: string } | null>(null);
  const preview = useQuery({
    queryKey: ["integrity-repair-dry-run", findingClass, target, ...scope],
    enabled: open,
    retry: false,
    queryFn: () =>
      api<RepairDryRun>("/integrity/repairs/dry-run", {
        method: "POST",
        body: JSON.stringify({ findingClass, target }),
      }),
  });
  const plan = useQuery({
    queryKey: ["integrity-repair-plan", reviewed?.planId, ...scope],
    enabled: reviewed !== null,
    queryFn: () => api<RepairPlanView>(`/integrity/repairs/plans/${reviewed!.planId}`),
    refetchInterval: (query) => (query.state.data && planIsActive(query.state.data) ? 1000 : false),
  });
  const create = useMutation({
    mutationFn: () =>
      api<{ plan: RepairPlanView; token: string }>("/integrity/repairs/plans", {
        method: "POST",
        body: JSON.stringify({ findingClass, target }),
      }),
    onSuccess: (created) => {
      setReviewed({ planId: created.plan.id, token: created.token });
      void qc.invalidateQueries({ queryKey: ["integrity-repair-plans"] });
    },
  });
  const run = useMutation({
    mutationFn: () =>
      api<{ jobId: string; resumed: boolean }>(
        `/integrity/repairs/plans/${reviewed!.planId}/execute`,
        { method: "POST", body: JSON.stringify({ token: reviewed!.token, reviewed: true }) }
      ),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["integrity-repair-plan", reviewed?.planId] });
      void qc.invalidateQueries({ queryKey: ["integrity-repair-plans"] });
    },
  });
  if (!open)
    return (
      <Button
        variant="secondary"
        onClick={() => setOpen(true)}
        aria-label={t("integrityRepairPlans.planRepairFor", { label })}
      >{t("integrityRepairPlans.planRepair")}</Button>
    );
  const dry = preview.data;
  const stored = plan.data;
  return (
    <div
      className="mt-2 rounded-control border border-rule bg-canvas p-3 text-ui"
      aria-label={t("integrityRepairPlans.repairPlanFor", { label })}
    >
      {preview.isPending && <p role="status">{t("integrityRepairPlans.buildingAReadOnlyPlan")}</p>}
      {preview.isError && (
        <p role="alert" className="text-danger">
          {errorText(preview.error, t("residual.the_repair_could_not_be_planned_2d4790"))}
        </p>
      )}
      {dry && !stored && (
        <>
          <p className="font-medium">{applicationDisplayMessage(dry.title, dry.titleMessage)}</p>
          <p className="text-ink-3">{t("integrityRepairPlans.dryRunNothingHasChanged")}</p>
          <ol className="mt-1 list-decimal pl-5">
            {dry.steps.map((step) => (
              <li key={step.ordinal}>
                {applicationDisplayMessage(step.description, step.descriptionMessage)}
                {preconditionLines(step.preconditions).length > 0 && (
                  <span className="block text-ink-3">{t("integrityRepairPlans.reCheckedBeforeItRuns", { preconditionLines: preconditionLines(step.preconditions).join(", ") })}
                  </span>
                )}
              </li>
            ))}
          </ol>
          {!dry.canExecute && (
            <p role="status" className="mt-1 text-warning">
              {dry.executionDeniedReason && applicationDisplayMessage(dry.executionDeniedReason, dry.executionDeniedMessage)}
            </p>
          )}
        </>
      )}
      {stored && (
        <>
          <p className="flex flex-wrap items-baseline gap-2 font-medium">
            {applicationDisplayMessage(stored.title, stored.titleMessage)}
            <StateChip tone={planStatus(stored.status).tone}>
              {planStatus(stored.status).label}
            </StateChip>
          </p>
          <PlanSteps plan={stored} />
          {stored.refusal && <p className="mt-1 text-warning">{repairError(stored, stored.refusal)}</p>}
        </>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        {!reviewed && (
          <Button disabled={!dry || create.isPending} onClick={() => create.mutate()}>
            {create.isPending ? t("integrityRepairPlans.saving") : t("integrityRepairPlans.saveReviewedPlan")}
          </Button>
        )}
        {stored && (stored.status === "planned" || planNeedsResume(stored)) && (
          <Button
            variant="primary"
            disabled={run.isPending || !dry?.canExecute}
            onClick={() => run.mutate()}
          >
            {stored.status === "planned" ? t("integrityRepairPlans.executePlan") : t("integrityRepairPlans.resumePlan")}
          </Button>
        )}
        <Button variant="ghost" onClick={() => setOpen(false)}>{t("integrityRepairPlans.close")}</Button>
      </div>
      {create.isError && (
        <p role="alert" className="mt-1 text-danger">
          {errorText(create.error, t("residual.the_plan_could_not_be_saved_c3aea8"))}
        </p>
      )}
      {run.isError && (
        <p role="alert" className="mt-1 text-danger">
          {errorText(run.error, t("residual.the_plan_could_not_be_started_6b232f"))}
        </p>
      )}
    </div>
  );
}

/** Resume an already-reviewed plan that failed or was interrupted; every remaining step re-checks. */
function ResumePlanButton({ plan }: { plan: RepairPlanView }) {
  const qc = useQueryClient();
  const resume = useMutation({
    mutationFn: () =>
      api<{ jobId: string }>(`/integrity/repairs/plans/${plan.id}/execute`, {
        method: "POST",
        body: JSON.stringify({ reviewed: true }),
      }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["integrity-repair-plans"] }),
  });
  return (
    <div className="mt-1">
      <Button disabled={resume.isPending} onClick={() => resume.mutate()}>
        {resume.isPending ? t("integrityRepairPlans.resuming") : t("integrityRepairPlans.resumePlan")}
      </Button>
      {resume.isError && (
        <p role="alert" className="mt-1 text-danger">
          {errorText(resume.error, t("residual.the_plan_could_not_be_resumed_50c0db"))}
        </p>
      )}
    </div>
  );
}

function ClassFindings({ definition }: { definition: RepairClassView }) {
  const scope = useRepairScope();
  const findings = useQuery({
    queryKey: ["integrity-repair-findings", definition.id, ...scope],
    queryFn: () =>
      api<{ findings: RepairFinding[] }>(
        `/integrity/repairs/findings?findingClass=${encodeURIComponent(definition.id)}`
      ),
  });
  const rows = findings.data?.findings ?? [];
  return (
    <div className="mt-2">
      <p className="font-medium">
        {applicationDisplayMessage(definition.label, definition.labelMessage)} · {rows.length}
      </p>
      <p className="text-ink-3">{applicationDisplayMessage(definition.description, definition.descriptionMessage)}</p>
      {findings.isError && (
        <p role="alert" className="text-danger">
          {errorText(findings.error, t("residual.findings_could_not_be_loaded_7db9bc"))}
        </p>
      )}
      {rows.length > 0 && (
        <ul className="mt-1 divide-y divide-rule rounded-control border border-rule">
          {rows.map((finding) => (
            <li key={JSON.stringify(finding.target)} className="p-2">
              <span className="break-all text-meta">{finding.title}</span>
              <span className="ml-2 text-ink-3">{applicationDisplayMessage(boundedRepairPresentation(definition.id)?.detail ?? finding.detail, finding.detailMessage)}</span>
              <div className="mt-1">
                <RepairPlanFlow
                  findingClass={definition.id}
                  target={finding.target}
                  label={finding.title}
                />
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Library Integrity repair plans (master TODO 340): every registered finding class, its current
 * repairable findings, and the recent durable plans with per-step status. Administrator-only.
 */
export function IntegrityRepairPlans() {
  const scope = useRepairScope();
  return <IntegrityRepairPlansContent key={scope.join(":")} />;
}

function IntegrityRepairPlansContent() {
  const scope = useRepairScope();
  const classes = useQuery({
    queryKey: ["integrity-repair-classes", ...scope],
    queryFn: () => api<{ classes: RepairClassView[] }>("/integrity/repairs/classes"),
  });
  const plans = useQuery({
    queryKey: ["integrity-repair-plans", ...scope],
    queryFn: () => api<{ plans: RepairPlanView[] }>("/integrity/repairs/plans?limit=20"),
    refetchInterval: (query) =>
      query.state.data?.plans.some((plan) => planIsActive(plan)) ? 2000 : false,
  });
  return (
    <section className="mt-6 border-t border-rule pt-4 text-ui" aria-label={t("integrityRepairPlans.repairPlans")}>
      <SectionLabel>{t("integrityRepairPlans.repairPlans")}</SectionLabel>
      <p className="mt-1 text-ink-3">{t("integrityRepairPlans.everyRepairIsPlannedRead")}</p>
      {classes.isError && (
        <p role="alert" className="text-danger">
          {errorText(classes.error, t("residual.repair_classes_could_not_be_loaded_73a846"))}
        </p>
      )}
      {(classes.data?.classes ?? [])
        .filter((definition) => definition.listsFindings)
        .map((definition) => (
          <ClassFindings key={definition.id} definition={definition} />
        ))}
      <p className="mt-3 font-medium">{t("integrityRepairPlans.recentPlans")}</p>
      {plans.data && plans.data.plans.length === 0 && (
        <p className="text-ink-3">{t("integrityRepairPlans.noRepairPlanHasBeen")}</p>
      )}
      {(plans.data?.plans.length ?? 0) > 0 && (
        <ul className="mt-1 divide-y divide-rule rounded-control border border-rule">
          {plans.data!.plans.map((plan) => (
            <li key={plan.id} className="p-2">
              <p className="flex flex-wrap items-baseline gap-2">
                <span className="font-medium">{applicationDisplayMessage(plan.title, plan.titleMessage)}</span>
                <StateChip tone={planStatus(plan.status).tone}>
                  {planStatus(plan.status).label}
                </StateChip>
                <span className="text-ink-3">{formatDateTime(plan.createdAt)}</span>
              </p>
              <PlanSteps plan={plan} />
              {plan.refusal && <p className="mt-1 text-warning">{repairError(plan, plan.refusal)}</p>}
              {planNeedsResume(plan) && <ResumePlanButton plan={plan} />}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
