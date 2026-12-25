import { DownloadMoveCompleted } from "./DownloadMoveCompleted.js";
import { formatBytes } from "../lib/format.js";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { Button, SectionLabel, SelectInput, StateChip, TextInput } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { videoOnlySelection } from "../lib/video-only-selection.js";
import type { RemovalSafety } from "../lib/download-evidence.js";
import { failureText } from "../lib/connection.js";

/**
 * Per-torrent controls (§27/§28): file selection, label, move-completed, seed policy, trackers and
 * reannounce.
 *
 * Everything renders from the client's DECLARED capabilities, never from its kind — a client that
 * cannot do something simply does not show the control. Selective downloading is deliberately NOT the
 * default: deselecting files inside a torrent has real consequences for the swarm and for cross-seed,
 * so it is opt-in and carries that warning where the operator makes the choice.
 */

type FilePriority = "skip" | "low" | "normal" | "high";

interface ClientFile {
  index: number;
  path: string;
  sizeBytes: number;
  progress: number;
  priority: FilePriority;
}
interface Tracker {
  url: string;
  status: string | null;
  tier: number | null;
  peers: number | null;
}
interface Capabilities {
  kind: string;
  capabilities: Record<string, unknown> & {
    supportedFilePriorities: readonly FilePriority[];
    filePriorityNormalization: Partial<
      Record<FilePriority, { normalizedTo: FilePriority; warning: string }>
    >;
  };
}

function bytes(n: number): string {
  return formatBytes(Math.max(0, n));
}

const PRIORITY_TONE: Record<FilePriority, "success" | "info" | "neutral" | "warning"> = {
  high: "success",
  normal: "info",
  low: "warning",
  skip: "neutral",
};

