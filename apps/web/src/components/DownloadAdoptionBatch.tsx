import type { ApiMessageDescriptor } from "@mediarr/contracts/core";
import { applicationDisplayMessage } from "../i18n/application-message.js";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { Button, FormField, SelectInput, StateChip, type StateTone } from "./ui/index.js";
import { useReplaceUrl } from "../lib/replace-url.js";
import { t } from "../i18n/messages.js";

type ItemState =
  "proposed" | "needs_review" | "approved" | "adopted" | "failed" | "dismissed" | "released";
interface Candidate {
  resourceRef: string;
  representationSlotId: string | null;
  slotKey: string;
  title: string;
  viable: boolean;
  blocker: string | null;
}
interface BatchItem {
  id: string;
  observationId: string;
  releaseTitle: string | null;
  clientName: string | null;
  domain: "video" | "book" | "audiobook" | "music" | "unknown";
  state: ItemState;
  resourceRef: string | null;
  representationSlotId: string | null;
  slotKey: string | null;
  candidates: Candidate[];
  reasonCodes: string[];
  grabId: string | null;
  updatedAt: string;
}
interface Batch {
  id: string;
  status: "proposed" | "applying" | "done" | "cancelled";
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  truncated: boolean;
  counts: Record<ItemState, number>;
  items: BatchItem[];
  notice: string;
  noticeMessage?: ApiMessageDescriptor;
}
interface ApplyResult {
  itemId: string;
  outcome: "adopted" | "failed" | "skipped";
  grabId: string | null;
  reasonCode: string | null;
  message: string | null;
  displayMessage?: ApiMessageDescriptor;
}

const STATES: ItemState[] = [
  "proposed",
  "needs_review",
  "approved",
  "adopted",
  "failed",
  "dismissed",
  "released",
];
const STATE_LABEL: Record<ItemState, string> = {
  get proposed() { return t("downloadAdoptionBatch.ready"); },
  get needs_review() { return t("downloadAdoptionBatch.needsReview"); },
  get approved() { return t("downloadAdoptionBatch.approved"); },
  get adopted() { return t("downloadAdoptionBatch.adopted"); },
  get failed() { return t("downloadAdoptionBatch.failed"); },
  get dismissed() { return t("downloadAdoptionBatch.dismissed"); },
  get released() { return t("downloadAdoptionBatch.released"); },
};
const STATE_TONE: Record<ItemState, StateTone> = {
  proposed: "info",
  needs_review: "warning",
  approved: "info",
  adopted: "success",
  failed: "danger",
  dismissed: "neutral",
  released: "neutral",
};
const REASONS: Record<string, string> = {
  get "title-scan-budget"() { return t("downloadAdoptionBatch.titleScanBudget"); },
  get "zero-candidates"() { return t("downloadAdoptionBatch.noMonitoredLibraryItemMatches"); },
  get "multi-candidates"() { return t("downloadAdoptionBatch.severalLibraryItemsOrSlots"); },
  get "conflicting-proposal"() { return t("downloadAdoptionBatch.anotherJobInThisBatch"); },
  get "no-target"() { return t("downloadAdoptionBatch.noReviewedTargetIsRecorded"); },
  get error() { return t("downloadAdoptionBatch.theServerCouldNotRegister"); },
  get occupied() { return t("downloadAdoptionBatch.theTargetSlotAlreadyHas"); },
  get "pack-unpinned"() { return t("downloadAdoptionBatch.thePackSEpisodesCannot"); },
  get "unsupported-domain"() { return t("downloadAdoptionBatch.thisLooksLikeMusicBatch"); },
  get "book-review-required"() { return t("downloadAdoptionBatch.bookJobsAreNeverProposed"); },
  get "audiobook-review-required"() { return t("downloadAdoptionBatch.audiobookJobsAreNeverProposed"); },
  get "multi-episode-unsupported"() { return t("downloadAdoptionBatch.multiEpisodeFilesNeedThe"); },
  get stale() { return t("downloadAdoptionBatch.theClientObservationIsStale"); },
  get "already-owned"() { return t("downloadAdoptionBatch.thisJobAlreadyBelongsTo"); },
  get "competing-grab"() { return t("downloadAdoptionBatch.thisItemAlreadyHasAn"); },
  get tombstone() { return t("downloadAdoptionBatch.aDeletionTombstoneBlocksThis"); },
  get "target-unmonitored"() { return t("downloadAdoptionBatch.theTargetItsSeasonOr"); },
  get "policy-drift"() { return t("downloadAdoptionBatch.theSlotSRootOr"); },
  get "slot-mismatch"() { return t("downloadAdoptionBatch.theRepresentationDoesNotBelong"); },
  get "evidence-changed"() { return t("downloadAdoptionBatch.theJobOrTargetChanged"); },
  get "failed-or-missing-path"() { return t("downloadAdoptionBatch.theJobFailedOrReports"); },
  get expired() { return t("downloadAdoptionBatch.thisProposalExpiredProposeAgain"); },
  get concurrent() { return t("downloadAdoptionBatch.somethingChangedAtTheSame"); },
};
const reasonText = (code: string) => Object.prototype.hasOwnProperty.call(REASONS, code) ? REASONS[code]! : code;
const candidateKey = (candidate: Candidate) =>
  JSON.stringify([candidate.resourceRef, candidate.representationSlotId, candidate.slotKey]);
