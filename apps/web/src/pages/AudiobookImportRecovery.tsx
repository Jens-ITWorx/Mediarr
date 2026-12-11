import { useEffect, useRef, useState } from "react";
import { formatDateTime } from "../lib/format.js";
import { Link } from "@tanstack/react-router";
import { UiIcon } from "../components/UiIcon.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiRequestError, api } from "../lib/api.js";
import {
  audiobookImportRecoveryAccessMessage,
  audiobookChapterRecoveryMessage,
  isAudiobookImportUuid,
  isAudiobookImportFulfillmentRecoverable,
  parseAudiobookImportRecoveryList,
  parseAudiobookImportRecoveryAcknowledgement,
  sameAudiobookImportFulfillmentSnapshot,
  type AudiobookImportFulfillment,
  type AudiobookImportRecoveryAccess,
  type AudiobookImportRecoveryAcknowledgement,
} from "../lib/audiobook-import-recovery.js";
import { Button } from "../components/ui/index.js";
import { t } from "../i18n/messages.js";
import { statusLabel } from "../lib/status-catalog.js";

export interface AudiobookImportRecoveryContextRef {
  current: {
    access: AudiobookImportRecoveryAccess;
    refreshAccess: () => Promise<AudiobookImportRecoveryAccess>;
  };
}

export function recoveryFailureMessage(error: Error): string {
  if (error instanceof ApiRequestError && error.status === 409) {
    const chapterMessage = audiobookChapterRecoveryMessage(error.apiError.details);
    if (chapterMessage) return chapterMessage;
    return t("audiobookImportRecovery.recoveryCouldNotCompleteBecause");
  }
  if (error instanceof ApiRequestError && error.status === 403) {
    return t("audiobookImportRecovery.theServerDeniedMetadataRecovery");
  }
  if (error instanceof ApiRequestError && error.status === 503) {
    return t("audiobookImportRecovery.theServerRefusedRecoveryUnder");
  }
  if (error.cause === "AUDIOBOOK_IMPORT_ACK_INVALID") {
    return t("audiobookImportRecovery.theServerReturnedAnInvalid");
  }
  return t("audiobookImportRecovery.metadataRecoveryDidNotComplete");
}

