import { failureText } from "../lib/connection.js";
import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  isDuplicateAssessmentDecisionValid,
  type DuplicateAssessmentClassification,
  type DuplicateAssessmentReason,
  type DuplicateAssessmentCandidatesResponse,
  type DuplicateAssessmentListResponse,
  type DuplicateAssessmentHistoryResponse,
  type DuplicateAssessmentView,
  type DuplicatePairReviewView,
} from "@mediarr/contracts/requests/integrityDuplicateAssessments";
import { useSession } from "../auth.js";
import { ApiRequestError, api } from "../lib/api.js";
import { createRequestId } from "../lib/request-id.js";
import { formatBytes, formatDateTime } from "../lib/format.js";
import { pathDiff } from "../lib/path-diff.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";

const PREFIX = "/integrity/duplicate-assessments";
const KEY = ["integrity-duplicate-assessments"];
const CLASS_KEYS = {
  keep_distinct: "duplicateAssessments.keepDistinct",
  review_redundant_copy: "duplicateAssessments.possibleCopy",
  unresolved: "duplicateAssessments.unresolved",
  reopened: "duplicateAssessments.reopened",
} as const;
const REASON_KEYS = {
  declared_variant: "duplicateAssessments.declaredVariant",
  different_edition: "duplicateAssessments.differentEdition",
  different_rendition: "duplicateAssessments.differentRendition",
  different_recording_context: "duplicateAssessments.differentRecording",
  intentional_separate_copy: "duplicateAssessments.intentionalCopy",
  possible_redundant_copy: "duplicateAssessments.possibleRedundant",
  insufficient_evidence: "duplicateAssessments.insufficient",
  conflicting_evidence: "duplicateAssessments.conflicting",
  reopened: "duplicateAssessments.reopenReason",
} as const;
const classifications = Object.keys(CLASS_KEYS) as DuplicateAssessmentClassification[];
const reasons = Object.keys(REASON_KEYS) as DuplicateAssessmentReason[];
const denied = (error: unknown) =>
  error instanceof ApiRequestError && [401, 403, 404].includes(error.status);
const applicability = (assessment: DuplicateAssessmentView) =>
  t(
    assessment.assessmentApplicability === "recorded_for_this_snapshot"
      ? "duplicateAssessments.currentSnapshot"
      : assessment.assessmentApplicability === "evidence_changed"
        ? "duplicateAssessments.changedSnapshot"
        : "duplicateAssessments.unavailableSnapshot"
  );

