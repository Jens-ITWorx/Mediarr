import { DirtyFormActions } from "./DirtyFormActions.js";
import { applicationReason } from "../i18n/application-message.js";
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatBytes, formatDateTime } from "../lib/format.js";
import {
  Button,
  FormField,
  LedgerRow,
  Panel,
  SectionLabel,
  SelectInput,
  StateChip,
  TextInput,
  Toggle,
  type StateTone,
} from "./ui/index.js";
import { t } from "../i18n/messages.js";

/**
 * Ledger #42 — lifecycle state and protect/postpone for multi-file representation units (music
 * renditions, audiobook editions, ebook format sets), mirroring the Movie/Episode retention panel.
 * The browser only shows evidence and sends the reviewed revision; the server rebuilds everything.
 */
export type RetentionUnitDomain = "music-rendition" | "audiobook-edition" | "book";
type PolicyDomain = Exclude<RetentionUnitDomain, "music-rendition">;

interface RetentionPolicy {
  mode: "keep" | "managed";
  minimumAgeDays: number;
  gracePeriodDays: number;
  requireWatched: boolean;
  requireStoragePressure: boolean;
}

interface RetentionHold {
  mode: "protect" | "postpone";
  until: string | null;
  reason: string | null;
}

export interface RetentionUnitView {
  domain: RetentionUnitDomain;
  unitId: string;
  parentId: string;
  itemLabel: string;
  slotKey: string | null;
  slotLabel: string | null;
  fileCount: number;
  totalBytes: number;
  retention: RetentionPolicy | null;
  state: "keep" | "aging" | "grace" | "protected" | "postponed" | "blocked" | "actionable";
  actionable: boolean;
  eligibleSince: string | null;
  graceUntil: string | null;
  hold: RetentionHold | null;
  reason: string | null;
  retirement: "reviewed_deletion";
  revision: string;
}

interface RetireResult {
  status: "retired" | "plan_only" | "review_required";
  reason: string | null;
  planId?: string;
  filesRecycled?: number;
  tombstoneRecorded?: boolean;
}

const STATE_TONE: Record<RetentionUnitView["state"], StateTone> = {
  keep: "neutral",
  aging: "neutral",
  grace: "info",
  protected: "info",
  postponed: "info",
  blocked: "neutral",
  actionable: "warning",
};

const UNIT_NOUN: Record<RetentionUnitDomain, string> = {
  "music-rendition": "rendition",
  "audiobook-edition": "audiobook edition",
  book: "ebook format set",
};

/** One line of lifecycle timing, shared by the item views. */
export function unitTiming(unit: RetentionUnitView): string {
  const policy = unit.retention;
  if (!policy) return t("representationUnitLifecycle.policySourceChanged");
  if (policy.mode !== "managed") return t("representationUnitLifecycle.retentionKeep");
  const parts = [t("residual.minimum_age_value0_d_a6e87d", { value0: policy.minimumAgeDays })];
  if (policy.gracePeriodDays > 0) parts.push(t("residual.grace_value0_d_18817f", { value0: policy.gracePeriodDays }));
  if (unit.hold?.mode === "postpone" && unit.hold.until)
    parts.push(t("residual.postponed_until_value0_5acf01", { value0: formatDateTime(unit.hold.until) }));
  else if (unit.hold?.mode === "protect") parts.push("protected until cleared");
  else if (unit.state === "aging" && unit.eligibleSince)
    parts.push(t("residual.eligible_from_value0_ad01b0", { value0: formatDateTime(unit.eligibleSince) }));
  else if (unit.state === "grace" && unit.graceUntil)
    parts.push(t("residual.grace_until_value0_d575ec", { value0: formatDateTime(unit.graceUntil) }));
  else if (unit.actionable && unit.graceUntil)
    parts.push(t("residual.actionable_since_value0_14f98c", { value0: formatDateTime(unit.graceUntil) }));
  return parts.join(" · ");
}

