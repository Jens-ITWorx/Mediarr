import { useEffect, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  libraryDeletionResultSchema,
  libraryDeletionReviewSchema,
  type LibraryDeletionMode,
  type LibraryDeletionResult,
} from "@mediarr/contracts";
import { useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { formatBytes } from "../lib/format.js";
import { libraryDeletionCacheKeys } from "../lib/library-deletion-cache.js";
import { closedDeletionDialog, deletionConfirmBlocked } from "../lib/library-deletion-dialog.js";
import { IrreversibleActionDialog } from "./IrreversibleActionDialog.js";
import { Button } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { t } from "../i18n/messages.js";

const LABELS: Record<LibraryDeletionMode, { title: string; detail: string }> = {
  files_keep_monitoring: {
    get title() { return t("libraryDeletion.deleteFilesKeepMonitoring"); },
    get detail() { return t("libraryDeletion.filesGoToTheRecycle"); },
  },
  files_unmonitor: {
    get title() { return t("libraryDeletion.deleteFilesAndStopMonitoring"); },
    get detail() { return t("libraryDeletion.filesGoToTheRecycle2"); },
  },
  remove_keep_files: {
    get title() { return t("libraryDeletion.removeFromLibraryKeepFiles"); },
    get detail() { return t("libraryDeletion.theEntryIsRemovedAnd"); },
  },
  remove_delete_files: {
    get title() { return t("libraryDeletion.removeFromLibraryAndDelete"); },
    get detail() { return t("libraryDeletion.theEntryIsRemovedAnd2"); },
  },
};

function outcome(result: LibraryDeletionResult): string {
  if (result.status === "plan_only")
    return t("libraryDeletion.plannedOnlySafeModeFile", { filesStillOnDisk: result.filesStillOnDisk });
  if (result.status === "reconciliation_required")
    return t("libraryDeletion.stoppedForReviewRecycledStill", { filesRecycled: result.filesRecycled, filesStillOnDisk: result.filesStillOnDisk });
  const shared = result.filesPreservedShared
    ? t("libraryDeletion.fileSWereKeptBecause", { filesPreservedShared: result.filesPreservedShared })
    : "";
  if (result.entryRemoved)
    return t("residual.removed_from_the_library_value0_value1_b20e68", { value0: result.filesRecycled ? t("residual.and_value0_file_s_recycled_425f64", { value0: result.filesRecycled }) : t("residual.files_kept_898497"), value1: shared });
  return t("libraryDeletion.fileSRecycledTheEntry", { filesRecycled: result.filesRecycled, value: result.monitored ? t("libraryDeletion.stillMonitored") : t("libraryDeletion.noLongerMonitored"), shared });
}

/** Mounted only after a removal, so pages that never remove need no router context. */
function ReturnToList({ to }: { to: string }) {
  const navigate = useNavigate();
  useEffect(() => {
    const timer = window.setTimeout(() => void navigate({ to }), 1500);
    return () => window.clearTimeout(timer);
  }, [navigate, to]);
  return null;
}

const BASES = {
  movie: "/movies",
  series: "/series",
  "creator-media": "/creator-media",
  "comic-issue": "/comics/issues",
  album: "/music/albums",
  book: "/books/works",
  "audiobook-edition": "/audiobooks",
  game: "/games",
} as const;
/** where a removed entry's page goes afterwards */
const LIST_PAGES: Partial<Record<keyof typeof BASES, string>> = {
  movie: "/movies",
  series: "/series",
  book: "/books",
  "audiobook-edition": "/audiobooks",
  game: "/games",
};

export function LibraryDeletion({
  kind,
  identityId,
  title,
  invalidateKey,
  label = t("ux.label.delete"),
}: {
  kind: keyof typeof BASES;
  identityId: string;
  title: string;
  /** the calling page's query, refreshed with the entry's own detail and list queries */
  invalidateKey?: readonly unknown[];
  label?: string;
}) {
  const session = useSession();
  const qc = useQueryClient();
  // Refresh what the pages actually read: the caller's page, the entry's own detail and the lists.
  const refresh = () => {
    for (const queryKey of libraryDeletionCacheKeys(kind, identityId, invalidateKey))
      void qc.invalidateQueries({ queryKey });
  };
  const onChanged = refresh;
  // The detail page no longer exists once the entry is removed; return to its library list.
  const [removedTo, setRemovedTo] = useState<string | null>(null);
  const onRemoved = () => {
    refresh();
    const list = LIST_PAGES[kind];
    if (list) setRemovedTo(list);
  };
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<LibraryDeletionMode>("files_keep_monitoring");
  const [result, setResult] = useState<LibraryDeletionResult | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const base = `${BASES[kind]}/${encodeURIComponent(identityId)}`;
  const review = useQuery({
    queryKey: ["library-deletion-review", kind, identityId],
    enabled: open,
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
    queryFn: async () => libraryDeletionReviewSchema.parse(await api(`${base}/deletion-review`)),
  });
  const remove = useMutation({
    retry: false,
    mutationFn: async (typed: string | undefined) => {
      const fresh = await review.refetch();
      if (!fresh.data || fresh.data.revision !== review.data?.revision)
        throw new Error(t("libraryDeletion.theEntryChangedReviewAgain"));
      return libraryDeletionResultSchema.parse(
        await api(`${base}/deletion`, {
          method: "POST",
          body: JSON.stringify({
            version: 1,
            mode,
            expectedRevision: fresh.data.revision,
            reviewToken: fresh.data.reviewToken,
            ...(typed !== undefined ? { confirmationTitle: typed } : {}),
          }),
        })
      );
    },
    onSuccess: (value) => {
      setResult(value);
      if (value.entryRemoved) onRemoved();
      else onChanged();
    },
    onError: (error) => {
      // A transport failure or server error after sending may still have applied; never retry blindly.
      if (!(error instanceof ApiRequestError) || error.status >= 500) setUncertain(true);
      void review.refetch();
    },
  });
  if (session.data?.user.role !== "admin") return null;
  const current = review.data;
  const selected = current?.modes.find((entry) => entry.mode === mode);
  // Closing ends an uncertain outcome: reopening reviews the current state again.
  const close = () => {
    const next = closedDeletionDialog<LibraryDeletionResult>();
    setOpen(next.open);
    setResult(next.result);
    setUncertain(next.uncertain);
    remove.reset();
  };
  return (
    <>
      {removedTo && <ReturnToList to={removedTo} />}
      <Button variant="ghost" onClick={() => setOpen(true)}>
        <UiIcon name="delete" />
        {label}
      </Button>
      {open && (
        <IrreversibleActionDialog
          open
          title={t("libraryDeletion.delete", { title })}
          consequence={
            selected?.removesEntry
              ? t("residual.removing_the_entry_deletes_its_library_history_and_b_d7ba3f")
              : t("residual.files_stay_recoverable_in_the_recycle_bin_for_value0_2197f1", { value0: current?.recycleRetentionDays ?? 14 })
          }
          irreversible={selected?.removesEntry ?? false}
          typedName={selected?.requiresTypedTitle ? (current?.title ?? title) : null}
          confirmLabel={selected ? LABELS[selected.mode].title : t("libraryDeletion.delete2")}
          pending={remove.isPending}
          disabled={deletionConfirmBlocked({
            reviewed: current !== undefined,
            available: selected?.available === true,
            canMutate: current?.runtime.canMutate === true,
            finished: result !== null,
            uncertain,
          })}
          onConfirm={(typed) => remove.mutate(typed)}
          onClose={close}
        >
          {review.isPending ? (
            <p role="status">{t("libraryDeletion.checkingWhatWouldBeDeleted")}</p>
          ) : review.isError ? (
            <p className="text-danger" role="status">{t("libraryDeletion.theDeletionReviewCouldNot")}</p>
          ) : current ? (
            <>
              <p>
                {t("libraryDeletion.presentFileS", { count: current.files.count, formatBytes: formatBytes(current.files.totalBytes), value: current.monitored ? t("libraryDeletion.currentlyMonitored") : t("libraryDeletion.currentlyNotMonitored") })}
              </p>
              {current.runtime.reason && (
                <p className="border-l-2 border-warning py-1 pl-3" role="status">
                  {current.runtime.reason}
                </p>
              )}
              <fieldset className="space-y-2" disabled={remove.isPending || result !== null}>
                <legend className="mb-1 font-medium text-ink">{t("libraryDeletion.whatShouldHappen")}</legend>
                {current.modes.map((entry) => (
                  <label key={entry.mode} className="flex min-w-0 items-start gap-2">
                    <input
                      type="radio"
                      name="library-deletion-mode"
                      className="mt-0.5 shrink-0"
                      checked={mode === entry.mode}
                      disabled={!entry.available}
                      onChange={() => setMode(entry.mode)}
                    />
                    <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                      <span className="font-medium text-ink">{LABELS[entry.mode].title}</span>
                      <span className="block text-ink-3">
                        {entry.reason ?? LABELS[entry.mode].detail}
                      </span>
                    </span>
                  </label>
                ))}
              </fieldset>
            </>
          ) : null}
          {remove.error instanceof ApiRequestError && (
            <p className="text-danger" role="status">
              {remove.error.status === 409
                ? t("libraryDeletion.theEntryChangedOrThe")
                : remove.error.status === 503
                  ? t("libraryDeletion.libraryChangesAreDisabledIn")
                  : t("libraryDeletion.theDeletionWasRefused")}
            </p>
          )}
          {uncertain && (
            <p className="text-danger" role="alert">{t("libraryDeletion.theRequestMayHaveBeen")}</p>
          )}
          {result && (
            <p className="border-l-2 border-rule-strong py-1 pl-3" role="status">
              {outcome(result)}
            </p>
          )}
        </IrreversibleActionDialog>
      )}
    </>
  );
}