export function AudiobookImportRecovery({
  editionId,
  contextRef,
}: {
  editionId: string;
  contextRef: AudiobookImportRecoveryContextRef;
}) {
  const qc = useQueryClient();
  const [review, setReview] = useState<{
    fulfillment: AudiobookImportFulfillment;
    actorId: string | null;
  } | null>(null);
  const [confirmedPlanId, setConfirmedPlanId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "success" | "error"; message: string } | null>(null);
  const submitLocked = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const refreshAccessRef = useRef(contextRef.current.refreshAccess);
  refreshAccessRef.current = contextRef.current.refreshAccess;

  const fulfillments = useQuery({
    queryKey: ["audiobook-import-fulfillments", editionId],
    queryFn: async () =>
      parseAudiobookImportRecoveryList(
        await api<unknown>(`/audiobooks/${editionId}/import-fulfillments`)
      ),
    enabled: isAudiobookImportUuid(editionId),
    staleTime: 15_000,
    retry: false,
  });
  const queryReady = fulfillments.isSuccess && !fulfillments.isError && !fulfillments.isFetching;
  const rows = fulfillments.data?.fulfillments ?? [];
  const reviewOnlyRecords = fulfillments.data?.reviewOnlyRecords ?? [];
  const access = contextRef.current.access;
  const accessMessage = audiobookImportRecoveryAccessMessage(access, {
    editionId,
    actorId: access.actorId,
  });
  const accessAllowed = accessMessage === null;

  const refreshRelatedQueries = async () => {
    const invalidations = await Promise.allSettled([
      qc.invalidateQueries(
        { queryKey: ["audiobook", editionId], exact: true },
        { throwOnError: true }
      ),
      qc.invalidateQueries(
        { queryKey: ["audiobook-reps", editionId], exact: true },
        { throwOnError: true }
      ),
      qc.invalidateQueries({ queryKey: ["audiobooks"] }, { throwOnError: true }),
      qc.invalidateQueries({ queryKey: ["wanted"] }, { throwOnError: true }),
    ]);
    const list = await fulfillments.refetch();
    return (
      list.isSuccess &&
      !list.isError &&
      !list.isFetching &&
      invalidations.every((result) => result.status === "fulfilled")
    );
  };

  const recover = useMutation<
    { planId: string; acknowledgement: AudiobookImportRecoveryAcknowledgement },
    Error,
    { reviewed: AudiobookImportFulfillment; actorId: string }
  >({
    retry: false,
    mutationFn: async ({ reviewed, actorId }) => {
      if (!mounted.current) throw new Error(t("audiobookImportRecovery.theReviewedEditionIsNo"));
      const liveAccess = await refreshAccessRef.current();
      const denial = audiobookImportRecoveryAccessMessage(liveAccess, { editionId, actorId });
      if (denial) throw new Error(denial);
      if (!mounted.current) throw new Error(t("audiobookImportRecovery.theReviewedEditionIsNo"));

      const freshList = await fulfillments.refetch();
      if (!freshList.isSuccess || freshList.isError || freshList.isFetching || !freshList.data) {
        throw new Error(t("audiobookImportRecovery.recoveryRecordsCouldNotBe"));
      }
      const current = freshList.data.fulfillments.find((item) => item.planId === reviewed.planId);
      if (
        !current ||
        !isAudiobookImportFulfillmentRecoverable(current) ||
        !sameAudiobookImportFulfillmentSnapshot(reviewed, current)
      ) {
        throw new Error(
          t("audiobookImportRecovery.theRecoveryRecordChangedAfter")
        );
      }

      const currentAccess = contextRef.current.access;
      const currentDenial = audiobookImportRecoveryAccessMessage(currentAccess, {
        editionId,
        actorId,
      });
      if (currentDenial) throw new Error(currentDenial);
      if (!mounted.current) throw new Error(t("audiobookImportRecovery.theReviewedEditionIsNo"));

      const response = await api<unknown>(
        `/audiobooks/${editionId}/import-fulfillments/${reviewed.planId}/recover`,
        { method: "POST", body: JSON.stringify({}) }
      );
      const acknowledgement = parseAudiobookImportRecoveryAcknowledgement(response, reviewed);
      if (!acknowledgement) {
        throw new Error(t("audiobookImportRecovery.theServerReturnedAnInvalid2"), { cause: "AUDIOBOOK_IMPORT_ACK_INVALID" });
      }
      return { planId: reviewed.planId, acknowledgement };
    },
    onSuccess: async ({ planId, acknowledgement }) => {
      if (!mounted.current) return;
      setReview(null);
      setConfirmedPlanId(null);
      const refreshed = await refreshRelatedQueries();
      if (!mounted.current) return;
      setNotice({
        kind: refreshed ? "success" : "error",
        message: refreshed
          ? (Boolean(acknowledgement.files.length === 1) ? t("audiobookImportRecovery.completedForRecordedFileImport", { value: acknowledgement.purpose === "generated-m4b" ? t("audiobookImportRecovery.generatedM4bMetadataRecovery") : t("audiobookImportRecovery.metadataRecovery"), length: acknowledgement.files.length, slice: planId.slice(0, 8), slice2: acknowledgement.representationId.slice(0, 8) }) : t("audiobookImportRecovery.completedForRecordedFilesImport", { value: acknowledgement.purpose === "generated-m4b" ? t("audiobookImportRecovery.generatedM4bMetadataRecovery") : t("audiobookImportRecovery.metadataRecovery"), length: acknowledgement.files.length, slice: planId.slice(0, 8), slice2: acknowledgement.representationId.slice(0, 8) }))
          : t("audiobookImportRecovery.theServerConfirmedRecoveryBut"),
      });
    },
    onError: async (error) => {
      if (!mounted.current) return;
      setConfirmedPlanId(null);
      const refreshed = await refreshRelatedQueries();
      if (!mounted.current) return;
      setNotice({
        kind: "error",
        message: refreshed
          ? recoveryFailureMessage(error)
          : t("audiobookImportRecovery.currentRecordsCouldNotBe", { recoveryFailureMessage: recoveryFailureMessage(error) }),
      });
    },
    onSettled: () => {
      submitLocked.current = false;
    },
  });

  const retryList = () => void fulfillments.refetch();
  const hasRows = rows.length > 0;

  return (
    <section
      className="mt-5 border-y border-rule py-3"
      aria-labelledby="audiobook-import-recovery-title"
    >
      <div className="mb-2 flex flex-wrap items-start justify-between gap-3 border-b border-rule pb-2">
        <div>
          <h2 id="audiobook-import-recovery-title" className="text-body font-semibold">{t("audiobookImportRecovery.finishImportedMetadata")}</h2>
          <p className="mt-1 max-w-3xl text-meta text-ink-2">{t("audiobookImportRecovery.aCompletedFileJournalMeans")}</p>
        </div>
        {fulfillments.isError && (
          <Button variant="secondary" onClick={retryList} disabled={fulfillments.isFetching}>
            {fulfillments.isFetching ? t("audiobookImportRecovery.refreshing") : t("audiobookImportRecovery.retryRecords")}
          </Button>
        )}
      </div>

      {fulfillments.isPending && (
        <p role="status" className="py-2 text-meta text-ink-2">{t("audiobookImportRecovery.loadingImportRecoveryRecords")}</p>
      )}
      {fulfillments.isError && (
        <p
          role="alert"
          className="border-l-2 border-danger bg-danger/5 px-3 py-2 text-meta text-danger"
        >{t("audiobookImportRecovery.importRecoveryRecordsCouldNot")}</p>
      )}
      {accessMessage && (
        <p
          role="status"
          className="mt-2 border-l-2 border-warning bg-warning/5 px-3 py-2 text-meta text-ink-2"
        >
          {accessMessage}
        </p>
      )}
      {notice && (
        <p
          role={notice.kind === "error" ? "alert" : "status"}
          className={`mt-2 border-l-2 px-3 py-2 text-meta ${notice.kind === "error" ? "border-danger bg-danger/5 text-danger" : "border-info bg-info/5 text-ink-2"}`}
        >
          {notice.message}
        </p>
      )}

      {!fulfillments.isPending &&
        !hasRows &&
        !reviewOnlyRecords.length &&
        !fulfillments.isError && (
          <p className="py-2 text-meta text-ink-3">{t("audiobookImportRecovery.noImportMetadataRecoveryRecords")}</p>
        )}

      {reviewOnlyRecords.length > 0 && (
        <ul
          aria-label={t("audiobookImportRecovery.audiobookRecordsRequiringReview")}
          className="mt-3 divide-y divide-rule text-meta text-ink-2"
        >
          {reviewOnlyRecords.map((row, index) => (
            <li key={row.planId ?? `unavailable-${index}`} className="py-2">
              <span className="">
                {row.planId ? t("audiobookImportRecovery.import", { slice: row.planId.slice(0, 8) }) : t("audiobookImportRecovery.retainedRecord")}
              </span>
              {" · "}
              {row.reason === "unsupported-purpose"
                ? t("audiobookImportRecovery.unsupportedRetainedPurpose")
                : row.reason === "evidence-budget-exceeded"
                  ? t("audiobookImportRecovery.evidenceExceedsReviewLimits")
                  : t("audiobookImportRecovery.evidenceUnavailable")}
            </li>
          ))}
        </ul>
      )}
      {fulfillments.data?.truncated && (
        <p role="status" className="mt-2 text-meta text-ink-2">{t("audiobookImportRecovery.moreRetainedRecordsExist")}</p>
      )}
      {(reviewOnlyRecords.length > 0 || fulfillments.data?.truncated) && (
        <Link
          to="/operations"
          className="mt-2 inline-flex items-center gap-1 text-meta text-ink-2 underline"
        >
          <UiIcon name="north_east" className="text-meta" />{t("audiobookImportRecovery.operations")}</Link>
      )}

      {hasRows && (
        <ul className="divide-y divide-rule" aria-label={t("audiobookImportRecovery.audiobookImportRecoveryRecords")}>
          {rows.map((row) => {
            const recoverable = isAudiobookImportFulfillmentRecoverable(row);
            const sameReview =
              review?.fulfillment.planId === row.planId &&
              sameAudiobookImportFulfillmentSnapshot(review.fulfillment, row);
            const reviewing = sameReview && recoverable;
            const reviewChanged = review?.fulfillment.planId === row.planId && !sameReview;
            const reviewActorCurrent =
              !!review &&
              audiobookImportRecoveryAccessMessage(access, {
                editionId,
                actorId: review.actorId,
              }) === null;
            const confirmed = sameReview && confirmedPlanId === row.planId && reviewActorCurrent;
            const controlsFrozen = recover.isPending || !queryReady;
            return (
              <li key={row.planId} className="py-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="text-meta text-ink">
                      {(Boolean(row.partCount === 1) ? t("audiobookImportRecovery.audioPart", { value: row.purpose === "generated-m4b" ? t("audiobookImportRecovery.generatedM4b") : t("audiobookImportRecovery.import2"), slice: row.planId.slice(0, 8), partCount: row.partCount }) : t("audiobookImportRecovery.audioParts", { value: row.purpose === "generated-m4b" ? t("audiobookImportRecovery.generatedM4b") : t("audiobookImportRecovery.import2"), slice: row.planId.slice(0, 8), partCount: row.partCount }))}
                    </h3>
                    <p className="mt-1 text-meta text-ink-3">{t("audiobookImportRecovery.createdJournalMetadata", { value: formatDateTime(row.createdAt), journalStatus: statusLabel(row.journalStatus), status: statusLabel(row.status) })}
                    </p>
                    <ul className="mt-2 grid gap-1 text-meta text-ink-2">
                      {row.files.map((file) => (
                        <li key={file} className="break-all">
                          {file}
                        </li>
                      ))}
                    </ul>
                    {row.purpose === "generated-m4b" && (
                      <div className="mt-2 text-meta text-ink-2">
                        <p>{t("audiobookImportRecovery.sourcePolicySourceCatalog", { value: row.generation.sourcePolicy === "retain" ? t("audiobookImportRecovery.retainOriginals") : t("audiobookImportRecovery.recycle"), sourceRepresentation: row.generation.sourceRepresentation })}
                        </p>
                        <p className="mt-1">{t("audiobookImportRecovery.recordedSourceStateNotRecorded", { notRecordedCount: row.generation.notRecordedCount, plannedCount: row.generation.plannedCount, recycledCount: row.generation.recycledCount, restoredCount: row.generation.restoredCount, purgedCount: row.generation.purgedCount, uncertainCount: row.generation.uncertainCount })}</p>
                        {row.generation.sourcePolicy === "recycle" && (
                          <Link
                            to="/operations"
                            className="mt-1 inline-flex items-center gap-1 underline"
                          >
                            <UiIcon name="north_east" className="text-meta" />{t("audiobookImportRecovery.operations")}</Link>
                        )}
                      </div>
                    )}
                    {reviewChanged && (
                      <p role="status" className="mt-2 text-meta text-warning">{t("audiobookImportRecovery.recoveryRecordChangedReviewCurrent")}</p>
                    )}
                  </div>
                  {recoverable ? (
                    <Button
                      variant="secondary"
                      aria-expanded={reviewing}
                      aria-controls={`audiobook-import-review-${row.planId}`}
                      disabled={controlsFrozen}
                      onClick={() => {
                        setNotice(null);
                        setConfirmedPlanId(null);
                        setReview(
                          reviewing
                            ? null
                            : {
                                fulfillment: structuredClone(row),
                                actorId:
                                  accessAllowed && isAudiobookImportUuid(access.actorId)
                                    ? access.actorId
                                    : null,
                              }
                        );
                      }}
                    >
                      {reviewing ? t("audiobookImportRecovery.closeReview") : t("audiobookImportRecovery.reviewRecovery")}
                    </Button>
                  ) : (
                    <span className="shrink-0 text-label uppercase tracking-label text-ink-3">
                      {row.status === "completed"
                        ? t("audiobookImportRecovery.metadataLinked")
                        : t("audiobookImportRecovery.journalNoRecoveryAction", { journalStatus: statusLabel(row.journalStatus) })}
                    </span>
                  )}
                </div>

                {reviewing && (
                  <div
                    id={`audiobook-import-review-${row.planId}`}
                    className="mt-3 border-l-2 border-info bg-raised p-3"
                  >
                    <p className="text-meta text-ink">{t("audiobookImportRecovery.reviewTheRecordedFilesBefore")}</p>
                    <label className="mt-3 flex items-start gap-2 text-meta text-ink-2">
                      <input
                        type="checkbox"
                        checked={confirmed}
                        disabled={controlsFrozen || !reviewActorCurrent}
                        onChange={(event) =>
                          setConfirmedPlanId(event.target.checked ? row.planId : null)
                        }
                        className="mt-0.5 size-4 shrink-0 accent-accent"
                      />
                      <span>
                        {row.purpose === "generated-m4b"
                          ? t("audiobookImportRecovery.iReviewedThisRecordedM4b")
                          : (Boolean(row.partCount === 1) ? t("audiobookImportRecovery.iReviewedTheseRecordedFile", { partCount: row.partCount }) : t("audiobookImportRecovery.iReviewedTheseRecordedFiles", { partCount: row.partCount }))}
                      </span>
                    </label>
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <Button
                        variant="primary"
                        disabled={
                          !confirmed ||
                          !accessAllowed ||
                          !queryReady ||
                          recover.isPending ||
                          submitLocked.current
                        }
                        onClick={() => {
                          if (
                            !confirmed ||
                            !review ||
                            !isAudiobookImportUuid(review.actorId) ||
                            !sameReview ||
                            submitLocked.current ||
                            recover.isPending
                          )
                            return;
                          submitLocked.current = true;
                          setNotice(null);
                          recover.mutate({ reviewed: review.fulfillment, actorId: review.actorId });
                        }}
                      >
                        {recover.isPending
                          ? t("audiobookImportRecovery.verifyingAndLinking")
                          : row.purpose === "generated-m4b"
                            ? t("audiobookImportRecovery.finishGeneratedAttachment")
                            : t("audiobookImportRecovery.finishMetadataRecovery")}
                      </Button>
                      {recover.isPending && (
                        <span role="status" className="text-meta text-ink-3">{t("audiobookImportRecovery.checkingPermissionsAndTheLatest")}</span>
                      )}
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