export function RepresentationUnitLifecycle({
  domain,
  parentId,
  title = t("residual.retention_lifecycle_b79048"),
  headingLevel = "h3",
}: {
  domain: RetentionUnitDomain;
  parentId: string;
  title?: string;
  /** Heading level of the panel title so it nests correctly under the host page's outline. */
  headingLevel?: "h2" | "h3";
}) {
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const qc = useQueryClient();
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<RetireResult | null>(null);
  const key = ["representation-units", domain, parentId];
  const units = useQuery({
    queryKey: key,
    queryFn: () =>
      api<{ units: RetentionUnitView[]; generatedAt: string }>(
        `/representation-units/${domain}?parentId=${encodeURIComponent(parentId)}`
      ),
    enabled: isAdmin,
    retry: false,
  });
  const refresh = () => qc.invalidateQueries({ queryKey: key });
  const holdUrl = (unit: RetentionUnitView) =>
    `/representation-units/${unit.domain}/${unit.unitId}/hold`;

  const hold = useMutation({
    mutationFn: (input: { unit: RetentionUnitView; mode: "protect" | "postpone"; days?: number }) =>
      api<{ hold: RetentionHold }>(holdUrl(input.unit), {
        method: "PUT",
        body: JSON.stringify({
          mode: input.mode,
          until:
            input.mode === "postpone" && input.days
              ? new Date(Date.now() + input.days * 86_400_000).toISOString()
              : null,
          reason:
            input.mode === "protect"
              ? t("residual.protected_by_administrator_from_managed_retention_b38229")
              : t("residual.postponed_value0_days_by_administrator_962eae", { value0: input.days }),
        }),
      }),
    onSuccess: async ({ hold: saved }) => {
      setNotice(
        saved.mode === "protect"
          ? t("residual.this_value0_is_protected_from_managed_retention_f35902", { value0: UNIT_NOUN[domain] })
          : t("residual.retention_postponed_until_value0_f97ef2", { value0: formatDateTime(saved.until!) })
      );
      await refresh();
    },
    onError: (error: Error) => setNotice(error.message),
  });
  const clearHold = useMutation({
    mutationFn: (unit: RetentionUnitView) =>
      api<{ cleared: boolean }>(holdUrl(unit), { method: "DELETE" }),
    onSuccess: async () => {
      setNotice(t("residual.hold_cleared_the_server_recomputes_grace_and_eligibi_a0a7b9"));
      await refresh();
    },
    onError: (error: Error) => setNotice(error.message),
  });
  const retire = useMutation({
    mutationFn: (unit: RetentionUnitView) =>
      api<RetireResult>(`/representation-units/${unit.domain}/${unit.unitId}/retire`, {
        method: "POST",
        body: JSON.stringify({ expectedRevision: unit.revision }),
      }),
    onSuccess: async (result) => {
      setOutcome(result);
      setReviewing(null);
      await refresh();
    },
    onError: (error: Error) => setNotice(error.message),
  });
  const busy = hold.isPending || clearHold.isPending || retire.isPending;

  if (session.isPending || !isAdmin) return null;
  const list = units.data?.units ?? [];
  if (units.isSuccess && list.length === 0) return null;

  return (
    <section aria-label={title} className="mt-3 min-w-0">
      <SectionLabel
        as={headingLevel}
        trailing={units.isSuccess ? (Boolean(list.length === 1) ? t("representationUnitLifecycle.unit", { length: list.length }) : t("representationUnitLifecycle.units", { length: list.length })) : undefined}
      >
        {title}
      </SectionLabel>
      {notice && (
        <p role="status" aria-live="polite" className="mb-2 border-l-2 border-info pl-3 text-meta text-ink-2">
          {notice}
        </p>
      )}
      {units.isPending ? (
        <p role="status" className="text-meta text-ink-3">{t("representationUnitLifecycle.readingRetentionEvidence")}</p>
      ) : units.isError ? (
        <div role="alert" className="text-meta text-danger">
          <p>{t("representationUnitLifecycle.retentionEvidenceCouldNotBe", { message: units.error.message })}</p>
          <Button className="mt-2" onClick={() => void units.refetch()}>{t("representationUnitLifecycle.retryRetentionEvidence")}</Button>
        </div>
      ) : (
        list.map((unit) => {
          const managed = unit.retention?.mode === "managed";
          const isReviewing = reviewing === unit.unitId;
          return (
            <div key={unit.unitId} className="border-b border-rule py-1 last:border-b-0">
              <LedgerRow
                state={<StateChip tone={STATE_TONE[unit.state]}>{unit.state}</StateChip>}
                metrics={t(unit.fileCount === 1 ? "residual.value0_file_value2_12c2bf" : "residual.value0_files_value2_4c81b7", { value0: unit.fileCount, value2: formatBytes(unit.totalBytes) })}
              >
                <div className="min-w-0">
                  <p className="truncate text-ui font-medium">{unit.slotLabel ?? unit.itemLabel}</p>
                  <p className="text-meta text-ink-3">{unitTiming(unit)}</p>
                  {!unit.actionable && unit.reason && (
                    <p className="mt-0.5 text-meta text-ink-2">{unit.reason}</p>
                  )}
                </div>
                {managed && (
                  <div className="flex flex-wrap justify-end gap-1.5">
                    {unit.hold ? (
                      <Button disabled={busy} onClick={() => clearHold.mutate(unit)}>{t("representationUnitLifecycle.clearHold")}</Button>
                    ) : (
                      <>
                        <Button disabled={busy} onClick={() => hold.mutate({ unit, mode: "protect" })}>{t("representationUnitLifecycle.protect")}</Button>
                        <Button disabled={busy} onClick={() => hold.mutate({ unit, mode: "postpone", days: 7 })}>
                          {t("retention.postpone", { days: 7 })}
                        </Button>
                        <Button disabled={busy} onClick={() => hold.mutate({ unit, mode: "postpone", days: 30 })}>
                          {t("retention.postpone", { days: 30 })}
                        </Button>
                      </>
                    )}
                    {unit.retirement === "reviewed_deletion" && (
                      <Button
                        aria-expanded={isReviewing}
                        disabled={!unit.actionable || busy}
                        onClick={() => {
                          setReviewing(isReviewing ? null : unit.unitId);
                          setOutcome(null);
                        }}
                      >
                        {isReviewing ? t("representationUnitLifecycle.hideReview") : t("representationUnitLifecycle.reviewRetirement")}
                      </Button>
                    )}
                  </div>
                )}
              </LedgerRow>
              {isReviewing && unit.actionable && (
                <div className="mb-2 border-l-2 border-warning bg-warning/10 p-3 text-meta sm:ml-4">
                  <p className="font-medium">{t("representationUnitLifecycle.confirmRetiringThisAsOne", { value: UNIT_NOUN[unit.domain] })}</p>
                  <p className="mt-1 text-ink-2">{t("representationUnitLifecycle.allFilesGoToThe", { fileCount: unit.fileCount })}</p>
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <Button variant="danger" disabled={busy} onClick={() => retire.mutate(unit)}>
                      {retire.isPending ? t("representationUnitLifecycle.retiring") : t("representationUnitLifecycle.retireUnit")}
                    </Button>
                    <Button disabled={busy} onClick={() => setReviewing(null)}>{t("representationUnitLifecycle.cancel")}</Button>
                  </div>
                </div>
              )}
            </div>
          );
        })
      )}
      {outcome && (
        <div className="mt-2 border-l-2 border-rule-strong pl-3" role="status" aria-live="polite">
          <StateChip tone={outcome.status === "retired" ? "success" : outcome.status === "plan_only" ? "warning" : "danger"}>
            {outcome.status}
          </StateChip>
          <p className="mt-1 text-ui text-ink-2">
            {outcome.status === "retired"
              ? t("representationUnitLifecycle.filesRecycledMonitoringStopped", { filesRecycled: outcome.filesRecycled ?? 0 })
              : outcome.status === "plan_only"
                ? (applicationReason(outcome) ?? t("representationUnitLifecycle.safeModeADurablePreview"))
                : (applicationReason(outcome) ?? t("representationUnitLifecycle.keptForReviewNothingWas"))}
          </p>
        </div>
      )}
    </section>
  );
}

