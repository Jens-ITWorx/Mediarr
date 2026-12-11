import type { CreatorMediaRow, MediaDetailResponse } from "@mediarr/contracts/list-responses";
import { creatorPolicySummary } from "../lib/creator-policy-summary.js";
import { useState } from "react";
import { Link, useParams } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { LibraryDeletion } from "../components/LibraryDeletion.js";
import { RelatedMedia } from "../components/RelatedMedia.js";
import { formatBytes, formatDateTime } from "../lib/format.js";
import {
  Breadcrumb,
  Button,
  DetailHero,
  EmptyState,
  QueryErrorState,
  StateChip,
} from "../components/ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { confirmAction } from "../components/ConfirmHost.js";









function useEffectGate() {
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: isAdmin });
  const disabled =
    !isAdmin || observe.isPending || observe.isError || observe.data?.observe === true;
  const reason = !isAdmin
    ? t("creatorMediaDetailPage.administratorAccessIsRequiredFor")
    : observe.data?.observe
      ? t("creatorMediaDetailPage.shadowObserveIsActiveAcquisition")
      : t("creatorMediaDetailPage.runtimeEffectStateMustBe");
  return { disabled, reason, observing: observe.data?.observe === true };
}

function duration(seconds: number | null): string | null {
  if (seconds == null) return null;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return h ? `${h}h ${m}m` : m ? `${m}m ${s}s` : `${s}s`;
}

function mediaState(media: CreatorMediaRow) {
  if (media.file_asset_id) return <StateChip tone="success">{t("creatorMediaDetailPage.onDisk")}</StateChip>;
  if (media.wanted === 1) return <StateChip tone="wanted">{t("creatorMediaDetailPage.wanted")}</StateChip>;
  if (media.live_status === "is_live") return <StateChip tone="danger">{t("creatorMediaDetailPage.live")}</StateChip>;
  if (media.live_status === "is_upcoming") return <StateChip tone="info">{t("creatorMediaDetailPage.upcoming")}</StateChip>;
  return <StateChip tone="neutral">{t("creatorMediaDetailPage.discovered")}</StateChip>;
}

function failureGuidance(kind: string): string {
  if (kind === "auth-required" || kind === "age-restricted")
    return t("creatorMediaDetailPage.verifyThatThisMediaIs");
  if (kind === "deleted")
    return t("creatorMediaDetailPage.verifyThatTheOriginalMedia");
  if (kind === "rate-limited") return t("creatorMediaDetailPage.waitForTheProviderLimit");
  return t("creatorMediaDetailPage.checkExtractorHealthAndThe");
}

