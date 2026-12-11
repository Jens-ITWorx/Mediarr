import { differsFromDefault, SHIPPED_DEFAULTS } from "../lib/settings-deviations.js";
import { DefaultDeviation } from "./DefaultDeviation.js";
import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { draftFromPolicy, parseBackupPolicyView, policyFromDraft, type BackupPolicyDraft } from "../lib/backup-policy.js";
import { t } from "../i18n/messages.js";
import { Button, FormField, TextInput } from "./ui/index.js";

/**
 * ST104: when the daily backup runs (local server time) and how many backups are kept, per day and
 * per week. Runs on the existing job-engine schedule; offsite targets are not configured here.
 */
export function BackupPolicyPanel({ disabled }: { disabled: boolean }) {
  const qc = useQueryClient();
  const idBase = useId();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<BackupPolicyDraft | null>(null);
  const query = useQuery({
    queryKey: ["backup-policy"],
    enabled: open,
    retry: false,
    queryFn: async ({ signal }) => {
      const parsed = parseBackupPolicyView(await api<unknown>("/system/backups/policy", { signal }));
      if (!parsed) throw new Error(t("st104.invalid"));
      return parsed;
    },
  });
  const save = useMutation({
    mutationFn: (policy: { time: string | null; keepDaily: number; keepWeekly: number }) =>
      api<unknown>("/system/backups/policy", { method: "PUT", body: JSON.stringify(policy) }),
    onSuccess: () => {
      setDraft(null);
      void qc.invalidateQueries({ queryKey: ["backup-policy"] });
    },
  });
  const view = query.data;
  const value = draft ?? (view ? draftFromPolicy(view) : null);
  const parsed = value ? policyFromDraft(value) : null;
  const dirty = draft !== null && view !== undefined && JSON.stringify(draft) !== JSON.stringify(draftFromPolicy(view));
  const set = (patch: Partial<BackupPolicyDraft>) => value && setDraft({ ...value, ...patch });
  return (
    <details className="mt-3 text-ui" onToggle={(event) => setOpen((event.target as HTMLDetailsElement).open)}>
      <summary className="flex min-h-11 cursor-pointer items-center font-medium text-ink-2 md:min-h-0">{t("st104.title")}</summary>
      <p className="mt-1 text-meta text-ink-3">{t("st104.description")}</p>
      {query.isPending && open ? (
        <p role="status" className="mt-2 text-meta text-ink-3">
          {t("st104.loading")}
        </p>
      ) : null}
      {query.isError ? (
        <p role="alert" className="mt-2 text-danger">
          {query.error.message}
        </p>
      ) : null}
      {view && value ? (
        <>
          {!view.policy ? <p className="mt-2 text-meta text-ink-2">{t("st104.legacy", { count: view.legacyKeep })}</p> : null}
          <p className="mt-1 text-meta text-ink-3">
            {view.schedule?.nextRunAt
              ? t("st104.nextRun", { at: formatDateTime(view.schedule.nextRunAt) })
              : t("st104.noSchedule")}
          </p>
          <fieldset disabled={disabled || save.isPending} className="mt-3 grid gap-3 sm:grid-cols-3">
            <legend className="sr-only">{t("st104.title")}</legend>
            <div>
              <FormField label={t("st104.time")} htmlFor={`${idBase}-time`} hint={t("st104.timeHint")}>
                <TextInput id={`${idBase}-time`} type="time" value={value.time} aria-invalid={parsed?.ok === false && parsed.problem === "time"} onChange={(event) => set({ time: event.target.value })} />
              </FormField>
              {differsFromDefault(value.time, SHIPPED_DEFAULTS.backupTime) && (
                <DefaultDeviation fieldLabel={t("st104.time")} standard={t("st007.backupTimeDefault")} onReset={() => set({ time: "" })} />
              )}
            </div>
            <div>
              <FormField label={t("st104.keepDaily")} htmlFor={`${idBase}-daily`} hint={t("st104.keepDailyHint")}>
                <TextInput id={`${idBase}-daily`} type="number" min="1" max="365" value={value.keepDaily} aria-invalid={parsed?.ok === false && parsed.problem === "daily"} onChange={(event) => set({ keepDaily: event.target.value })} />
              </FormField>
              {differsFromDefault(String(value.keepDaily), String(SHIPPED_DEFAULTS.backupKeepDaily)) && (
                <DefaultDeviation fieldLabel={t("st104.keepDaily")} standard={String(SHIPPED_DEFAULTS.backupKeepDaily)} onReset={() => set({ keepDaily: String(SHIPPED_DEFAULTS.backupKeepDaily) })} />
              )}
            </div>
            <div>
              <FormField label={t("st104.keepWeekly")} htmlFor={`${idBase}-weekly`} hint={t("st104.keepWeeklyHint")}>
                <TextInput id={`${idBase}-weekly`} type="number" min="0" max="104" value={value.keepWeekly} aria-invalid={parsed?.ok === false && parsed.problem === "weekly"} onChange={(event) => set({ keepWeekly: event.target.value })} />
              </FormField>
              {differsFromDefault(String(value.keepWeekly), String(SHIPPED_DEFAULTS.backupKeepWeekly)) && (
                <DefaultDeviation fieldLabel={t("st104.keepWeekly")} standard={String(SHIPPED_DEFAULTS.backupKeepWeekly)} onReset={() => set({ keepWeekly: String(SHIPPED_DEFAULTS.backupKeepWeekly) })} />
              )}
            </div>
          </fieldset>
          {parsed?.ok === false ? <p className="mt-2 text-meta text-danger">{t(`st104.problem.${parsed.problem}`)}</p> : null}
          <div className="mt-3 flex flex-wrap gap-2">
            <Button disabled={disabled || save.isPending || !parsed?.ok || (!dirty && view.policy !== null)} onClick={() => parsed?.ok && save.mutate(parsed.policy)}>
              {t("st104.save")}
            </Button>
            {dirty ? (
              <Button variant="ghost" disabled={save.isPending} onClick={() => setDraft(null)}>
                {t("st104.cancel")}
              </Button>
            ) : null}
          </div>
          {save.isError ? (
            <p role="alert" className="mt-2 text-danger">
              {save.error.message}
            </p>
          ) : null}
          {save.isSuccess && !dirty ? <p role="status" className="mt-2 text-meta text-ink-2">{t("st104.saved")}</p> : null}
        </>
      ) : null}
    </details>
  );
}
