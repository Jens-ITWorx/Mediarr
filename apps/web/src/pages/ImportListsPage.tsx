import { DirtyFormActions } from "../components/DirtyFormActions.js";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { JobFeedback } from "../components/JobFeedback.js";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import {
  Button,
  EmptyState,
  FormField,
  PageHeader,
  Panel,
  SectionLabel,
  SelectInput,
  StateChip,
  TextInput,
  Toggle,
  type StateTone,
} from "../components/ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { filterExclusions } from "../lib/list-exclusions.js";
import { t, t as tr } from "../i18n/messages.js";

/**
 * Import Lists workspace (§7–§10).
 *
 * The screen is built around one question an operator actually asks: *what would this list do, and
 * why is that item not being added?* Preview answers the first without adding anything; exclusions
 * and tombstones answer the second, because an unexplained absence is indistinguishable from a bug.
 */

type Disposition =
  | "WOULD_ADD"
  | "WOULD_MONITOR"
  | "ALREADY_EXISTS"
  | "EXCLUDED"
  | "TOMBSTONED"
  | "AMBIGUOUS"
  | "POLICY_REJECTED"
  | "UNSUPPORTED";

interface ImportList {
  id: string;
  name: string;
  kind: string;
  domain: string;
  url: string | null;
  enabled: boolean;
  intervalMinutes: number;
  /** ST062, from an up-to-date server */
  maxAdditionsPerRun?: number;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastError: string | null;
  health: string;
  itemsLastRun: number;
  monitorMode: string;
  knownItems: number;
  /** ST063, from an up-to-date server */
  onRemoval?: "nothing" | "unmonitor" | "review";
  removedItems?: number;
  /** ST061, from an up-to-date server */
  lastOutcome?: ImportListOutcomeView | null;
  targetRoot: string | null;
  qualityProfileId: string | null;
  filters: {
    minYear?: number | null;
    maxYear?: number | null;
    titleContains?: string | null;
    excludeTitleContains?: string | null;
  };
}
interface PreviewItem {
  externalKey: string;
  title: string;
  year: number | null;
  disposition: Disposition;
  reason: string;
  reasonMessage?: ApiMessageDescriptor;
  remediation: string | null;
  remediationMessage?: ApiMessageDescriptor;
}
interface Preview {
  sourceName: string;
  readOnly: boolean;
  items: PreviewItem[];
  counts: Record<Disposition, number>;
  evaluatedAt: string;
}
interface Exclusion {
  id: string;
  scope: "list" | "global";
  title: string;
  reason: string;
  createdAt: string;
}
interface AcquisitionExclusion {
  id: string;
  scopeType: "global" | "domain" | "item" | "representation";
  domain: string | null;
  resourceRef: string | null;
  representationSlot: string | null;
  title: string;
  reason: string;
  detail: string | null;
  createdAt: string;
  createdBy: string | null;
  clearedAt: string | null;
  clearedBy: string | null;
}
interface Tombstone {
  id: string;
  title: string;
  reason: string;
  blocksReacquire: boolean;
  createdAt: string;
}

const DISPOSITION_TONE: Record<Disposition, StateTone> = {
  WOULD_ADD: "success",
  WOULD_MONITOR: "info",
  ALREADY_EXISTS: "neutral",
  EXCLUDED: "warning",
  TOMBSTONED: "warning",
  AMBIGUOUS: "danger",
  POLICY_REJECTED: "neutral",
  UNSUPPORTED: "danger",
};
const DISPOSITION_LABEL: Record<Disposition, string> = {
  get WOULD_ADD() { return tr("importListsPage.willAdd"); },
  get WOULD_MONITOR() { return tr("importListsPage.willMonitor"); },
  get ALREADY_EXISTS() { return tr("importListsPage.inLibrary"); },
  get EXCLUDED() { return tr("importListsPage.excluded"); },
  get TOMBSTONED() { return tr("importListsPage.previouslyRemoved"); },
  get AMBIGUOUS() { return tr("importListsPage.needsAMatch"); },
  get POLICY_REJECTED() { return tr("importListsPage.filteredOut"); },
  get UNSUPPORTED() { return tr("importListsPage.unsupported"); },
};
const MONITOR_LABEL: Record<string, string> = {
  get all() { return tr("importListsPage.monitorAdditions"); },
  get "future-only"() { return tr("importListsPage.upcomingOnly"); },
  get none() { return tr("importListsPage.addWithoutMonitoring"); },
};
const HEALTH_TONE: Record<string, StateTone> = {
  healthy: "success",
  failing: "danger",
  unknown: "neutral",
};