/** Per-domain retention policy for audiobook editions and ebook format sets (Storage page). */
export function DomainRetentionPolicies() {
  const session = useSession();
  if (session.data?.user.role !== "admin") return null;
  return (
    <Panel
      title={t("representationUnitLifecycle.audiobookAndEbookRetention")}
      description={t("representationUnitLifecycle.audiobookEditionsAndEbookFormat")}
    >
      <div className="grid gap-4 md:grid-cols-2">
        <DomainPolicyForm domain="audiobook-edition" label={t("representationUnitLifecycle.audiobookEditions")} />
        <DomainPolicyForm domain="book" label={t("representationUnitLifecycle.ebookFormatSets")} />
      </div>
    </Panel>
  );
}

function DomainPolicyForm({ domain, label }: { domain: PolicyDomain; label: string }) {
  const qc = useQueryClient();
  const policy = useQuery({
    queryKey: ["representation-unit-policy", domain],
    queryFn: () => api<{ retention: RetentionPolicy }>(`/representation-units/${domain}/policy`),
    retry: false,
  });
  const [draft, setDraft] = useState<RetentionPolicy | null>(null);
  useEffect(() => {
    if (policy.data) setDraft(policy.data.retention);
  }, [policy.data]);
  const save = useMutation({
    mutationFn: (value: RetentionPolicy) =>
      api<{ retention: RetentionPolicy }>(`/representation-units/${domain}/policy`, {
        method: "PUT",
        body: JSON.stringify({
          mode: value.mode,
          minimumAgeDays: value.minimumAgeDays,
          gracePeriodDays: value.gracePeriodDays,
          requireStoragePressure: value.requireStoragePressure,
        }),
      }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["representation-unit-policy", domain] });
      await qc.invalidateQueries({ queryKey: ["representation-units", domain] });
    },
  });
  if (policy.isPending || !draft) return <p role="status">{t("representationUnitLifecycle.loadingPolicy", { toLowerCase: label.toLowerCase() })}</p>;
  if (policy.isError)
    return (
      <p role="alert" className="text-danger">
        {t("representationUnitLifecycle.policyCouldNotBeLoaded", { label, message: policy.error.message })}
      </p>
    );
  const id = `retention-${domain}`;
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate(draft);
      }}
    >
      <SectionLabel>{label}</SectionLabel>
      <FormField label={t("representationUnitLifecycle.retention")} htmlFor={`${id}-mode`}>
        <SelectInput
          id={`${id}-mode`}
          value={draft.mode}
          onChange={(event) => setDraft({ ...draft, mode: event.target.value as RetentionPolicy["mode"] })}
        >
          <option value="keep">{t("representationUnitLifecycle.keepDefault")}</option>
          <option value="managed">{t("representationUnitLifecycle.managedOfferForReviewedRetirement")}</option>
        </SelectInput>
      </FormField>
      <div className="grid grid-cols-2 gap-3">
        <FormField label={t("representationUnitLifecycle.minimumAgeDays")} htmlFor={`${id}-age`}>
          <TextInput
            id={`${id}-age`}
            type="number"
            min={1}
            max={36500}
            value={draft.minimumAgeDays}
            onChange={(event) => setDraft({ ...draft, minimumAgeDays: Number(event.target.value) })}
          />
        </FormField>
        <FormField label={t("representationUnitLifecycle.graceDays")} htmlFor={`${id}-grace`}>
          <TextInput
            id={`${id}-grace`}
            type="number"
            min={0}
            max={36500}
            value={draft.gracePeriodDays}
            onChange={(event) => setDraft({ ...draft, gracePeriodDays: Number(event.target.value) })}
          />
        </FormField>
      </div>
      <Toggle
        id={`${id}-pressure`}
        label={t("representationUnitLifecycle.onlyWhenStorageIsLow")}
        checked={draft.requireStoragePressure}
        onChange={(checked) => setDraft({ ...draft, requireStoragePressure: checked })}
      />
      <div className="flex items-center gap-2">
        <DirtyFormActions dirty={!!policy.data && JSON.stringify(draft) !== JSON.stringify(policy.data.retention)} revision={JSON.stringify(draft)} busy={save.isPending} label={label} onCancel={() => { if (policy.data) setDraft(policy.data.retention); save.reset(); }} className="flex flex-wrap gap-2"><Button type="submit" variant="primary" disabled={save.isPending}>
          {save.isPending ? t("representationUnitLifecycle.saving") : t("representationUnitLifecycle.savePolicy")}
        </Button></DirtyFormActions>
        {save.isSuccess && <span className="text-meta text-ink-3">{t("representationUnitLifecycle.saved")}</span>}
        {save.isError && (
          <span role="alert" className="text-meta text-danger">
            {save.error.message}
          </span>
        )}
      </div>
    </form>
  );
}
