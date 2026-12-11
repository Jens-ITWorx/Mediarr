import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatBytes } from "../lib/format.js";
import { useDebouncedValue } from "../lib/library-list.js";
import {
  compareWinners,
  rankChanges,
  winnerReasons,
  type PreviewCandidate,
  type ReleasePreviewResponse,
} from "../lib/release-preview.js";
import { t } from "../i18n/messages.js";
import { Button, StateChip } from "./ui/index.js";
import { ResourcePicker, type PickedResource } from "./ResourcePicker.js";

function WinnerCard({ heading, winner, loading, error }: { heading: string; winner: PreviewCandidate | null; loading: boolean; error: string | null }) {
  return (
    <div className="min-w-0 rounded-panel border border-rule p-3">
      <p className="text-label uppercase tracking-label text-ink-3">{heading}</p>
      {loading ? (
        <p role="status" className="mt-1 text-meta">{t("st015.loading")}</p>
      ) : error ? (
        <p role="alert" className="mt-1 text-meta text-danger">{error}</p>
      ) : winner ? (
        <div className="mt-1 grid gap-1">
          <p className="min-w-0 break-all font-medium">{winner.title}</p>
          <p className="text-meta text-ink-2">
            {(() => {
              const why = winnerReasons(winner);
              return t("st015.why", {
                quality: why.quality,
                score: why.score,
                formats: why.formats.length ? why.formats.join(", ") : t("st015.noFormats"),
              });
            })()}
            {winner.sizeBytes ? ` · ${formatBytes(winner.sizeBytes)}` : ""}
          </p>
        </div>
      ) : (
        <p className="mt-1 text-meta text-ink-2">{t("st015.noWinner")}</p>
      )}
    </div>
  );
}

/**
 * ST015 — live preview next to the profile editor: which of a title's recent real releases would win
 * under the UNSAVED draft, next to the saved profile's winner. Nothing loads until a title is picked;
 * both evaluations run read-only on the server (no search, no grab, no stored decision).
 */
export function DraftReleasePreview({
  profileId,
  draft,
}: {
  profileId: string;
  /** the editor's unsaved profile fields, or null when nothing is being edited */
  draft: Record<string, unknown> | null;
}) {
  const [picked, setPicked] = useState<PickedResource | null>(null);
  const debouncedDraft = useDebouncedValue(draft, 600);
  const body = (profileDraft: Record<string, unknown> | null) =>
    JSON.stringify({
      profileId,
      resourceRef: picked!.resourceRef,
      recentReleases: true,
      ...(profileDraft ? { profileDraft } : {}),
    });
  const saved = useQuery({
    queryKey: ["release-preview", profileId, picked?.resourceRef, "saved"],
    queryFn: ({ signal }) => api<ReleasePreviewResponse>("/policy/release-lab", { method: "POST", body: body(null), signal }),
    enabled: picked !== null,
    staleTime: 30_000,
    retry: false,
  });
  const drafted = useQuery({
    queryKey: ["release-preview", profileId, picked?.resourceRef, "draft", JSON.stringify(debouncedDraft)],
    queryFn: ({ signal }) => api<ReleasePreviewResponse>("/policy/release-lab", { method: "POST", body: body(debouncedDraft), signal }),
    enabled: picked !== null && debouncedDraft !== null,
    staleTime: 30_000,
    retry: false,
  });
  const comparison = compareWinners(saved.data, debouncedDraft ? drafted.data : saved.data);
  const ranks = debouncedDraft ? rankChanges(saved.data, drafted.data) : [];
  const history = saved.data?.history;
  return (
    <section aria-label={t("st015.region")} className="mt-6 rounded-panel border border-rule bg-raised p-4 text-ui">
      <p className="font-medium">{t("st015.title")}</p>
      <p className="mt-1 text-meta text-ink-3">{t("st015.hint")}</p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <ResourcePicker id="st015-title" onPick={setPicked} />
        </div>
        {picked ? (
          <>
            <span className="min-w-0 break-words text-meta text-ink-2">{t("st015.picked", { title: picked.label })}</span>
            <Button variant="ghost" onClick={() => setPicked(null)}>{t("st015.clear")}</Button>
          </>
        ) : null}
      </div>
      {picked && saved.data?.assignedProfile && saved.data.assignedProfile.id !== profileId ? (
        <p className="mt-2 text-meta text-ink-3">{t("st015.asIf", { profile: saved.data.assignedProfile.name })}</p>
      ) : null}
      {picked && history ? (
        <p className="mt-2 text-meta text-ink-3">
          {history.evaluated === 0
            ? t("st015.noHistory")
            : t("st015.historyCount", { count: history.evaluated, snapshots: history.snapshotsRead })}
          {history.truncated ? ` ${t("st015.truncated")}` : ""}
        </p>
      ) : null}
      {picked && (!history || history.evaluated > 0) ? (
        <div className="mt-3 grid gap-3 md:grid-cols-2">
          <WinnerCard
            heading={t("st015.savedHeading")}
            winner={comparison.saved}
            loading={saved.isPending}
            error={saved.isError ? t("st015.error", { message: saved.error.message }) : null}
          />
          {debouncedDraft ? (
            <WinnerCard
              heading={t("st015.draftHeading")}
              winner={comparison.draft}
              loading={drafted.isPending}
              error={drafted.isError ? t("st015.error", { message: drafted.error.message }) : null}
            />
          ) : (
            <div className="rounded-panel border border-dashed border-rule p-3 text-meta text-ink-3">{t("st015.noDraft")}</div>
          )}
        </div>
      ) : null}
      {picked && debouncedDraft && saved.isSuccess && drafted.isSuccess && ranks.length > 0 ? (
        <>
          <p className="mt-3" role="status">
            {comparison.changed ? (
              <StateChip tone="warning">{t("st015.changed")}</StateChip>
            ) : (
              <StateChip tone="success">{t("st015.same")}</StateChip>
            )}
          </p>
          <ol className="mt-2 grid gap-1 text-meta">
            {ranks.map((row) => (
              <li key={row.title} className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1 break-all text-ink-2">{row.title}</span>
                <span className="text-ink-3">
                  {t("st015.rankRow", {
                    saved: row.savedRank === null ? t("st015.rejected") : `#${row.savedRank}`,
                    draft: row.draftRank === null ? t("st015.rejected") : `#${row.draftRank}`,
                  })}
                </span>
              </li>
            ))}
          </ol>
        </>
      ) : null}
    </section>
  );
}
