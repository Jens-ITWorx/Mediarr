import { Link } from "@tanstack/react-router";
import { blocklistQueryKey } from "../lib/blocklist-keys.js";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiRequestError } from "../lib/api.js";
import { useSession } from "../auth.js";
import { formatDateTime } from "../lib/format.js";
import { Button, DiagnosticBanner, EmptyState, SelectInput, StateChip, TextInput } from "./ui/index.js";
import { MediaSearchActions } from "./MediaSearchActions.js";
import { useDebouncedValue } from "../lib/library-list.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t, type MessageKey } from "../i18n/messages.js";
import { BLOCK_REASONS } from "../lib/recovery-actions.js";
import { failingReleaseGroups } from "../lib/release-group-reputation.js";
import { avoidGroupSpec, previewRejects } from "../lib/avoid-release-group.js";
import { BLOCK_DURATIONS, blockDurationBody, blockDurationLabel, blockExpiryText, type BlockDuration } from "../lib/blocklist-expiry.js";
import { liftBlocks, yearAgoCutoff } from "../lib/blocklist-age.js";
import { confirmAction } from "./ConfirmHost.js";

export interface BlocklistEntryView {
  id: string;
  source: "failed_grab" | "manual";
  resourceRef: string;
  resourceTitle: string;
  resourceHref: string | null;
  releaseTitle: string;
  reason: string | null;
  createdAt: string;
  /** OP088: when a temporary block stops blocking; absent on older servers, null = until removed */
  expiresAt?: string | null;
}
interface BlocklistResponse {
  total: number;
  offset: number;
  limit: number;
  entries: BlocklistEntryView[];
}

const PAGE = 50;

/** OP087: the list request; an empty search keeps the plain page URL. */
export function blocklistQuery(offset: number, text: string, source: "" | BlocklistEntryView["source"], before?: string | null): string {
  const params = new URLSearchParams({ limit: String(PAGE), offset: String(offset) });
  if (text.trim()) params.set("q", text.trim());
  if (source) params.set("source", source);
  // OP091: only blocks older than the cut-off
  if (before) params.set("before", before);
  return `/blocklist?${params.toString()}`;
}

export function blocklistSourceLabel(source: BlocklistEntryView["source"]): string {
  return source === "failed_grab" ? t("blocklistPanel.failedDownload") : t("blocklistPanel.addedByOperator");
}

/**
 * Radarr/Sonarr-class Blocklist (ledger #269): releases automatic and interactive searches will not
 * pick for that item. Removing an entry lets the release be selected again; the failed grab itself
 * stays in history.
 */
