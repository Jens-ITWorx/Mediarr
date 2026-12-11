import type { AudiobookChapter as EditableChapter } from "@mediarr/contracts/list-responses";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { Button, SectionLabel, TextInput, StateChip } from "../components/ui/index.js";
import { chapterPayload, type ChapterDraft } from "./audiobook-chapters.js";
import { t } from "../i18n/messages.js";
import { jobTypeLabel } from "../lib/held-back.js";
import { statusLabel } from "../lib/status-catalog.js";

export type { AudiobookChapter as EditableChapter } from "@mediarr/contracts/list-responses";

function chapterSnapshot(chapters: EditableChapter[]): string {
  return JSON.stringify(
    chapters.map(({ idx, title, startSeconds, endSeconds, locked, source, provenance }) => ({
      idx,
      title,
      startSeconds,
      endSeconds,
      locked,
      source,
      provenance: provenance ?? null,
    }))
  );
}

interface ChapterReviewSnapshot {
  editionId: string;
  totalDurationSeconds: number | null;
  chapters: EditableChapter[];
  revision: string;
}

function parseChapterReview(value: unknown): ChapterReviewSnapshot {
  const snapshot = value as ChapterReviewSnapshot | null;
  if (
    !snapshot ||
    typeof snapshot !== "object" ||
    typeof snapshot.editionId !== "string" ||
    typeof snapshot.revision !== "string" ||
    !/^[a-f0-9]{64}$/.test(snapshot.revision) ||
    (snapshot.totalDurationSeconds !== null &&
      (typeof snapshot.totalDurationSeconds !== "number" ||
        !Number.isFinite(snapshot.totalDurationSeconds) ||
        snapshot.totalDurationSeconds < 0)) ||
    !Array.isArray(snapshot.chapters) ||
    snapshot.chapters.length > 10_000 ||
    snapshot.chapters.some(
      (chapter) =>
        !chapter ||
        !Number.isSafeInteger(chapter.idx) ||
        typeof chapter.title !== "string" ||
        chapter.title.length > 4096 ||
        typeof chapter.startSeconds !== "number" ||
        !Number.isFinite(chapter.startSeconds) ||
        (chapter.endSeconds !== null &&
          (typeof chapter.endSeconds !== "number" || !Number.isFinite(chapter.endSeconds))) ||
        typeof chapter.locked !== "boolean" ||
        !["manual", "provider", "embedded"].includes(chapter.source) ||
        (chapter.provenance != null &&
          (typeof chapter.provenance !== "string" || chapter.provenance.length > 4096))
    )
  )
    throw new Error(t("audiobookWorkflows.theServerReturnedAnInvalid"));
  return snapshot;
}

interface ChapterSaveTicket {
  editionId: string;
  actorId: string;
  epoch: number;
  connectivity: number;
  baseline: string;
  duration: number | null;
  expectedRevision: string;
  chapterQueryKey: readonly unknown[];
  body: ReturnType<typeof chapterPayload>;
}

