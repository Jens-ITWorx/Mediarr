import { DirtyFormActions } from "./DirtyFormActions.js";
import { useReducer, useState, type FormEvent } from "react";
import { formatDateTime } from "../lib/format.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { Button, Panel, TextInput } from "./ui/index.js";
import {
  ResourceAdvancedFields,
  advancedResourceChanges,
  type ResourcePolicy,
} from "./ResourceAdvancedFields.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { jobTypeLabel } from "../lib/held-back.js";
interface WaitingJob {
  id: string;
  type: string;
  workload: string;
  waiting_reason: string;
}
interface DelayedAcquisition {
  id: string;
  resource_ref: string;
  slot_key: string | null;
  state: string;
  next_at: string;
  reason: string;
  attempts: number;
}

interface ResourceDraft {
  base: ResourcePolicy | null;
  dirty: boolean;
  revision: number;
}
export function resourceDraftReducer(
  state: ResourceDraft,
  action: { type: "edit"; policy: ResourcePolicy } | { type: "loaded" }
): ResourceDraft {
  return action.type === "edit"
    ? { ...state, base: state.base ?? action.policy, dirty: true }
    : { base: null, dirty: false, revision: state.revision + 1 };
}

/** Sends only edited controls; pool, key, priority and window settings remain authoritative. */
export function resourcePolicyChanges(form: FormData, base?: ResourcePolicy) {
  const integer = (name: string, min: number, max: number): number => {
    const raw = String(form.get(name) ?? "").trim();
    const value = Number(raw);
    if (!raw || !Number.isInteger(value) || value < min || value > max)
      throw new Error(t("resourcePolicyPanel.mustBeAWholeNumber", { name, min, max }));
    return value;
  };
  const maxConcurrent = integer("maxConcurrent", 1, 256);
  const reservedInteractive = integer("reservedInteractive", 0, 255);
  if (reservedInteractive >= maxConcurrent)
    throw new Error(
      t("resourcePolicyPanel.reserveFewerInteractiveSlotsThan")
    );
  return {
    global: { maxConcurrent, reservedInteractive },
    aging: { promoteAfterSeconds: integer("promoteAfterSeconds", 1, 604800) },
    ...(form.has("advancedLimits") && base ? advancedResourceChanges(form, base) : {}),
  };
}