export function BlocklistPanel() {
  const qc = useQueryClient();
  const session = useSession();
  const mode = useObserveMode();
  const [offset, setOffset] = useState(0);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [textInput, setTextInput] = useState("");
  const text = useDebouncedValue(textInput.trim(), 300);
  const [source, setSource] = useState<"" | BlocklistEntryView["source"]>("");
  // OP091: "Older than a year" — releases that failed long ago are often fixed since
  const [oldOnly, setOldOnly] = useState(false);
  const before = oldOnly ? yearAgoCutoff() : null;
  const [liftResult, setLiftResult] = useState<{ lifted: number; refused: number } | null>(null);
  const list = useQuery({
    queryKey: blocklistQueryKey(offset, text, source, before),
    queryFn: () => api<BlocklistResponse>(blocklistQuery(offset, text, source, before)),
  });
  const filtered = Boolean(text || source || oldOnly);
  const liftOld = useMutation({
    mutationFn: (ids: string[]) =>
      liftBlocks(ids, (id) => api(`/blocklist/${encodeURIComponent(id)}`, { method: "DELETE" })),
    onSuccess: async (result) => {
      setLiftResult({ lifted: result.lifted, refused: result.refused.length });
      await qc.invalidateQueries({ queryKey: ["blocklist"] });
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/blocklist/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: async () => {
      setConfirm(null);
      await qc.invalidateQueries({ queryKey: ["blocklist"] });
    },
  });
  const canEdit = session.data?.user.role === "admin" && mode.isSuccess && !mode.data.observe;
  const entries = list.data?.entries ?? [];
  const total = list.data?.total ?? 0;
  const failingGroups = failingReleaseGroups(entries);

  return (
    <section className="mt-4" aria-label={t("blocklistPanel.blocklist")}>
      <p className="mb-3 text-ui text-ink-2">{t("blocklistPanel.releasesListedHereAreSkipped")}</p>
      {mode.data?.observe ? (
        <p className="mb-2 text-meta text-ink-3">{t("blocklistPanel.observeModeRemovingEntriesIs")}</p>
      ) : null}
      <div className="mb-3 grid gap-2 sm:grid-cols-[minmax(0,1fr)_14rem]">
        <TextInput
          type="search"
          aria-label={t("blocklistPanel.search")}
          placeholder={t("blocklistPanel.searchPlaceholder")}
          value={textInput}
          onChange={(event) => {
            setTextInput(event.target.value);
            setOffset(0);
          }}
        />
        <SelectInput
          aria-label={t("blocklistPanel.sourceFilter")}
          value={source}
          onChange={(event) => {
            setSource(event.target.value as "" | BlocklistEntryView["source"]);
            setOffset(0);
          }}
        >
          <option value="">{t("blocklistPanel.allSources")}</option>
          <option value="failed_grab">{blocklistSourceLabel("failed_grab")}</option>
          <option value="manual">{blocklistSourceLabel("manual")}</option>
        </SelectInput>
      </div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Button
          variant={oldOnly ? "primary" : "ghost"}
          aria-pressed={oldOnly}
          onClick={() => {
            setOldOnly(!oldOnly);
            setOffset(0);
            setLiftResult(null);
          }}
        >
          {t("blocklistPanel.olderThanYear")}
        </Button>
        {oldOnly && entries.length > 0 && (
          <Button
            variant="secondary"
            disabled={!canEdit || liftOld.isPending}
            onClick={async () => {
              const ids = entries.map((entry) => entry.id);
              if (await confirmAction(t("blocklistPanel.liftOldConfirm", { count: ids.length }), { confirmLabel: t("blocklistPanel.liftOld", { count: ids.length }) }))
                liftOld.mutate(ids);
            }}
          >
            {t("blocklistPanel.liftOld", { count: entries.length })}
          </Button>
        )}
        {liftResult && (
          <p role="status" className="text-meta text-ink-2">
            {liftResult.refused
              ? t("blocklistPanel.liftOldPartial", { lifted: liftResult.lifted, refused: liftResult.refused })
              : t("blocklistPanel.liftOldDone", { lifted: liftResult.lifted })}
          </p>
        )}
      </div>
      {remove.isError && (
        <div className="mb-3">
          <DiagnosticBanner code="BLOCKLIST_REMOVE_REFUSED" title={t("blocklistPanel.theEntryWasNotRemoved")}>
            {remove.error instanceof ApiRequestError
              ? remove.error.message
              : t("blocklistPanel.theServerRefusedTheChange")}
          </DiagnosticBanner>
        </div>
      )}
      {failingGroups.length > 0 && (
        <p role="note" className="mb-3 text-meta text-ink-2">
          {t("blocklistPanel.failingGroups", { count: entries.length, groups: failingGroups.map((row) => `${row.group} (${row.failures})`).join(", ") })}
        </p>
      )}
      <div className="overflow-x-auto rounded-panel border border-rule bg-canvas">
        {list.isPending ? (
          <p className="p-8 text-center text-ui text-ink-3">{t("blocklistPanel.loadingBlocklist")}</p>
        ) : list.isError ? (
          <div className="p-4">
            <DiagnosticBanner
              code="BLOCKLIST_UNAVAILABLE"
              title={t("blocklistPanel.theBlocklistCouldNotBe")}
            >{t("blocklistPanel.checkConnectivityAndRetry")}</DiagnosticBanner>
            <div className="mt-3 flex justify-end">
              <Button variant="secondary" onClick={() => void list.refetch()}>{t("blocklistPanel.retry")}</Button>
            </div>
          </div>
        ) : entries.length === 0 ? (
          <EmptyState
            title={filtered ? t("blocklistPanel.noMatches") : t("blocklistPanel.theBlocklistIsEmpty")}
            description={filtered ? t("blocklistPanel.noMatchesHint") : t("blocklistPanel.releasesThatFailToDownload")}
          />
        ) : (
          <table className="w-full min-w-[56rem] border-collapse text-left text-ui">
            <thead>
              <tr className="border-b border-rule bg-raised text-label uppercase tracking-label text-ink-3">
                <th className="px-3 py-2">{t("blocklistPanel.item")}</th>
                <th className="px-3 py-2">{t("blocklistPanel.release")}</th>
                <th className="px-3 py-2">{t("blocklistPanel.source")}</th>
                <th className="px-3 py-2">{t("blocklistPanel.reason")}</th>
                <th className="px-3 py-2">{t("blocklistPanel.date")}</th>
                <th className="px-3 py-2 text-right">{t("blocklistPanel.actions")}</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => (
                <tr key={entry.id} className="border-b border-rule last:border-b-0">
                  <td className="px-3 py-2">
                    {entry.resourceHref ? (
                      <a
                        className="text-ink underline-offset-2 hover:underline"
                        href={entry.resourceHref}
                      >
                        {entry.resourceTitle}
                      </a>
                    ) : (
                      <span className="text-meta">{entry.resourceTitle}</span>
                    )}
                  </td>
                  <td className="break-all px-3 py-2 text-meta">
                    {entry.releaseTitle}
                    {/* OP090: the same bad group comes back for every item; offer a reviewed rule */}
                    <AvoidGroupAction releaseTitle={entry.releaseTitle} canEdit={canEdit} />
                  </td>
                  <td className="px-3 py-2">
                    <StateChip tone={entry.source === "failed_grab" ? "blocked" : "neutral"}>
                      {blocklistSourceLabel(entry.source)}
                    </StateChip>
                  </td>
                  <td className="px-3 py-2 text-ink-2">{entry.reason ?? "—"}</td>
                  <td className="px-3 py-2 text-meta text-ink-3">
                    {formatDateTime(entry.createdAt)}
                    {/* OP088: a temporary block says when it stops blocking */}
                    {blockExpiryText(entry.expiresAt) && (
                      <span className="block text-ink-2">{blockExpiryText(entry.expiresAt)}</span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right">
                    {confirm === entry.id ? (
                      <span className="flex items-center justify-end gap-2">
                        <span className="text-ink-2">{t("blocklistPanel.allowThisReleaseAgain")}</span>
                        {/* OP089: allowing a release again is not the page's main action, so no gold button */}
                        <Button
                          variant="secondary"
                          onClick={() => remove.mutate(entry.id)}
                          disabled={remove.isPending}
                        >{t("blocklistPanel.remove")}</Button>
                        <Button variant="ghost" onClick={() => setConfirm(null)}>{t("blocklistPanel.cancel")}</Button>
                      </span>
                    ) : (
                      <Button
                        variant="ghost"
                        onClick={() => setConfirm(entry.id)}
                        disabled={!canEdit}
                        aria-label={t("blocklistPanel.removeFromTheBlocklist", { releaseTitle: entry.releaseTitle })}
                      >{t("blocklistPanel.remove")}</Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="mt-4 flex items-center justify-between">
        <Button
          variant="ghost"
          disabled={offset === 0}
          onClick={() => setOffset(Math.max(0, offset - PAGE))}
        >{t("blocklistPanel.previousPage")}</Button>
        <span className="text-meta text-ink-3">{t("blocklistPanel.blockedReleaseS", { total })}</span>
        <Button
          variant="secondary"
          disabled={offset + PAGE >= total}
          onClick={() => setOffset(offset + PAGE)}
        >{t("blocklistPanel.nextPage")}</Button>
      </div>
    </section>
  );
}

/**
 * OP090 — "Always avoid this release group": a preview first (the server evaluates the proposed
 * global Reject rule against this release), then the rule is created through the normal release
 * restriction route, so Observe and admin checks still apply. It stays editable in Settings.
 */
function AvoidGroupAction({ releaseTitle, canEdit }: { releaseTitle: string; canEdit: boolean }) {
  const proposal = avoidGroupSpec(releaseTitle);
  const [open, setOpen] = useState(false);
  const preview = useMutation({
    mutationFn: () =>
      api<{ evaluation: { rejections: string[] } }>("/policy/release-restrictions/test", {
        method: "POST",
        body: JSON.stringify({ title: releaseTitle, spec: proposal!.spec }),
      }),
  });
  const create = useMutation({
    mutationFn: () =>
      api<{ rule: { id: string } }>("/policy/release-restrictions", {
        method: "POST",
        body: JSON.stringify({ spec: proposal!.spec }),
      }),
  });
  if (!proposal) return null;
  if (create.isSuccess)
    return (
      <span role="status" className="mt-1 block text-ink-2">
        {t("avoidGroup.created", { group: proposal.group })}{" "}
        <Link className="text-accent underline" to="/settings/release-restrictions">{t("avoidGroup.openRules")}</Link>
      </span>
    );
  if (!open)
    return (
      <span className="mt-1 block">
        <Button
          variant="ghost"
          onClick={() => {
            setOpen(true);
            preview.mutate();
          }}
        >
          {t("avoidGroup.offer", { group: proposal.group })}
        </Button>
      </span>
    );
  return (
    <span role="group" aria-label={t("avoidGroup.offer", { group: proposal.group })} className="mt-1 block space-y-1 rounded-control border border-rule bg-raised px-2 py-1.5 text-ink-2">
      <span className="block">{t("avoidGroup.summary", { group: proposal.group })}</span>
      <span className="block text-ink-3">
        {preview.isPending
          ? t("avoidGroup.previewing")
          : preview.isError
            ? t("avoidGroup.previewFailed")
            : previewRejects(preview.data?.evaluation)
              ? t("avoidGroup.previewRejects")
              : t("avoidGroup.previewMisses")}
      </span>
      <span className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" disabled={!canEdit || create.isPending} onClick={() => create.mutate()}>
          {t("avoidGroup.create")}
        </Button>
        <Button variant="ghost" onClick={() => setOpen(false)}>{t("blocklistPanel.cancel")}</Button>
        {!canEdit && <span className="text-ink-3">{t("avoidGroup.readOnly")}</span>}
      </span>
      {create.isError && (
        <span role="alert" className="block text-danger">
          {create.error instanceof ApiRequestError ? create.error.message : t("avoidGroup.createFailed")}
        </span>
      )}
    </span>
  );
}

/** Downloads history: block one grabbed release for its item so it is never selected again. */
export function BlocklistGrabButton({
  grabId,
  title,
  disabled,
  resourceRef,
  itemLabel,
}: {
  grabId: string;
  title: string;
  disabled: boolean;
  /** OP061: with the item's ref, a blocked release offers a search for a replacement right away. */
  resourceRef?: string | null;
  itemLabel?: string;
}) {
  const qc = useQueryClient();
  const [state, setState] = useState<"idle" | "confirm" | "done">("idle");
  // OP062: the person blocking says why; the chosen label is what the blocklist keeps as the reason
  const [reason, setReason] = useState<MessageKey>(BLOCK_REASONS[0]!);
  // OP088: always, or a temporary block (no seeders today does not mean never good)
  const [duration, setDuration] = useState<BlockDuration>("always");
  const block = useMutation({
    mutationFn: () =>
      api("/blocklist", {
        method: "POST",
        body: JSON.stringify({ grabId, reason: t(reason), ...blockDurationBody(duration) }),
      }),
    onSuccess: async () => {
      setState("done");
      await qc.invalidateQueries({ queryKey: ["blocklist"] });
    },
  });
  if (state === "done")
    return (
      <span className="flex flex-wrap items-center gap-2">
        <span className="text-meta text-ink-3">{t("blocklistPanel.blocklisted")}</span>
        {resourceRef && (
          <span className="flex flex-wrap items-center gap-1.5 text-meta text-ink-2">
            {t("blocklistPanel.findReplacement")}
            <MediaSearchActions resourceRef={resourceRef} label={itemLabel ?? title} compact />
          </span>
        )}
      </span>
    );
  if (state === "confirm")
    return (
      <span className="flex flex-wrap items-center gap-2 text-meta">
        <span className="text-ink-2">{t("blocklistPanel.neverGrabThisReleaseAgain")}</span>
        <SelectInput
          aria-label={t("recoveryPage.blockReason")}
          value={reason}
          onChange={(event) => setReason(event.target.value as MessageKey)}
        >
          {BLOCK_REASONS.map((key) => (
            <option key={key} value={key}>
              {t(key)}
            </option>
          ))}
        </SelectInput>
        <SelectInput
          aria-label={t("blocklistExpiry.duration")}
          value={duration}
          onChange={(event) => setDuration(event.target.value as BlockDuration)}
        >
          {BLOCK_DURATIONS.map((value) => (
            <option key={value} value={value}>
              {blockDurationLabel(value)}
            </option>
          ))}
        </SelectInput>
        <Button variant="primary" onClick={() => block.mutate()} disabled={block.isPending}>{t("blocklistPanel.blocklist")}</Button>
        <Button variant="ghost" onClick={() => setState("idle")}>{t("blocklistPanel.cancel")}</Button>
        {block.isError && (
          <span role="alert" className="text-danger">
            {block.error instanceof ApiRequestError ? block.error.message : t("blocklistPanel.refused")}
          </span>
        )}
      </span>
    );
  return (
    <Button
      variant="ghost"
      onClick={() => setState("confirm")}
      disabled={disabled}
      aria-label={t("blocklistPanel.blocklist2", { title })}
    >{t("blocklistPanel.blocklist")}</Button>
  );
}