export function TorrentControls({
  clientId,
  externalId,
  observeActive,
  effectsDisabled,
  disabledReason,
  librarySafety,
  parentReady,
}: {
  clientId: string;
  externalId: string;
  observeActive: boolean;
  effectsDisabled: boolean;
  disabledReason: string;
  /** OP039: read-only journal evidence on whether removing the torrent keeps the library copy */
  librarySafety?: RemovalSafety | null;
  parentReady: () => boolean;
}) {
  const qc = useQueryClient();
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState<Record<number, FilePriority>>({});
  const [selective, setSelective] = useState(false);
  const [videoOnlyNotice, setVideoOnlyNotice] = useState<string | null>(null);
  const [stopRatio, setStopRatio] = useState("");
  const [removeAtRatio, setRemoveAtRatio] = useState(false);

  const caps = useQuery({
    queryKey: ["torrent", clientId, "capabilities"],
    queryFn: () => api<Capabilities>(`/download-clients/${clientId}/capabilities`),
  });
  const supports = (key: string) => caps.data?.capabilities[key] === true;
  const supportedPriorities = caps.data?.capabilities.supportedFilePriorities ?? [];
  const lowNormalization = caps.data?.capabilities.filePriorityNormalization?.low;

  const files = useQuery({
    queryKey: ["torrent", clientId, externalId, "files"],
    queryFn: () =>
      api<{ files: ClientFile[] }>(`/download-clients/${clientId}/jobs/${externalId}/files`),
    enabled: supports("supportsFilePriorities"),
  });
  const trackers = useQuery({
    queryKey: ["torrent", clientId, externalId, "trackers"],
    queryFn: () =>
      api<{ trackers: Tracker[] }>(`/download-clients/${clientId}/jobs/${externalId}/trackers`),
    enabled: supports("reportsTrackers"),
  });

  const savePriorities = useMutation({
    mutationFn: () =>
      api<{ files: ClientFile[] }>(`/download-clients/${clientId}/jobs/${externalId}/files`, {
        method: "PUT",
        body: JSON.stringify({
          priorities: Object.entries(pending).map(([index, priority]) => ({
            index: Number(index),
            priority,
          })),
        }),
      }),
    onSuccess: async () => {
      setPending({});
      setNotice(t("residual.file_selection_applied_3c5e8b"));
      await qc.invalidateQueries({ queryKey: ["torrent", clientId, externalId, "files"] });
    },
    onError: (e: Error) => setNotice(e.message),
  });

  const reannounce = useMutation({
    mutationFn: () =>
      api(`/download-clients/${clientId}/jobs/${externalId}/reannounce`, { method: "POST" }),
    onSuccess: () => setNotice(t("residual.reannounce_requested_ff927b")),
    onError: (e: Error) => setNotice(e.message),
  });

  const seedPolicy = useMutation({
    mutationFn: () =>
      api(`/download-clients/${clientId}/jobs/${externalId}/seed-policy`, {
        method: "PUT",
        body: JSON.stringify({
          stopRatio: stopRatio.trim() === "" ? null : Number(stopRatio),
          removeAtRatio,
        }),
      }),
    onSuccess: () =>
      setNotice(
        stopRatio.trim() === ""
          ? t("residual.per_torrent_ratio_override_cleared_33b389")
          : t("residual.seeding_will_stop_at_ratio_value0_value1_99015a", { value0: stopRatio, value1: removeAtRatio ? t("residual.and_the_torrent_will_be_removed_3e4fae") : "" })
      ),
    onError: (e: Error) => setNotice(e.message),
  });


  if (caps.isLoading) return <p className="text-xs text-ink-3">{t("torrentControls.loadingClientCapabilities")}</p>;
  if (caps.isError) return <p className="text-xs text-danger">{(caps.error as Error).message}</p>;

  const anySupport =
    supports("supportsFilePriorities") ||
    supports("supportsSeedPolicy") ||
    supports("supportsMoveCompleted") ||
    supports("supportsReannounce") ||
    supports("reportsTrackers");

  if (!anySupport) {
    return (
      <p className="text-xs text-ink-3">
        {t("torrentControls.doesNotExposePerTorrent", { kind: caps.data?.kind })}</p>
    );
  }

  return (
    <div className="flex flex-col gap-4 text-xs">
      {notice && (
        <p role="status" aria-live="polite" className="text-ink-2">
          {notice}
        </p>
      )}
      {observeActive ? (
        <p className="rounded-control border border-warning/50 bg-warning/10 px-2 py-1 text-ink">{t("torrentControls.shadowObserveIsActiveEvery")}</p>
      ) : effectsDisabled ? (
        <p className="rounded-control border border-warning/50 bg-warning/10 px-2 py-1 text-ink">
          {disabledReason}
        </p>
      ) : null}

      {supports("supportsFilePriorities") && (
        <div>
          <SectionLabel>{t("torrentControls.files")}</SectionLabel>
          <label className="mt-1 flex items-center gap-2 text-ink-2">
            <input
              type="checkbox"
              checked={selective}
              onChange={(e) => setSelective(e.target.checked)}
            />{t("torrentControls.selectIndividualFiles")}</label>
          {selective && (
            <div className="mt-1 space-y-1">
              <p className="rounded-control border border-warning/50 bg-warning/10 px-2 py-1 text-ink">{t("torrentControls.deselectingFilesAffectsTheSwarm")}</p>
              <p className="text-ink-3">{t("torrentControls.thisClientPreserves", { supportedPriorities: supportedPriorities.join(", ") || t("residual.no_writable_priorities_ab911c"), value: lowNormalization ? ` ${lowNormalization.warning}` : "" })}
              </p>
              {/* OP040: one press marks samples, extras and side files as "skip"; applying stays a separate step */}
              {files.data && supportedPriorities.includes("skip") && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="secondary"
                    disabled={effectsDisabled}
                    onClick={() => {
                      const selection = videoOnlySelection(files.data!.files);
                      const count = Object.keys(selection).length;
                      setPending((current) => ({ ...current, ...selection }));
                      setVideoOnlyNotice(
                        count > 0
                          ? t("videoOnly.marked", { count })
                          : t("videoOnly.nothing")
                      );
                    }}
                  >
                    {t("videoOnly.button")}
                  </Button>
                  {videoOnlyNotice && <span role="status" className="text-ink-3">{videoOnlyNotice}</span>}
                </div>
              )}
            </div>
          )}
          {files.isLoading && <p className="mt-1 text-ink-3">{t("torrentControls.loadingFiles")}</p>}
          {files.isError && (
            <QueryLoadFailure message={t("torrentControls.filesFailed", { reason: failureText(files.error) })} onRetry={() => void files.refetch()} busy={files.isFetching} />
          )}
          {files.data && (
            <div className="mt-2 max-h-64 overflow-y-auto">
              <table className="w-full text-left">
                <thead className="text-ink-3">
                  <tr>
                    <th className="py-1 pr-2">{t("torrentControls.path")}</th>
                    <th className="py-1 pr-2 text-right">{t("torrentControls.size")}</th>
                    <th className="py-1 pr-2 text-right">{t("torrentControls.progress")}</th>
                    <th className="py-1">{t("torrentControls.priority")}</th>
                  </tr>
                </thead>
                <tbody className="text-ink-2">
                  {files.data.files.map((f) => {
                    const value = pending[f.index] ?? f.priority;
                    return (
                      <tr key={f.index} className="border-t border-rule">
                        <td className="max-w-[22rem] break-all py-1 pr-2">
                          {f.path}
                        </td>
                        <td className="whitespace-nowrap py-1 pr-2 text-right">{bytes(f.sizeBytes)}</td>
                        <td className="py-1 pr-2 text-right">{Math.round(f.progress * 100)}%</td>
                        <td className="py-1">
                          {selective ? (
                            <SelectInput
                              aria-label={t("torrentControls.priorityFor", { path: f.path })}
                              value={value}
                              disabled={effectsDisabled}
                              title={effectsDisabled ? disabledReason : undefined}
                              onChange={(e) =>
                                setPending((p) => ({
                                  ...p,
                                  [f.index]: e.target.value as FilePriority,
                                }))
                              }
                            >
                              {supportedPriorities.map((priority) => (
                                <option key={priority} value={priority}>
                                  {priority}
                                </option>
                              ))}
                            </SelectInput>
                          ) : (
                            <StateChip tone={PRIORITY_TONE[f.priority]}>{f.priority}</StateChip>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {selective && Object.keys(pending).length > 0 && (
            <div className="mt-2">
              <Button
                onClick={() => savePriorities.mutate()}
                disabled={effectsDisabled || savePriorities.isPending}
                title={effectsDisabled ? disabledReason : undefined}
              >{t("torrentControls.applyToFileS", { length: Object.keys(pending).length })}</Button>
            </div>
          )}
        </div>
      )}

      {supports("supportsSeedPolicy") && (
        <div>
          <SectionLabel>{t("torrentControls.seedPolicy")}</SectionLabel>
          <div className="mt-1 flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-ink-3">{t("torrentControls.stopAtRatioBlankClears")}<TextInput
                value={stopRatio}
                inputMode="decimal"
                placeholder="2.0"
                onChange={(e) => setStopRatio(e.target.value)}
              />
            </label>
            <label className="flex items-center gap-2 text-ink-2">
              <input
                type="checkbox"
                checked={removeAtRatio}
                onChange={(e) => setRemoveAtRatio(e.target.checked)}
              />{t("torrentControls.alsoRemoveTheTorrentAt")}</label>
            <Button
              variant="secondary"
              onClick={() => seedPolicy.mutate()}
              disabled={effectsDisabled || seedPolicy.isPending}
              title={effectsDisabled ? disabledReason : undefined}
            >{t("torrentControls.apply")}</Button>
          </div>
          <p className="mt-1 text-ink-3">{t("torrentControls.removingAtRatioDeletesThe")}</p>
          {/* OP039: whether removing at ratio is safe for the library copy, from the import journal */}
          {librarySafety && (
            <p className={`mt-1 ${librarySafety.tone === "safe" ? "text-success" : librarySafety.tone === "unsafe" ? "text-danger" : "text-warning"}`}>
              {librarySafety.text}
            </p>
          )}
        </div>
      )}

      {supports("supportsMoveCompleted") && <DownloadMoveCompleted clientId={clientId} externalId={externalId} parentReady={parentReady} />}

      {supports("reportsTrackers") && (
        <div>
          <SectionLabel>{t("torrentControls.trackers")}</SectionLabel>
          {trackers.isLoading && <p className="mt-1 text-ink-3">{t("torrentControls.loadingTrackers")}</p>}
          {trackers.isError && (
            <QueryLoadFailure message={t("torrentControls.trackersFailed", { reason: failureText(trackers.error) })} onRetry={() => void trackers.refetch()} busy={trackers.isFetching} />
          )}
          <ul className="mt-1 space-y-1">
            {(trackers.data?.trackers ?? []).map((tr) => (
              <li key={tr.url} className="flex items-center gap-2">
                <span className="truncate font-mono text-ink-2">{tr.url}</span>
                <span className="text-ink-3">{tr.status ?? "—"}</span>
                {tr.tier != null && <span className="text-ink-3">{t("torrentControls.tier", { tier: tr.tier })}</span>}
              </li>
            ))}
          </ul>
          {supports("supportsReannounce") && (
            <div className="mt-2">
              <Button
                variant="secondary"
                onClick={() => reannounce.mutate()}
                disabled={effectsDisabled || reannounce.isPending}
                title={effectsDisabled ? disabledReason : undefined}
              >{t("torrentControls.reannounceNow")}</Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** A list that could not be read says so, with a retry, instead of staying silently empty. */
function QueryLoadFailure({ message, onRetry, busy }: { message: string; onRetry: () => void; busy: boolean }) {
  return (
    <p role="alert" className="mt-1 flex flex-wrap items-center gap-2 text-danger">
      <span>{message}</span>
      <Button variant="ghost" disabled={busy} onClick={onRetry}>
        {t("common.retry")}
      </Button>
    </p>
  );
}
