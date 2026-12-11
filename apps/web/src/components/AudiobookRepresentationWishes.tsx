import type { ApiMessageDescriptor } from "@mediarr/contracts/core";
import { applicationDisplayMessage, applicationReason } from "../i18n/application-message.js";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiRequestError, api } from "../lib/api.js";
import { formatBytes } from "../lib/format.js";
import { Button, SelectInput, StateChip, type StateTone } from "./ui/index.js";
import { t } from "../i18n/messages.js";

/**
 * Ledger #286 — the edition's representations with their role and status, the quality cutoff
 * against the current copy, the one wanted alternative/upgrade representation, and the reviewed
 * retirement of a superseded copy. Every mutation is server-authorized (admin, runtime mode).
 */
interface Target {
  version: 1;
  tier: "lossless" | "lossy";
  codec?: string;
}
interface Wish {
  id: string;
  purpose: "alternative" | "upgrade";
  label: string;
  status: "wanted" | "filled" | "cancelled";
  reason: string | null;
  reasonMessage?: ApiMessageDescriptor;
  representationId: string | null;
  createdAt: string;
  acquiring?: boolean;
  admission?: { kind: "alternate" } | { kind: "blocked"; code: string };
}
export interface AudiobookRepresentationPlanView {
  editionId: string;
  cutoff: {
    state: "met" | "unmet" | "unknown" | "upgrades_disabled" | "not_applicable" | "unavailable";
    reason: string;
    reasonMessage?: ApiMessageDescriptor;
    target: Target | null;
  };
  wish: Wish | null;
  history: Wish[];
  chapters?: { state: "none" | "consistent" | "needs_refresh"; reason: string; reasonMessage?: ApiMessageDescriptor };
  representations: {
    id: string;
    kind: string;
    codec: string | null;
    status: string;
    isDefault: boolean;
    source: string;
    role: "current" | "alternative" | "superseded" | "retired" | "incomplete";
    partCount: number;
  }[];
}
interface RetirementReview {
  representationId: string;
  offered: boolean;
  reason: string;
  reasonMessage?: ApiMessageDescriptor;
  replacementRepresentationId: string | null;
  superseded: boolean;
  fileCount: number;
  totalBytes: number;
  revision: string;
}

const ALTERNATIVES: { key: string; label: string; target: Target }[] = [
  {
    key: "flac",
    label: "FLAC (lossless)",
    target: { version: 1, tier: "lossless", codec: "flac" },
  },
  { key: "lossless", get label() { return t("audiobookRepresentationWishes.anyLossless"); }, target: { version: 1, tier: "lossless" } },
  { key: "aac", label: "AAC / M4B (lossy)", target: { version: 1, tier: "lossy", codec: "aac" } },
  { key: "opus", get label() { return t("audiobookRepresentationWishes.opusLossy"); }, target: { version: 1, tier: "lossy", codec: "opus" } },
  { key: "mp3", label: "MP3 (lossy)", target: { version: 1, tier: "lossy", codec: "mp3" } },
];

const CUTOFF_TONE: Record<AudiobookRepresentationPlanView["cutoff"]["state"], StateTone> = {
  met: "success",
  unmet: "wanted",
  unknown: "warning",
  upgrades_disabled: "neutral",
  not_applicable: "neutral",
  unavailable: "warning",
};
const ROLE_TONE: Record<
  AudiobookRepresentationPlanView["representations"][number]["role"],
  StateTone
> = {
  current: "success",
  alternative: "info",
  superseded: "warning",
  retired: "neutral",
  incomplete: "blocked",
};
const ADMISSION_TEXT: Record<string, string> = {
  get wish_unavailable() { return t("audiobookRepresentationWishes.theWishIsNoLonger"); },
  get wish_filled() { return t("audiobookRepresentationWishes.theWantedRepresentationWasImported"); },
  get no_current_copy() { return t("audiobookRepresentationWishes.thereIsNoCompleteCurrent"); },
  get current_incomplete() { return t("audiobookRepresentationWishes.anIncompleteRepresentationNeedsReview"); },
  get import_in_flight() { return t("audiobookRepresentationWishes.anImportForThisEdition"); },
  get job_history() { return t("audiobookRepresentationWishes.anAudiobookJobForThis"); },
};