export function ResourcePolicyPanel() {
  const qc = useQueryClient();
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const [formError, setFormError] = useState<string | null>(null);
  const [draft, updateDraft] = useReducer(resourceDraftReducer, {
    base: null,
    dirty: false,
    revision: 0,
  });
  const { dirty, base: draftBase } = draft;
  const mode = useObserveMode();
  const blocked = !isAdmin
    ? t("resourcePolicyPanel.onlyAdministratorsCanChangeResource")
    : !mode.isSuccess || mode.isError
      ? t("resourcePolicyPanel.executionModeIsUnavailableSaving")
      : mode.data.observe
        ? t("resourcePolicyPanel.observeModePermitsInspectionSaving")
        : null;
  const policy = useQuery({
    queryKey: ["resources", "policy"],
    queryFn: () => api<{ policy: ResourcePolicy }>("/resources/policy"),
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    enabled: !dirty,
  });
  const waiting = useQuery({
    queryKey: ["resources", "waiting"],
    queryFn: () =>
      api<{ waiting: WaitingJob[]; delayed: DelayedAcquisition[] }>("/resources/waiting"),
    refetchInterval: 15000,
  });
  const leases = useQuery({
    queryKey: ["resources", "leases"],
    queryFn: () =>
      api<{ leases: { id: string; workload: string; resource_class: string }[] }>(
        "/resources/leases"
      ),
    refetchInterval: 15000,
  });
  const save = useMutation({
    mutationFn: (body: {
      policy: ReturnType<typeof resourcePolicyChanges>;
      expectedPolicy: ResourcePolicy;
    }) =>
      api<{ policy: ResourcePolicy }>("/resources/policy", {
        method: "PUT",
        body: JSON.stringify(body),
      }),
    onSuccess: (data) => {
      qc.setQueryData(["resources", "policy"], data);
      updateDraft({ type: "loaded" });
      void qc.invalidateQueries({ queryKey: ["resources", "waiting"] });
    },
  });
  const reload = async () => {
    setFormError(null);
    save.reset();
    const result = await policy.refetch();
    if (result.isSuccess) {
      updateDraft({ type: "loaded" });
    }
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!policy.data || blocked) return;
    setFormError(null);
    try {
      save.mutate({
        policy: resourcePolicyChanges(
          new FormData(event.currentTarget),
          draftBase ?? policy.data.policy
        ),
        expectedPolicy: draftBase ?? policy.data.policy,
      });
    } catch (error) {
      setFormError((error as Error).message);
    }
  };
  const current = policy.data?.policy;
  const editor = draftBase ?? current;
  return (
    <Panel
      title={t("resourcePolicyPanel.jobResourceLimits")}
      description={t("resourcePolicyPanel.controlHowMediarrAdmitsQueued")}
    >
      {policy.isPending && <p role="status">{t("resourcePolicyPanel.loadingResourcePolicy")}</p>}
      {policy.isError && <p role="alert">{t("resourcePolicyPanel.resourcePolicyUnavailable", { message: policy.error.message })}</p>}
      <Button onClick={() => void reload()} disabled={save.isPending || policy.isFetching || dirty}>{t("resourcePolicyPanel.reloadPolicy")}</Button>
      {dirty && (
        <p className="mt-2 text-sm">{t("resourcePolicyPanel.unsavedChangesSaveThemOr")}
          <button
            type="button"
            className="underline"
            disabled={save.isPending}
            onClick={() => {
              void reload();
            }}
          >{t("resourcePolicyPanel.discardAndReload")}</button>
          .
        </p>
      )}
      {current && (
        <>
          <p className="mt-3 text-sm">{t("resourcePolicyPanel.effectiveCapacityConcurrentJobsSlots", { maxConcurrent: current.global.maxConcurrent, reservedInteractive: current.global.reservedInteractive })}</p>
          {blocked && <p className="mt-2 text-sm">{blocked}</p>}
          {mode.isError && (
            <Button onClick={() => void mode.refetch()}>{t("resourcePolicyPanel.retryExecutionMode")}</Button>
          )}
          <form
            key={`${draft.revision}:${JSON.stringify(editor)}`}
            onSubmit={submit}
            onChange={() => {
              updateDraft({ type: "edit", policy: current });
              save.reset();
            }}
            className="mt-3 space-y-3"
          >
            <fieldset
              disabled={!isAdmin || save.isPending || policy.isFetching}
              className="grid gap-3 sm:grid-cols-3"
            >
              <label className="text-sm">{t("resourcePolicyPanel.maximumConcurrentJobs")}<TextInput
                  name="maxConcurrent"
                  type="number"
                  min={1}
                  max={256}
                  step={1}
                  required
                  defaultValue={editor?.global.maxConcurrent}
                />
              </label>
              <label className="text-sm">{t("resourcePolicyPanel.reservedInteractiveSlots")}<TextInput
                  name="reservedInteractive"
                  type="number"
                  min={0}
                  max={255}
                  step={1}
                  required
                  defaultValue={editor?.global.reservedInteractive}
                />
              </label>
              <label className="text-sm">{t("resourcePolicyPanel.agingThresholdSeconds")}<TextInput
                  name="promoteAfterSeconds"
                  type="number"
                  min={1}
                  max={604800}
                  step={1}
                  required
                  defaultValue={editor?.aging.promoteAfterSeconds}
                />
              </label>
            </fieldset>
            <p className="text-sm text-ink-3">{t("resourcePolicyPanel.agingCanGrantWaitingWorkloads")}</p>
            {editor && (
              <ResourceAdvancedFields
                policy={editor}
                disabled={!isAdmin || save.isPending || policy.isFetching}
                onEdit={() => {
                  updateDraft({ type: "edit", policy: current });
                  save.reset();
                }}
              />
            )}
            {isAdmin && (
              <DirtyFormActions native busy={save.isPending} label={t("resourcePolicyPanel.saveResourcePolicy")} cancel onCancel={() => { updateDraft({ type: "loaded" }); setFormError(null); save.reset(); }} className="flex flex-wrap gap-2"><Button
                type="submit"
                variant="primary"
                disabled={!!blocked || !dirty || save.isPending || policy.isFetching}
              >
                {save.isPending ? t("resourcePolicyPanel.savingResourcePolicy") : t("resourcePolicyPanel.saveResourcePolicy")}
              </Button></DirtyFormActions>
            )}
          </form>
          <div className="mt-3 overflow-x-auto rounded-control focus-visible:outline focus-visible:outline-2 focus-visible:outline-info" tabIndex={0} role="region" aria-label={t("resourcePolicyPanel.effectiveWorkloadLimits")}>
            <table className="w-full text-left text-sm">
              <caption className="text-left font-medium">{t("resourcePolicyPanel.effectiveWorkloadLimits")}</caption>
              <thead>
                <tr>
                  <th>{t("resourcePolicyPanel.workload")}</th>
                  <th>{t("resourcePolicyPanel.priority")}</th>
                  <th>{t("resourcePolicyPanel.concurrency")}</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(current.workloads).map(([name, value]) => (
                  <tr key={name}>
                    <td>{name}</td>
                    <td>{value.priority}</td>
                    <td>{value.concurrency ?? t("resourcePolicyPanel.globalLimit")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-sm">{t("resourcePolicyPanel.resourcePools", { map: Object.entries(current.pools)
              .map(([name, value]) => `${name}: ${value}`)
              .join(", ") || t("resourcePolicyPanel.noAdditionalLimits") })}
          </p>
          <p className="mt-2 text-sm">{t("resourcePolicyPanel.resourceKeys", { map: Object.entries(current.keyLimits)
              .map(([name, value]) => `${name}: ${value}`)
              .join(", ") || t("resourcePolicyPanel.noAdditionalLimits") })}
          </p>
          <p className="mt-2 text-sm">{t("resourcePolicyPanel.heavyWorkWindow", { value: current.windows.heavy
              ? `${current.windows.heavy.start}–${current.windows.heavy.end} (${current.windows.heavy.timeZone ?? t("resourcePolicyPanel.serverLocalTime")}), ${current.windows.heavy.workloads.join(", ")}`
              : t("resourcePolicyPanel.noTimeRestriction") })}
          </p>
        </>
      )}
      {(formError || save.isError) && (
        <p role="alert" className="mt-2 text-danger">
          {formError ?? save.error?.message}
        </p>
      )}
      {save.isSuccess && (
        <p role="status" className="mt-2">{t("resourcePolicyPanel.resourcePolicySavedAndApplied")}</p>
      )}
      <div className="mt-4 text-sm">
        {leases.isPending ? (
          <p role="status">{t("resourcePolicyPanel.loadingActiveLeases")}</p>
        ) : leases.isError ? (
          <p role="alert">{t("resourcePolicyPanel.activeLeasesUnavailable", { message: leases.error.message })}</p>
        ) : (
          <p>{t("resourcePolicyPanel.activeMediarrJobLeases", { length: leases.data.leases.length })}</p>
        )}
        <h4 className="mt-3 font-medium">{t("resourcePolicyPanel.whyJobsAreWaiting")}</h4>
        {waiting.isPending ? (
          <p role="status">{t("resourcePolicyPanel.loadingWaitingJobs")}</p>
        ) : waiting.isError ? (
          <p role="alert">{t("resourcePolicyPanel.waitingJobsUnavailable", { message: waiting.error.message })}</p>
        ) : waiting.data.waiting.length === 0 ? (
          <p>{t("resourcePolicyPanel.noRecordedResourceWaitReasons")}</p>
        ) : (
          <ul className="space-y-2">
            {waiting.data.waiting.map((job) => (
              <li key={job.id}>
                <span className="font-medium">{jobTypeLabel(job.type)}</span> ({job.workload}):{" "}
                {job.waiting_reason}
              </li>
            ))}
          </ul>
        )}
        <h4 className="mt-4 font-medium">{t("resourcePolicyPanel.delayedAcquisitions")}</h4>
        <p className="text-ink-3">{t("resourcePolicyPanel.dueTargetsAreReconsideredWith")}</p>
        {waiting.isPending ? (
          <p role="status">{t("resourcePolicyPanel.loadingDelayedAcquisitions")}</p>
        ) : waiting.isError ? (
          <p role="alert">{t("resourcePolicyPanel.delayedAcquisitionsUnavailable", { message: waiting.error.message })}</p>
        ) : !waiting.data.delayed ? (
          <p>{t("resourcePolicyPanel.delayStatusIsNotReported")}</p>
        ) : waiting.data.delayed.length === 0 ? (
          <p>{t("resourcePolicyPanel.noDelayedAcquisitions")}</p>
        ) : (
          <ul className="mt-2 space-y-3">
            {waiting.data.delayed.map((item) => (
              <li key={item.id} className="break-words">
                <strong>
                  {item.resource_ref}
                  {item.slot_key ? ` · ${item.slot_key}` : ""}
                </strong>
                <p>
                  {item.state === "exhausted"
                    ? t("resourcePolicyPanel.needsReviewAutomaticRetryBudget")
                    : item.state === "running"
                      ? t("resourcePolicyPanel.reconsideringNow")
                      : t("resourcePolicyPanel.nextEligibleCheck", { value: formatDateTime(item.next_at) })}
                </p>
                <p>
                  {t("resourcePolicyPanel.retryAttempts", { reason: item.reason, attempts: item.attempts })}</p>
              </li>
            ))}
          </ul>
        )}
        {(leases.isError || waiting.isError) && (
          <Button
            onClick={() => {
              void leases.refetch();
              void waiting.refetch();
            }}
          >{t("resourcePolicyPanel.retryResourceActivity")}</Button>
        )}
      </div>
    </Panel>
  );
}