function AssessmentHistory({ assessment, scopeKey }: { assessment: DuplicateAssessmentView; scopeKey: readonly unknown[] }) {
  const [open, setOpen] = useState(false);
  const [before, setBefore] = useState<number | null>(null);
  const history = useQuery({
    queryKey: [...scopeKey, "history", assessment.id, before],
    queryFn: () =>
      api<DuplicateAssessmentHistoryResponse>(
        `${PREFIX}/${encodeURIComponent(assessment.id)}/history?limit=25${before === null ? "" : `&beforeGeneration=${before}`}`
      ),
    enabled: open,
    retry: false,
  });
  return (
    <div className="mt-1">
      <Button variant="ghost" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {t("duplicateAssessments.history")}
      </Button>
      {open && (
        <div className="mt-1">
          {history.isPending && <p role="status">{t("duplicateAssessments.loading")}</p>}
          {history.error && <div role="alert"><p className="text-danger">{failureText(history.error)}</p><details className="mt-1 text-meta text-ink-3"><summary className="cursor-pointer">{t("pageCrash.details")}</summary><pre className="mt-1 whitespace-pre-wrap break-words">{history.error.message}</pre></details></div>}
          {!history.error && history.data && (
            <>
              <ol className="grid gap-1">
                {history.data.events.map((event) => (
                  <li key={event.id}>
                    {t("duplicateAssessments.version", { generation: event.generation })} ·{" "}
                    {t(CLASS_KEYS[event.classification])} · {t(REASON_KEYS[event.reasonCode])} ·{" "}
                    {formatDateTime(event.reviewedAt)}
                  </li>
                ))}
              </ol>
              {history.data.nextBeforeGeneration !== null && (
                <Button
                  variant="ghost"
                  onClick={() => setBefore(history.data!.nextBeforeGeneration)}
                >
                  {t("duplicateAssessments.older")}
                </Button>
              )}
              {before !== null && (
                <Button variant="ghost" onClick={() => setBefore(null)}>
                  {t("duplicateAssessments.newest")}
                </Button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * VI065: the two files side by side, with only what differs emphasised: the changed part of the
 * path, a size difference and differing owners. No keep suggestion is made here; the decision stays
 * the reviewer's and never becomes a guessed destructive choice.
 */
function ComparisonCards({ candidates }: { candidates: DuplicatePairReviewView["candidates"] }) {
  const [a, b] = candidates;
  const diff = pathDiff(a.relativePath, b.relativePath);
  const sizeDiffers = a.sizeBytes !== b.sizeBytes;
  const ownersDiffer = a.ownerKinds.join(",") !== b.ownerKinds.join(",");
  const rootDiffers = a.rootId !== b.rootId;
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      {candidates.map((candidate, index) => {
        const changed = index === 0 ? diff.removed : diff.added;
        const larger = sizeDiffers && candidate.sizeBytes === Math.max(a.sizeBytes, b.sizeBytes);
        return (
          <article key={candidate.assetId} className="min-w-0 rounded-control border border-rule bg-raised p-2">
            <p className="break-all text-ink-2">
              {diff.prefix}
              {changed ? <strong className="font-semibold text-ink">{changed}</strong> : null}
              {diff.suffix}
            </p>
            <dl className="mt-1.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-ink-3">
              <dt>{t("duplicateAssessments.compare.size")}</dt>
              <dd className={sizeDiffers ? `font-semibold ${larger ? "text-ink" : "text-ink-2"}` : ""}>
                {formatBytes(candidate.sizeBytes)}
              </dd>
              <dt>{t("duplicateAssessments.compare.owners")}</dt>
              <dd className={ownersDiffer ? "font-semibold text-ink" : ""}>
                {candidate.ownerKinds.join(", ") || t("duplicateAssessments.compare.noOwner")}
              </dd>
              {rootDiffers && (
                <>
                  <dt>{t("duplicateAssessments.compare.root")}</dt>
                  <dd className="break-all font-semibold text-ink">{candidate.rootId}</dd>
                </>
              )}
            </dl>
          </article>
        );
      })}
    </div>
  );
}

function PairAssessment({
  pair,
  refreshing,
  refresh,
  scopeKey,
}: {
  pair: DuplicatePairReviewView;
  refreshing: boolean;
  refresh: () => void;
  scopeKey: readonly unknown[];
}) {
  const distinct = pair.declaredConstraints.includes("distinct_declared_variant");
  const initialClass =
    pair.assessment?.current.classification ?? (distinct ? "keep_distinct" : "unresolved");
  const [classification, setClassification] =
    useState<DuplicateAssessmentClassification>(initialClass);
  const [reason, setReason] = useState<DuplicateAssessmentReason>(
    pair.assessment?.current.reasonCode ?? (distinct ? "declared_variant" : "insufficient_evidence")
  );
  const [stale, setStale] = useState(false);
  const intent = useRef<{ body: string; id: string } | null>(null);
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: async () => {
      if (refreshing || !isDuplicateAssessmentDecisionValid(classification, reason))
        throw new Error(t("duplicateAssessments.refreshFirst"));
      const body = {
        assetIds: pair.assetIds,
        evidenceRevision: pair.evidenceRevision,
        expectedGeneration: pair.assessment?.generation ?? null,
        classification,
        reasonCode: reason,
      };
      const serialized = JSON.stringify(body);
      if (intent.current?.body !== serialized)
        intent.current = { body: serialized, id: createRequestId() };
      return api<DuplicateAssessmentView>(
        pair.assessment ? `${PREFIX}/${encodeURIComponent(pair.assessment.id)}/review` : PREFIX,
        { method: "POST", body: JSON.stringify({ ...body, requestId: intent.current.id }) }
      );
    },
    onError: (error) => {
      if (error instanceof ApiRequestError && error.status === 409) setStale(true);
    },
    onSuccess: () => client.invalidateQueries({ queryKey: KEY }),
  });
  if (denied(save.error)) return <p role="alert">{save.error!.message}</p>;
  const blocked = refreshing || save.isPending || stale;
  const allowedReasons = reasons.filter((value) =>
    isDuplicateAssessmentDecisionValid(classification, value)
  );
  return (
    <fieldset
      className="rounded-control border border-rule p-3 text-xs"
      disabled={refreshing || save.isPending}
    >
      <legend className="px-1 font-semibold">{t("duplicateAssessments.pair")}</legend>
      <ComparisonCards candidates={pair.candidates} />
      {distinct && <p className="mt-1">{t("duplicateAssessments.variantProtection")}</p>}
      {pair.assessment && (
        <p className="mt-1">
          {t(CLASS_KEYS[pair.assessment.current.classification])} ·{" "}
          {applicability(pair.assessment)} · {formatDateTime(pair.assessment.current.reviewedAt)}
        </p>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        <label className="grid gap-1">
          {t("duplicateAssessments.disposition")}
          <select
            value={classification}
            onChange={(event) => {
              const next = event.target.value as DuplicateAssessmentClassification;
              setClassification(next);
              setReason(reasons.find((value) => isDuplicateAssessmentDecisionValid(next, value))!);
              save.reset();
            }}
            className="rounded-control border border-rule bg-raised p-1"
          >
            {classifications
              .filter((value) => pair.assessment || value !== "reopened")
              .map((value) => (
                <option key={value} value={value}>
                  {t(CLASS_KEYS[value])}
                </option>
              ))}
          </select>
        </label>
        <label className="grid gap-1">
          {t("duplicateAssessments.reason")}
          <select
            value={reason}
            onChange={(event) => {
              setReason(event.target.value as DuplicateAssessmentReason);
              save.reset();
            }}
            className="rounded-control border border-rule bg-raised p-1"
          >
            {allowedReasons.map((value) => (
              <option key={value} value={value}>
                {t(REASON_KEYS[value])}
              </option>
            ))}
          </select>
        </label>
        <Button variant="ghost" disabled={blocked} onClick={() => save.mutate()}>
          {save.isPending ? t("duplicateAssessments.saving") : t("duplicateAssessments.save")}
        </Button>
      </div>
      {save.error && (
        <p role="alert" className="mt-1">
          {save.error.message}
        </p>
      )}
      {save.isSuccess && <p role="status">{t("duplicateAssessments.saved")}</p>}
      {(save.error || stale) && (
        <Button variant="ghost" onClick={refresh}>
          {t("duplicateAssessments.refresh")}
        </Button>
      )}
      {pair.assessment && (
        <AssessmentHistory key={pair.assessment.id} assessment={pair.assessment} scopeKey={scopeKey} />
      )}
    </fieldset>
  );
}

/** Persisted pair notes only. Neither these decisions nor semantic matches authorize file changes. */
export function DuplicateAssessmentsPanel() {
  const session = useSession();
  const admin = session.data?.user.role === "admin";
  const scopeKey = [...KEY, session.data?.user.id ?? null, session.data?.features?.adult === true];
  const [open, setOpen] = useState(false);
  const [after, setAfter] = useState<string | null>(null);
  const client = useQueryClient();
  const pairs = useQuery({
    queryKey: [...scopeKey, "candidates"],
    queryFn: () => api<DuplicateAssessmentCandidatesResponse>(`${PREFIX}/candidates`),
    enabled: admin && open,
    retry: false,
  });
  const stored = useQuery({
    queryKey: [...scopeKey, "list", after],
    queryFn: () =>
      api<DuplicateAssessmentListResponse>(
        `${PREFIX}?limit=25${after ? `&after=${encodeURIComponent(after)}` : ""}`
      ),
    enabled: admin && open,
    retry: false,
  });
  const refresh = () => {
    void client.invalidateQueries({ queryKey: KEY });
  };
  if (!admin) return null;
  return (
    <details
      className="mt-4 rounded-control border border-rule p-3 text-sm"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-semibold">{t("duplicateAssessments.title")}</summary>
      {open && (
        <div className="mt-2 grid gap-3">
          <p className="text-xs">{t("duplicateAssessments.boundary")}</p>
          <div>
            <Button
              variant="ghost"
              disabled={pairs.isFetching || stored.isFetching}
              onClick={refresh}
            >
              {t("duplicateAssessments.refresh")}
            </Button>
          </div>
          {pairs.isPending && <p role="status">{t("duplicateAssessments.loading")}</p>}
          {pairs.error && <p role="alert">{pairs.error.message}</p>}
          {!pairs.error && pairs.data && (
            <>
              {pairs.data.pairs.length === 0 && <p>{t("duplicateAssessments.empty")}</p>}
              {pairs.data.pairs.map((pair) => (
                <PairAssessment
                  key={`${scopeKey.join(":")}:${pair.assetIds.join(":")}:${pair.evidenceRevision}:${pair.assessment?.generation ?? 0}`}
                  scopeKey={scopeKey}
                  pair={pair}
                  refreshing={pairs.isFetching}
                  refresh={refresh}
                />
              ))}
              {pairs.data.truncated && <p>{t("duplicateAssessments.truncated")}</p>}
            </>
          )}
          <h4 className="font-semibold">{t("duplicateAssessments.recorded")}</h4>
          {stored.error && <p role="alert">{stored.error.message}</p>}
          {!stored.error && stored.data && (
            <>
              {stored.data.assessments.length === 0 && <p>{t("duplicateAssessments.noHistory")}</p>}
              <ul className="grid gap-2">
                {stored.data.assessments.map((assessment) => (
                  <li key={assessment.id} className="rounded-control border border-rule p-2 text-xs">
                    {t(CLASS_KEYS[assessment.current.classification])} ·{" "}
                    {applicability(assessment)} · {formatDateTime(assessment.current.reviewedAt)}
                    <p className="break-all">{assessment.assetIds.join(" ↔ ")}</p>
                    <AssessmentHistory assessment={assessment} scopeKey={scopeKey} />
                  </li>
                ))}
              </ul>
              {stored.data.nextCursor && (
                <Button variant="ghost" onClick={() => setAfter(stored.data!.nextCursor)}>
                  {t("duplicateAssessments.next")}
                </Button>
              )}
              {after && (
                <Button variant="ghost" onClick={() => setAfter(null)}>
                  {t("duplicateAssessments.first")}
                </Button>
              )}
            </>
          )}
        </div>
      )}
    </details>
  );
}