const message = (error: unknown) =>
  error instanceof ApiRequestError ? error.message : t("residual.the_request_failed_try_again_9d81ed");

export function AudiobookRepresentationWishes({
  editionId,
  canEdit,
}: {
  editionId: string;
  canEdit: boolean;
}) {
  const qc = useQueryClient();
  const [choice, setChoice] = useState(ALTERNATIVES[0]!.key);
  const [review, setReview] = useState<RetirementReview | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const plan = useQuery({
    queryKey: ["audiobook-representation-plan", editionId],
    queryFn: () =>
      api<AudiobookRepresentationPlanView>(`/audiobooks/${editionId}/representation-plan`),
    // A failed read is shown with an explicit retry; it is neither retried automatically nor
    // kept on the 10 s poll, which would hammer a 404/denied edition indefinitely.
    retry: false,
    refetchInterval: (query) => (query.state.status === "error" ? false : 10_000),
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["audiobook-representation-plan", editionId] });
    void qc.invalidateQueries({ queryKey: ["audiobook-reps", editionId] });
  };
  const mutate = useMutation({
    mutationFn: async (
      action:
        | { kind: "alternative"; target: Target }
        | { kind: "upgrade" }
        | { kind: "cancel"; wishId: string }
        | { kind: "search"; wishId: string }
        | { kind: "review"; repId: string }
        | { kind: "retire"; repId: string; revision: string }
    ) => {
      switch (action.kind) {
        case "alternative":
          await api(`/audiobooks/${editionId}/representation-wishes`, {
            method: "POST",
            body: JSON.stringify({ purpose: "alternative", audioTarget: action.target }),
          });
          return t("audiobookRepresentationWishes.alternativeRepresentationIsWantedHunts");
        case "upgrade":
          await api(`/audiobooks/${editionId}/representation-wishes`, {
            method: "POST",
            body: JSON.stringify({ purpose: "upgrade" }),
          });
          return t("audiobookRepresentationWishes.upgradeIsWantedItWill");
        case "cancel":
          await api(`/audiobooks/${editionId}/representation-wishes/${action.wishId}/cancel`, {
            method: "POST",
          });
          return t("audiobookRepresentationWishes.theWantedRepresentationWasCancelled");
        case "search": {
          const result = await api<{ grabbed: boolean; reason: string | null }>(
            `/audiobooks/${editionId}/representation-wishes/${action.wishId}/search`,
            { method: "POST" }
          );
          return result.grabbed
            ? t("audiobookRepresentationWishes.aReleaseWasSentTo")
            : t("residual.no_release_was_grabbed_value0_1655ba", { value0: result.reason ? `: ${applicationReason(result)}` : "." });
        }
        case "review":
          setReview(
            await api<RetirementReview>(
              `/audiobooks/${editionId}/representations/${action.repId}/retirement-review`
            )
          );
          return null;
        case "retire": {
          const result = await api<{
            status: string;
            reason: string | null;
            reasonMessage?: ApiMessageDescriptor;
            filesRecycled: number;
          }>(`/audiobooks/${editionId}/representations/${action.repId}/retirement`, {
            method: "POST",
            body: JSON.stringify({ expectedRevision: action.revision }),
          });
          setReview(null);
          return result.status === "removed"
            ? t("audiobookRepresentationWishes.retiredFileSMovedTo", { filesRecycled: result.filesRecycled })
            : result.status === "plan_only"
              ? t("audiobookRepresentationWishes.safeModeTheRetirementWas")
              : t("audiobookRepresentationWishes.nothingWasChanged", { reason: result.reason ? applicationDisplayMessage(result.reason, result.reasonMessage) : t("residual.review_required_84831b") });
        }
      }
    },
    onSuccess: (text) => {
      if (text) setNotice(text);
      refresh();
    },
  });

  if (plan.isPending)
    return (
      <p role="status" className="mt-3 text-meta text-ink-3">{t("audiobookRepresentationWishes.checkingQualityCutoff")}</p>
    );
  if (plan.isError)
    return (
      <p role="alert" className="mt-3 text-meta text-danger">{t("audiobookRepresentationWishes.representationPlanCouldNotBe")}
        <Button onClick={() => void plan.refetch()}>{t("audiobookRepresentationWishes.retryRepresentationPlan")}</Button>
      </p>
    );
  const data = plan.data;
  const wish = data.wish;
  const hasCurrent = data.representations.some((rep) => rep.status === "filled");
  const busy = mutate.isPending;

  return (
    <section className="mt-5" aria-labelledby="audiobook-representation-plan-title">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2 border-b border-rule pb-2">
        <div>
          <h2 id="audiobook-representation-plan-title" className="text-title font-semibold">{t("audiobookRepresentationWishes.qualityCutoffExtraRepresentations")}</h2>
          <p className="mt-0.5 text-meta text-ink-3">{t("audiobookRepresentationWishes.anAlternativeOrUpgradeIs")}</p>
        </div>
        <StateChip tone={CUTOFF_TONE[data.cutoff.state]}>
          {data.cutoff.state === "unmet" ? t("audiobookRepresentationWishes.upgradeWanted") : data.cutoff.state.replace("_", " ")}
        </StateChip>
      </div>
      <p className="text-meta text-ink-2">{applicationDisplayMessage(data.cutoff.reason, data.cutoff.reasonMessage)}</p>
      {data.chapters?.state === "needs_refresh" && (
        <p role="status" className="mt-1 text-meta text-warning">
          {applicationDisplayMessage(data.chapters.reason, data.chapters.reasonMessage)}
        </p>
      )}

      {data.representations.length > 0 && (
        <ul
          className="mt-2 divide-y divide-rule border-y border-rule"
          aria-label={t("audiobookRepresentationWishes.representationsByRole")}
        >
          {data.representations.map((rep) => (
            <li key={rep.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span className="text-meta">
                <span className="">{rep.codec?.toUpperCase() ?? t("audiobookRepresentationWishes.unknownCodec")}</span>
                {(Boolean(rep.partCount === 1) ? t("audiobookRepresentationWishes.part", { kind: rep.kind, partCount: rep.partCount, source: rep.source, value: rep.isDefault ? t("audiobookRepresentationWishes.default") : "" }) : t("audiobookRepresentationWishes.parts", { kind: rep.kind, partCount: rep.partCount, source: rep.source, value: rep.isDefault ? t("audiobookRepresentationWishes.default") : "" }))}
              </span>
              <span className="flex items-center gap-2">
                <StateChip tone={ROLE_TONE[rep.role]}>{rep.role}</StateChip>
                {canEdit &&
                  rep.status === "filled" &&
                  data.representations.filter((r) => r.status === "filled").length > 1 && (
                    <Button
                      disabled={busy}
                      onClick={() => {
                        setNotice(null);
                        mutate.mutate({ kind: "review", repId: rep.id });
                      }}
                    >{t("audiobookRepresentationWishes.reviewRetirement")}</Button>
                  )}
              </span>
            </li>
          ))}
        </ul>
      )}

      {wish ? (
        <div className="mt-3 border-y border-rule py-3" aria-label={t("audiobookRepresentationWishes.wantedRepresentation")}>
          <p className="text-ui">
            <strong>{wish.purpose === "upgrade" ? t("audiobookRepresentationWishes.upgradeWanted2") : t("audiobookRepresentationWishes.alternativeWanted")}:</strong>{" "}
            {wish.label}
            {wish.acquiring ? t("audiobookRepresentationWishes.acquiring") : ""}
          </p>
          {wish.reason && <p className="mt-0.5 text-meta text-ink-3">{applicationDisplayMessage(wish.reason, wish.reasonMessage)}</p>}
          {wish.admission?.kind === "blocked" && (
            <p className="mt-1 text-meta text-warning">
              {ADMISSION_TEXT[wish.admission.code] ?? t("audiobookRepresentationWishes.thisWishCannotBeSearched")}
            </p>
          )}
          {canEdit && (
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                variant="primary"
                disabled={busy || wish.admission?.kind !== "alternate"}
                onClick={() => {
                  setNotice(null);
                  mutate.mutate({ kind: "search", wishId: wish.id });
                }}
              >{t("audiobookRepresentationWishes.searchNow")}</Button>
              <Button
                disabled={busy || wish.acquiring}
                onClick={() => {
                  setNotice(null);
                  mutate.mutate({ kind: "cancel", wishId: wish.id });
                }}
              >{t("audiobookRepresentationWishes.cancelWish")}</Button>
            </div>
          )}
        </div>
      ) : (
        canEdit &&
        hasCurrent && (
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <label className="grid gap-1 text-meta text-ink-3">{t("audiobookRepresentationWishes.alternativeRepresentation")}<SelectInput
                value={choice}
                onChange={(event) => setChoice(event.target.value)}
                disabled={busy}
              >
                {ALTERNATIVES.map((option) => (
                  <option key={option.key} value={option.key}>
                    {option.label}
                  </option>
                ))}
              </SelectInput>
            </label>
            <Button
              disabled={busy}
              onClick={() => {
                setNotice(null);
                const option = ALTERNATIVES.find((entry) => entry.key === choice)!;
                mutate.mutate({ kind: "alternative", target: option.target });
              }}
            >{t("audiobookRepresentationWishes.wantThisCopyToo")}</Button>
            {data.cutoff.state === "unmet" && (
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => {
                  setNotice(null);
                  mutate.mutate({ kind: "upgrade" });
                }}
              >{t("audiobookRepresentationWishes.wantUpgrade")}</Button>
            )}
          </div>
        )
      )}

      {review && (
        <div className="mt-3 border-y border-rule py-3" aria-label={t("audiobookRepresentationWishes.retirementReview")}>
          <p className="text-ui font-semibold">{t("audiobookRepresentationWishes.retireThisCopy")}</p>
          <p className="mt-0.5 text-meta text-ink-2">{applicationDisplayMessage(review.reason, review.reasonMessage)}</p>
          <p className="mt-0.5 text-meta text-ink-3">
            {t("audiobookRepresentationWishes.fileSRecycleBin", { fileCount: review.fileCount, formatBytes: formatBytes(review.totalBytes) })}</p>
          <div className="mt-2 flex gap-2">
            <Button
              variant="danger"
              disabled={busy || !review.offered || !canEdit}
              onClick={() =>
                mutate.mutate({
                  kind: "retire",
                  repId: review.representationId,
                  revision: review.revision,
                })
              }
            >{t("audiobookRepresentationWishes.retireReviewedCopy")}</Button>
            <Button disabled={busy} onClick={() => setReview(null)}>{t("audiobookRepresentationWishes.keepIt")}</Button>
          </div>
        </div>
      )}

      {mutate.isError && (
        <p role="alert" className="mt-2 text-meta text-danger">
          {message(mutate.error)}
        </p>
      )}
      {notice && (
        <p role="status" className="mt-2 text-meta text-ink-2">
          {notice}
        </p>
      )}
      {data.history.length > 0 && (
        <details className="mt-2 text-meta text-ink-3">
          <summary>{t("audiobookRepresentationWishes.earlierWishes", { length: data.history.length })}</summary>
          <ul className="mt-1">
            {data.history.map((entry) => (
              <li key={entry.id}>
                {entry.purpose} · {entry.label} · {entry.status}
                {entry.reason ? ` · ${applicationDisplayMessage(entry.reason, entry.reasonMessage)}` : ""}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