export function ImportListsPage() {
  const qc = useQueryClient();
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const [notice, setNotice] = useState<string | null>(null);
  const [previewFor, setPreviewFor] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState({
    name: "",
    kind: "url",
    domain: "movie",
    url: "",
    intervalMinutes: 360,
    maxAdditionsPerRun: 25,
    monitorMode: "all",
    onRemoval: "nothing",
    targetRoot: "",
    qualityProfileId: "",
    minYear: "",
    maxYear: "",
    titleContains: "",
    excludeTitleContains: "",
  });
  const [formBaseline, setFormBaseline] = useState(() => JSON.stringify(form));
  const [acquisitionForm, setAcquisitionForm] = useState({
    scopeType: "global" as AcquisitionExclusion["scopeType"],
    domain: "movie",
    resourceRef: "",
    representationSlot: "",
    title: "",
    reason: "",
    detail: "",
  });

  const [acquisitionBaseline] = useState(acquisitionForm);
  const lists = useQuery({
    queryKey: ["import-lists"],
    queryFn: () =>
      api<{ lists: ImportList[]; supportedKinds: string[]; supportedDomains: string[] }>(
        "/import-lists"
      ),
  });
  const [exclusionSearch, setExclusionSearch] = useState("");
  const exclusions = useQuery({
    queryKey: ["import-lists", "exclusions"],
    queryFn: () => api<{ exclusions: Exclusion[] }>("/import-lists/exclusions"),
  });
  const acquisitionExclusions = useQuery({
    queryKey: ["exclusions"],
    queryFn: () => api<{ exclusions: AcquisitionExclusion[] }>("/exclusions"),
  });
  const tombstones = useQuery({
    queryKey: ["import-lists", "tombstones"],
    queryFn: () => api<{ tombstones: Tombstone[]; note: string }>("/import-lists/tombstones"),
  });
  const observe = useObserveMode({ enabled: isAdmin });
  const baseEffectsDisabled =
    !isAdmin || observe.isPending || observe.isError || observe.data?.observe === true;
  const listEffectsDisabled = baseEffectsDisabled || lists.isPending || lists.isError;
  const exclusionEffectsDisabled =
    baseEffectsDisabled || exclusions.isPending || exclusions.isError;
  const acquisitionExclusionEffectsDisabled =
    baseEffectsDisabled || acquisitionExclusions.isPending || acquisitionExclusions.isError;
  const tombstoneEffectsDisabled =
    baseEffectsDisabled || tombstones.isPending || tombstones.isError;
  const disabledReason = !isAdmin
    ? tr("importListsPage.administratorAccessIsRequiredTo")
    : observe.data?.observe
      ? tr("ux.observe.mutationsDenied")
      : tr("importListsPage.runtimeAndImportListState");
  const preview = useQuery({
    queryKey: ["import-lists", "preview", previewFor],
    queryFn: () => api<Preview>(`/import-lists/${previewFor}/preview?refresh=1`),
    enabled: Boolean(previewFor),
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const formValid =
    Boolean(form.name.trim() && form.url.trim()) &&
    Number.isInteger(form.intervalMinutes) &&
    form.intervalMinutes >= 15 &&
    form.intervalMinutes <= 10080 &&
    Number.isInteger(form.maxAdditionsPerRun) &&
    form.maxAdditionsPerRun >= 1 &&
    form.maxAdditionsPerRun <= 1000 &&
    (!form.minYear || /^\d{4}$/.test(form.minYear)) &&
    (!form.maxYear || /^\d{4}$/.test(form.maxYear)) &&
    (!form.minYear || !form.maxYear || Number(form.minYear) <= Number(form.maxYear));
  const acquisitionFormValid =
    Boolean(acquisitionForm.title.trim() && acquisitionForm.reason.trim()) &&
    (acquisitionForm.scopeType === "global" || Boolean(acquisitionForm.domain.trim())) &&
    (acquisitionForm.scopeType === "global" || acquisitionForm.scopeType === "domain" ||
      Boolean(acquisitionForm.resourceRef.trim())) &&
    (acquisitionForm.scopeType !== "representation" ||
      Boolean(acquisitionForm.representationSlot.trim()));

  const create = useMutation({
    mutationFn: () =>
      api<{ id: string }>(editingId ? `/import-lists/${editingId}` : "/import-lists", {
        method: editingId ? "PUT" : "POST",
        body: JSON.stringify({
          name: form.name,
          kind: form.kind,
          domain: form.domain,
          url: form.url.trim() || null,
          intervalMinutes: Number(form.intervalMinutes),
          maxAdditionsPerRun: Number(form.maxAdditionsPerRun),
          monitorMode: form.monitorMode,
          onRemoval: form.onRemoval,
          targetRoot: form.targetRoot.trim() || null,
          qualityProfileId: form.qualityProfileId.trim() || null,
          filters: {
            minYear: form.minYear ? Number(form.minYear) : null,
            maxYear: form.maxYear ? Number(form.maxYear) : null,
            titleContains: form.titleContains.trim() || null,
            excludeTitleContains: form.excludeTitleContains.trim() || null,
          },
          ...(!editingId ? { enabled: false } : {}),
        }),
      }),
    onSuccess: async (result) => {
      setCreating(false);
      setForm({ ...form, name: "", url: "" });
      setNotice(
        editingId
          ? t("residual.list_settings_saved_preview_reflects_the_updated_rul_4f16f1")
          : t("residual.list_saved_paused_review_the_preview_then_enable_sch_e8d942")
      );
      setEditingId(null);
      setPreviewFor(result.id);
      await qc.invalidateQueries({ queryKey: ["import-lists"] });
    },
    onError: (e: Error) => setNotice(e.message),
  });

  const toggle = useMutation({
    mutationFn: (vars: { id: string; enabled: boolean }) =>
      api(`/import-lists/${vars.id}`, {
        method: "PUT",
        body: JSON.stringify({ enabled: vars.enabled }),
      }),
    onSuccess: async (_, vars) => {
      setNotice(
        vars.enabled
          ? t("residual.list_enabled_scheduled_sync_will_apply_the_reviewed__d5df3e")
          : t("residual.list_paused_scheduled_imports_have_stopped_94ca4b")
      );
      await qc.invalidateQueries({ queryKey: ["import-lists"] });
    },
    onError: (e: Error) => setNotice(e.message),
  });

  const sync = useMutation({
    mutationFn: (id: string) =>
      api<{ jobId: string }>(`/import-lists/${id}/sync`, { method: "POST" }),
    onSuccess: () => setNotice(null),
    onError: (e: Error) => setNotice(e.message),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api(`/import-lists/${id}`, { method: "DELETE" }),
    onSuccess: async () => {
      setNotice(
        t("residual.list_removed_the_media_it_added_is_untouched_that_wo_d3860a")
      );
      await qc.invalidateQueries({ queryKey: ["import-lists"] });
    },
    onError: (e: Error) => setNotice(e.message),
  });

  const clearTombstone = useMutation({
    mutationFn: (id: string) => api(`/import-lists/tombstones/${id}/clear`, { method: "POST" }),
    onSuccess: async () => {
      setNotice(t("residual.tombstone_cleared_lists_may_add_this_again_adb162"));
      await qc.invalidateQueries({ queryKey: ["import-lists", "tombstones"] });
    },
    onError: (e: Error) => setNotice(e.message),
  });

  const removeExclusion = useMutation({
    mutationFn: (id: string) => api(`/import-lists/exclusions/${id}`, { method: "DELETE" }),
    onSuccess: async () => qc.invalidateQueries({ queryKey: ["import-lists", "exclusions"] }),
    onError: (e: Error) => setNotice(e.message),
  });

  const createAcquisitionExclusion = useMutation({
    mutationFn: () =>
      api<{ exclusion: AcquisitionExclusion }>("/exclusions", {
        method: "POST",
        body: JSON.stringify({
          scopeType: acquisitionForm.scopeType,
          ...(acquisitionForm.scopeType !== "global"
            ? { domain: acquisitionForm.domain.trim() }
            : {}),
          ...(acquisitionForm.scopeType === "item" || acquisitionForm.scopeType === "representation"
            ? { resourceRef: acquisitionForm.resourceRef.trim() }
            : {}),
          ...(acquisitionForm.scopeType === "representation"
            ? { representationSlot: acquisitionForm.representationSlot.trim() }
            : {}),
          title: acquisitionForm.title.trim(),
          reason: acquisitionForm.reason.trim(),
          detail: acquisitionForm.detail.trim() || null,
        }),
      }),
    onSuccess: async () => {
      setAcquisitionForm((current) => ({
        ...current,
        resourceRef: "",
        representationSlot: "",
        title: "",
        reason: "",
        detail: "",
      }));
      setNotice(t("residual.acquisition_fence_saved_search_wanted_and_scheduled__1710f4"));
      await qc.invalidateQueries({ queryKey: ["exclusions"] });
    },
    onError: (e: Error) => setNotice(e.message),
  });

  const clearAcquisitionExclusion = useMutation({
    mutationFn: (id: string) => api(`/exclusions/${id}/clear`, { method: "POST" }),
    onSuccess: async () => {
      setNotice(t("residual.acquisition_fence_cleared_the_blocked_paths_may_run__917446"));
      await qc.invalidateQueries({ queryKey: ["exclusions"] });
    },
    onError: (e: Error) => setNotice(e.message),
  });

  return (
    <div
      id="import-lists"
      className="mx-auto flex max-w-5xl scroll-mt-6 flex-col gap-4 px-5 pb-16 md:px-8"
    >
      <PageHeader
        title={tr("importListsPage.importLists")}
        subtitle={tr("importListsPage.whatEachListWouldAdd")}
        actions={
          <Button
            onClick={() => {
              setEditingId(null);
              setCreating((v) => !v);
              const nextForm = {
                name: "",
                kind: "url",
                domain: "movie",
                url: "",
                intervalMinutes: 360,
                maxAdditionsPerRun: 25,
                monitorMode: "all",
                onRemoval: "nothing",
                targetRoot: "",
                qualityProfileId: "",
                minYear: "",
                maxYear: "",
                titleContains: "",
                excludeTitleContains: "",
              };
              setForm(nextForm);
              setFormBaseline(JSON.stringify(nextForm));
            }}
            disabled={!creating && listEffectsDisabled}
            title={!creating && listEffectsDisabled ? disabledReason : undefined}
          >
            {creating ? tr("importListsPage.cancel") : tr("importListsPage.addList")}
          </Button>
        }
      />

      {observe.data?.observe ? (
        <p className="border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui">{tr("importListsPage.shadowObserveIsActivePreview")}</p>
      ) : null}

      {notice && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-panel border border-rule-strong bg-interactive/60 px-4 py-3 text-sm text-ink"
        >
          {notice}
        </div>
      )}

      {creating && (
        <Panel
          title={editingId ? tr("importListsPage.editList") : tr("importListsPage.newList")}
          description={tr("importListsPage.previewChecksTheCurrentSource")}
        >
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <FormField label={tr("importListsPage.name")} htmlFor="list-name">
              <TextInput
                id="list-name"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </FormField>
            <FormField
              label={tr("importListsPage.sourceType")}
              htmlFor="list-kind"
              hint={tr("importListsPage.onlySourceTypesBackedBy")}
            >
              <SelectInput
                id="list-kind"
                disabled={Boolean(editingId)}
                value={form.kind}
                onChange={(e) => setForm({ ...form, kind: e.target.value })}
              >
                {(lists.data?.supportedKinds ?? []).map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </SelectInput>
            </FormField>
            <FormField label={tr("importListsPage.domain")} htmlFor="list-domain">
              <SelectInput
                id="list-domain"
                disabled={Boolean(editingId)}
                value={form.domain}
                onChange={(e) => setForm({ ...form, domain: e.target.value })}
              >
                {(lists.data?.supportedDomains ?? []).map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </SelectInput>
            </FormField>
            <FormField label={tr("importListsPage.url")} htmlFor="list-url">
              <TextInput
                id="list-url"
                type="url"
                value={form.url}
                placeholder="https://example.com/my-list.json"
                onChange={(e) => setForm({ ...form, url: e.target.value })}
              />
            </FormField>
            <FormField label={tr("importListsPage.pollEveryMinutes")} htmlFor="list-interval">
              <TextInput
                id="list-interval"
                inputMode="numeric"
                type="number"
                min={15}
                max={10080}
                value={String(form.intervalMinutes)}
                onChange={(e) => setForm({ ...form, intervalMinutes: Number(e.target.value) })}
              />
            </FormField>
            <FormField
              label={tr("importListsPage.maxPerRun")}
              htmlFor="list-max-per-run"
              hint={tr("importListsPage.maxPerRunHint")}
            >
              <TextInput
                id="list-max-per-run"
                inputMode="numeric"
                type="number"
                min={1}
                max={1000}
                value={String(form.maxAdditionsPerRun)}
                onChange={(e) => setForm({ ...form, maxAdditionsPerRun: Number(e.target.value) })}
              />
            </FormField>
            <FormField
              label={tr("importListsPage.monitorNewItems")}
              htmlFor="list-monitor"
              hint={tr("importListsPage.upcomingReleasesIncludesTheCurrent")}
            >
              <SelectInput
                id="list-monitor"
                value={form.monitorMode}
                onChange={(e) => setForm({ ...form, monitorMode: e.target.value })}
              >
                <option value="all">{tr("importListsPage.monitorAllAdditions")}</option>
                <option value="future-only">{tr("importListsPage.upcomingReleasesOnly")}</option>
                <option value="none">{tr("importListsPage.addWithoutMonitoring")}</option>
              </SelectInput>
            </FormField>
            <FormField
              label={tr("st063.onRemoval")}
              htmlFor="list-on-removal"
              hint={tr("st063.onRemovalHint")}
            >
              <SelectInput
                id="list-on-removal"
                value={form.onRemoval}
                onChange={(e) => setForm({ ...form, onRemoval: e.target.value })}
              >
                <option value="nothing">{tr("st063.choice.nothing")}</option>
                <option value="unmonitor">{tr("st063.choice.unmonitor")}</option>
                <option value="review">{tr("st063.choice.review")}</option>
              </SelectInput>
            </FormField>
            <FormField label={tr("importListsPage.titleContains")} htmlFor="list-include">
              <TextInput
                id="list-include"
                value={form.titleContains}
                onChange={(e) => setForm({ ...form, titleContains: e.target.value })}
              />
            </FormField>
            <FormField label={tr("importListsPage.excludeTitlesContaining")} htmlFor="list-exclude">
              <TextInput
                id="list-exclude"
                value={form.excludeTitleContains}
                onChange={(e) => setForm({ ...form, excludeTitleContains: e.target.value })}
              />
            </FormField>
            <FormField label={tr("importListsPage.releasedFromYear")} htmlFor="list-min-year">
              <TextInput
                id="list-min-year"
                inputMode="numeric"
                placeholder={tr("importListsPage.anyYear")}
                value={form.minYear}
                onChange={(e) => setForm({ ...form, minYear: e.target.value })}
              />
            </FormField>
            <FormField label={tr("importListsPage.releasedThroughYear")} htmlFor="list-max-year">
              <TextInput
                id="list-max-year"
                inputMode="numeric"
                placeholder={tr("importListsPage.anyYear")}
                value={form.maxYear}
                onChange={(e) => setForm({ ...form, maxYear: e.target.value })}
              />
            </FormField>
          </div>
          {form.minYear && form.maxYear && Number(form.minYear) > Number(form.maxYear) && (
            <p role="alert" className="mt-2 text-sm text-danger">{tr("importListsPage.theEndingYearMustBe")}</p>
          )}
          <div className="mt-3">
            <DirtyFormActions dirty={JSON.stringify(form) !== formBaseline} revision={JSON.stringify(form)} busy={create.isPending} label={form.name || tr("importListsPage.addList")} onCancel={() => { setCreating(false); setEditingId(null); create.reset(); }} className="flex flex-wrap gap-2"><Button
              onClick={() => create.mutate()}
              disabled={listEffectsDisabled || !formValid || create.isPending}
              title={listEffectsDisabled ? disabledReason : undefined}
            >
              {create.isPending
                ? tr("importListsPage.saving")
                : editingId
                  ? tr("importListsPage.saveChanges")
                  : tr("importListsPage.savePausedAndPreview")}
            </Button></DirtyFormActions>
          </div>
        </Panel>
      )}

      {sync.data?.jobId && (
        <JobFeedback
          jobId={sync.data.jobId}
          label={tr("importListsPage.listSynchronization")}
          refreshKey="import-lists"
        />
      )}

      <Panel title={tr("importListsPage.lists")}>
        {lists.isLoading && <p className="text-sm text-ink-2">{tr("importListsPage.loading")}</p>}
        {lists.isError && (
          <div className="py-3">
            <p role="alert" className="text-sm text-danger">{tr("importListsPage.importListConfigurationCouldNot")}</p>
            <Button className="mt-2" onClick={() => void lists.refetch()}>{tr("importListsPage.retry")}</Button>
          </div>
        )}
        {lists.isSuccess && lists.data.lists.length === 0 && (
          <EmptyState
            title={tr("importListsPage.noImportLists")}
            description={tr("importListsPage.addAListToKeep")}
          />
        )}
        <ul className="divide-y divide-rule">
          {(lists.data?.lists ?? []).map((l) => (
            <li key={l.id} id={`list-${l.id}`} className="scroll-mt-6 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <StateChip tone={!l.enabled ? "neutral" : (HEALTH_TONE[l.health] ?? "neutral")}>
                  {!l.enabled ? tr("importListsPage.paused") : l.health === "unknown" ? tr("importListsPage.notChecked") : l.health}
                </StateChip>
                <span className="text-sm font-medium text-ink">{l.name}</span>
                <span className="text-xs text-ink-2">
                  {tr("importListsPage.everyM", { value: l.kind === "url" ? t("residual.url_feed_1563a2") : l.kind, domain: l.domain, intervalMinutes: l.intervalMinutes, value2: MONITOR_LABEL[l.monitorMode] ?? l.monitorMode })}
                </span>
                <div className="flex w-full flex-wrap items-center gap-2 xl:ml-auto xl:w-auto">
                  <Button
                    variant="secondary"
                    disabled={listEffectsDisabled}
                    onClick={() => {
                      setEditingId(l.id);
                      setCreating(true);
                      const nextForm = {
                        name: l.name,
                        kind: l.kind,
                        domain: l.domain,
                        url: l.url ?? "",
                        intervalMinutes: l.intervalMinutes,
                        maxAdditionsPerRun: l.maxAdditionsPerRun ?? 25,
                        monitorMode: l.monitorMode,
                        onRemoval: l.onRemoval ?? "nothing",
                        targetRoot: l.targetRoot ?? "",
                        qualityProfileId: l.qualityProfileId ?? "",
                        minYear: l.filters.minYear?.toString() ?? "",
                        maxYear: l.filters.maxYear?.toString() ?? "",
                        titleContains: l.filters.titleContains ?? "",
                        excludeTitleContains: l.filters.excludeTitleContains ?? "",
                      };
                      setForm(nextForm);
                      setFormBaseline(JSON.stringify(nextForm));
                      document.getElementById("import-lists")?.scrollIntoView({ block: "start" });
                    }}
                  >{tr("importListsPage.edit")}</Button>
                  <Toggle
                    id={`list-enabled-${l.id}`}
                    label={tr("importListsPage.enabled")}
                    checked={l.enabled}
                    disabled={listEffectsDisabled || toggle.isPending}
                    onChange={(enabled) => toggle.mutate({ id: l.id, enabled })}
                  />
                  <Button
                    variant="secondary"
                    onClick={() => setPreviewFor(previewFor === l.id ? null : l.id)}
                  >
                    {previewFor === l.id ? tr("importListsPage.hidePreview") : tr("importListsPage.preview")}
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={() => sync.mutate(l.id)}
                    disabled={listEffectsDisabled || sync.isPending || !l.enabled}
                    title={
                      listEffectsDisabled
                        ? disabledReason
                        : !l.enabled
                          ? tr("importListsPage.enableThisListAfterReviewing")
                          : undefined
                    }
                  >{tr("importListsPage.syncNow")}</Button>
                  <Button
                    variant="danger"
                    onClick={async () => {
                      if (
                        (await confirmDestructive(
                          tr("importListsPage.removeImportListItWill", { name: l.name })
                        ))
                      )
                        remove.mutate(l.id);
                    }}
                    disabled={listEffectsDisabled || remove.isPending}
                    title={listEffectsDisabled ? disabledReason : undefined}
                  >{tr("importListsPage.remove")}</Button>
                </div>
              </div>
              <p className="mt-1 text-xs text-ink-2">
                {tr("importListsPage.knownItemSLastRun", { knownItems: l.knownItems, value: l.lastRunAt ? formatDateTime(l.lastRunAt) : t("desiredState.never"), value2: !l.enabled ? t("podcastDetailPage.paused") : l.nextRunAt ? formatDateTime(l.nextRunAt) : "—" })}
              </p>
              {(l.removedItems ?? 0) > 0 ? <RemovedListItems listId={l.id} count={l.removedItems ?? 0} /> : null}
              {importListOutcomeText(l.lastOutcome) && (
                <p className="mt-1 text-meta text-ink-2">{importListOutcomeText(l.lastOutcome)}</p>
              )}
              {l.lastError && <p className="mt-1 text-xs text-danger">{tr("importListsPage.lastError", { lastError: l.lastError })}</p>}

              {previewFor === l.id && (
                <div className="mt-3 rounded-control border border-rule-strong p-3 text-xs">
                  {preview.isLoading && <p className="text-ink-2">{tr("importListsPage.evaluating")}</p>}
                  {preview.isError && (
                    <div role="alert">
                      <p className="text-danger">{tr("importListsPage.previewFailed", { message: preview.error.message })}</p>
                      <Button className="mt-2" onClick={() => void preview.refetch()}>{tr("importListsPage.retryPreview")}</Button>
                    </div>
                  )}
                  {preview.data && (
                    <>
                      <p className="text-ink-2">{tr("importListsPage.currentSourceCheckedPreviewDoes", { formatDateTime: formatDateTime(preview.data.evaluatedAt) })}</p>
                      <Button
                        className="mt-2"
                        disabled={preview.isFetching}
                        onClick={() => void preview.refetch()}
                      >{tr("importListsPage.refreshPreview")}</Button>
                      <div className="mt-2 flex flex-wrap gap-2">
                        {Object.entries(preview.data.counts)
                          .filter(([, n]) => n > 0)
                          .map(([k, n]) => (
                            <StateChip key={k} tone={DISPOSITION_TONE[k as Disposition]}>
                              {DISPOSITION_LABEL[k as Disposition]} {n}
                            </StateChip>
                          ))}
                      </div>
                      {preview.data.items.length === 0 ? (
                        <p className="mt-2 text-ink-2">{tr("importListsPage.theSourceCurrentlyContainsNo")}</p>
                      ) : (
                        <ul className="mt-2 divide-y divide-rule/60">
                          {preview.data.items.slice(0, 200).map((i) => (
                            <li
                              key={i.externalKey}
                              className="flex flex-col items-start gap-1 py-2 sm:flex-row sm:gap-2"
                            >
                              <StateChip tone={DISPOSITION_TONE[i.disposition]}>
                                {DISPOSITION_LABEL[i.disposition]}
                              </StateChip>
                              <div className="min-w-0 flex-1">
                                <p className="truncate text-ink">
                                  {i.title}
                                  {i.year ? ` (${i.year})` : ""}
                                </p>
                                <p className="text-ink-2">{applicationDisplayMessage(i.reason, i.reasonMessage)}</p>
                                {i.remediation && <p className="text-ink-2">{applicationDisplayMessage(i.remediation, i.remediationMessage)}</p>}
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      </Panel>

      <Panel
        title={tr("importListsPage.acquisitionFences")}
        description={tr("importListsPage.pauseAcquisitionWithoutDeletingLibrary")}
      >
        <form
          className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (acquisitionFormValid) createAcquisitionExclusion.mutate();
          }}
        >
          <FormField
            label={tr("importListsPage.scope")}
            htmlFor="acquisition-exclusion-scope"
            hint={tr("importListsPage.useRepresentationForOneHd")}
          >
            <SelectInput
              id="acquisition-exclusion-scope"
              value={acquisitionForm.scopeType}
              onChange={(event) =>
                setAcquisitionForm({
                  ...acquisitionForm,
                  scopeType: event.target.value as AcquisitionExclusion["scopeType"],
                })
              }
            >
              <option value="global">{tr("importListsPage.global")}</option>
              <option value="domain">{tr("importListsPage.domain")}</option>
              <option value="item">{tr("importListsPage.exactItem")}</option>
              <option value="representation">{tr("importListsPage.representationSlot")}</option>
            </SelectInput>
          </FormField>
          <FormField label={tr("importListsPage.domain")} htmlFor="acquisition-exclusion-domain">
            <SelectInput
              id="acquisition-exclusion-domain"
              value={acquisitionForm.domain}
              disabled={acquisitionForm.scopeType === "global"}
              onChange={(event) =>
                setAcquisitionForm({ ...acquisitionForm, domain: event.target.value })
              }
            >
              <option value="movie">{tr("importListsPage.movies")}</option>
              <option value="series">{tr("importListsPage.series")}</option>
              <option value="music">{tr("importListsPage.music")}</option>
              <option value="book">{tr("importListsPage.books")}</option>
              <option value="audiobook">{tr("importListsPage.audiobooks")}</option>
              <option value="comic">{tr("importListsPage.comics")}</option>
              <option value="podcast">{tr("importListsPage.podcasts")}</option>
              <option value="creator">{tr("importListsPage.creatorMedia")}</option>
              <option value="game">{tr("importListsPage.games")}</option>
            </SelectInput>
          </FormField>
          {(acquisitionForm.scopeType === "item" ||
            acquisitionForm.scopeType === "representation") && (
            <FormField
              label={tr("importListsPage.resourceReference")}
              htmlFor="acquisition-exclusion-resource"
              hint={tr("importListsPage.forExampleMovieIdOr")}
            >
              <TextInput
                id="acquisition-exclusion-resource"
                value={acquisitionForm.resourceRef}
                placeholder={tr("importListsPage.movie")}
                onChange={(event) =>
                  setAcquisitionForm({ ...acquisitionForm, resourceRef: event.target.value })
                }
              />
            </FormField>
          )}
          {acquisitionForm.scopeType === "representation" && (
            <FormField label={tr("importListsPage.representationSlot")} htmlFor="acquisition-exclusion-slot">
              <TextInput
                id="acquisition-exclusion-slot"
                value={acquisitionForm.representationSlot}
                placeholder="2160p"
                onChange={(event) =>
                  setAcquisitionForm({
                    ...acquisitionForm,
                    representationSlot: event.target.value,
                  })
                }
              />
            </FormField>
          )}
          <FormField
            label={tr("importListsPage.label")}
            htmlFor="acquisition-exclusion-title"
            hint={tr("importListsPage.forGlobalDomainScopesThis")}
          >
            <TextInput
              id="acquisition-exclusion-title"
              value={acquisitionForm.title}
              onChange={(event) =>
                setAcquisitionForm({ ...acquisitionForm, title: event.target.value })
              }
            />
          </FormField>
          <FormField label={tr("importListsPage.reason")} htmlFor="acquisition-exclusion-reason">
            <TextInput
              id="acquisition-exclusion-reason"
              value={acquisitionForm.reason}
              onChange={(event) =>
                setAcquisitionForm({ ...acquisitionForm, reason: event.target.value })
              }
            />
          </FormField>
          <FormField label={tr("importListsPage.detailOptional")} htmlFor="acquisition-exclusion-detail">
            <TextInput
              id="acquisition-exclusion-detail"
              value={acquisitionForm.detail}
              onChange={(event) =>
                setAcquisitionForm({ ...acquisitionForm, detail: event.target.value })
              }
            />
          </FormField>
          <div className="flex items-end">
            <DirtyFormActions dirty={JSON.stringify(acquisitionForm) !== JSON.stringify(acquisitionBaseline)} revision={JSON.stringify(acquisitionForm)} busy={createAcquisitionExclusion.isPending} label={tr("importListsPage.acquisitionFences")} onCancel={() => { setAcquisitionForm(acquisitionBaseline); createAcquisitionExclusion.reset(); }} className="flex flex-wrap gap-2"><Button
              type="submit"
              variant="primary"
              disabled={
                !acquisitionFormValid ||
                acquisitionExclusionEffectsDisabled ||
                createAcquisitionExclusion.isPending
              }
              title={acquisitionExclusionEffectsDisabled ? disabledReason : undefined}
            >{tr("importListsPage.addFence")}</Button></DirtyFormActions>
          </div>
        </form>

        <div className="mt-5">
          <SectionLabel trailing="active">{tr("importListsPage.currentFences")}</SectionLabel>
          {acquisitionExclusions.isPending ? (
            <p className="text-xs text-ink-2">{tr("importListsPage.loadingAcquisitionFences")}</p>
          ) : acquisitionExclusions.isError ? (
            <div>
              <p role="alert" className="text-xs text-danger">{tr("importListsPage.acquisitionFencesCouldNotBe")}</p>
              <Button className="mt-2" onClick={() => void acquisitionExclusions.refetch()}>{tr("importListsPage.retry")}</Button>
            </div>
          ) : acquisitionExclusions.data.exclusions.length === 0 ? (
            <p className="text-xs text-ink-2">{tr("importListsPage.noGenericAcquisitionFencesAre")}</p>
          ) : (
            <ul className="divide-y divide-rule text-xs">
              {acquisitionExclusions.data.exclusions.map((e) => (
                <li key={e.id} className="flex flex-wrap items-center gap-2 py-2">
                  <StateChip tone={e.scopeType === "global" ? "warning" : "neutral"}>
                    {e.scopeType}
                  </StateChip>
                  <span className="min-w-0 flex-1 truncate text-ink">
                    {e.title} · {e.domain ?? tr("importListsPage.allDomains")}
                    {e.resourceRef ? ` · ${e.resourceRef}` : ""}
                    {e.representationSlot ? ` · ${e.representationSlot}` : ""}
                  </span>
                  <span className="max-w-full truncate text-ink-2">{e.reason}</span>
                  <Button
                    variant="secondary"
                    onClick={() => clearAcquisitionExclusion.mutate(e.id)}
                    disabled={
                      acquisitionExclusionEffectsDisabled || clearAcquisitionExclusion.isPending
                    }
                    title={
                      acquisitionExclusionEffectsDisabled ? disabledReason : tr("importListsPage.clearThisFence")
                    }
                  >{tr("importListsPage.clear")}</Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Panel>

      <Panel title={tr("importListsPage.whyItemsAreSkipped")}>
        <div className="grid gap-4 lg:grid-cols-2">
          <div>
            <SectionLabel>{tr("importListsPage.exclusions")}</SectionLabel>
            {exclusions.isPending ? (
              <p className="mt-1 text-xs text-ink-2">{tr("importListsPage.loadingExclusions")}</p>
            ) : exclusions.isError ? (
              <div className="mt-1">
                <p role="alert" className="text-xs text-danger">{tr("importListsPage.exclusionsCouldNotBeLoaded")}</p>
                <Button className="mt-2" onClick={() => void exclusions.refetch()}>{tr("importListsPage.retry")}</Button>
              </div>
            ) : exclusions.data.exclusions.length === 0 ? (
              <p className="mt-1 text-xs text-ink-2">{tr("importListsPage.nothingIsExcluded")}</p>
            ) : (
              <>
                {/* ST064: why and when each title was excluded, searchable, with a way to allow it again */}
                {exclusions.data.exclusions.length > 5 && (
                  <TextInput
                    type="search"
                    className="mt-1"
                    aria-label={tr("listExclusions.search")}
                    placeholder={tr("listExclusions.search")}
                    value={exclusionSearch}
                    onChange={(event) => setExclusionSearch(event.target.value)}
                  />
                )}
                <ul className="mt-1 divide-y divide-rule text-xs">
                  {filterExclusions(exclusions.data.exclusions, exclusionSearch).map((e) => (
                    <li key={e.id} className="flex flex-wrap items-center gap-2 py-1">
                      <StateChip tone={e.scope === "global" ? "warning" : "neutral"}>
                        {e.scope}
                      </StateChip>
                      <span className="min-w-0 flex-1 truncate text-ink">{e.title}</span>
                      <span className="truncate text-ink-2">{e.reason}</span>
                      <span className="text-ink-3">{formatDateTime(e.createdAt)}</span>
                      <Button
                        variant="secondary"
                        onClick={() => removeExclusion.mutate(e.id)}
                        disabled={exclusionEffectsDisabled || removeExclusion.isPending}
                        title={exclusionEffectsDisabled ? disabledReason : undefined}
                      >{tr("listExclusions.allowAgain")}</Button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>

          <div>
            <SectionLabel>{tr("importListsPage.deliberateRemovals")}</SectionLabel>
            <p className="mt-1 text-xs text-ink-2">{tombstones.data ? t("importListsPage.tombstoneNote") : null}</p>
            {tombstones.isPending ? (
              <p className="mt-1 text-xs text-ink-2">{tr("importListsPage.loadingRemovals")}</p>
            ) : tombstones.isError ? (
              <div className="mt-1">
                <p role="alert" className="text-xs text-danger">{tr("importListsPage.recordedRemovalsCouldNotBe")}</p>
                <Button className="mt-2" onClick={() => void tombstones.refetch()}>{tr("importListsPage.retry")}</Button>
              </div>
            ) : tombstones.data.tombstones.length === 0 ? (
              <p className="mt-1 text-xs text-ink-2">{tr("importListsPage.noRemovalsRecorded")}</p>
            ) : (
              <ul className="mt-1 divide-y divide-rule text-xs">
                {(tombstones.data?.tombstones ?? []).map((t) => (
                  <li key={t.id} className="flex items-center gap-2 py-1">
                    <StateChip tone={t.blocksReacquire ? "warning" : "neutral"}>
                      {t.blocksReacquire ? tr("importListsPage.blocksReAdd") : tr("importListsPage.informational")}
                    </StateChip>
                    <span className="flex-1 truncate text-ink">{t.title}</span>
                    <span className="text-ink-2">{t.reason}</span>
                    {t.blocksReacquire && (
                      <Button
                        variant="secondary"
                        onClick={() => clearTombstone.mutate(t.id)}
                        disabled={tombstoneEffectsDisabled || clearTombstone.isPending}
                        title={tombstoneEffectsDisabled ? disabledReason : undefined}
                      >{tr("importListsPage.clear")}</Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </Panel>
    </div>
  );
}
import type { ApiMessageDescriptor } from "@mediarr/contracts/core";
import { applicationDisplayMessage } from "../i18n/application-message.js";
import { confirmDestructive } from "../components/ConfirmHost.js";
import { importListOutcomeText, type ImportListOutcomeView } from "../lib/import-list-outcome.js";
import { RemovedListItems } from "../components/RemovedListItems.js";