export function CreatorMediaDetailPage() {
  const { id } = useParams({ from: "/creator-media/$id" });
  const gate = useEffectGate();
  const qc = useQueryClient();
  const [notice, setNotice] = useState<string | null>(null);
  const detail = useQuery({
    queryKey: ["creator-media", id],
    queryFn: () => api<MediaDetailResponse>(`/creator-media/${id}`),
  });
  const acquire = useMutation({
    mutationFn: (resetFailure: boolean) =>
      api(`/creator-media/${id}/acquire`, {
        method: "POST",
        body: JSON.stringify({ resetFailure }),
      }),
    onSuccess: async () => {
      setNotice(t("residual.acquisition_queued_follow_progress_in_activity_4f9a2a"));
      await qc.invalidateQueries({ queryKey: ["creator-media", id] });
    },
    onError: (error: Error) => setNotice(error.message),
  });

  if (detail.isPending)
    return <div className="px-4 py-10 text-ink-3 md:px-5">{t("creatorMediaDetailPage.loadingCreatorMedia")}</div>;
  if (detail.isError)
    return (
      <div className="px-4 py-8 md:px-5">
        <QueryErrorState error={detail.error} onRetry={() => void detail.refetch()} code="CREATOR" />
      </div>
    );

  const media = detail.data.media;
  const activeMemberships = detail.data.memberships.filter((membership) => !membership.removed_at).length;
  const latestSnapshot = detail.data.snapshots[0] ?? null;
  return (
    <div className="px-4 pb-16 md:px-5">
      <Breadcrumb
        items={[{ label: t("creatorMediaDetailPage.creatorsWebMedia"), href: "/creators" }, { label: media.title }]}
      />
      <DetailHero
        gutter="standard"
        title={media.title}
        overview={media.description}
        meta={
          <span className="text-xs text-ink-3">
            {[
              media.provider,
              media.content_kind,
              media.language,
              duration(media.duration_seconds),
              media.published_at ? formatDateTime(media.published_at) : null,
              t("residual.total_size_value0_8ed7ce", { value0: typeof media.sizeBytes === "number" && Number.isSafeInteger(media.sizeBytes) && media.sizeBytes >= 0 ? formatBytes(media.sizeBytes) : t("seriesPage.unknown") }),
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        }
        state={mediaState(media)}
        actions={
          <div className="flex flex-wrap gap-1.5">
            {!media.file_asset_id && (
              <Button
                variant="primary"
                onClick={() => acquire.mutate(false)}
                disabled={
                  gate.disabled || acquire.isPending || detail.data.failure?.permanent === 1
                }
                title={gate.disabled ? gate.reason : undefined}
              >
                {acquire.isPending ? t("creatorMediaDetailPage.queueing") : t("creatorMediaDetailPage.acquire")}
              </Button>
            )}
            {media.file_asset_id && (
              <LibraryDeletion
                kind="creator-media"
                identityId={id}
                title={media.title}
                label={t("creatorMediaDetailPage.deleteFile")}
              />
            )}
            <Link
              to="/activity"
              className="flex min-h-11 items-center rounded-control border border-rule-strong px-3 py-2 text-meta text-ink hover:bg-interactive md:min-h-8 md:py-1.5"
            >{t("creatorMediaDetailPage.activity")}</Link>
            <a
              href={media.url}
              target="_blank"
              rel="noreferrer"
              className="flex min-h-11 items-center rounded-control border border-rule px-3 py-2 text-meta text-ink-2 hover:bg-interactive hover:text-ink md:min-h-8 md:py-1.5"
            >{t("creatorMediaDetailPage.openSource")}</a>
          </div>
        }
      />

      {detail.data.decidingPolicy ? (
        <p className="mt-4 max-w-4xl text-ui text-ink-2" data-testid="creator-policy-summary">
          <span className="font-medium text-ink">{t("creatorPolicy.label")}</span>
          {detail.data.decidingPolicy.sourceLabel
            ? ` (${t("creatorPolicy.from", { source: detail.data.decidingPolicy.sourceLabel })})`
            : ""}
          {": "}
          {creatorPolicySummary(detail.data.decidingPolicy.policy)}
        </p>
      ) : null}
      <div className="mt-4 grid gap-px border-y border-rule bg-rule sm:grid-cols-4">
        {[
          [t("ux.label.policy"), detail.data.effectivePolicy.action || t("ux.label.none")],
          [t("residual.active_sources_e29af4"), String(activeMemberships)],
          [t("ux.label.attempts"), String(detail.data.failure?.attempts ?? 0)],
          [t("ux.label.snapshots"), String(detail.data.snapshots.length)],
        ].map(([label, value]) => (
          <div key={label} className="bg-raised px-3 py-2">
            <p className="text-label uppercase tracking-label text-ink-3">{label}</p>
            <p className="mt-0.5 break-words text-title text-ink">
              {value}
            </p>
          </div>
        ))}
      </div>

      {gate.observing && (
        <p className="mt-4 border-l-2 border-warning bg-warning/5 px-3 py-2 text-meta text-warning">{t("creatorMediaDetailPage.shadowObserveIsActiveInspection")}</p>
      )}
      {notice && (
        <p role="status" className="mt-4 border-l-2 border-info bg-info/5 px-3 py-2 text-ui">
          {notice}
        </p>
      )}

      {detail.data.failure && (
        <section className="mt-5 border-y border-danger/40 bg-danger/5 py-3" aria-label={t("creatorMediaDetailPage.acquisitionFailure")}>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-body font-semibold">{t("creatorMediaDetailPage.acquisitionFailure")}</h2>
                <StateChip tone="danger">{detail.data.failure.kind}</StateChip>
                <StateChip tone={detail.data.failure.permanent === 1 ? "danger" : "warning"}>
                  {detail.data.failure.permanent === 1 ? t("creatorMediaDetailPage.permanent") : t("creatorMediaDetailPage.retryable")}
                </StateChip>
              </div>
              <p className="mt-2 break-words text-meta text-ink-2">{detail.data.failure.last_error}</p>
              <p className="mt-1 text-meta text-ink-3">{failureGuidance(detail.data.failure.kind)}</p>
            </div>
            <div className="shrink-0 text-right text-meta text-ink-3">
              <p>{t("creatorMediaDetailPage.attemptS", { attempts: detail.data.failure.attempts })}</p>
              {detail.data.failure.next_retry_at && (
                <p>{t("creatorMediaDetailPage.next", { formatDateTime: formatDateTime(detail.data.failure.next_retry_at) })}</p>
              )}
            </div>
          </div>
          <Button
            className="mt-3"
            onClick={async () => {
              if (
                (await confirmAction(
                  t("creatorMediaDetailPage.retryThisMediaAfterResolving")
                ))
              )
                acquire.mutate(true);
            }}
            disabled={gate.disabled || acquire.isPending}
          >{t("creatorMediaDetailPage.causeResolvedRetry")}</Button>
        </section>
      )}

      <div className="mt-6 grid gap-6 xl:grid-cols-[minmax(0,1.2fr)_minmax(22rem,0.8fr)]">
        <section className="min-w-0">
          <div className="mb-2 flex items-baseline justify-between gap-2 border-b border-rule pb-2">
            <div>
              <h2 className="text-title font-semibold">{t("creatorMediaDetailPage.effectiveSourcePolicy")}</h2>
              <p className="mt-0.5 text-meta text-ink-3">{t("creatorMediaDetailPage.whyThisMediaIsDiscovered")}</p>
            </div>
            <StateChip tone="info">{detail.data.effectivePolicy.action}</StateChip>
          </div>
          {detail.data.effectivePolicy.explanation.length === 0 ? (
            <EmptyState
              title={t("creatorMediaDetailPage.noActivePolicyExplanation")}
              description={t("creatorMediaDetailPage.noActiveSourceMembershipCurrently")}
            />
          ) : (
            <>
              <div className="hidden overflow-x-auto border-y border-rule md:block">
                <table className="w-full min-w-[720px] border-collapse text-meta">
                  <thead>
                    <tr className="border-b border-rule text-label uppercase tracking-label text-ink-3">
                      <th className="w-56 py-1.5 pr-3 text-left font-medium">{t("creatorMediaDetailPage.source")}</th>
                      <th className="w-36 py-1.5 pr-3 text-left font-medium">{t("creatorMediaDetailPage.action")}</th>
                      <th className="py-1.5 text-left font-medium">{t("creatorMediaDetailPage.reason")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.data.effectivePolicy.explanation.map((item) => (
                      <tr key={item.sourceId} className="border-b border-rule align-top hover:bg-interactive/30">
                        <td className="py-2 pr-3">
                          <p className="font-medium">{item.label || item.sourceKind}</p>
                          <p className="font-mono text-meta text-ink-3">{item.sourceId}</p>
                        </td>
                        <td className="py-2 pr-3">
                          <StateChip
                            tone={
                              item.action === "auto-acquire"
                                ? "success"
                                : item.action === "review"
                                  ? "warning"
                                  : "neutral"
                            }
                          >
                            {item.action}
                          </StateChip>
                        </td>
                        <td className="py-2 text-ink-2">{item.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="divide-y divide-rule border-y border-rule md:hidden">
                {detail.data.effectivePolicy.explanation.map((item) => (
                  <div key={item.sourceId} className="py-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-ui font-medium">{item.label || item.sourceKind}</p>
                        <p className="mt-1 text-meta text-ink-3">{item.reason}</p>
                      </div>
                      <StateChip
                        tone={
                          item.action === "auto-acquire"
                            ? "success"
                            : item.action === "review"
                              ? "warning"
                              : "neutral"
                        }
                      >
                        {item.action}
                      </StateChip>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </section>

        <section className="min-w-0">
          <div className="mb-2 flex items-baseline justify-between gap-2 border-b border-rule pb-2">
            <div>
              <h2 className="text-title font-semibold">{t("creatorMediaDetailPage.sourceMemberships")}</h2>
              <p className="mt-0.5 text-meta text-ink-3">{t("creatorMediaDetailPage.currentAndHistoricalSubscriptionProvenan")}</p>
            </div>
            <span className="text-meta text-ink-3">
              {t("creatorMediaDetailPage.active", { activeMemberships, length: detail.data.memberships.length })}</span>
          </div>
          {detail.data.memberships.length === 0 ? (
            <p className="border-y border-rule py-3 text-meta text-ink-3">{t("creatorMediaDetailPage.noSourceMembershipsRecorded")}</p>
          ) : (
            <div className="divide-y divide-rule border-y border-rule">
              {detail.data.memberships.map((membership) => (
                <div key={`${membership.source_id}:${membership.source_kind}`} className="py-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-ui font-medium">{membership.source_kind}</p>
                      <p className="font-mono mt-0.5 break-all text-meta text-ink-3">
                        {membership.source_id}
                      </p>
                    </div>
                    <StateChip tone={membership.removed_at ? "neutral" : "info"}>
                      {membership.removed_at ? t("creatorMediaDetailPage.removed") : t("creatorMediaDetailPage.active2")}
                    </StateChip>
                  </div>
                  <p className="mt-1 text-meta text-ink-3">{t("creatorMediaDetailPage.observed", { formatDateTime: formatDateTime(membership.observed_at), value: membership.removed_at ? t("residual.removed_value0_b32c68", { value0: formatDateTime(membership.removed_at) }) : "" })}
                  </p>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <section className="mt-6">
        <div className="mb-2 flex items-baseline justify-between gap-2 border-b border-rule pb-2">
          <div>
            <h2 className="text-title font-semibold">{t("creatorMediaDetailPage.extractionEvidence")}</h2>
            <p className="mt-0.5 text-meta text-ink-3">{t("creatorMediaDetailPage.boundedSnapshotsOfExtractorSelection")}</p>
          </div>
          <span className="text-meta text-ink-3">
            {latestSnapshot ? t("creatorMediaDetailPage.latest", { formatDateTime: formatDateTime(latestSnapshot.captured_at) }) : t("creatorMediaDetailPage.noSnapshot")}
          </span>
        </div>
        {detail.data.snapshots.length === 0 ? (
          <EmptyState
            title={t("creatorMediaDetailPage.noExtractionSnapshotYet")}
            description={t("creatorMediaDetailPage.aSnapshotIsRecordedWhen")}
          />
        ) : (
          <div className="overflow-x-auto border-y border-rule">
            <table className="w-full min-w-[760px] border-collapse text-meta">
              <thead>
                <tr className="border-b border-rule text-label uppercase tracking-label text-ink-3">
                  <th className="py-1.5 pr-3 text-left font-medium">{t("creatorMediaDetailPage.selectedFormat")}</th>
                  <th className="w-48 py-1.5 pr-3 text-left font-medium">{t("creatorMediaDetailPage.extractor")}</th>
                  <th className="w-48 py-1.5 pr-3 text-left font-medium">{t("creatorMediaDetailPage.policy")}</th>
                  <th className="w-48 py-1.5 text-right font-medium">{t("creatorMediaDetailPage.captured")}</th>
                </tr>
              </thead>
              <tbody>
                {detail.data.snapshots.slice(0, 10).map((snapshot) => (
                  <tr key={snapshot.id} className="border-b border-rule hover:bg-interactive/30">
                    <td className="py-2 pr-3">{snapshot.selected_format || t("creatorMediaDetailPage.formatNotRecorded")}</td>
                    <td className="py-2 pr-3 text-meta text-ink-2">
                      {snapshot.extractor_version || t("creatorMediaDetailPage.unknown")}
                    </td>
                    <td className="py-2 pr-3 text-meta text-ink-2">
                      {snapshot.policy_version || t("creatorMediaDetailPage.unknown")}
                    </td>
                    <td className="py-2 text-right text-meta text-ink-3">
                      {formatDateTime(snapshot.captured_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <RelatedMedia resourceRef={`creator-media:${id}`} />
    </div>
  );
}
