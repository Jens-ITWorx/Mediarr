import { lazyEditor } from "../components/LazyEditorBoundary.js";
import { useVisitedWorkspaces } from "../lib/visited-workspaces.js";
import { DirtyFormActions } from "../components/DirtyFormActions.js";
import { DuplicateAssessmentsPanel } from "../components/DuplicateAssessmentsPanel.js";
import { FixItWizard } from "../components/FixItWizard.js";
import { useEffect, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { CorruptionRepairButton } from "../components/CorruptionRepair.js";
import { formatBytes, formatDateTime } from "../lib/format.js";
import { t } from "../i18n/messages.js";
import { useWorkspaceTab, WorkspacePanel, WorkspaceTabBar, type WorkspaceTab } from "../components/WorkspaceTabs.js";
import { Button, ChoiceInput, PageHeader, LedgerRow, SectionLabel, SelectInput, StateChip, TextInput } from "../components/ui/index.js";
import { DesiredStatePanel } from "../components/DesiredState.js";
import { PolicyExperience } from "../components/PolicyExperience.js";
import { DelayProfilePanel } from "../components/DelayProfilePanel.js";
import { JobFeedback } from "../components/JobFeedback.js";
import { useSession } from "../auth.js";
import { GenericDuplicateRemediationCenter } from "../components/GenericDuplicateRemediationCenter.js";
import { NamingDrift } from "../components/NamingDrift.js";
import { MediaServerDrift } from "../components/MediaServerDrift.js";
import { IntegrityRepairPlans } from "../components/IntegrityRepairPlans.js";
import { TorrentOwnershipFindings } from "../components/TorrentOwnershipFindings.js";
import { useObserveMode } from "../lib/observe-mode.js";

const NamingStudio = lazyEditor<Record<string, never>>(() => import("../components/NamingStudio.js").then(module => ({ default: module.NamingStudio })), { moduleName: "NamingStudio", exportName: "NamingStudio" }, "studio.naming");

type HuntPreview = {
  campaignId: string;
  campaign: { state: string; batchSize: number; cooldownHours: number; maxQueueDepth: number };
  queueDepth: number;
  queueBlocked: boolean;
  items: {
    resourceRef: string;
    eligible: boolean;
    reason: string;
    nextEligibleAt: string | null;
  }[];
  selected: { resourceRef: string }[];
  counts: { inspected: number; eligibleNow: number; coolingDown: number; selected: number };
  truncated: boolean;
  wrapped: boolean;
  reason: string | null;
};

type HuntCampaignDomain = "all" | "movie" | "series" | "comics" | "book" | "audiobook";
type HuntCampaignDomainValue = Exclude<HuntCampaignDomain, "all"> | null;

function campaignDomainLabel(domain: string | null): string {
  switch (domain) {
    case null:
      return t("studioPage.allDomains");
    case "movie":
      return t("studioPage.movies");
    case "series":
      return t("studioPage.series");
    case "comics":
      return t("studioPage.comics");
    case "book":
      return t("studioPage.books");
    case "audiobook":
      return t("studioPage.audio");
    default:
      return t("studioPage.unknownDomain");
  }
}

function HuntStudio() {
  const qc = useQueryClient();
  const session = useSession();
  const observe = useObserveMode({ enabled: session.data?.user.role === "admin" });
  const denied =
    session.isPending || session.isError
      ? t("studioPage.accountAccessMustBeLoaded")
      : session.data?.user.role !== "admin"
        ? t("studioPage.administratorAccessIsRequiredTo2")
        : !observe.isSuccess || observe.isError || typeof observe.data?.observe !== "boolean"
          ? t("studioPage.runtimeModeMustBeLoaded2")
          : observe.data.observe
            ? t("studioPage.observeModeAllowsCampaignInspection")
            : null;
  const [draft, setDraft] = useState({
    name: "",
    type: "missing",
    domain: "all" as HuntCampaignDomain,
    batchSize: "5",
    cooldownHours: "24",
  });
  const [campaignBaseline] = useState(draft);
  const [acknowledged, setAcknowledged] = useState<{ id: string; name: string } | null>(null);
  const [actionLock] = useState(() => ({ busy: false }));
  const campaigns = useQuery({
    queryKey: ["hunt-campaigns"],
    queryFn: () =>
      api<{
        campaigns: {
          id: string;
          name: string;
          type: string;
          domain: string | null;
          state: string;
          batchSize: number;
          cooldownHours: number;
          itemsSearched: number;
          itemsFound: number;
          lastServicedAt: string | null;
        }[];
      }>("/hunt/campaigns"),
  });
  const [previewed, setPreviewed] = useState<{ id: string; data: HuntPreview } | null>(null);
  const preview = useMutation({
    mutationFn: (id: string) => api<HuntPreview>(`/hunt/campaigns/${id}/preview?limit=20`),
    onSuccess: (data, id) => setPreviewed({ id, data }),
  });
  const create = useMutation({
    mutationFn: async (body: {
      name: string;
      type: string;
      domain: HuntCampaignDomainValue;
      batchSize: number;
      cooldownHours: number;
    }) => {
      const [freshSession, freshObserve] = await Promise.all([
        session.refetch(),
        observe.refetch(),
      ]);
      if (
        !freshSession.isSuccess ||
        freshSession.isError ||
        freshSession.data?.user?.role !== "admin"
      )
        throw new Error(t("studioPage.administratorAccessMustBeCurrent"));
      if (!freshObserve.isSuccess || freshObserve.isError || freshObserve.data?.observe !== false)
        throw new Error(
          t("studioPage.huntCampaignChangesAreDisabled")
        );
      if ((body.domain === "book" || body.domain === "comics") && body.type !== "missing")
        throw new Error(t("studioPage.bookAndComicsHuntCampaigns"));
      if (body.domain === "audiobook" && body.type === "upgrade")
        throw new Error(t("studioPage.audioHuntCampaignsSupportMissing"));
      return api<{ id: string }>("/hunt/campaigns", {
        method: "POST",
        body: JSON.stringify(body),
      });
    },
    onSuccess: async (result, submitted) => {
      setAcknowledged({ id: result.id, name: submitted.name });
      setDraft((current) =>
        current.name.trim() === submitted.name &&
        current.type === submitted.type &&
        current.domain === (submitted.domain ?? "all") &&
        Number(current.batchSize) === submitted.batchSize &&
        Number(current.cooldownHours) === submitted.cooldownHours
          ? { name: "", type: "missing", domain: "all", batchSize: "5", cooldownHours: "24" }
          : current
      );
      const refreshed = await campaigns.refetch();
      if (!refreshed.isError && refreshed.data?.campaigns.some((c) => c.id === result.id))
        setAcknowledged(null);
    },
    onSettled: () => {
      actionLock.busy = false;
    },
  });
  const setState = useMutation({
    mutationFn: (input: { id: string; state: string }) =>
      api(`/hunt/campaigns/${input.id}/state`, {
        method: "POST",
        body: JSON.stringify({ state: input.state }),
      }),
    onSettled: async () => {
      await qc.invalidateQueries({ queryKey: ["hunt-campaigns"] });
      actionLock.busy = false;
    },
  });
  const tick = useMutation({
    mutationFn: () =>
      api<{ searched: unknown[]; reason: string | null }>("/hunt/tick", { method: "POST" }),
    onSettled: async () => {
      await qc.invalidateQueries({ queryKey: ["hunt-campaigns"] });
      actionLock.busy = false;
    },
  });
  const batchSize = Number(draft.batchSize);
  const cooldownHours = Number(draft.cooldownHours);
  const validBatchSize =
    draft.batchSize.trim() !== "" &&
    Number.isInteger(batchSize) &&
    batchSize >= 1 &&
    batchSize <= 50;
  const validCooldownHours =
    draft.cooldownHours.trim() !== "" &&
    Number.isInteger(cooldownHours) &&
    cooldownHours >= 1 &&
    cooldownHours <= 720;
  const validCreate = Boolean(draft.name.trim()) && validBatchSize && validCooldownHours;
  const missingOnlyDomain =
    draft.domain === "book" || draft.domain === "comics" || draft.domain === "audiobook";
  const compatibleCampaignType = !missingOnlyDomain || draft.type === "missing";
  const blocked =
    Boolean(denied) ||
    campaigns.isPending ||
    campaigns.isError ||
    Boolean(acknowledged) ||
    create.isPending ||
    setState.isPending ||
    tick.isPending;
  const beginAction = () => {
    if (blocked || actionLock.busy) return false;
    actionLock.busy = true;
    return true;
  };
  const reloadCampaigns = async () => {
    const result = await campaigns.refetch();
    if (
      !result.isError &&
      acknowledged &&
      result.data?.campaigns.some((c) => c.id === acknowledged.id)
    )
      setAcknowledged(null);
  };
  return (
    <section
      id="studio-hunt"
      className="mt-3 scroll-mt-6 rounded-panel border border-rule bg-raised p-3"
    >
      <SectionLabel>{t("studio.hunt")}</SectionLabel>
      {denied && <p className="mt-2 text-sm text-ink-3">{denied}</p>}
      {session.isError && (
        <Button onClick={() => void session.refetch()}>{t("studioPage.retryAccountAccess")}</Button>
      )}
      {observe.isError && session.data?.user.role === "admin" && (
        <Button onClick={() => void observe.refetch()}>{t("studioPage.retryHuntRuntimeMode")}</Button>
      )}
      {campaigns.isPending && <p role="status">{t("studioPage.loadingCampaigns")}</p>}
      {campaigns.isError && (
        <p role="alert">{t("studioPage.campaignsCouldNotBeLoaded", { message: campaigns.error.message })}</p>
      )}
      {(campaigns.isError || acknowledged) && (
        <Button disabled={campaigns.isFetching} onClick={() => void reloadCampaigns()}>{t("studioPage.reloadCampaigns")}</Button>
      )}
      {acknowledged && (
        <p role="status">{t("studioPage.campaignWasCreatedReloadCampaigns", { name: acknowledged.name })}</p>
      )}
      {campaigns.isSuccess && campaigns.data.campaigns.length === 0 && (
        <p className="mt-2 text-sm text-ink-3">{t("studioPage.noHuntCampaignsYet")}</p>
      )}
      {create.isError && <p role="alert">{t("studioPage.campaignCouldNotBeCreated", { message: create.error.message })}</p>}
      {create.isSuccess && !acknowledged && <p role="status">{t("studioPage.campaignCreated")}</p>}
      {setState.isError && (
        <p role="alert">{t("studioPage.campaignStateCouldNotBe", { message: setState.error.message })}</p>
      )}
      {setState.isSuccess && <p role="status">{t("studioPage.campaignStateSaved")}</p>}
      {tick.isError && <p role="alert">{t("studioPage.huntCouldNotRun", { message: tick.error.message })}</p>}
      <div className="mt-2">
        {campaigns.data?.campaigns.map((c) => (
          <LedgerRow
            key={c.id}
            state={
              c.state === "active" ? (
                <StateChip tone="success">{t("studio.hunt.active")}</StateChip>
              ) : (
                <StateChip tone="neutral">{c.state.toUpperCase()}</StateChip>
              )
            }
            metrics={t("residual.value0_searched_value1_found_1f1666", { value0: c.itemsSearched, value1: c.itemsFound })}
          >
            <span className="text-label uppercase tracking-label text-ink-3">
              {c.type}
            </span>
            <span className="ml-2 text-meta text-ink-2">{campaignDomainLabel(c.domain)}</span>
            <span className="ml-2 text-ui font-medium">{c.name}</span>
            <span className="ml-2 text-meta text-ink-3">{t("studioPage.batchItemsCooldownHours", { batchSize: c.batchSize, cooldownHours: c.cooldownHours })}</span>
            {c.lastServicedAt && (
              <span className="ml-2 text-meta text-ink-3">
                {formatDateTime(c.lastServicedAt)}
              </span>
            )}
            <span className="ml-auto">
              <Button
                disabled={
                  session.isPending ||
                  session.isError ||
                  campaigns.isPending ||
                  campaigns.isError ||
                  preview.isPending
                }
                onClick={() => preview.mutate(c.id)}
              >
                {preview.isPending && preview.variables === c.id ? t("studioPage.previewing") : t("studioPage.preview")}
              </Button>{" "}
              <Button
                disabled={blocked}
                onClick={() => {
                  if (beginAction())
                    setState.mutate({
                      id: c.id,
                      state: c.state === "active" ? "paused" : "active",
                    });
                }}
              >
                {c.state === "active" ? t("studio.hunt.pause") : t("studio.hunt.resume")}
              </Button>
            </span>
          </LedgerRow>
        ))}
      </div>
      {preview.isError && (
        <p role="alert" className="mt-3 text-ui text-danger">{t("studioPage.huntPreviewCouldNotBe", { message: preview.error.message })}
        </p>
      )}
      {previewed && (
        <div
          className="mt-3 rounded-panel border border-rule bg-canvas p-3 text-ui"
          role="status"
          aria-live="polite"
          data-testid="hunt-preview"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{t("studioPage.readOnlyPreview")}</span>
            <span className="text-ink-3">
              {t("studioPage.inspectedEligibleNowCoolingDown", { inspected: previewed.data.counts.inspected, eligibleNow: previewed.data.counts.eligibleNow, coolingDown: previewed.data.counts.coolingDown, selected: previewed.data.counts.selected })}</span>
          </div>
          {previewed.data.queueBlocked && (
            <p className="mt-1 text-warning">{t("studioPage.queueBackpressureActiveItemsReaches", { queueDepth: previewed.data.queueDepth, maxQueueDepth: previewed.data.campaign.maxQueueDepth })}</p>
          )}
          {previewed.data.reason && !previewed.data.queueBlocked && (
            <p className="mt-1 text-ink-3">{previewed.data.reason}.</p>
          )}
          {previewed.data.truncated && (
            <p className="mt-1 text-ink-3">{t("studioPage.thisIsABoundedPreview")}</p>
          )}
          {previewed.data.wrapped && (
            <p className="mt-1 text-ink-3">{t("studioPage.theCampaignCursorWasAt")}</p>
          )}
          {previewed.data.items.length > 0 && (
            <div className="mt-2 space-y-1">
              {previewed.data.items.map((item) => (
                <div
                  key={item.resourceRef}
                  className="flex flex-wrap items-center gap-2 border-t border-rule/50 pt-1"
                >
                  <StateChip tone={item.eligible ? "success" : "warning"}>
                    {item.eligible ? t("studioPage.ready") : t("studioPage.cooldown")}
                  </StateChip>
                  <span className="text-meta text-ink-2">{item.resourceRef}</span>
                  <span className="text-ink-3">{item.reason}</span>
                  {item.nextEligibleAt && (
                    <span className="text-ink-3">{t("studioPage.next", { formatDateTime: formatDateTime(item.nextEligibleAt) })}</span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      <form
        className="mt-3 flex flex-wrap gap-2"
        onSubmit={(e: FormEvent<HTMLFormElement>) => {
          e.preventDefault();
          const name = draft.name.trim();
          if (validCreate && compatibleCampaignType && beginAction())
            create.mutate({
              name,
              type: draft.type,
              domain: draft.domain === "all" ? null : draft.domain,
              batchSize,
              cooldownHours,
            });
        }}
      >
        <TextInput
          name="name"
          value={draft.name}
          maxLength={80}
          onChange={(e) => setDraft((current) => ({ ...current, name: e.target.value }))}
          placeholder={t("studio.hunt.name")}
          aria-label={t("studio.hunt.name")}
          className="w-56 max-w-full"
        />
        <SelectInput
          name="domain"
          value={draft.domain}
          onChange={(e) => {
            const domain = e.target.value as HuntCampaignDomain;
            if (!["all", "movie", "series", "comics", "book", "audiobook"].includes(domain)) return;
            setDraft((current) => ({
              ...current,
              domain,
              type:
                domain === "book" || domain === "comics" || domain === "audiobook"
                  ? "missing"
                  : current.type,
            }));
          }}
          aria-label={t("studioPage.campaignDomain")}
          className="w-auto max-w-full"
        >
          <option value="all">{t("studioPage.allDomains")}</option>
          <option value="movie">{t("studioPage.movies")}</option>
          <option value="series">{t("studioPage.series")}</option>
          <option value="comics">{t("studioPage.comics")}</option>
          <option value="book">{t("studioPage.books")}</option>
          <option value="audiobook">{t("studioPage.audio")}</option>
        </SelectInput>
        <SelectInput
          name="type"
          value={draft.type}
          onChange={(e) => {
            if (missingOnlyDomain && e.target.value !== "missing") return;
            if (["missing", "cutoff", "upgrade"].includes(e.target.value))
              setDraft((current) => ({ ...current, type: e.target.value }));
          }}
          aria-label={t("studio.hunt.type")}
          className="w-auto max-w-full"
        >
          <option value="missing">{t("studioPage.missing")}</option>
          <option value="cutoff" disabled={missingOnlyDomain}>{t("studioPage.cutoff")}</option>
          <option value="upgrade" disabled={missingOnlyDomain}>{t("studioPage.upgrade")}</option>
        </SelectInput>
        <label className="flex flex-col gap-1 text-sm text-ink-3">{t("studioPage.batchSizeItems")}<TextInput
            type="number"
            name="batchSize"
            min={1}
            max={50}
            step={1}
            required
            value={draft.batchSize}
            aria-invalid={!validBatchSize}
            onChange={(e) => setDraft((current) => ({ ...current, batchSize: e.target.value }))}
            className="w-36 max-w-full"
          />
          {!validBatchSize && <span role="alert">{t("studioPage.enterAWholeNumberFrom")}</span>}
        </label>
        <label className="flex flex-col gap-1 text-sm text-ink-3">{t("studioPage.cooldownHours")}<TextInput
            type="number"
            name="cooldownHours"
            min={1}
            max={720}
            step={1}
            required
            value={draft.cooldownHours}
            aria-invalid={!validCooldownHours}
            onChange={(e) => setDraft((current) => ({ ...current, cooldownHours: e.target.value }))}
            className="w-36 max-w-full"
          />
          {!validCooldownHours && <span role="alert">{t("studioPage.enterAWholeNumberFrom2")}</span>}
        </label>
        <DirtyFormActions dirty={JSON.stringify(draft) !== JSON.stringify(campaignBaseline)} revision={JSON.stringify(draft)} busy={create.isPending} label={draft.name || t("studio.hunt.create")} onCancel={() => setDraft(campaignBaseline)} className="flex flex-wrap gap-2"><Button
          type="submit"
          variant="primary"
          disabled={blocked || !validCreate || !compatibleCampaignType}
        >
          {t("studio.hunt.create")}
        </Button></DirtyFormActions>
        <Button
          onClick={() => {
            if (beginAction()) tick.mutate();
          }}
          aria-busy={tick.isPending}
          disabled={blocked}
        >
          {t("studio.hunt.tick") + (tick.isPending ? ` · ${t("common.loading")}` : "")}
        </Button>
      </form>
      <p className="mt-2 text-xs text-ink-3">{t("studioPage.eachCampaignRunSearchesUp")}</p>
      {draft.domain === "all" && (
        <p className="mt-2 text-xs text-ink-2">{t("studioPage.allDomainMissingCampaignsInclude")}</p>
      )}
      {draft.domain === "comics" && (
        <p className="mt-2 text-xs text-ink-2">{t("studioPage.comicsCampaignsSearchMissingTargets")}</p>
      )}
      {draft.domain === "book" && (
        <p className="mt-2 text-xs text-ink-2">{t("studioPage.bookCampaignsSearchMissingFormats")}</p>
      )}
      {tick.data && (
        <p className="mt-2 text-ui text-ink-3">
          {tick.data.searched.length > 0
            ? `${tick.data.searched.length} ${t("studio.hunt.ticked")}`
            : (tick.data.reason ?? t("studio.hunt.nothing"))}
        </p>
      )}
    </section>
  );
}

type AudioDuplicatePlanStatus = "review_required" | "approved" | "stale" | "ready_for_journal";

interface AudioDuplicatePlan {
  id: string;
  status: AudioDuplicatePlanStatus;
  createdAt: string;
  reviewedAt: string | null;
  lastRevalidatedAt: string | null;
  canonicalAssetId: string;
  actions: {
    assetId: string;
    rootId: string | null;
    domain: string | null;
    relativePath: string | null;
    locationAvailable: boolean;
    kind: "retain" | "review-for-recycle" | "preserve-hardlink-alias" | "preserve-variant";
    reason: string;
    sizeBytes: number;
    ownerKinds: string[];
  }[];
  revalidation: {
    status: "review-required" | "stale" | "ready-for-journal";
    readyForJournal: boolean;
    checkedAt: string;
    mismatches: { assetId: string; fields: string[] }[];
  } | null;
}

interface AudioDuplicateCluster {
  id: string;
  candidateCount: number;
  distinctPhysicalFiles: number;
  audioCodec: string;
  minDurationSeconds: number;
  maxDurationSeconds: number;
  durationSpreadSeconds: number;
  ownerKinds: string[];
  truncated: boolean;
  candidates: {
    assetId: string;
    rootId: string;
    domain: string | null;
    relativePath: string;
    sizeBytes: number;
    ownerKinds: string[];
  }[];
}

function duplicatePlanLabel(status: AudioDuplicatePlanStatus): string {
  switch (status) {
    case "review_required":
      return t("studioPage.reviewRequired");
    case "approved":
      return t("studioPage.reviewedRevalidate");
    case "ready_for_journal":
      return t("studioPage.readyOnlyForFutureJournal");
    case "stale":
      return t("studioPage.staleCreateANewPlan");
  }
}

export function ExactAudioDuplicateEvidence({ isAdmin }: { isAdmin: boolean }) {
  const session = useSession();
  const scope = [session.data?.user.id ?? null, session.data?.features?.adult === true];
  const queryClient = useQueryClient();
  const [canonicalByCluster, setCanonicalByCluster] = useState<Record<string, string>>({});
  const evidence = useQuery({
    queryKey: ["integrity-audio-duplicates", ...scope],
    queryFn: () =>
      api<{
        clusters: AudioDuplicateCluster[];
        clusterCount: number;
        clustersTruncated: boolean;
        candidateCount: number;
        excludedCandidateCount: number;
        truncatedInput: boolean;
      }>("/integrity/audio-duplicates"),
    enabled: isAdmin,
  });
  const plans = useQuery({
    queryKey: ["integrity-audio-duplicate-plans", ...scope],
    queryFn: () => api<{ plans: AudioDuplicatePlan[] }>("/integrity/audio-duplicates/plans"),
    enabled: isAdmin,
  });
  const refreshPlans = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["integrity-audio-duplicates"] }),
      queryClient.invalidateQueries({ queryKey: ["integrity-audio-duplicate-plans"] }),
    ]);
  };
  const createPlan = useMutation({
    mutationFn: (input: { clusterId: string; canonicalAssetId: string }) =>
      api<AudioDuplicatePlan>("/integrity/audio-duplicates/plans", {
        method: "POST",
        body: JSON.stringify(input),
      }),
    onSuccess: () => refreshPlans(),
  });
  const approvePlan = useMutation({
    mutationFn: (id: string) =>
      api<AudioDuplicatePlan>(`/integrity/audio-duplicates/plans/${id}/approve`, {
        method: "POST",
        body: JSON.stringify({}),
      }),
    onSuccess: () => refreshPlans(),
  });
  const revalidatePlan = useMutation({
    mutationFn: (id: string) =>
      api<AudioDuplicatePlan>(`/integrity/audio-duplicates/plans/${id}/revalidate`, {
        method: "POST",
        body: JSON.stringify({}),
      }),
    onSuccess: () => refreshPlans(),
  });

  if (!isAdmin) return null;
  const clusters = evidence.data?.clusters ?? [];
  return (
    <div className="mt-4 border-t border-rule pt-4">
      <SectionLabel>{t("studioPage.corroboratedAudioMatches")}</SectionLabel>
      <p className="mt-1 text-ui text-ink-3">{t("studioPage.aMatchUsesRecordedExact")}</p>
      <p className="mt-1 text-xs text-ink-3">{t("studioPage.creatingApprovingAndRevalidatingA")}</p>
      {evidence.isPending && (
        <p role="status" className="mt-2">{t("studioPage.loadingCorroboratedAudioEvidence")}</p>
      )}
      {evidence.isError && (
        <p role="alert" className="mt-2 text-sm text-danger">{t("studioPage.corroboratedAudioEvidenceCouldNot")}
          <Button onClick={() => void evidence.refetch()}>{t("studioPage.retryEvidence")}</Button>
        </p>
      )}
      {evidence.isSuccess && clusters.length === 0 && (
        <p className="mt-2 text-sm text-ink-3">{t("studioPage.noCorroboratedAudioMatchGroups")}</p>
      )}
      {evidence.data?.truncatedInput && (
        <p className="mt-2 border-l-2 border-warning pl-3 text-sm text-ink-2">{t("studioPage.evidenceReachedItsSafetyBound")}</p>
      )}
      {evidence.data?.clustersTruncated && (
        <p className="mt-2 text-xs text-ink-3">{t("studioPage.showingTheFirst50Of", { clusterCount: evidence.data.clusterCount })}</p>
      )}
      <div className="mt-3 space-y-3">
        {clusters.map((cluster) => {
          const canonical = canonicalByCluster[cluster.id] ?? cluster.candidates[0]?.assetId ?? "";
          return (
            <div key={cluster.id} className="rounded-control border border-rule bg-canvas p-3">
              <p className="font-medium text-sm">
                {t("studioPage.corroboratedEntriesDistinctPhysicalFiles", { candidateCount: cluster.candidateCount, distinctPhysicalFiles: cluster.distinctPhysicalFiles, audioCodec: cluster.audioCodec })}
              </p>
              <p className="mt-1 text-xs text-ink-3">{t("studioPage.durationS", { minDurationSeconds: cluster.minDurationSeconds.toFixed(1), maxDurationSeconds: cluster.maxDurationSeconds.toFixed(1), value: cluster.durationSpreadSeconds > 0
                  ? t("residual.spread_value0_s_e3f8ba", { value0: cluster.durationSpreadSeconds.toFixed(1) })
                  : t("residual.identical_recorded_duration_32ec91"), value2: cluster.ownerKinds.length > 0 ? t("residual.owners_value0_539315", { value0: cluster.ownerKinds.join(", ") }) : "" })}
              </p>
              <fieldset className="mt-2 space-y-2">
                <legend className="text-xs text-ink-3">{t("studioPage.chooseTheCanonicalEntryTo")}</legend>
                {cluster.candidates.map((candidate) => (
                  <label
                    key={candidate.assetId}
                    className="flex min-w-0 cursor-pointer items-start gap-2 rounded-control border border-rule px-2 py-2"
                  >
                    <ChoiceInput
                      type="radio"
                      name={`duplicate-canonical-${cluster.id}`}
                      value={candidate.assetId}
                      checked={canonical === candidate.assetId}
                      onChange={() =>
                        setCanonicalByCluster((current) => ({
                          ...current,
                          [cluster.id]: candidate.assetId,
                        }))
                      }
                    />
                    <span className="min-w-0">
                      <span className="block break-all font-mono text-meta text-ink-2">
                        {candidate.domain ? `${candidate.domain} · ` : ""}
                        {candidate.relativePath}
                      </span>
                      <span className="block text-meta text-ink-3">
                        {t("studioPage.owners", { formatBytes: formatBytes(candidate.sizeBytes), ownerKinds: candidate.ownerKinds.join(", ") || t("comicsPage.unknown") })}
                      </span>
                    </span>
                  </label>
                ))}
              </fieldset>
              <Button
                type="button"
                variant="primary"
                className="mt-3"
                disabled={
                  !canonical ||
                  cluster.truncated ||
                  Boolean(evidence.data?.truncatedInput) ||
                  createPlan.isPending
                }
                onClick={() =>
                  createPlan.mutate({ clusterId: cluster.id, canonicalAssetId: canonical })
                }
              >
                {createPlan.isPending ? t("studioPage.creatingReviewPlan") : t("studioPage.createReviewOnlyPlan")}
              </Button>
              {cluster.truncated && (
                <p className="mt-2 text-xs text-warning">{t("studioPage.thisMatchGroupIsTruncated")}</p>
              )}
            </div>
          );
        })}
      </div>
      {createPlan.isError && (
        <p role="alert" className="mt-2 text-sm text-danger">{t("studioPage.couldNotCreateReviewPlan", { message: createPlan.error.message })}
        </p>
      )}
      <div className="mt-4">
        <SectionLabel>{t("studioPage.reviewOnlyPlans")}</SectionLabel>
        {plans.isPending && (
          <p role="status" className="mt-2">{t("studioPage.loadingReviewPlans")}</p>
        )}
        {plans.isError && (
          <p role="alert" className="mt-2 text-sm text-danger">{t("studioPage.reviewPlansCouldNotBe")}
            <Button onClick={() => void plans.refetch()}>{t("studioPage.retryPlans")}</Button>
          </p>
        )}
        {plans.isSuccess && (plans.data?.plans.length ?? 0) === 0 && (
          <p className="mt-2 text-sm text-ink-3">{t("studioPage.noReviewOnlyDuplicatePlans")}</p>
        )}
        <div className="mt-2 space-y-3">
          {plans.data?.plans.map((plan) => (
            <div key={plan.id} className="rounded-control border border-rule bg-canvas p-3">
              <p className="text-sm font-medium">{duplicatePlanLabel(plan.status)}</p>
              <p className="mt-1 text-xs text-ink-3">{t("studioPage.created", { formatDateTime: formatDateTime(plan.createdAt), value: plan.lastRevalidatedAt
                  ? t("residual.last_revalidated_value0_6b4065", { value0: formatDateTime(plan.lastRevalidatedAt) })
                  : "" })}
              </p>
              <ul className="mt-2 divide-y divide-rule rounded-control border border-rule bg-raised">
                {plan.actions.map((action) => (
                  <li key={action.assetId} className="min-w-0 px-3 py-2">
                    <p className="text-meta font-medium">{action.kind.replaceAll("-", " ")}</p>
                    <p className="mt-1 break-all font-mono text-meta text-ink-2">
                      {action.locationAvailable
                        ? `${action.domain ? `${action.domain} · ` : ""}${action.relativePath}`
                        : t("studioPage.registeredLocationIsUnavailableRevalidat")}
                    </p>
                    <p className="mt-1 text-meta text-ink-3">{action.reason}</p>
                  </li>
                ))}
              </ul>
              {plan.revalidation?.mismatches.length ? (
                <p role="alert" className="mt-2 text-xs text-warning">{t("studioPage.evidenceDriftCreateANew", { map: plan.revalidation.mismatches
                    .map((mismatch) => mismatch.fields.join(", "))
                    .join("; ") })}</p>
              ) : null}
              <div className="mt-3 flex flex-wrap gap-2">
                {plan.status === "review_required" && (
                  <Button
                    type="button"
                    variant="primary"
                    disabled={approvePlan.isPending}
                    onClick={() => approvePlan.mutate(plan.id)}
                  >
                    {approvePlan.isPending ? t("studioPage.recordingReview") : t("studioPage.confirmReview")}
                  </Button>
                )}
                {(plan.status === "review_required" ||
                  plan.status === "approved" ||
                  plan.status === "ready_for_journal") && (
                  <Button
                    type="button"
                    disabled={revalidatePlan.isPending}
                    onClick={() => revalidatePlan.mutate(plan.id)}
                  >
                    {revalidatePlan.isPending ? t("studioPage.revalidating") : t("studioPage.revalidatePlan")}
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
        {(approvePlan.isError || revalidatePlan.isError) && (
          <p role="alert" className="mt-2 text-sm text-danger">
            {approvePlan.isError
              ? (approvePlan.error?.message ?? t("studioPage.couldNotRecordReview"))
              : (revalidatePlan.error?.message ?? t("studioPage.couldNotRevalidatePlan"))}
          </p>
        )}
      </div>
    </div>
  );
}

export function IntegrityStudio() {
  const session = useSession();
  const observe = useObserveMode({ enabled: session.data?.user.role === "admin" });
  const denied =
    session.isPending || session.isError
      ? t("studioPage.accountAccessMustBeLoaded2")
      : session.data?.user.role !== "admin"
        ? t("studioPage.administratorAccessIsRequiredTo3")
        : !observe.isSuccess || observe.isError
          ? t("studioPage.runtimeModeMustBeLoaded3")
          : observe.data.observe
            ? t("studioPage.observeModeAllowsReportInspection")
            : null;
  const [scanLock] = useState(() => ({ busy: false }));
  const [corruptionPage, setCorruptionPage] = useState<{
    afterAssetId: string | null;
    pageNumber: number;
    previousCursors: (string | null)[];
  }>({ afterAssetId: null, pageNumber: 1, previousCursors: [] });
  const report = useQuery({
    queryKey: ["integrity-report", session.data?.user.id ?? null, session.data?.features?.adult === true, corruptionPage.afterAssetId],
    queryFn: () =>
      api<{
        scannedAt: string | null;
        filesOnDisk?: number;
        markedMissing?: number;
        unavailableAssets?: number;
        unavailablePathCount?: number;
        unknownFileCount?: number;
        staleFileRecordCount?: number;
        staleFileRecordsUnavailable?: boolean;
        caseFoldCollisionCount?: number;
        brokenHardlinkCount?: number;
        ownershipWasteBytes?: number;
        potentialDuplicateCopyCount?: number;
        potentialDuplicateCopyWasteBytes?: number;
        potentialDuplicateCopies?: {
          rootId: string;
          domain: string | null;
          relativePath: string;
          suspectedCopies: number;
          wasteBytes: number;
        }[];
        potentialDuplicateCopiesTruncated?: boolean;
        corruptionEvidence?: {
          sampleLimit: number;
          sampledAssetCount: number;
          sampleTruncated: boolean;
          nextCursor: string | null;
          findingCount: number;
          reviewableCount: number;
          staleCount: number;
          unavailableCount: number;
          findings: {
            assetId: string;
            rootId?: string;
            domain?: string;
            relativePath?: string;
            status: "reviewable" | "stale" | "unavailable";
            reviewable: boolean;
            unavailableReason?:
              | "unregistered_root"
              | "root_unavailable"
              | "source_unavailable"
              | "path_not_contained";
          }[];
          findingsTruncated: boolean;
        };
      }>(
        corruptionPage.afterAssetId
          ? `/library/integrity/report?corruptionAfterAssetId=${encodeURIComponent(corruptionPage.afterAssetId)}`
          : "/library/integrity/report"
      ),
    enabled: session.data?.user.role === "admin",
  });
  const conflicts = useQuery({
    queryKey: ["identity-conflicts", session.data?.user.id ?? null, session.data?.features?.adult === true],
    queryFn: () =>
      api<{ conflicts: { id: string; provider: string; value: string; detected_at: string }[] }>(
        "/library/conflicts"
      ),
  });
  const scan = useMutation({
    mutationFn: () => api<{ jobId: string }>("/library/integrity/scan", { method: "POST" }),
    onSettled: () => {
      scanLock.busy = false;
    },
  });
  return (
    <section
      id="studio-integrity"
      className="mt-3 scroll-mt-6 rounded-panel border border-rule bg-raised p-3"
    >
      <SectionLabel>{t("studio.integrity")}</SectionLabel>
      {denied && <p className="mt-2 text-sm text-ink-3">{denied}</p>}
      <FixItWizard />
      {session.isError && (
        <Button onClick={() => void session.refetch()}>{t("studioPage.retryAccountAccess")}</Button>
      )}
      {observe.isError && session.data?.user.role === "admin" && (
        <Button onClick={() => void observe.refetch()}>{t("studioPage.retryIntegrityRuntimeMode")}</Button>
      )}
      {report.isPending && <p role="status">{t("studioPage.loadingIntegrityReport")}</p>}
      {report.isSuccess && !report.data.scannedAt && (
        <p className="mt-2 text-sm text-ink-3">{t("studioPage.noIntegrityScanReportYet")}</p>
      )}
      {conflicts.isError && (
        <p role="alert">{t("studioPage.identityConflictsCouldNotBe")}
          <Button onClick={() => void conflicts.refetch()}>{t("studioPage.retryConflicts")}</Button>
        </p>
      )}
      <div className="mt-2 flex items-center gap-3">
        <Button
          onClick={() => {
            if (denied || scan.isPending || scanLock.busy) return;
            scanLock.busy = true;
            scan.mutate();
          }}
          disabled={Boolean(denied) || scan.isPending}
          variant="primary"
        >
          {t("studio.integrity.scan")}
        </Button>
        {report.data?.scannedAt && (
          <span className="text-ui text-ink-3">
            {t("studio.integrity.last")}: {formatDateTime(report.data.scannedAt)} —{" "}
            {report.data.filesOnDisk} {t("studio.integrity.files")}, {report.data.markedMissing}{" "}
            {t("studio.integrity.missing")}, {report.data.unknownFileCount ?? 0}{" "}
            {t("studio.integrity.unknown")}
          </span>
        )}
      </div>
      {scan.data?.jobId && (
        <JobFeedback
          jobId={scan.data.jobId}
          label={t("studioPage.libraryIntegrityScan")}
          refreshKey="integrity-report"
        />
      )}
      {scan.isError && (
        <p role="alert" className="mt-2 text-sm text-danger">{t("studioPage.scanCouldNotStart", { message: scan.error.message })}
        </p>
      )}
      {report.isError && (
        <p role="alert" className="mt-2 text-sm text-danger">{t("studioPage.integrityReportCouldNotBe")}
          <Button onClick={() => void report.refetch()}>{t("studioPage.retryReport")}</Button>
        </p>
      )}
      {session.data?.user.role === "admin" && report.data?.corruptionEvidence && (
        <div className="mt-3 border-l-2 border-danger pl-3 text-sm">
          <p className="font-medium">{t("studioPage.fullDecodeCorruptionEvidence")}</p>
          <p className="mt-1 text-ink-2">{t("studioPage.pageFileRecordsCheckedFresh", { pageNumber: corruptionPage.pageNumber, sampledAssetCount: report.data.corruptionEvidence.sampledAssetCount, reviewableCount: report.data.corruptionEvidence.reviewableCount, value: report.data.corruptionEvidence.reviewableCount === 1 ? t("studioPage.needs") : t("studioPage.sNeed"), staleCount: report.data.corruptionEvidence.staleCount, unavailableCount: report.data.corruptionEvidence.unavailableCount })}</p>
          <p className="mt-1 text-ink-3">{t("studioPage.theseEntriesUseSavedFull")}</p>
          {report.data.corruptionEvidence.findingCount === 0 && (
            <p className="mt-2 text-ink-3">
              {corruptionPage.pageNumber > 1 || report.data.corruptionEvidence.nextCursor
                ? t("studioPage.noPersistedFullDecodeCorruption")
                : t("studioPage.noPersistedFullDecodeCorruption2")}
            </p>
          )}
          {report.data.corruptionEvidence.findings.length > 0 && (
            <ul className="mt-2 divide-y divide-rule rounded-control border border-rule bg-canvas">
              {report.data.corruptionEvidence.findings.map((finding) => {
                const statusLabel =
                  finding.status === "reviewable"
                    ? t("studioPage.freshReview")
                    : finding.status === "stale"
                      ? t("studioPage.staleEvidence")
                      : finding.unavailableReason === "unregistered_root"
                        ? t("studioPage.outsideARegisteredLibraryRoot")
                        : finding.unavailableReason === "root_unavailable"
                          ? t("studioPage.registeredRootUnavailable")
                          : finding.unavailableReason === "path_not_contained"
                            ? t("studioPage.pathCouldNotBeContained")
                            : t("studioPage.sourceUnavailable");
                return (
                  <li
                    key={finding.assetId}
                    className="flex min-w-0 flex-col gap-1 px-3 py-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3"
                  >
                    <span className="min-w-0 break-all font-mono text-meta text-ink-2">
                      {finding.relativePath
                        ? `${finding.domain ? `${finding.domain} · ` : ""}${finding.relativePath}`
                        : t("studioPage.asset", { assetId: finding.assetId })}
                    </span>
                    <span className="flex shrink-0 items-center gap-2 text-meta text-ink-3">
                      {statusLabel}
                      {finding.status === "reviewable" && (
                        <CorruptionRepairButton
                          assetId={finding.assetId}
                          label={finding.relativePath ?? t("studioPage.asset2", { assetId: finding.assetId })}
                        />
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
          {report.data.corruptionEvidence.findingsTruncated && (
            <p className="mt-2 text-xs text-ink-3">{t("studioPage.showingOfCorruptionFindingsAdditional", { length: report.data.corruptionEvidence.findings.length, findingCount: report.data.corruptionEvidence.findingCount })}</p>
          )}
          {report.data.corruptionEvidence.sampleTruncated && (
            <p className="mt-1 text-xs text-ink-3">{t("studioPage.moreFileRecordsRemainUp", { sampleLimit: report.data.corruptionEvidence.sampleLimit })}</p>
          )}
          {(corruptionPage.previousCursors.length > 0 ||
            report.data.corruptionEvidence.nextCursor) && (
            <div className="mt-2 flex gap-2">
              {corruptionPage.previousCursors.length > 0 && (
                <Button
                  onClick={() =>
                    setCorruptionPage((current) => {
                      const previousCursors = current.previousCursors.slice(0, -1);
                      return {
                        afterAssetId: current.previousCursors.at(-1) ?? null,
                        pageNumber: Math.max(1, current.pageNumber - 1),
                        previousCursors,
                      };
                    })
                  }
                  disabled={report.isFetching}
                >{t("studioPage.previousPage")}</Button>
              )}
              {report.data.corruptionEvidence.nextCursor && (
                <Button
                  onClick={() =>
                    setCorruptionPage((current) => ({
                      afterAssetId: report.data!.corruptionEvidence!.nextCursor,
                      pageNumber: current.pageNumber + 1,
                      previousCursors: [...current.previousCursors, current.afterAssetId],
                    }))
                  }
                  disabled={report.isFetching}
                >{t("studioPage.nextPage")}</Button>
              )}
            </div>
          )}
        </div>
      )}
      {(report.data?.unavailablePathCount ?? 0) > 0 && (
        <div className="mt-3 border-l-2 border-warning pl-3 text-sm">
          <p>
            {t("studioPage.storageLocationNotVerifiedFile", { unavailablePathCount: report.data?.unavailablePathCount, value: report.data?.unavailablePathCount === 1 ? t("studioPage.was") : t("studioPage.sWere"), unavailableAssets: report.data?.unavailableAssets ?? 0 })}</p>
        </div>
      )}
      {(report.data?.unknownFileCount ?? 0) > 0 && (
        <div className="mt-3 border-l-2 border-info pl-3 text-sm">
          <p>
            {t("studioPage.unregisteredMediaFileObservedRevalidate", { unknownFileCount: report.data!.unknownFileCount, value: report.data!.unknownFileCount === 1 ? t("studioPage.was") : t("studioPage.sWere") })}</p>
          <Link
            to="/workbench" search={{ integrity: "unknown" }}
            className="mt-2 inline-block text-sm font-medium text-accent underline underline-offset-2"
          >{t("studioPage.reviewUnregisteredMedia")}</Link>
        </div>
      )}
      {report.data?.staleFileRecordsUnavailable && (
        <div className="mt-3 border-l-2 border-warning pl-3 text-sm">
          <p>{t("studioPage.staleFileRecordsCouldNot")}</p>
        </div>
      )}
      {(report.data?.staleFileRecordCount ?? 0) > 0 && (
        <div className="mt-3 border-l-2 border-info pl-3 text-sm">
          <p>
            {t("studioPage.fileRecordTrackedButNot", { staleFileRecordCount: report.data!.staleFileRecordCount, value: report.data!.staleFileRecordCount === 1 ? t("studioPage.is") : t("studioPage.sAre") })}</p>
        </div>
      )}
      {(report.data?.brokenHardlinkCount ?? 0) > 0 && (
        <div className="mt-3 border-l-2 border-warning pl-3 text-sm">
          <p>
            {t("studioPage.libraryFileASeparateCopy", { brokenHardlinkCount: report.data!.brokenHardlinkCount, value: report.data!.brokenHardlinkCount === 1 ? t("studioPage.is") : t("studioPage.sAre"), value2: report.data!.ownershipWasteBytes
              ? t("residual.using_value0_of_extra_space_7511c4", { value0: formatBytes(report.data!.ownershipWasteBytes) })
              : "" })}</p>
        </div>
      )}
      {(report.data?.potentialDuplicateCopyCount ?? 0) > 0 && (
        <div className="mt-3 border-l-2 border-warning pl-3 text-sm">
          <p className="font-medium">
            {t("studioPage.potentialDuplicateNeedReview", { potentialDuplicateCopyCount: report.data!.potentialDuplicateCopyCount, value: report.data!.potentialDuplicateCopyCount === 1 ? t("studioPage.copy") : t("studioPage.copies"), value2: typeof report.data!.potentialDuplicateCopyWasteBytes === "number"
              ? t("residual.value0_may_be_duplicated_86cbbd", { value0: formatBytes(report.data!.potentialDuplicateCopyWasteBytes) })
              : "" })}</p>
          <p className="mt-1 text-ink-3">{t("studioPage.theseLibraryAndDownloadClaims")}</p>
          {(report.data!.potentialDuplicateCopies?.length ?? 0) > 0 && (
            <ul className="mt-2 divide-y divide-rule rounded-control border border-rule bg-canvas">
              {report.data!.potentialDuplicateCopies!.map((copy) => (
                <li
                  key={`${copy.rootId}:${copy.relativePath}`}
                  className="flex min-w-0 flex-col gap-1 px-3 py-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3"
                >
                  <span className="min-w-0 break-all font-mono text-meta text-ink-2">
                    {copy.domain ? `${copy.domain} · ` : ""}
                    {copy.relativePath}
                  </span>
                  <span className="shrink-0 text-meta text-ink-3">
                    {t("studioPage.possible", { suspectedCopies: copy.suspectedCopies, value: copy.suspectedCopies === 1 ? t("studioPage.copy2") : t("studioPage.copies2"), formatBytes: formatBytes(copy.wasteBytes) })}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {report.data!.potentialDuplicateCopiesTruncated && (
            <p className="mt-2 text-xs text-ink-3">{t("studioPage.theReportListsTheFirst")}</p>
          )}
          <Link
            to="/downloads"
            className="mt-2 inline-block text-sm font-medium text-accent underline underline-offset-2"
          >{t("studioPage.reviewDownloadState")}</Link>
        </div>
      )}
      <ExactAudioDuplicateEvidence isAdmin={session.data?.user.role === "admin"} />
      <DuplicateAssessmentsPanel />
      <GenericDuplicateRemediationCenter />
      <NamingDrift />
      {session.data?.user.role === "admin" && <MediaServerDrift />}
      {session.data?.user.role === "admin" && <IntegrityRepairPlans />}
      <TorrentOwnershipFindings />
      {(conflicts.data?.conflicts.length ?? 0) > 0 && (
        <div className="mt-4">
          <SectionLabel>{t("studio.conflicts")}</SectionLabel>
          {conflicts.data!.conflicts.map((c) => (
            <LedgerRow
              key={c.id}
              state={<StateChip tone="warning">{t("studio.conflicts.open")}</StateChip>}
            >
              <span className="text-meta">
                {c.provider}:{c.value}
              </span>
              <span className="ml-2 text-meta text-ink-3">{formatDateTime(c.detected_at)}</span>
            </LedgerRow>
          ))}
        </div>
      )}
    </section>
  );
}

/** Operator studios (M15): naming, policy lab, hunt, integrity+conflicts, subtitles. */
export function StudioPage() {
  const hash = useRouterState({ select: (state) => state.location.hash });
  const navigate = useNavigate();
  const tabs: WorkspaceTab[] = [
    { id: "media-management", label: t("ux.studio.naming") },
    {
      id: "profiles",
      label: t("residual.quality_profiles_063693"),
      anchors: ["custom-formats", "quality-definitions"],
    },
    { id: "studio-desired-state", label: t("studioPage.desiredState") },
    { id: "studio-hunt", label: t("ux.studio.hunt") },
    { id: "studio-integrity", label: t("ux.studio.integrity") },
  ];
  const active = useWorkspaceTab(tabs);
  const mounted = useVisitedWorkspaces(active);
  const legacySubtitleLink = hash.replace(/^#/, "") === "subtitles";
  useEffect(() => {
    if (legacySubtitleLink) void navigate({ to: "/subtitles", hash: "wanted", replace: true });
  }, [legacySubtitleLink, navigate]);

  if (legacySubtitleLink) return null;

  return (
    <div className="mx-auto min-w-0 max-w-[1600px] px-3 pb-12 md:px-4">
      <PageHeader
        eyebrow={t("studioPage.pipelineControl")}
        title={t("studio.title")}
        subtitle={t("studioPage.configureNamingQualityAndAutomation")}
      />
      <WorkspaceTabBar tabs={tabs} active={active} label={t("studioPage.studioWorkspaces")} />
      <WorkspacePanel id="media-management" active={active}>
        {mounted("media-management") && <>
        <NamingStudio />
        </>}
      </WorkspacePanel>
      <WorkspacePanel id="profiles" active={active}>
        {mounted("profiles") && <>
        <PolicyExperience />
        <DelayProfilePanel />
        </>}
      </WorkspacePanel>
      <WorkspacePanel id="studio-desired-state" active={active}>
        {mounted("studio-desired-state") && <section className="mt-3 rounded-panel border border-rule bg-raised p-3">
          <SectionLabel>{t("studioPage.desiredState")}</SectionLabel>
          <div className="mt-2">
            <DesiredStatePanel />
          </div>
        </section>}
      </WorkspacePanel>
      <WorkspacePanel id="studio-hunt" active={active}>
        {mounted("studio-hunt") && <>
        <HuntStudio />
        </>}
      </WorkspacePanel>
      <WorkspacePanel id="studio-integrity" active={active}>
        {mounted("studio-integrity") && <>
        <IntegrityStudio />
        </>}
      </WorkspacePanel>
    </div>
  );
}