export function ChapterEditor({
  editionId,
  chapters,
  duration,
  canEdit,
  actorId,
  onEditingChange,
}: {
  editionId: string;
  chapters: EditableChapter[];
  duration: number | null;
  canEdit: boolean;
  actorId: string | null;
  onEditingChange?: (editing: boolean) => void;
}) {
  const qc = useQueryClient();
  const [drafts, setDrafts] = useState<ChapterDraft[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState<{
    epoch: number;
    actorId: string;
    editionId: string;
  } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const editing = drafts !== null;
  useEffect(() => { onEditingChange?.(editing); }, [editing, onEditingChange]);
  useEffect(() => () => onEditingChange?.(false), [onEditingChange]);
  const wasEditing = useRef(false);
  const current = useRef({ editionId, actorId, canEdit });
  const epoch = useRef(0);
  if (current.current.editionId !== editionId || current.current.actorId !== actorId)
    epoch.current++;
  current.current = { editionId, actorId, canEdit };
  const hasCurrentAck =
    confirmed?.actorId === actorId &&
    confirmed?.editionId === editionId &&
    confirmed?.epoch === epoch.current;
  const connectivity = useRef(0);
  const alive = useRef(true);
  const inFlight = useRef(false);
  const reviewed = useRef<Omit<ChapterSaveTicket, "body" | "connectivity"> | null>(null);
  const chapterQueryKey = [
    "audiobook-chapter-snapshot",
    editionId,
    actorId,
    epoch.current,
  ] as const;
  const chapterReview = useQuery({
    queryKey: chapterQueryKey,
    queryFn: async () =>
      parseChapterReview(await api<unknown>(`/audiobooks/${editionId}/chapters`)),
    enabled: canEdit && Boolean(actorId),
    networkMode: "always",
    retry: false,
    staleTime: 0,
  });
  const reviewReady =
    chapterReview.isSuccess &&
    !chapterReview.isError &&
    !chapterReview.isFetching &&
    chapterReview.data.editionId === editionId &&
    /^[a-f0-9]{64}$/.test(chapterReview.data.revision) &&
    chapterReview.data.totalDurationSeconds === duration &&
    Array.isArray(chapterReview.data.chapters) &&
    chapterSnapshot(chapterReview.data.chapters) === chapterSnapshot(chapters);
  useEffect(() => {
    alive.current = true;
    const changed = () => {
      connectivity.current++;
    };
    window.addEventListener("online", changed);
    window.addEventListener("offline", changed);
    return () => {
      alive.current = false;
      epoch.current++;
      window.removeEventListener("online", changed);
      window.removeEventListener("offline", changed);
    };
  }, []);
  useEffect(() => {
    if (editing) heading.current?.focus();
    else if (wasEditing.current) editButton.current?.focus();
    wasEditing.current = editing;
  }, [editing]);
  const save = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: async (ticket: ChapterSaveTicket) => {
      const assertCurrent = () => {
        if (navigator.onLine === false)
          throw new Error(t("audiobookWorkflows.youAreOfflineReconnectAnd"));
        if (
          !alive.current ||
          epoch.current !== ticket.epoch ||
          connectivity.current !== ticket.connectivity ||
          current.current.editionId !== ticket.editionId ||
          current.current.actorId !== ticket.actorId ||
          !current.current.canEdit
        )
          throw new Error(t("audiobookWorkflows.chapterEditingAuthorityChangedReview"));
      };
      assertCurrent();
      const [session, mode, detail] = await Promise.all([
        api<{ user: { id: string; role: string } }>("/auth/session"),
        api<{ observe: boolean }>("/operations/observe"),
        api<{
          editionId: string;
          totalDurationSeconds: number | null;
          chapters: EditableChapter[];
          revision: string;
        }>(`/audiobooks/${ticket.editionId}/chapters`),
      ]);
      assertCurrent();
      if (
        session?.user?.id !== ticket.actorId ||
        session.user.role !== "admin" ||
        mode?.observe !== false
      )
        throw new Error(t("audiobookWorkflows.accountOrRuntimePermissionsChanged"));
      const fresh = parseChapterReview(detail);
      if (
        fresh?.editionId !== ticket.editionId ||
        fresh.revision !== ticket.expectedRevision ||
        !Array.isArray(fresh.chapters) ||
        fresh.totalDurationSeconds !== ticket.duration ||
        chapterSnapshot(fresh.chapters) !== ticket.baseline
      )
        throw new Error(t("audiobookWorkflows.theChapterTimelineChangedAfter"));
      const result = await api<{
        editionId: string;
        totalDurationSeconds: number | null;
        revision: string;
        chapters: EditableChapter[];
        locked: boolean;
      }>(`/audiobooks/${ticket.editionId}/chapters`, {
        method: "PUT",
        body: JSON.stringify({ chapters: ticket.body, expectedRevision: ticket.expectedRevision }),
      });
      if (
        result?.locked !== true ||
        result.editionId !== ticket.editionId ||
        result.totalDurationSeconds !== ticket.duration ||
        !/^[a-f0-9]{64}$/.test(result.revision) ||
        !Array.isArray(result.chapters) ||
        result.chapters.some((chapter) => chapter.locked !== true || chapter.source !== "manual") ||
        JSON.stringify(
          result.chapters.map(({ idx, title, startSeconds, endSeconds }) => ({
            idx,
            title,
            startSeconds,
            endSeconds,
          }))
        ) !== JSON.stringify(ticket.body)
      )
        throw new Error(t("audiobookWorkflows.theServerReturnedAnUnverified"));
      try {
        parseChapterReview(result);
      } catch {
        throw new Error(t("audiobookWorkflows.theServerReturnedAnUnverified"));
      }
      return { ticket, chapters: result.chapters, snapshot: result };
    },
    onSuccess: async ({ ticket, chapters, snapshot }) => {
      if (
        !alive.current ||
        epoch.current !== ticket.epoch ||
        current.current.actorId !== ticket.actorId
      )
        return;
      qc.setQueryData<{ edition: { identityId: string; chapters: EditableChapter[] } }>(
        ["audiobook", ticket.editionId],
        (data) =>
          data?.edition?.identityId === ticket.editionId
            ? { ...data, edition: { ...data.edition, chapters } }
            : data
      );
      setDrafts(null);
      qc.setQueryData(ticket.chapterQueryKey, snapshot);
      setConfirmed({ epoch: ticket.epoch, actorId: ticket.actorId, editionId: ticket.editionId });
      setNotice(null);
      try {
        await qc.fetchQuery({
          queryKey: ["audiobook", ticket.editionId],
          queryFn: () => api(`/audiobooks/${ticket.editionId}`),
          networkMode: "always",
          retry: false,
          staleTime: 0,
        });
      } catch {
        if (
          alive.current &&
          epoch.current === ticket.epoch &&
          current.current.actorId === ticket.actorId
        )
          setNotice(t("residual.chapters_were_saved_but_current_details_could_not_be_6c657a"));
      }
    },
    onError: async (_error, ticket) => {
      if (!alive.current || epoch.current !== ticket.epoch || navigator.onLine === false) return;
      await Promise.allSettled([
        qc.fetchQuery({
          queryKey: ticket.chapterQueryKey,
          queryFn: async () =>
            parseChapterReview(await api<unknown>(`/audiobooks/${ticket.editionId}/chapters`)),
          networkMode: "always",
          retry: false,
          staleTime: 0,
        }),
        qc.fetchQuery({
          queryKey: ["session"],
          queryFn: () => api("/auth/session"),
          networkMode: "always",
          retry: false,
          staleTime: 0,
        }),
        qc.fetchQuery({
          queryKey: ["operations-observe"],
          queryFn: () => api("/operations/observe"),
          networkMode: "always",
          retry: false,
          staleTime: 0,
        }),
        qc.fetchQuery({
          queryKey: ["audiobook", ticket.editionId],
          queryFn: () => api(`/audiobooks/${ticket.editionId}`),
          networkMode: "always",
          retry: false,
          staleTime: 0,
        }),
      ]);
    },
    onSettled: () => {
      inFlight.current = false;
    },
  });
  const update = (index: number, field: keyof ChapterDraft, value: string) => {
    setDrafts(
      (current) =>
        current?.map((row, i) => (i === index ? { ...row, [field]: value } : row)) ?? null
    );
    setError(null);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (inFlight.current) return;
    if (!canEdit) {
      setError(t("residual.editing_is_unavailable_while_observe_mode_is_active__7f29fd"));
      return;
    }
    try {
      const review = reviewed.current;
      if (!review || review.epoch !== epoch.current || review.actorId !== actorId)
        throw new Error(t("audiobookWorkflows.chapterEditingAuthorityChangedCancel"));
      const ticket = {
        ...review,
        connectivity: connectivity.current,
        body: structuredClone(chapterPayload(drafts ?? [], review.duration)),
      };
      inFlight.current = true;
      save.mutate(ticket);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("residual.check_chapter_times_dd29cf"));
    }
  };
  return (
    <section className="mt-8" aria-label={t("audiobookWorkflows.chapters")}>
      <SectionLabel trailing={`${chapters.length}`}>
        {t("audiobookWorkflows.chapters")}
      </SectionLabel>
      {canEdit && chapterReview.isError && (
        <div role="alert" className="mb-3 text-sm text-danger">
          {t("audiobookWorkflows.chapterReviewCouldNotBe")}
          <Button variant="secondary" onClick={() => void chapterReview.refetch()}>
            {t("audiobookWorkflows.retryChapterReview")}
          </Button>
        </div>
      )}
      {canEdit && chapterReview.isSuccess && !chapterReview.isFetching && !reviewReady && (
        <div role="status" className="mb-3 text-sm text-ink-2">
          {t("audiobookWorkflows.chapterDetailsChanged")}
          <Button
            variant="secondary"
            onClick={() =>
              void Promise.allSettled([
                qc.fetchQuery({
                  queryKey: ["audiobook", editionId],
                  queryFn: () => api(`/audiobooks/${editionId}`),
                  networkMode: "always",
                  retry: false,
                  staleTime: 0,
                }),
                chapterReview.refetch(),
              ])
            }
          >
            {t("audiobookWorkflows.refreshChapters")}
          </Button>
        </div>
      )}
      {!drafts ? (
        <>
          {chapters.length === 0 ? (
            <p className="mb-3 text-sm text-ink-2">
              {t("audiobookWorkflows.noChaptersHaveBeenAdded")}
            </p>
          ) : (
            <ol className="mb-3 space-y-2">
              {chapters.map((chapter) => (
                <li key={chapter.idx} className="flex flex-wrap gap-3 text-sm">
                  <span className="text-xs text-ink-3">
                    {chapter.startSeconds}s
                    {chapter.endSeconds != null ? ` – ${chapter.endSeconds}s` : ""}
                  </span>
                  <span>{chapter.title}</span>
                  <span className="text-xs text-ink-3">
                    {chapter.locked ? t("audiobookWorkflows.manualLocked") : chapter.source}
                  </span>
                </li>
              ))}
            </ol>
          )}
          {canEdit && (
            <Button
              ref={editButton}
              disabled={save.isPending || !reviewReady}
              onClick={() => {
                if (!actorId || inFlight.current || !reviewReady) return;
                reviewed.current = {
                  editionId,
                  actorId,
                  epoch: epoch.current,
                  baseline: chapterSnapshot(chapters),
                  duration,
                  expectedRevision: chapterReview.data!.revision,
                  chapterQueryKey,
                };
                setDrafts(
                  chapters.map((c) => ({
                    title: c.title,
                    start: String(c.startSeconds),
                    end: c.endSeconds == null ? "" : String(c.endSeconds),
                  }))
                );
                setError(null);
                save.reset();
                setNotice(null);
                setConfirmed(null);
              }}
            >
              {t("audiobookWorkflows.editChapters")}
            </Button>
          )}
          {hasCurrentAck && notice && (
            <p role="status" className="mt-2 border-l-2 border-warning pl-3 text-sm text-ink-2">
              {notice}
            </p>
          )}
          {hasCurrentAck && !notice && (
            <p role="status" className="mt-2 text-sm text-success">
              {t("audiobookWorkflows.chaptersSavedManualChaptersAre")}
            </p>
          )}
        </>
      ) : (
        <form onSubmit={submit} className="space-y-3 border-l-2 border-accent pl-4">
          <h3 ref={heading} tabIndex={-1} className="font-medium">
            {t("audiobookWorkflows.editChapterTimeline")}
          </h3>
          <p className="text-sm text-ink-2">{t("audiobookWorkflows.useSecondsMmSsOr")}</p>
          <fieldset disabled={save.isPending || !canEdit} className="space-y-3">
            {drafts.map((draft, index) => (
              <div key={index} className="flex flex-wrap items-end gap-2 border-b border-rule pb-3">
                <label className="grid flex-1 gap-1 text-xs">
                  {t("audiobookWorkflows.chapterTitle", { index: index + 1 })}
                  <TextInput
                    value={draft.title}
                    onChange={(e) => update(index, "title", e.target.value)}
                    required
                  />
                </label>
                <label className="grid gap-1 text-xs">
                  {t("audiobookWorkflows.start")}
                  <TextInput
                    aria-label={t("audiobookWorkflows.chapterStart", { index: index + 1 })}
                    value={draft.start}
                    onChange={(e) => update(index, "start", e.target.value)}
                    className="w-28"
                    required
                  />
                </label>
                <label className="grid gap-1 text-xs">
                  {t("audiobookWorkflows.endOptional")}
                  <TextInput
                    aria-label={t("audiobookWorkflows.chapterEnd", { index: index + 1 })}
                    value={draft.end}
                    onChange={(e) => update(index, "end", e.target.value)}
                    className="w-28"
                  />
                </label>
                <Button
                  type="button"
                  aria-label={t("audiobookWorkflows.removeChapter", { index: index + 1 })}
                  onClick={() => setDrafts(drafts.filter((_, i) => i !== index))}
                >
                  {t("audiobookWorkflows.remove")}
                </Button>
              </div>
            ))}
            <Button
              type="button"
              onClick={() =>
                setDrafts([
                  ...drafts,
                  {
                    title: t("audiobookWorkflows.chapter", { length: drafts.length + 1 }),
                    start: drafts.at(-1)?.end || "0",
                    end: "",
                  },
                ])
              }
            >
              {t("audiobookWorkflows.addChapter")}
            </Button>
          </fieldset>
          {drafts.length === 0 && (
            <p className="text-sm text-warning">
              {t("audiobookWorkflows.savingAnEmptyListRemoves")}
            </p>
          )}
          {(error || save.error) && (
            <p role="alert" className="text-sm text-danger">
              {error || save.error?.message}
            </p>
          )}
          <div className="flex gap-2">
            <Button type="submit" variant="primary" disabled={save.isPending || !canEdit}>
              {save.isPending
                ? t("audiobookWorkflows.saving")
                : t("audiobookWorkflows.saveChapters")}
            </Button>
            <Button
              type="button"
              disabled={save.isPending}
              onClick={() => {
                if (inFlight.current) return;
                setDrafts(null);
                editButton.current?.focus();
              }}
            >
              {t("audiobookWorkflows.cancel")}
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}

export function AudiobookJobStatus({
  jobId,
  label,
  editionId,
}: {
  jobId: string;
  label: string;
  editionId: string;
}) {
  const qc = useQueryClient();
  const job = useQuery({
    queryKey: ["audiobook-job", jobId],
    queryFn: () =>
      api<{ status: string; phase: string | null; error: { message?: string } | null }>(
        `/jobs/${jobId}`
      ),
    refetchInterval: (query) =>
      ["succeeded", "failed", "cancelled"].includes(query.state.data?.status ?? "") ? false : 2000,
  });
  useEffect(() => {
    if (job.data?.status === "succeeded") {
      void qc.invalidateQueries({ queryKey: ["audiobook", editionId] });
      void qc.invalidateQueries({ queryKey: ["audiobook-reps", editionId] });
    }
  }, [job.data?.status, editionId, qc]);
  return (
    <div className="mt-4 border-l-2 border-info pl-3 text-sm" role="status" aria-live="polite">
      <span className="mr-2">{jobTypeLabel(label)}</span>
      <StateChip
        tone={
          job.data?.status === "failed"
            ? "danger"
            : job.data?.status === "succeeded"
              ? "success"
              : "info"
        }
      >
        {job.data?.status ?? t("audiobookWorkflows.queued")}
      </StateChip>
      {job.data?.phase && <p>{statusLabel(jobTypeLabel(job.data.phase))}</p>}
      {job.data?.error?.message && <p className="text-danger">{job.data.error.message}</p>}
      {job.isError && (
        <p className="text-warning">
          {t("audiobookWorkflows.jobStatusCouldNotBe")}
          <Button onClick={() => void job.refetch()}>{t("audiobookWorkflows.retryStatus")}</Button>
        </p>
      )}
      <p className="mt-1 text-xs text-ink-3">{t("audiobookWorkflows.job", { jobId })}</p>
    </div>
  );
}
