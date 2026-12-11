import { useEffect, useRef, useState } from "react";
import {
  comicRemovalActor,
  confirmComicListAbsent,
  removeReviewedComicList,
  reviewRetainedComicList,
} from "../lib/comic-reading-list-removal.js";
import type { ComicReadingListSnapshot } from "../lib/comic-reading-lists.js";
import { Button, TextInput } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { t } from "../i18n/messages.js";

export function ComicReadingListRemoval({
  snapshot,
  session,
  allowed,
  blocked,
  onPending,
  onRemoved,
  onReviewed,
}: {
  snapshot: ComicReadingListSnapshot;
  session: unknown;
  allowed: boolean;
  blocked: boolean;
  onPending: (pending: boolean) => void;
  onRemoved: (id: string) => void;
  onReviewed: (snapshot: ComicReadingListSnapshot) => void;
}) {
  const [opened, setOpened] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [pending, setPending] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const [interrupted, setInterrupted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  let actor: string | null = null;
  try {
    actor = comicRemovalActor(session);
  } catch {
    /* Unavailable authority stays closed. */
  }
  const live = useRef({ mounted: true, epoch: 0, allowed, actor, inFlight: false });
  live.current.allowed = allowed;
  live.current.actor = actor;
  useEffect(() => {
    live.current.mounted = true;
    const interrupt = () => {
      live.current.epoch++;
      setInterrupted(true);
      setError(t("residual.review_interrupted_close_and_reopen_the_current_list_5ec2d5"));
    };
    const visibility = () => {
      if (document.visibilityState !== "visible") interrupt();
    };
    window.addEventListener("offline", interrupt);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      live.current.mounted = false;
      live.current.epoch++;
      window.removeEventListener("offline", interrupt);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);

  async function execute(mode: "remove" | "absent" | "retained") {
    if (
      !actor ||
      !allowed ||
      live.current.inFlight ||
      (unknown && mode === "remove") ||
      (interrupted && mode === "remove")
    )
      return;
    const boundActor = actor,
      epoch = live.current.epoch;
    const assertCurrent = () => {
      if (
        !live.current.mounted ||
        live.current.epoch !== epoch ||
        !live.current.allowed ||
        live.current.actor !== boundActor ||
        !navigator.onLine ||
        document.visibilityState !== "visible"
      )
        throw new Error(t("comicReadingListRemoval.theListOrCurrentPermissions"));
    };
    live.current.inFlight = true;
    setPending(true);
    onPending(true);
    let sent = false;
    try {
      if (mode === "retained") {
        const current = await reviewRetainedComicList(snapshot.id, boundActor, assertCurrent);
        assertCurrent();
        onReviewed(current);
      } else {
        if (mode === "absent") await confirmComicListAbsent(snapshot.id, boundActor, assertCurrent);
        else
          await removeReviewedComicList(snapshot, confirmation, boundActor, assertCurrent, () => {
            sent = true;
          });
        assertCurrent();
        onRemoved(snapshot.id);
      }
    } catch (cause) {
      if (live.current.mounted) {
        setUnknown((current) => current || sent);
        setInterrupted(true);
        setError(cause instanceof Error ? cause.message : t("residual.removal_could_not_be_confirmed_a35aac"));
      }
    } finally {
      live.current.inFlight = false;
      onPending(false);
      if (live.current.mounted) setPending(false);
    }
  }
  if (snapshot.archivedAt === null) return null;
  return (
    <>
      <button
        type="button"
        aria-label={t("comicReadingListRemoval.permanentlyRemoveArchivedReadingList")}
        title={t("comicReadingListRemoval.permanentlyRemoveArchivedReadingList")}
        disabled={!allowed || blocked || !actor}
        onClick={() => {
          setOpened(true);
          if (!unknown) {
            setInterrupted(false);
            setError(null);
          }
        }}
        className="grid size-9 shrink-0 place-items-center rounded-control text-danger hover:bg-interactive disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
      >
        <UiIcon name="delete_forever" />
      </button>
      <WorkspaceDialog
        open={opened}
        onClose={() => {
          if (!live.current.inFlight) setOpened(false);
        }}
        title={t("comicReadingListRemoval.permanentlyRemoveReadingList")}
        width="xl"
        closeDisabled={pending}
      >
        <div className="grid min-w-0 gap-4">
          <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-meta">
            <dt>{t("comicReadingListRemoval.name")}</dt>
            <dd className="break-words">{snapshot.name}</dd>
            <dt>{t("comicReadingListRemoval.members")}</dt>
            <dd>{snapshot.items.length}</dd>
            <dt>{t("comicReadingListRemoval.state")}</dt>
            <dd>{t("comicReadingListRemoval.archived")}</dd>
            <dt>{t("comicReadingListRemoval.mediaFiles")}</dt>
            <dd>{t("comicReadingListRemoval.kept")}</dd>
          </dl>
          <label className="grid min-w-0 gap-1 text-meta text-ink-2">{t("comicReadingListRemoval.exactListName")}<TextInput
              autoComplete="off"
              value={confirmation}
              disabled={pending || unknown}
              maxLength={256}
              onChange={(event) => setConfirmation(event.target.value)}
            />
          </label>
          {error && (
            <p role="alert" className="break-words text-meta text-danger">
              {error}
            </p>
          )}
          {unknown && (
            <p role="status" className="text-meta text-ink-2">{t("comicReadingListRemoval.removalOutcomeUnconfirmedNoRequest")}</p>
          )}
          <div className="flex flex-wrap justify-end gap-2 border-t border-rule pt-3">
            <Button variant="ghost" disabled={pending} onClick={() => setOpened(false)}>{t("comicReadingListRemoval.close")}</Button>
            {unknown ? (
              <Button
                variant="secondary"
                disabled={pending || !allowed || !actor}
                onClick={() => void execute("absent")}
              >
                <UiIcon name="refresh" />{t("comicReadingListRemoval.checkRemoval")}</Button>
            ) : (
              <Button
                variant="danger"
                disabled={
                  pending || !allowed || !actor || interrupted || confirmation !== snapshot.name
                }
                onClick={() => void execute("remove")}
              >
                <UiIcon name="delete_forever" />
                {pending ? t("comicReadingListRemoval.removing") : t("comicReadingListRemoval.removeListPermanently")}
              </Button>
            )}
          </div>
          {unknown && (
            <Button
              variant="secondary"
              disabled={pending || !allowed || !actor}
              onClick={() => void execute("retained")}
            >
              <UiIcon name="fact_check" />{t("comicReadingListRemoval.reviewRetainedList")}</Button>
          )}
        </div>
      </WorkspaceDialog>
    </>
  );
}