const initialBatchId = (): string => {
  if (typeof window === "undefined") return "";
  const id = new URLSearchParams(window.location.search).get("adoptionBatch") ?? "";
  return /^[0-9a-f-]{36}$/i.test(id) ? id : "";
};
const rememberBatch = (id: string, replaceUrl: (href: URL) => void) => {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  if (id) url.searchParams.set("adoptionBatch", id);
  else url.searchParams.delete("adoptionBatch");
  replaceUrl(url);
};

/** Batch proposal → review → apply → release for existing client jobs (ledger #219). */
export function DownloadAdoptionBatch() {
  const qc = useQueryClient();
  const replaceUrl = useReplaceUrl();
  const [batchId, setBatchId] = useState(initialBatchId);
  const [filter, setFilter] = useState<ItemState | "all">("all");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [picks, setPicks] = useState<Record<string, string>>({});
  const [results, setResults] = useState<Record<string, ApplyResult>>({});
  const [rowMessages, setRowMessages] = useState<Record<string, string>>({});
  const batch = useQuery({
    queryKey: ["download-adoption-batch", batchId],
    enabled: Boolean(batchId),
    queryFn: () => api<Batch>(`/download-clients/adoption/batches/${batchId}`),
  });
  const refreshRelated = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: ["download-adoption-choices"] }),
      qc.invalidateQueries({ queryKey: ["download-adoption-readiness"] }),
    ]);
  const propose = useMutation({
    mutationFn: () => api<Batch>("/download-clients/adoption/batches", { method: "POST" }),
    onSuccess: (data) => {
      qc.setQueryData(["download-adoption-batch", data.id], data);
      setBatchId(data.id);
      rememberBatch(data.id, replaceUrl);
      setSelected(new Set());
      setPicks({});
      setResults({});
      setRowMessages({});
    },
  });
  const resolve = useMutation({
    mutationFn: (input: {
      itemId: string;
      body:
        | { action: "dismiss" }
        | {
            action: "select";
            resourceRef: string;
            representationSlotId: string | null;
            slotKey: string;
          };
    }) =>
      api<{ outcome: "approved" | "blocked" | "dismissed"; message: string | null; displayMessage?: ApiMessageDescriptor }>(
        `/download-clients/adoption/batches/${batchId}/items/${input.itemId}/resolve`,
        { method: "POST", body: JSON.stringify(input.body) }
      ),
    onSuccess: async (data, input) => {
      setRowMessages((current) => ({
        ...current,
        [input.itemId]:
          data.outcome === "approved"
            ? t("residual.approved_the_server_re_checked_this_candidate_892a96")
            : data.outcome === "dismissed"
              ? t("residual.dismissed_nothing_was_registered_7493d1")
              : t("residual.still_blocked_value0_639969", { value0: data.message ? applicationDisplayMessage(data.message, data.displayMessage) : t("residual.review_the_reason_0443bc") }),
      }));
      await qc.invalidateQueries({ queryKey: ["download-adoption-batch", batchId] });
    },
    onError: (error, input) =>
      setRowMessages((current) => ({ ...current, [input.itemId]: error.message })),
  });
  const apply = useMutation({
    mutationFn: (itemIds: string[] | undefined) =>
      api<{ batch: Batch; results: ApplyResult[] }>(
        `/download-clients/adoption/batches/${batchId}/apply`,
        { method: "POST", body: JSON.stringify(itemIds ? { itemIds } : {}) }
      ),
    onSuccess: async (data) => {
      qc.setQueryData(["download-adoption-batch", batchId], data.batch);
      setResults((current) => {
        const next = { ...current };
        for (const result of data.results) next[result.itemId] = result;
        return next;
      });
      setSelected(new Set());
      await refreshRelated();
    },
  });
  const release = useMutation({
    mutationFn: (input: { itemId: string; grabId: string }) =>
      api<{ grabId: string; released: true }>(
        `/download-clients/adoption/adoptions/${input.grabId}/release`,
        { method: "POST" }
      ),
    onSuccess: async (_data, input) => {
      setRowMessages((current) => ({
        ...current,
        [input.itemId]:
          t("residual.released_the_job_is_no_longer_owned_by_mediarr_the_d_f0fc24"),
      }));
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["download-adoption-batch", batchId] }),
        refreshRelated(),
      ]);
    },
    onError: (error, input) =>
      setRowMessages((current) => ({ ...current, [input.itemId]: error.message })),
  });
  const busy = propose.isPending || resolve.isPending || apply.isPending || release.isPending;
  const data = batch.data;
  const items = data?.items ?? [];
  const visible = filter === "all" ? items : items.filter((item) => item.state === filter);
  const ready = items.filter((item) => item.state === "proposed" || item.state === "approved");
  const expired = data ? Date.parse(data.expiresAt) <= Date.now() : false;
  const toggle = (id: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const label = (item: BatchItem) => item.releaseTitle ?? t("residual.observed_job_value0_7c6393", { value0: item.id.slice(0, 8) });

  return (
    <section
      aria-labelledby="adoption-batch-title"
      className="grid gap-3 border-t border-ink-3 pt-4"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 id="adoption-batch-title" className="text-ui font-semibold">{t("downloadAdoptionBatch.batchAdoption")}</h3>
        <Button
          type="button"
          variant="secondary"
          disabled={busy}
          onClick={() => {
            apply.reset();
            propose.mutate();
          }}
        >
          {propose.isPending
            ? t("downloadAdoptionBatch.proposing")
            : data
              ? t("downloadAdoptionBatch.proposeAgainFromCurrentObservations")
              : t("downloadAdoptionBatch.proposeBatchAdoption")}
        </Button>
      </div>
      <p className="text-meta text-ink-2">{t("downloadAdoptionBatch.mediarrProposesAnAdoptionOnly")}</p>
      {propose.isError ? (
        <p role="alert" className="text-ui text-danger">{t("downloadAdoptionBatch.theBatchProposalCouldNot", { message: propose.error.message })}
        </p>
      ) : null}
      {batchId && batch.isPending ? (
        <p role="status" className="text-ui">{t("downloadAdoptionBatch.loadingTheAdoptionBatch")}</p>
      ) : null}
      {batch.isError ? (
        <div className="grid gap-2">
          <p role="alert" className="text-ui text-danger">{t("downloadAdoptionBatch.theAdoptionBatchCouldNot", { message: batch.error.message })}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button disabled={batch.isFetching} onClick={() => void batch.refetch()}>{t("downloadAdoptionBatch.retryLoadingTheBatch")}</Button>
            <Button
              variant="ghost"
              onClick={() => {
                setBatchId("");
                rememberBatch("", replaceUrl);
              }}
            >{t("downloadAdoptionBatch.closeThisBatch")}</Button>
          </div>
        </div>
      ) : null}
      {data ? (
        <>
          <p className="text-meta text-ink-2">
            {t("downloadAdoptionBatch.proposedValidUntilEveryItem", { notice: applicationDisplayMessage(data.notice, data.noticeMessage), formatDateTime: formatDateTime(data.createdAt), formatDateTime2: formatDateTime(data.expiresAt) })}</p>
          {expired ? (
            <p role="status" className="text-meta text-warning">{t("downloadAdoptionBatch.thisProposalHasExpiredRefresh")}</p>
          ) : null}
          {data.truncated ? (
            <p className="text-meta text-warning">{t("downloadAdoptionBatch.onlyTheFirst100Observed")}</p>
          ) : null}
          <div role="group" aria-label={t("downloadAdoptionBatch.filterByState")} className="flex flex-wrap gap-1">
            <Button
              variant={filter === "all" ? "primary" : "ghost"}
              aria-pressed={filter === "all"}
              onClick={() => setFilter("all")}
            >{t("downloadAdoptionBatch.all", { length: items.length })}</Button>
            {STATES.map((state) => (
              <Button
                key={state}
                variant={filter === state ? "primary" : "ghost"}
                aria-pressed={filter === state}
                onClick={() => setFilter(state)}
              >
                {STATE_LABEL[state]} ({data.counts[state]})
              </Button>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="ghost"
              disabled={busy || ready.length === 0}
              onClick={() => setSelected(new Set(ready.map((item) => item.id)))}
            >{t("downloadAdoptionBatch.selectAllReady", { length: ready.length })}</Button>
            <Button
              variant="primary"
              disabled={busy || selected.size === 0 || data.status === "cancelled"}
              onClick={() => apply.mutate([...selected])}
            >
              {apply.isPending ? t("downloadAdoptionBatch.registeringOwnership") : t("downloadAdoptionBatch.applySelected", { size: selected.size })}
            </Button>
          </div>
          {apply.isError ? (
            <div className="grid gap-2">
              <p role="alert" className="text-ui text-danger">
                {t("downloadAdoptionBatch.nothingWasRegisteredForThe", { message: apply.error.message })}</p>
              <div>
                <Button
                  disabled={busy}
                  onClick={() => {
                    apply.reset();
                    propose.mutate();
                  }}
                >{t("downloadAdoptionBatch.proposeAgainAfterTheError")}</Button>
              </div>
            </div>
          ) : null}
          {apply.isSuccess ? (
            <p role="status" className="text-ui text-success">
              {t("downloadAdoptionBatch.adoptedFailedSkippedReviewAdopted", { length: apply.data.results.filter((result) => result.outcome === "adopted").length, length2: apply.data.results.filter((result) => result.outcome === "failed").length, length3: apply.data.results.filter((result) => result.outcome === "skipped").length })}</p>
          ) : null}
          {visible.length === 0 ? (
            <p className="text-meta text-ink-2">
              {items.length === 0
                ? t("downloadAdoptionBatch.noUnownedObservedJobsWere")
                : t("downloadAdoptionBatch.noItemsInThisState")}
            </p>
          ) : (
            <ul className="grid gap-2" aria-label={t("downloadAdoptionBatch.batchAdoptionItems")}>
              {visible.map((item) => {
                const title = label(item);
                const selectable = item.state === "proposed" || item.state === "approved";
                const reviewable =
                  (item.state === "needs_review" ||
                    item.state === "failed" ||
                    item.state === "proposed" ||
                    item.state === "approved") &&
                  data.status === "proposed";
                const target = item.candidates.find(
                  (candidate) =>
                    candidate.resourceRef === item.resourceRef && candidate.slotKey === item.slotKey
                );
                const pick = picks[item.id] ?? "";
                const picked = item.candidates.find(
                  (candidate) => candidateKey(candidate) === pick
                );
                const result = results[item.id];
                return (
                  <li
                    key={item.id}
                    className="grid min-w-0 gap-2 rounded-control border border-ink-3 p-2 text-meta"
                  >
                    <div className="flex min-w-0 flex-wrap items-start gap-2">
                      {selectable ? (
                        <input
                          type="checkbox"
                          className="mt-1 size-4"
                          aria-label={t("downloadAdoptionBatch.select", { title })}
                          checked={selected.has(item.id)}
                          disabled={busy}
                          onChange={() => toggle(item.id)}
                        />
                      ) : null}
                      <div className="grid min-w-0 flex-1 gap-1">
                        <span className="break-words font-medium">{title}</span>
                        <span className="text-ink-2">
                          <StateChip tone={STATE_TONE[item.state]}>
                            {STATE_LABEL[item.state]}
                          </StateChip>{" "}
                          · {item.clientName ?? t("downloadAdoptionBatch.client")} · {item.domain}
                        </span>
                        {target ? (
                          <span className="break-words text-ink-2">{t("downloadAdoptionBatch.targetSlot", { title: target.title, slotKey: target.slotKey })}
                          </span>
                        ) : null}
                        {item.reasonCodes.length > 0 ? (
                          <ul className="grid gap-0.5 pl-4 text-ink-2">
                            {item.reasonCodes.map((code) => (
                              <li key={code}>{reasonText(code)}</li>
                            ))}
                          </ul>
                        ) : null}
                      </div>
                    </div>
                    {reviewable && item.candidates.length > 0 && item.state !== "proposed" ? (
                      <div className="flex min-w-0 flex-wrap items-end gap-2">
                        <div className="min-w-0 flex-1">
                          <FormField label={t("downloadAdoptionBatch.exactTarget")} htmlFor={`adoption-pick-${item.id}`}>
                            <SelectInput
                              id={`adoption-pick-${item.id}`}
                              value={pick}
                              disabled={busy}
                              onChange={(event) =>
                                setPicks((current) => ({
                                  ...current,
                                  [item.id]: event.target.value,
                                }))
                              }
                            >
                              <option value="">{t("downloadAdoptionBatch.chooseACandidate")}</option>
                              {item.candidates.map((candidate) => (
                                <option
                                  key={candidateKey(candidate)}
                                  value={candidateKey(candidate)}
                                >
                                  {t("downloadAdoptionBatch.slot", { title: candidate.title, slotKey: candidate.slotKey, value: candidate.viable
                                    ? ""
                                    : t("residual.blocked_value0_0543ad", { value0: reasonText(candidate.blocker ?? "") }) })}
                                </option>
                              ))}
                            </SelectInput>
                          </FormField>
                        </div>
                        <Button
                          disabled={busy || !picked}
                          aria-label={t("downloadAdoptionBatch.approveTheChosenTargetFor", { title })}
                          onClick={() => {
                            if (picked)
                              resolve.mutate({
                                itemId: item.id,
                                body: {
                                  action: "select",
                                  resourceRef: picked.resourceRef,
                                  representationSlotId: picked.representationSlotId,
                                  slotKey: picked.slotKey,
                                },
                              });
                          }}
                        >{t("downloadAdoptionBatch.approveTarget")}</Button>
                      </div>
                    ) : null}
                    <div className="flex flex-wrap gap-2">
                      {reviewable ? (
                        <Button
                          variant="ghost"
                          disabled={busy}
                          aria-label={t("downloadAdoptionBatch.dismiss2", { title })}
                          onClick={() =>
                            resolve.mutate({ itemId: item.id, body: { action: "dismiss" } })
                          }
                        >{t("downloadAdoptionBatch.dismiss")}</Button>
                      ) : null}
                      {item.state === "adopted" && item.grabId ? (
                        <Button
                          variant="danger"
                          disabled={busy}
                          aria-label={t("downloadAdoptionBatch.releaseTheAdoptionOf", { title })}
                          onClick={() => release.mutate({ itemId: item.id, grabId: item.grabId! })}
                        >{t("downloadAdoptionBatch.releaseAdoption")}</Button>
                      ) : null}
                    </div>
                    {result ? (
                      <p role="status" className="text-ink-2">{t("downloadAdoptionBatch.result", { outcome: result.outcome, value: result.reasonCode ? ` — ${reasonText(result.reasonCode)}` : "" })}
                      </p>
                    ) : null}
                    {rowMessages[item.id] ? (
                      <p role="status" className="text-ink-2">
                        {rowMessages[item.id]}
                      </p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      ) : null}
    </section>
  );
}
