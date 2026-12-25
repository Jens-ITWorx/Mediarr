import { statusLabel } from "../lib/status-catalog.js";
import { useEffect, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { Button, FormField, Panel, SelectInput, StateChip, TextInput } from "./ui/index.js";
import { DownloadAdoptionBatch } from "./DownloadAdoptionBatch.js";
import { useReplaceUrl } from "../lib/replace-url.js";
import { t } from "../i18n/messages.js";

interface Observation {
  observationId: string;
  clientId: string;
  externalId: string;
  title: string;
  clientName: string;
  state: string;
  ownership: string;
  contentPath: string | null;
  observedAt: string;
}
interface Target {
  resourceRef: string;
  representationSlotId: string;
  title: string;
  slotKey: string;
}
interface Choices {
  observations: Observation[];
  targets: Target[];
  limitPerDomain: number;
  notice: string;
}
interface ReadinessBlocker {
  code: string;
  count: number;
  message: string;
}
interface ReadinessClient {
  clientId: string;
  kind: string;
  enabled: boolean;
  healthState: "healthy" | "failed" | "untested";
  observedJobs: number;
  mediarrOwnedJobs: number;
  readyForMappingJobs: number;
  blockedJobs: number;
  blockers: ReadinessBlocker[];
}
interface ReadinessJob {
  observationId: string;
  clientId: string;
  readiness: "ready" | "blocked" | "owned";
  observedAt: string;
  blockerCodes: string[];
  refreshGuidance: string;
}
interface Readiness {
  assessedAt: string;
  clientLimit: 100;
  truncated: boolean;
  jobLimit: 100;
  jobsTruncated: boolean;
  jobs: ReadinessJob[];
  totals: {
    clients: number;
    observedJobs: number;
    mediarrOwnedJobs: number;
    readyForMappingJobs: number;
    blockedJobs: number;
    blockedClients: number;
  };
  clients: ReadinessClient[];
  notice: string;
}
interface MappingInput {
  observationId: string;
  clientId: string;
  externalId: string;
  resourceRef: string;
  representationSlotId: string;
}
interface Preview {
  reportId: string;
  expiresAt: string;
  effect: string;
  mapping: MappingInput & {
    releaseTitle: string;
    title: string;
    slot: string;
    destinationRoot: string;
    contentPath: string | null;
  };
}
/** Dutch-ready labels for the readiness the server reports; its English guidance text is not shown. */
const ADOPTION_STATE_LABEL = {
  owned: "downloadAdoptionPanel.stateOwned",
  blocked: "downloadAdoptionPanel.stateBlocked",
  ready: "downloadAdoptionPanel.stateReady",
} as const;
const ADOPTION_GUIDANCE = {
  owned: "downloadAdoptionPanel.guidanceOwned",
  blocked: "downloadAdoptionPanel.guidanceBlocked",
  ready: "downloadAdoptionPanel.guidanceReady",
} as const;

const targetKey = (target: Target) =>
  JSON.stringify([target.resourceRef, target.representationSlotId]);
const initialHandoffKey = (): string => {
  if (typeof window === "undefined") return "";
  const key = new URLSearchParams(window.location.search).get("adoptionObservation") ?? "";
  return /^[a-f0-9]{64}$/.test(key) ? key : "";
};

/** Explicit observed download → existing representation mapping; this never guesses from titles. */
export function DownloadAdoptionPanel() {
  const qc = useQueryClient();
  const replaceUrl = useReplaceUrl();
  const [draftQuery, setDraftQuery] = useState("");
  const [query, setQuery] = useState("");
  const [handoffKey, setHandoffKey] = useState(initialHandoffKey);
  const [observationId, setObservationId] = useState("");
  const [selectedTarget, setSelectedTarget] = useState("");
  const clearHandoff = () => {
    setHandoffKey("");
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      if (url.searchParams.has("adoptionObservation")) {
        url.searchParams.delete("adoptionObservation");
        replaceUrl(url);
      }
    }
  };
  const readiness = useQuery({
    queryKey: ["download-adoption-readiness"],
    queryFn: () => api<Readiness>("/download-clients/adoption/readiness"),
  });
  const choices = useQuery({
    queryKey: ["download-adoption-choices", query, handoffKey],
    queryFn: () =>
      api<Choices>(
        `/download-clients/adoption/choices?q=${encodeURIComponent(query)}${
          handoffKey ? `&observationKey=${encodeURIComponent(handoffKey)}` : ""
        }`
      ),
  });
  useEffect(() => {
    if (!handoffKey || choices.isFetching || !choices.data) return;
    const matched = choices.data.observations[0];
    if (!matched) return;
    setObservationId(matched.observationId);
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      url.searchParams.delete("adoptionObservation");
      replaceUrl(url);
    }
  }, [choices.data, choices.isFetching, handoffKey, replaceUrl]);
  const observation = choices.data?.observations.find(
    (item) => item.observationId === observationId
  );
  const target = choices.data?.targets.find((item) => targetKey(item) === selectedTarget);
  const preview = useMutation({
    mutationFn: (input: MappingInput) =>
      api<Preview>("/download-clients/adoption/preview", {
        method: "POST",
        body: JSON.stringify(input),
      }),
  });
  const apply = useMutation({
    mutationFn: (reportId: string) =>
      api<{ grabId: string; reportId: string }>("/download-clients/adoption/apply", {
        method: "POST",
        body: JSON.stringify({ reportId }),
      }),
    onSuccess: async () => {
      preview.reset();
      setObservationId("");
      setSelectedTarget("");
      clearHandoff();
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["download-adoption-choices"] }),
        qc.invalidateQueries({ queryKey: ["download-adoption-readiness"] }),
        qc.invalidateQueries({ queryKey: ["migration-takeover"] }),
        qc.invalidateQueries({ queryKey: ["migration-reports"] }),
      ]);
    },
  });
  const busy = preview.isPending || apply.isPending;
  const readinessJobs = readiness.data?.jobs ?? [];
  const resetReview = () => {
    preview.reset();
    apply.reset();
  };
  const refresh = () => {
    resetReview();
    void choices.refetch();
    void readiness.refetch();
  };
  const openMappingWorkflow = (key: string) => {
    resetReview();
    setDraftQuery("");
    setQuery("");
    setObservationId("");
    setSelectedTarget("");
    setHandoffKey(key);
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      url.searchParams.set("adoptionObservation", key);
      replaceUrl(url);
    }
  };
  const search = (event: FormEvent) => {
    event.preventDefault();
    resetReview();
    setObservationId("");
    setSelectedTarget("");
    const hadHandoff = Boolean(handoffKey);
    clearHandoff();
    const next = draftQuery.trim();
    if (next === query) {
      if (!hadHandoff) void choices.refetch();
    } else setQuery(next);
  };
  return (
    <Panel
      title={t("downloadAdoptionPanel.adoptAnExistingDownload")}
      description={t("downloadAdoptionPanel.connectOneObservedDonorDownload")}
    >
      <div className="grid gap-4">
        <p className="text-ui text-ink-2">{t("downloadAdoptionPanel.adoptionRecordsOwnershipInMediarr")}</p>
        {readiness.isPending ? (
          <p role="status" className="text-ui">{t("downloadAdoptionPanel.loadingDownloadAdoptionReadiness")}</p>
        ) : readiness.isError ? (
          <div className="grid gap-2">
            <p role="alert" className="text-ui text-danger">{t("downloadAdoptionPanel.downloadAdoptionReadinessCouldNot", { message: readiness.error.message })}
            </p>
            <Button disabled={readiness.isFetching} onClick={() => void readiness.refetch()}>{t("downloadAdoptionPanel.retryReadiness")}</Button>
          </div>
        ) : readiness.data ? (
          <section
            aria-labelledby="adoption-readiness-title"
            className="grid gap-2 border-l-2 border-info pl-3"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 id="adoption-readiness-title" className="text-ui font-semibold">{t("downloadAdoptionPanel.downloadAdoptionReadiness")}</h3>
              <span className="text-meta text-ink-2">{t("downloadAdoptionPanel.assessed", { formatDateTime: formatDateTime(readiness.data.assessedAt) })}
              </span>
            </div>
            <p className="text-meta text-ink-2">{t("downloadAdoptionPanel.readinessNotice")}</p>
            <div className="grid gap-1 text-meta text-ink-2 sm:grid-cols-2 lg:grid-cols-3">
              <span>{t("downloadAdoptionPanel.clients", { clients: readiness.data.totals.clients })}</span>
              <span>{t("downloadAdoptionPanel.observedJobs", { observedJobs: readiness.data.totals.observedJobs })}</span>
              <span>{t("downloadAdoptionPanel.mediarrOwnedJobs", { mediarrOwnedJobs: readiness.data.totals.mediarrOwnedJobs })}</span>
              <span>{t("downloadAdoptionPanel.readyForMapping", { readyForMappingJobs: readiness.data.totals.readyForMappingJobs })}</span>
              <span>{t("downloadAdoptionPanel.blockedJobs", { blockedJobs: readiness.data.totals.blockedJobs })}</span>
              <span>{t("downloadAdoptionPanel.blockedClients", { blockedClients: readiness.data.totals.blockedClients })}</span>
            </div>
            {readiness.data.truncated ? (
              <p className="text-meta text-warning">{t("downloadAdoptionPanel.onlyTheFirstClientsAre", { clientLimit: readiness.data.clientLimit })}</p>
            ) : null}
            {readinessJobs.length > 0 ? (
              <div className="grid gap-2 border-t border-ink-3 pt-2">
                <h4 className="text-meta font-semibold">{t("downloadAdoptionPanel.perJobRecoveryDiagnostics")}</h4>
                {readinessJobs.map((job) => (
                  <div
                    key={job.observationId}
                    className="grid gap-1 rounded-control border border-ink-3 p-2 text-meta"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        <StateChip tone={job.readiness === "blocked" ? "warning" : "info"}>
                          {t(ADOPTION_STATE_LABEL[job.readiness])}
                        </StateChip>{t("downloadAdoptionPanel.observed", { formatDateTime: formatDateTime(job.observedAt) })}
                      </span>
                      {job.readiness === "ready" ? (
                        <Button
                          type="button"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => openMappingWorkflow(job.observationId)}
                        >{t("downloadAdoptionPanel.openMappingWorkflow")}</Button>
                      ) : null}
                    </div>
                    {job.blockerCodes.length > 0 ? (
                      <p className="text-ink-2">{t("downloadAdoptionPanel.blockers", { blockerCodes: job.blockerCodes.join(", ") })}</p>
                    ) : null}
                    <p className="text-ink-2">{t(ADOPTION_GUIDANCE[job.readiness])}</p>
                  </div>
                ))}
                {readiness.data.jobsTruncated ? (
                  <p className="text-meta text-warning">{t("downloadAdoptionPanel.onlyTheFirstJobDiagnostics", { jobLimit: readiness.data.jobLimit })}</p>
                ) : null}
              </div>
            ) : null}
            {readiness.data.clients.map((client) => (
              <details key={client.clientId} className="text-meta">
                <summary className="cursor-pointer">{t("downloadAdoptionPanel.clientReadyBlocked", { slice: client.clientId.slice(0, 12), kind: statusLabel(client.kind), healthState: statusLabel(client.healthState), readyForMappingJobs: client.readyForMappingJobs, blockedJobs: client.blockedJobs })}</summary>
                {client.blockers.length > 0 ? (
                  <ul className="mt-1 grid gap-1 pl-4 text-ink-2">
                    {client.blockers.map((blocker) => (
                      <li key={blocker.code}>
                        <span className="font-mono text-meta">{statusLabel(blocker.code)}</span> (
                        {blocker.count}): {blocker.message}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-1 pl-4 text-ink-2">{t("downloadAdoptionPanel.noBlockers")}</p>
                )}
              </details>
            ))}
          </section>
        ) : null}
        <form onSubmit={search} className="flex flex-wrap items-end gap-2">
          <div className="min-w-0 flex-1">
            <FormField label={t("downloadAdoptionPanel.findByTitle")} htmlFor="adoption-query">
              <TextInput
                id="adoption-query"
                type="search"
                value={draftQuery}
                maxLength={100}
                disabled={busy}
                onChange={(event) => setDraftQuery(event.target.value)}
                placeholder={t("downloadAdoptionPanel.movieOrEpisodeTitle")}
              />
            </FormField>
          </div>
          <Button type="submit" disabled={busy || choices.isFetching}>{t("downloadAdoptionPanel.findChoices")}</Button>
          <Button
            type="button"
            variant="ghost"
            disabled={busy || choices.isFetching}
            onClick={refresh}
          >{t("downloadAdoptionPanel.refresh")}</Button>
        </form>
        {choices.isPending ? (
          <p role="status" className="text-ui">{t("downloadAdoptionPanel.loadingObservedDownloadsAndEligible")}</p>
        ) : choices.isError ? (
          <div>
            <p role="alert" className="text-ui text-danger">{t("downloadAdoptionPanel.adoptionChoicesCouldNotBe", { message: choices.error.message })}
            </p>
            <Button disabled={choices.isFetching} onClick={refresh}>{t("downloadAdoptionPanel.retry")}</Button>
          </div>
        ) : choices.data ? (
          <>
            <p className="text-meta text-ink-2">
              {t("downloadAdoptionPanel.upToTargetsPerDomain", { notice: t("downloadAdoptionPanel.choicesNotice"), limitPerDomain: choices.data.limitPerDomain })}</p>
            <div className="grid min-w-0 gap-4 md:grid-cols-2">
              <div className="min-w-0">
                <FormField label={t("downloadAdoptionPanel.observedDownload")} htmlFor="adoption-observation">
                  <SelectInput
                    id="adoption-observation"
                    value={observation ? observationId : ""}
                    disabled={busy || choices.isFetching}
                    onChange={(event) => {
                      setObservationId(event.target.value);
                      clearHandoff();
                      resetReview();
                    }}
                  >
                    <option value="">{t("downloadAdoptionPanel.selectADownload")}</option>
                    {choices.data.observations.map((item) => (
                      <option key={item.observationId} value={item.observationId}>
                        {item.title} · {item.clientName} · {statusLabel(item.state)}
                      </option>
                    ))}
                  </SelectInput>
                </FormField>
                {choices.data.observations.length === 0 ? (
                  <p className="mt-2 text-meta text-ink-2">{t("downloadAdoptionPanel.noEligibleObservedDownloadsRefresh", { value: query ? t("downloadAdoptionPanel.matchThisTitle") : t("downloadAdoptionPanel.areAvailable") })}</p>
                ) : null}
                {observation ? (
                  <div className="mt-2 grid gap-1 text-meta text-ink-2">
                    <span>
                      <StateChip tone="info">{observation.ownership}</StateChip>{t("downloadAdoptionPanel.observed", { formatDateTime: formatDateTime(observation.observedAt) })}
                    </span>
                    <span className="break-all">
                      {observation.contentPath ?? t("downloadAdoptionPanel.contentPathUnavailable")}
                    </span>
                    <span className="break-all text-meta">{t("downloadAdoptionPanel.clientJob", { externalId: observation.externalId })}
                    </span>
                  </div>
                ) : null}
              </div>
              <div className="min-w-0">
                <FormField label={t("downloadAdoptionPanel.exactDestinationRepresentation")} htmlFor="adoption-target">
                  <SelectInput
                    id="adoption-target"
                    value={target ? selectedTarget : ""}
                    disabled={busy || choices.isFetching}
                    onChange={(event) => {
                      setSelectedTarget(event.target.value);
                      resetReview();
                    }}
                  >
                    <option value="">{t("downloadAdoptionPanel.selectARepresentation")}</option>
                    {choices.data.targets.map((item) => (
                      <option key={targetKey(item)} value={targetKey(item)}>
                        {item.title} · {item.slotKey}
                      </option>
                    ))}
                  </SelectInput>
                </FormField>
                {choices.data.targets.length === 0 ? (
                  <p className="mt-2 text-meta text-ink-2">{t("downloadAdoptionPanel.noEmptyMonitoredRepresentationsReview", { value: query ? t("downloadAdoptionPanel.matchThisTitle") : t("downloadAdoptionPanel.areAvailable") })}</p>
                ) : null}
                {target ? (
                  <p className="mt-2 break-all text-meta text-ink-2">
                    {target.resourceRef}
                  </p>
                ) : null}
              </div>
            </div>
            <div>
              <Button
                disabled={busy || choices.isFetching || !observation || !target}
                onClick={() => {
                  if (observation && target) {
                    apply.reset();
                    preview.mutate({
                      observationId: observation.observationId,
                      clientId: observation.clientId,
                      externalId: observation.externalId,
                      resourceRef: target.resourceRef,
                      representationSlotId: target.representationSlotId,
                    });
                  }
                }}
              >
                {preview.isPending ? t("downloadAdoptionPanel.checkingMapping") : t("downloadAdoptionPanel.previewAdoption")}
              </Button>
            </div>
          </>
        ) : null}
        {preview.data ? (
          <section
            aria-labelledby="adoption-review-title"
            className="grid gap-3 border-l-2 border-info pl-3"
          >
            <h3 id="adoption-review-title" className="text-ui font-semibold">{t("downloadAdoptionPanel.reviewTheExactMapping")}</h3>
            <dl className="grid gap-2 text-meta sm:grid-cols-[auto_minmax(0,1fr)]">
              <dt className="text-ink-2">{t("downloadAdoptionPanel.observedRelease")}</dt>
              <dd className="break-words">{preview.data.mapping.releaseTitle}</dd>
              <dt className="text-ink-2">{t("downloadAdoptionPanel.libraryItem")}</dt>
              <dd className="break-words">
                {preview.data.mapping.title} · {preview.data.mapping.slot}
              </dd>
              <dt className="text-ink-2">{t("downloadAdoptionPanel.sourceContent")}</dt>
              <dd className="break-all">{preview.data.mapping.contentPath ?? t("downloadAdoptionPanel.unavailable")}</dd>
              <dt className="text-ink-2">{t("downloadAdoptionPanel.destinationRoot")}</dt>
              <dd className="break-all">{preview.data.mapping.destinationRoot}</dd>
            </dl>
            <p className="text-meta text-ink-2">{preview.data.effect}</p>
            <p className="text-meta text-ink-2">{t("downloadAdoptionPanel.validUntilTheServerVerifies", { formatDateTime: formatDateTime(preview.data.expiresAt) })}</p>
            <div>
              <Button
                variant="primary"
                disabled={busy || choices.isFetching}
                onClick={() => {
                  if (preview.data) apply.mutate(preview.data.reportId);
                }}
              >
                {apply.isPending ? t("downloadAdoptionPanel.registeringOwnership") : t("downloadAdoptionPanel.confirmThisAdoption")}
              </Button>
            </div>
          </section>
        ) : null}
        {preview.error || apply.error ? (
          <p role="alert" className="text-ui text-danger">
            {t("downloadAdoptionPanel.refreshTheChoicesAndPreview", { message: (preview.error ?? apply.error)?.message })}</p>
        ) : null}
        {apply.isSuccess ? (
          <p role="status" className="text-ui text-success">{t("downloadAdoptionPanel.ownershipRegisteredThisActionDid")}</p>
        ) : null}
        <DownloadAdoptionBatch />
      </div>
    </Panel>
  );
}
