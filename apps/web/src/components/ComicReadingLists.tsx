import { autoFocusWithFinePointer } from "../lib/pointer.js";
import { createRequestId } from "../lib/request-id.js";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { Button, TextInput } from "./ui/index.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { UiIcon } from "./UiIcon.js";
import { ComicReadingListRemoval } from "./ComicReadingListRemoval.js";
import { ComicReadingListBrowse } from "./ComicReadingListBrowse.js";
import {
  COMIC_READING_LIST_LIMITS,
  comicReadingListDetailQueryKey as detailQueryKey,
  comicReadingListMetadataOptions,
  comicReadingListDraftFromSnapshot,
  comicReadingListChange,
  comicReadingListHasChanges,
  comicReadingListMemberLabel,
  comicReadingListSourceLabel,
  parseComicReadingListSnapshot,
  parseComicReadingListPage,
  parseComicReadingListIssuePage,
  comicReadingListCreateAckSchema,
  comicReadingListAcknowledgement,
  comicReadingListLifecycleAcknowledgement,
  comicReadingListCreation,
  requestComicReadingListWrite,
  readComicReadingListState,
  comicReadingListReviewQuerySignature,
  type ComicReadingListIssueCandidate,
  type ComicReadingListSnapshot,
  type ComicReadingListDraftMember,
} from "../lib/comic-reading-lists.js";
import { t } from "../i18n/messages.js";

const snapshotPath = (id: string) => `/comics/reading-lists/${encodeURIComponent(id)}/metadata`;
const summaryQueryKey = ["comics", "reading-lists"] as const;
const activeWrites = new Set<string>();
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const modeAllowed = (v: unknown) => record(v) && v.observe === false;
type Draft = { name: string; description: string; members: ComicReadingListDraftMember[] };
type Review = { actor: string; before: ComicReadingListSnapshot; draft: Draft; archived?: boolean };
const immutable = <T,>(value: T): T => {
  if (value && typeof value === "object") {
    Object.values(value).forEach(immutable);
    Object.freeze(value);
  }
  return value;
};

export function ComicReadingLists({ onLibrary }: { onLibrary: () => void }) {
  const qc = useQueryClient(),
    session = useSession();
  const observe = useQuery({
    queryKey: ["operations-observe"],
    queryFn: () => readComicReadingListState("/operations/observe"),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const [busy, setBusy] = useState(false);
  const user = record(session.data) && record(session.data.user) ? session.data.user : null;
  const actor = typeof user?.id === "string" && user.id ? user.id : undefined;
  const role = user?.role;
  const isAdmin = !!actor && role === "admin";
  const canWrite =
    session.isSuccess &&
    !session.isFetching &&
    isAdmin &&
    observe.isSuccess &&
    !observe.isFetching &&
    modeAllowed(observe.data) &&
    !busy;
  const disabledReason = !isAdmin
    ? t("comicReadingLists.administratorAccessIsRequiredTo")
    : t("comicReadingLists.currentPermissionsAndObserveState");
  const [listState, setListState] = useState<"active" | "archived" | "all">("active");
  const [removedIds, setRemovedIds] = useState<string[]>([]);
  const [removalReviewEpoch, setRemovalReviewEpoch] = useState(0);
  const lists = useInfiniteQuery({
    queryKey: [...summaryQueryKey, listState],
    queryFn: async ({ pageParam }) =>
      parseComicReadingListPage(
        await readComicReadingListState(
          `/comics/reading-lists?limit=50&offset=${pageParam}&state=${listState}`
        ),
        pageParam
      ),
    initialPageParam: 0,
    getNextPageParam: (last) =>
      last.pagination.hasMore ? last.pagination.offset + last.pagination.limit : undefined,
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: Infinity,
    refetchOnMount: "always",
  });
  const rows = useMemo(
    () =>
      (lists.data?.pages.flatMap((page) => page.lists) ?? []).filter(
        (row) => !removedIds.includes(row.id)
      ),
    [lists.data, removedIds]
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [browseId, setBrowseId] = useState<string | null>(null);
  const metadata = useQuery(comicReadingListMetadataOptions(selectedId));
  const [base, setBase] = useState<ComicReadingListSnapshot | null>(null);
  const canEdit =
    canWrite && base?.archivedAt === null && metadata.isSuccess && !metadata.isFetching;
  const [name, setName] = useState(""),
    [description, setDescription] = useState("");
  const [members, setMembers] = useState<ComicReadingListDraftMember[]>([]);
  const initializedId = useRef<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [archiveMode, setArchiveMode] = useState<boolean | null>(null);
  const [needsFreshReview, setNeedsFreshReview] = useState(false);
  const [latestLoaded, setLatestLoaded] = useState(false),
    [latestAcknowledged, setLatestAcknowledged] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState(""),
    [createDescription, setCreateDescription] = useState("");
  const [createOutcomeUnknown, setCreateOutcomeUnknown] = useState(false);
  const [createReview, setCreateReview] = useState<{
    actor: string;
    name: string;
    description: string;
  } | null>(null);
  const [descriptorSeries, setDescriptorSeries] = useState(""),
    [descriptorIssue, setDescriptorIssue] = useState("");
  const [issueSearch, setIssueSearch] = useState(""),
    [linkTargetKey, setLinkTargetKey] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<Error | null>(null),
    [createError, setCreateError] = useState<Error | null>(null);
  const reviewed = useRef<Review | null>(null);
  const adopting = useRef(false);
  const lifecycle = useRef({ mounted: true, epoch: 0, pending: false });
  const live = useRef({ selectedId, actor, role });
  live.current = { selectedId, actor, role };
  const issueQuery = useInfiniteQuery({
    queryKey: ["comics", "reading-list-issues", issueSearch.trim()],
    queryFn: async ({ pageParam }) =>
      parseComicReadingListIssuePage(
        await readComicReadingListState(
          `/comics/reading-lists/operator/issues?q=${encodeURIComponent(issueSearch.trim())}&limit=25&offset=${pageParam}`
        ),
        pageParam
      ),
    initialPageParam: 0,
    getNextPageParam: (last) =>
      last.pagination.hasMore ? last.pagination.offset + last.pagination.limit : undefined,
    enabled: selectedId !== null && issueSearch.trim().length >= 2,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const issueCandidates = issueQuery.data?.pages.flatMap((page) => page.issues) ?? [];
  const changed = !!base && comicReadingListHasChanges(base, { name, description, members });
  useEffect(() => {
    if (!selectedId && rows.length)
      setSelectedId(rows.find((row) => row.selectable && !row.oversized)?.id ?? null);
  }, [rows, selectedId]);
  useEffect(() => {
    if (
      !selectedId ||
      metadata.isFetching ||
      !metadata.isSuccess ||
      metadata.data?.id !== selectedId ||
      initializedId.current === selectedId
    )
      return;
    initializedId.current = selectedId;
    setBase(metadata.data);
    setName(metadata.data.name);
    setDescription(metadata.data.description ?? "");
    setMembers(comicReadingListDraftFromSnapshot(metadata.data));
    setNeedsFreshReview(false);
    setLatestLoaded(false);
    setLatestAcknowledged(false);
  }, [metadata.data, metadata.isFetching, metadata.isSuccess, selectedId]);
  useEffect(() => {
    lifecycle.current.mounted = true;
    const interrupt = () => {
      lifecycle.current.epoch++;
      reviewed.current = null;
      setCreateReview(null);
      setNeedsFreshReview(true);
      setLatestLoaded(false);
      setLatestAcknowledged(false);
      setNotice(t("residual.review_interrupted_draft_retained_refresh_required_2dcfa4"));
    };
    const visibility = () => {
      if (document.visibilityState !== "visible") interrupt();
    };
    window.addEventListener("offline", interrupt);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      lifecycle.current.mounted = false;
      lifecycle.current.epoch++;
      window.removeEventListener("offline", interrupt);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);
  useEffect(() => {
    lifecycle.current.epoch++;
    reviewed.current = null;
    setCreateReview(null);
    if (!isAdmin || !modeAllowed(observe.data)) {
      setNeedsFreshReview(true);
      setLatestLoaded(false);
      setLatestAcknowledged(false);
    }
  }, [actor, role, observe.data]);
  useEffect(() => {
    const watched = new Set(
      [["session"], ["operations-observe"], detailQueryKey(selectedId ?? "none")].map((key) =>
        JSON.stringify(key)
      )
    );
    const signature = () =>
      comicReadingListReviewQuerySignature(
        [...watched].map((key) => qc.getQueryState(JSON.parse(key)))
      );
    let previous = signature();
    return qc.getQueryCache().subscribe((event) => {
      if (!watched.has(JSON.stringify(event.query.queryKey))) return;
      const next = signature();
      if (next === previous) return;
      previous = next;
      if (adopting.current || (!reviewed.current && !createReview && !lifecycle.current.pending))
        return;
      lifecycle.current.epoch++;
      reviewed.current = null;
      setCreateReview(null);
      setNeedsFreshReview(true);
      setLatestLoaded(false);
      setLatestAcknowledged(false);
      setNotice(t("residual.current_list_or_permissions_changed_draft_retained_r_71ad42"));
    });
  }, [qc, selectedId, createReview]);
  function captureReview() {
    if (!base || !canEdit || lifecycle.current.pending) return;
    setArchiveMode(null);
    reviewed.current = immutable(
      structuredClone({
        actor: live.current.actor!,
        before: base,
        draft: { name, description, members },
      })
    );
    setSaveError(null);
    setReviewOpen(true);
  }
  function captureLifecycleReview(archived: boolean) {
    if (
      !base ||
      !canWrite ||
      changed ||
      metadata.isFetching ||
      !metadata.isSuccess ||
      lifecycle.current.pending
    )
      return;
    if ((base.archivedAt !== null) === archived) {
      reviewed.current = null;
      setNotice(archived ? t("residual.this_list_is_already_archived_4e89be") : t("residual.this_list_is_already_active_e819ba"));
      return;
    }
    reviewed.current = immutable(
      structuredClone({
        actor: live.current.actor!,
        before: base,
        draft: { name, description, members },
        archived,
      })
    );
    setArchiveMode(archived);
    setSaveError(null);
    setReviewOpen(true);
  }
  function begin(target: string) {
    if (lifecycle.current.pending || activeWrites.has(target)) {
      setNotice(t("residual.a_request_for_this_target_is_already_in_flight_9ed269"));
      return null;
    }
    activeWrites.add(target);
    lifecycle.current.pending = true;
    setBusy(true);
    return lifecycle.current.epoch;
  }
  function valid(epoch: number, actor: string, id?: string) {
    if (
      !lifecycle.current.mounted ||
      lifecycle.current.epoch !== epoch ||
      live.current.actor !== actor ||
      live.current.role !== "admin" ||
      (id && live.current.selectedId !== id) ||
      !navigator.onLine ||
      document.visibilityState !== "visible"
    )
      throw new Error(t("comicReadingLists.reviewInterrupted"));
  }
  async function fresh(actor: string, id?: string) {
    const [current, mode, metadata] = await Promise.all([
      readComicReadingListState("/auth/session"),
      readComicReadingListState("/operations/observe"),
      id ? readComicReadingListState(snapshotPath(id)) : Promise.resolve(null),
    ]);
    if (
      !record(current) ||
      !record(current.user) ||
      current.user.id !== actor ||
      current.user.role !== "admin" ||
      !modeAllowed(mode)
    )
      throw new Error(t("comicReadingLists.currentPermissionsRefusedTheChange"));
    const snapshot = id ? parseComicReadingListSnapshot(metadata) : null;
    if (snapshot && snapshot.id !== id) throw new Error(t("comicReadingLists.wrongReadingListIdentity"));
    return snapshot;
  }
  async function saveNow() {
    const selection = reviewed.current;
    if (!selection || !canWrite || (needsFreshReview && !(latestLoaded && latestAcknowledged)))
      return;
    const target = selection.before.id,
      epoch = begin(target);
    if (epoch === null) return;
    let sent = false;
    try {
      const current = await fresh(selection.actor, selection.before.id);
      valid(epoch, selection.actor, selection.before.id);
      if (JSON.stringify(current) !== JSON.stringify(selection.before))
        throw new Error(t("comicReadingLists.theListChangedAfterReview"));
      const proposal = comicReadingListChange(selection.before, selection.draft);
      sent = true;
      const raw = await requestComicReadingListWrite(snapshotPath(selection.before.id), "PUT", {
        expectedRevision: selection.before.revision,
        ...proposal,
      });
      valid(epoch, selection.actor, selection.before.id);
      const ack = comicReadingListAcknowledgement(raw, selection.before, selection.draft);
      const confirmed = await fresh(selection.actor, selection.before.id);
      valid(epoch, selection.actor, selection.before.id);
      if (JSON.stringify(confirmed) !== JSON.stringify(ack))
        throw new Error(t("comicReadingLists.currentStateDiffersFromAcknowledgement"));
      initializedId.current = ack.id;
      setBase(ack);
      setName(ack.name);
      setDescription(ack.description ?? "");
      setMembers(comicReadingListDraftFromSnapshot(ack));
      adopting.current = true;
      try {
        qc.setQueryData(detailQueryKey(ack.id), ack);
      } finally {
        adopting.current = false;
      }
      setNeedsFreshReview(false);
      setReviewOpen(false);
      setNotice(t("residual.reading_list_changes_saved_a4a7c8"));
      reviewed.current = null;
      void lists.refetch();
    } catch (error) {
      if (lifecycle.current.mounted) {
        setSaveError(error instanceof Error ? error : new Error(t("comicReadingLists.unverifiedSave")));
        setNeedsFreshReview(true);
        setLatestLoaded(false);
        setLatestAcknowledged(false);
        reviewed.current = null;
        setNotice(
          sent
            ? t("residual.the_save_response_was_unclear_draft_retained_refresh_1a5d1a")
            : t("residual.the_list_changed_after_review_or_permissions_changed_3d890e")
        );
      }
    } finally {
      activeWrites.delete(target);
      lifecycle.current.pending = false;
      if (lifecycle.current.mounted) setBusy(false);
    }
  }
  async function createNow() {
    const selection = createReview;
    if (!selection || !canWrite || createOutcomeUnknown) return;
    const target = "create",
      epoch = begin(target);
    if (epoch === null) return;
    let sent = false;
    try {
      await fresh(selection.actor);
      valid(epoch, selection.actor);
      sent = true;
      const ack = comicReadingListCreateAckSchema.parse(
        await requestComicReadingListWrite("/comics/reading-lists", "POST", {
          name: selection.name,
          ...(selection.description !== "" ? { description: selection.description } : {}),
        })
      );
      const confirmed = comicReadingListCreation(
        await fresh(selection.actor, ack.id),
        ack.id,
        selection
      );
      valid(epoch, selection.actor);
      initializedId.current = ack.id;
      adopting.current = true;
      try {
        qc.setQueryData(detailQueryKey(ack.id), confirmed);
      } finally {
        adopting.current = false;
      }
      setSelectedId(ack.id);
      setBase(confirmed);
      setName(confirmed.name);
      setDescription(confirmed.description ?? "");
      setMembers([]);
      setCreateOpen(false);
      setCreateName("");
      setCreateDescription("");
      setCreateReview(null);
      setNeedsFreshReview(false);
      setListState("active");
      setNotice(t("residual.reading_list_created_4d5bdf"));
      void qc.invalidateQueries({ queryKey: summaryQueryKey });
    } catch (error) {
      if (lifecycle.current.mounted) {
        setCreateError(error instanceof Error ? error : new Error(t("comicReadingLists.unverifiedCreate")));
        setCreateReview(null);
        setCreateOutcomeUnknown(sent);
        setNotice(
          t("residual.create_outcome_unverified_exact_draft_retained_refre_988a0f")
        );
      }
    } finally {
      activeWrites.delete(target);
      lifecycle.current.pending = false;
      if (lifecycle.current.mounted) setBusy(false);
    }
  }
  async function saveLifecycleNow() {
    const selection = reviewed.current;
    if (
      !selection ||
      selection.archived === undefined ||
      !canWrite ||
      changed ||
      (needsFreshReview && !(latestLoaded && latestAcknowledged))
    )
      return;
    const target = selection.before.id,
      epoch = begin(target);
    if (epoch === null) return;
    let sent = false;
    try {
      const current = await fresh(selection.actor, target);
      valid(epoch, selection.actor, target);
      if (JSON.stringify(current) !== JSON.stringify(selection.before))
        throw new Error(t("comicReadingLists.theListChangedAfterReview"));
      sent = true;
      const raw = await requestComicReadingListWrite(
        `/comics/reading-lists/${encodeURIComponent(target)}/lifecycle`,
        "POST",
        { expectedRevision: selection.before.revision, archived: selection.archived },
        200
      );
      valid(epoch, selection.actor, target);
      const ack = comicReadingListLifecycleAcknowledgement(
        raw,
        selection.before,
        selection.archived
      );
      const confirmed = await fresh(selection.actor, target);
      valid(epoch, selection.actor, target);
      if (JSON.stringify(confirmed) !== JSON.stringify(ack))
        throw new Error(t("comicReadingLists.currentStateDiffersFromAcknowledgement"));
      setBase(ack);
      adopting.current = true;
      try {
        qc.setQueryData(detailQueryKey(target), ack);
      } finally {
        adopting.current = false;
      }
      setNeedsFreshReview(false);
      setLatestLoaded(false);
      setLatestAcknowledged(false);
      setReviewOpen(false);
      setArchiveMode(null);
      reviewed.current = null;
      setListState(selection.archived ? "archived" : "active");
      await qc.invalidateQueries({ queryKey: summaryQueryKey });
      setNotice(selection.archived ? t("residual.reading_list_archived_3daa21") : t("residual.reading_list_restored_775b46"));
    } catch (error) {
      if (lifecycle.current.mounted) {
        setSaveError(error instanceof Error ? error : new Error(t("comicReadingLists.unverifiedLifecycleChange")));
        reviewed.current = null;
        setNeedsFreshReview(true);
        setLatestLoaded(false);
        setLatestAcknowledged(false);
        setNotice(
          sent
            ? t("residual.lifecycle_outcome_unverified_refresh_the_current_lis_7419d2")
            : t("residual.the_list_or_permissions_changed_refresh_and_review_a_2aea45")
        );
      }
    } finally {
      activeWrites.delete(target);
      lifecycle.current.pending = false;
      if (lifecycle.current.mounted) setBusy(false);
    }
  }
  const save = {
    isPending: busy,
    isError: !!saveError,
    error: saveError,
    mutate: () => void (archiveMode === null ? saveNow() : saveLifecycleNow()),
  };
  const create = {
    isPending: busy,
    isError: !!createError,
    error: createError,
    mutate: () => void createNow(),
  };
  const selectList = (id: string) => {
    if (id === selectedId || lifecycle.current.pending) return;
    if (changed) {
      setNotice(t("residual.save_or_reset_the_draft_before_selecting_another_lis_967ed0"));
      return;
    }
    lifecycle.current.epoch++;
    reviewed.current = null;
    initializedId.current = null;
    setBase(null);
    setSelectedId(id);
    setReviewOpen(false);
    setArchiveMode(null);
    setNotice(null);
    setNeedsFreshReview(false);
  };
  const refreshIndex = async () => {
    if (lifecycle.current.pending) return;
    const result = await lists.refetch();
    if (result.isError) {
      setNotice(result.error.message);
      return;
    }
    setCreateOutcomeUnknown(false);
    setCreateError(null);
    setCreateReview(null);
    setNotice(t("residual.list_index_refreshed_review_the_visible_lists_before_dd2ef6"));
  };
  const refreshLatest = async () => {
    if (!selectedId || lifecycle.current.pending) return;
    const id = selectedId,
      epoch = lifecycle.current.epoch;
    try {
      const latest = parseComicReadingListSnapshot(
        await readComicReadingListState(snapshotPath(id))
      );
      if (
        !lifecycle.current.mounted ||
        live.current.selectedId !== id ||
        lifecycle.current.epoch !== epoch
      )
        return;
      initializedId.current = id;
      setBase(latest);
      setLatestLoaded(true);
      setLatestAcknowledged(false);
      setNeedsFreshReview(true);
      setSaveError(null);
      qc.setQueryData(detailQueryKey(id), latest);
      reviewed.current = null;
      setNotice(t("residual.current_state_refreshed_review_it_beside_your_retain_fbf675"));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : t("residual.could_not_refresh_current_list_410b58"));
    }
  };

  const addDescriptor = (event: FormEvent) => {
    event.preventDefault();
    if (!descriptorSeries.trim() || !descriptorIssue.trim() || !canEdit) return;
    setMembers((current) => [
      ...current,
      {
        key: `descriptor:${createRequestId()}`,
        kind: "descriptor",
        seriesTitle: descriptorSeries,
        issueIdentifier: descriptorIssue,
      },
    ]);
    setDescriptorSeries("");
    setDescriptorIssue("");
    setNotice(t("residual.unresolved_descriptor_added_to_the_draft_34948e"));
  };

  const chooseIssue = (candidate: ComicReadingListIssueCandidate) => {
    if (!canEdit || (!linkTargetKey && members.length >= COMIC_READING_LIST_LIMITS.maxItems))
      return;
    const alreadyPresent = members.some(
      (member) =>
        (member.kind === "existing" && member.issueIdentityId === candidate.id) ||
        (member.kind === "issue" && member.issueId === candidate.id)
    );
    if (alreadyPresent) {
      setNotice(t("residual.that_exact_issue_is_already_in_the_draft_c7f900"));
      return;
    }
    const chosen: ComicReadingListDraftMember = {
      key: `issue:${createRequestId()}`,
      kind: "issue",
      issueId: candidate.id,
      expectedIssueRevision: candidate.revision,
      seriesIdentityId: candidate.seriesIdentityId,
      seriesTitle: candidate.seriesTitle,
      issueIdentifier: candidate.issueIdentifier,
      title: candidate.title,
    };
    if (linkTargetKey) {
      setMembers((current) =>
        current.map((member) => (member.key === linkTargetKey ? chosen : member))
      );
      setLinkTargetKey(null);
      setNotice(t("residual.descriptor_replaced_with_the_explicitly_selected_iss_1642d2"));
    } else {
      setMembers((current) => [...current, chosen]);
      setNotice(t("residual.exact_issue_added_to_the_draft_dd72ba"));
    }
  };

  const moveMember = (key: string, direction: -1 | 1) => {
    if (!canEdit) return;
    setMembers((current) => {
      const from = current.findIndex((member) => member.key === key);
      const to = from + direction;
      if (from < 0 || to < 0 || to >= current.length) return current;
      const next = [...current];
      [next[from], next[to]] = [next[to]!, next[from]!];
      return next;
    });
  };

  const canSaveAfterReview =
    canWrite &&
    (archiveMode === null
      ? canEdit && changed
      : !changed && reviewed.current?.archived === archiveMode) &&
    !save.isPending &&
    reviewed.current !== null &&
    (!needsFreshReview || (latestLoaded && latestAcknowledged));

  return (
    <section
      aria-labelledby="comic-reading-lists-heading"
      className="mx-auto w-full max-w-[1800px] px-4 py-4 sm:px-6 lg:px-8"
    >
      <header className="flex flex-col gap-3 border-b border-rule pb-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <h1 id="comic-reading-lists-heading" className="text-heading font-semibold leading-tight">{t("comicReadingLists.comics")}</h1>
          <p className="mt-1 text-meta text-ink-3">{t("comicReadingLists.seriesLibraryAndReadingLists")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={t("comicReadingLists.comicsView")}
            className="inline-flex overflow-hidden rounded-control border border-rule"
          >
            <button
              type="button"
              aria-pressed="false"
              onClick={() => {
                if (changed) setNotice(t("residual.save_or_reset_the_draft_before_leaving_this_list_424774"));
                else if (!lifecycle.current.pending) onLibrary();
              }}
              className="min-h-11 px-3 text-meta text-ink-3 hover:bg-interactive hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent md:min-h-8"
            >{t("comicReadingLists.library")}</button>
            <button
              type="button"
              aria-pressed="true"
              className="min-h-11 border-l border-rule bg-accent px-3 text-meta text-on-accent md:min-h-8"
            >{t("comicReadingLists.readingLists")}</button>
          </div>
          <Button
            variant="primary"
            disabled={!canWrite || createOutcomeUnknown}
            title={
              !canWrite
                ? disabledReason
                : createOutcomeUnknown
                  ? t("comicReadingLists.refreshTheListIndexBefore")
                  : undefined
            }
            onClick={() => setCreateOpen(true)}
          >
            <UiIcon name="add" />{t("comicReadingLists.newList")}</Button>
        </div>
      </header>

      {browseId && (
        <ComicReadingListBrowse
          key={browseId}
          listId={browseId}
          onClose={() => setBrowseId(null)}
        />
      )}
      {notice && (
        <p
          role="status"
          className="mt-3 border-l-2 border-info bg-info/5 px-3 py-2 text-meta text-ink-2"
        >
          {notice}
        </p>
      )}
      {!canWrite && isAdmin && (
        <p
          role="status"
          className="mt-3 border-l-2 border-warning bg-warning/5 px-3 py-2 text-meta text-ink-2"
        >
          {disabledReason}
        </p>
      )}

      <div className="mt-4 grid min-w-0 gap-6 xl:grid-cols-[minmax(15rem,21rem)_minmax(0,1fr)]">
        <aside aria-label={t("comicReadingLists.readingLists")} className="min-w-0">
          <div className="flex items-center justify-between gap-2 border-y border-rule py-2">
            <h2 className="text-label font-semibold uppercase text-ink-2">{t("comicReadingLists.lists")}</h2>
            <select
              aria-label={t("comicReadingLists.readingListState")}
              value={listState}
              disabled={busy || changed}
              onChange={(event) => {
                const next = event.target.value;
                if (busy || changed || !["active", "archived", "all"].includes(next)) return;
                lifecycle.current.epoch++;
                reviewed.current = null;
                initializedId.current = null;
                setBase(null);
                setSelectedId(null);
                setReviewOpen(false);
                setArchiveMode(null);
                setNeedsFreshReview(false);
                setListState(next as "active" | "archived" | "all");
              }}
              className="min-h-9 min-w-0 border border-rule bg-raised px-2 text-meta text-ink"
            >
              <option value="active">{t("comicReadingLists.active")}</option>
              <option value="archived">{t("comicReadingLists.archived")}</option>
              <option value="all">{t("comicReadingLists.all")}</option>
            </select>
            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-label={t("comicReadingLists.refreshReadingListIndex")}
                title={t("comicReadingLists.refreshListIndex")}
                onClick={() => void refreshIndex()}
                className="grid size-9 place-items-center rounded-control text-ink-3 hover:bg-interactive hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent md:size-8"
              >
                <UiIcon name="refresh" />
              </button>
              <span className="text-meta text-ink-3">{rows.length}</span>
            </div>
          </div>
          {lists.isPending ? (
            <p className="py-5 text-meta text-ink-3" role="status">{t("comicReadingLists.loadingReadingLists")}</p>
          ) : lists.isError ? (
            <div className="grid gap-2 py-4 text-meta text-danger" role="alert">
              <p>{lists.error.message}</p>
              <Button variant="secondary" onClick={() => void lists.refetch()}>{t("comicReadingLists.retry")}</Button>
            </div>
          ) : rows.length === 0 ? (
            <p className="py-5 text-meta text-ink-3">{t("comicReadingLists.noReadingListsYet")}</p>
          ) : (
            <ul
              tabIndex={0}
              aria-label={t("comicReadingLists.readingListIndex")}
              className="max-h-[32vh] divide-y divide-rule overflow-y-auto xl:max-h-[calc(100vh-15rem)]"
            >
              {rows.map((row, index) => (
                <li key={`${row.id}:${index}`}>
                  <button
                    type="button"
                    aria-current={selectedId === row.id ? "true" : undefined}
                    disabled={!row.selectable || busy}
                    title={
                      !row.selectable
                        ? t("comicReadingLists.thisListIdentityExceedsThe")
                        : undefined
                    }
                    onClick={() => {
                      if (!row.oversized) selectList(row.id);
                      else if (changed)
                        setNotice(t("residual.save_or_reset_the_draft_before_browsing_another_list_a321ea"));
                      else if (!lifecycle.current.pending) setBrowseId(row.id);
                    }}
                    className={`grid w-full min-w-0 gap-1 border-l-2 px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-accent ${selectedId === row.id ? "border-accent bg-interactive/60" : "border-transparent hover:bg-interactive/40"}`}
                  >
                    <span className="w-full break-words text-ui font-medium text-ink">
                      {row.name || t("comicReadingLists.unnamedList")}
                    </span>
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-meta text-ink-3">
                      <span className="min-w-0 break-all">
                        {row.source === "cbl" ? t("comicReadingLists.cbl") : row.source}
                      </span>
                      <span>
                        {row.oversized ? t("comicReadingLists.readOnlyInspection") : t("comicReadingLists.items", { memberCount: row.memberCount })}
                      </span>
                    </span>
                    {row.descriptionPreview && (
                      <span className="line-clamp-2 break-words text-meta text-ink-3">
                        {row.descriptionPreview}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {lists.hasNextPage && (
            <div className="border-t border-rule py-2">
              <Button
                variant="secondary"
                disabled={lists.isFetchingNextPage}
                onClick={() => void lists.fetchNextPage()}
              >
                {lists.isFetchingNextPage ? t("comicReadingLists.loading") : t("comicReadingLists.loadMoreLists")}
              </Button>
            </div>
          )}
        </aside>

        <section aria-label={t("comicReadingLists.selectedReadingList")} className="min-w-0">
          {!selectedId ? (
            <p className="border-y border-rule py-6 text-meta text-ink-3">{t("comicReadingLists.selectAListOrCreate")}</p>
          ) : metadata.isPending && !base ? (
            <p role="status" className="border-y border-rule py-6 text-meta text-ink-3">{t("comicReadingLists.loadingSelectedList")}</p>
          ) : metadata.isError && !base ? (
            <div
              role="alert"
              className="grid gap-2 border-y border-rule py-4 text-meta text-danger"
            >
              <p>{metadata.error.message}</p>
              <Button variant="secondary" onClick={() => void metadata.refetch()}>{t("comicReadingLists.retry")}</Button>
            </div>
          ) : base ? (
            <>
              <div className="flex flex-col gap-3 border-b border-rule pb-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0">
                  <p className="text-label uppercase text-ink-3">
                    {comicReadingListSourceLabel(base.source)}
                  </p>
                  <h2 className="mt-1 break-words text-title font-semibold">
                    {name || t("comicReadingLists.unnamedList")}
                  </h2>
                  {base.archivedAt !== null && (
                    <p className="mt-1 text-meta text-ink-3">{t("comicReadingLists.archived")}</p>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <IconAction
                    label={t("comicReadingLists.resetDraft")}
                    icon="undo"
                    disabled={busy || !changed}
                    onClick={() => {
                      setName(base.name);
                      setDescription(base.description ?? "");
                      setMembers(comicReadingListDraftFromSnapshot(base));
                      reviewed.current = null;
                      setReviewOpen(false);
                      setArchiveMode(null);
                    }}
                  />
                  <IconAction
                    label={
                      base.archivedAt === null ? t("comicReadingLists.archiveReadingList") : t("comicReadingLists.restoreReadingList")
                    }
                    icon={base.archivedAt === null ? "archive" : "unarchive"}
                    disabled={!canWrite || changed || metadata.isFetching || !metadata.isSuccess}
                    onClick={() => captureLifecycleReview(base.archivedAt === null)}
                  />
                  <ComicReadingListRemoval
                    key={JSON.stringify([
                      base.id,
                      base.revision,
                      actor,
                      role,
                      session.data?.expiresAt,
                      removalReviewEpoch,
                    ])}
                    snapshot={base}
                    session={session.data}
                    blocked={busy}
                    allowed={
                      isAdmin &&
                      session.isSuccess &&
                      !session.isFetching &&
                      observe.isSuccess &&
                      !observe.isFetching &&
                      modeAllowed(observe.data) &&
                      !changed &&
                      metadata.isSuccess &&
                      !metadata.isFetching
                    }
                    onPending={(pending) => {
                      lifecycle.current.pending = pending;
                      setBusy(pending);
                    }}
                    onReviewed={(current) => {
                      initializedId.current = current.id;
                      reviewed.current = null;
                      setBase(current);
                      setName(current.name);
                      setDescription(current.description ?? "");
                      setMembers(comicReadingListDraftFromSnapshot(current));
                      setNeedsFreshReview(false);
                      adopting.current = true;
                      try {
                        qc.setQueryData(detailQueryKey(current.id), current);
                      } finally {
                        adopting.current = false;
                      }
                      setRemovalReviewEpoch((epoch) => epoch + 1);
                      setNotice(t("residual.archived_list_refreshed_4e2b9a"));
                    }}
                    onRemoved={(id) => {
                      setRemovedIds((current) => [...current, id]);
                      initializedId.current = null;
                      reviewed.current = null;
                      setBase(null);
                      setSelectedId(null);
                      setReviewOpen(false);
                      adopting.current = true;
                      try {
                        qc.removeQueries({ queryKey: detailQueryKey(id), exact: true });
                        void qc.invalidateQueries({ queryKey: summaryQueryKey });
                      } finally {
                        adopting.current = false;
                      }
                      setNotice(t("residual.reading_list_permanently_removed_media_files_kept_de7463"));
                    }}
                  />
                  <Button
                    variant="primary"
                    disabled={!canEdit || !changed || save.isPending}
                    title={!canWrite ? disabledReason : undefined}
                    onClick={captureReview}
                  >
                    <UiIcon name="fact_check" />{t("comicReadingLists.reviewChanges")}</Button>
                </div>
              </div>

              <fieldset aria-label={t("comicReadingLists.readingListContents")} disabled={!canEdit} className="contents">
                <div className="grid gap-3 border-b border-rule py-3 sm:grid-cols-2">
                  <label className="grid min-w-0 gap-1 text-meta text-ink-3">{t("comicReadingLists.name")}<TextInput
                      value={name}
                      maxLength={COMIC_READING_LIST_LIMITS.maxNameBytes}
                      disabled={!canWrite}
                      onChange={(event) => setName(event.target.value)}
                    />
                  </label>
                  <label className="grid min-w-0 gap-1 text-meta text-ink-3">{t("comicReadingLists.description")}<TextInput
                      value={description}
                      maxLength={COMIC_READING_LIST_LIMITS.maxDescriptionBytes}
                      disabled={!canWrite}
                      onChange={(event) => setDescription(event.target.value)}
                    />
                  </label>
                </div>

                {base.items.some((item) => item.linkedIssue?.state === "invalid") && (
                  <p
                    role="status"
                    className="mt-3 border-l-2 border-warning bg-warning/5 px-3 py-2 text-meta text-ink-2"
                  >{t("comicReadingLists.aLinkedIssueIdentityIs")}</p>
                )}

                <div className="mt-4">
                  <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-rule pb-2">
                    <h3 className="text-label font-semibold uppercase text-ink-2">{t("comicReadingLists.orderedIssues")}</h3>
                    <span className="text-meta text-ink-3">
                      {members.length} / {COMIC_READING_LIST_LIMITS.maxItems}
                    </span>
                  </div>
                  {members.length === 0 ? (
                    <p className="py-4 text-meta text-ink-3">{t("comicReadingLists.thisListIsEmpty")}</p>
                  ) : (
                    <ol className="divide-y divide-rule">
                      {members.map((member, index) => {
                        const invalid =
                          member.kind === "existing" &&
                          member.issueIdentityId !== null &&
                          member.linkedIssue?.state !== "valid";
                        const unresolved =
                          member.kind === "descriptor" ||
                          (member.kind === "existing" && member.issueIdentityId === null);
                        return (
                          <li
                            key={member.key}
                            className="grid min-w-0 gap-2 py-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
                          >
                            <div className="flex min-w-0 items-start gap-2">
                              <span className="w-7 shrink-0 pt-0.5 text-right text-meta text-ink-3">
                                {index + 1}
                              </span>
                              <div className="min-w-0">
                                <p className="break-words text-meta text-ink">
                                  {comicReadingListMemberLabel(member)}
                                </p>
                                <p className="mt-0.5 text-label uppercase text-ink-3">
                                  {invalid
                                    ? t("comicReadingLists.identityChanged")
                                    : unresolved
                                      ? t("comicReadingLists.unresolvedDescriptor")
                                      : t("comicReadingLists.linkedIssue")}
                                </p>
                              </div>
                            </div>
                            <div className="flex flex-wrap items-center gap-1 pl-9 sm:pl-0">
                              <IconAction
                                label={t("comicReadingLists.moveUp", { comicReadingListMemberLabel: comicReadingListMemberLabel(member) })}
                                icon="arrow_upward"
                                disabled={!canWrite || index === 0}
                                onClick={() => moveMember(member.key, -1)}
                              />
                              <IconAction
                                label={t("comicReadingLists.moveDown", { comicReadingListMemberLabel: comicReadingListMemberLabel(member) })}
                                icon="arrow_downward"
                                disabled={!canWrite || index === members.length - 1}
                                onClick={() => moveMember(member.key, 1)}
                              />
                              {unresolved && (
                                <button
                                  type="button"
                                  title={t("comicReadingLists.chooseAnExactIssueFor")}
                                  aria-label={t("comicReadingLists.linkToAnExactIssue", { comicReadingListMemberLabel: comicReadingListMemberLabel(member) })}
                                  disabled={!canWrite}
                                  onClick={() => {
                                    setLinkTargetKey(member.key);
                                    document
                                      .getElementById("comic-reading-list-issue-search")
                                      ?.focus();
                                  }}
                                  className="grid size-9 place-items-center rounded-control text-ink-3 hover:bg-interactive hover:text-ink disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
                                >
                                  <UiIcon name="link" />
                                </button>
                              )}
                              <IconAction
                                label={t("comicReadingLists.remove", { comicReadingListMemberLabel: comicReadingListMemberLabel(member) })}
                                icon="delete"
                                disabled={!canWrite}
                                onClick={() => {
                                  if (linkTargetKey === member.key) setLinkTargetKey(null);
                                  setMembers((current) =>
                                    current.filter((item) => item.key !== member.key)
                                  );
                                }}
                              />
                            </div>
                          </li>
                        );
                      })}
                    </ol>
                  )}
                </div>

                <div className="mt-5 grid min-w-0 gap-5 border-t border-rule pt-4 lg:grid-cols-2">
                  <section className="min-w-0">
                    <h3 className="text-label font-semibold uppercase text-ink-2">{t("comicReadingLists.addExactLibraryIssue")}</h3>
                    <label className="mt-2 grid gap-1 text-meta text-ink-3">{t("comicReadingLists.searchIssues")}<TextInput
                        id="comic-reading-list-issue-search"
                        type="search"
                        value={issueSearch}
                        disabled={!canWrite}
                        onChange={(event) => {
                          setIssueSearch(event.target.value);
                        }}
                        placeholder={t("comicReadingLists.seriesIssueNumberOrTitle")}
                      />
                    </label>
                    {linkTargetKey && (
                      <p role="status" className="mt-2 text-meta text-info">{t("comicReadingLists.chooseOneResultToReplace")}</p>
                    )}
                    {issueSearch.trim().length >= 2 && (
                      <div className="mt-2">
                        {issueQuery.isPending ? (
                          <p role="status" className="py-2 text-meta text-ink-3">{t("comicReadingLists.searchingIssues")}</p>
                        ) : issueQuery.isError ? (
                          <div
                            role="alert"
                            className="flex flex-wrap items-center gap-2 py-2 text-meta text-danger"
                          >
                            <span>{issueQuery.error.message}</span>
                            <Button variant="secondary" onClick={() => void issueQuery.refetch()}>{t("comicReadingLists.retry")}</Button>
                          </div>
                        ) : issueCandidates.length === 0 ? (
                          <p className="py-2 text-meta text-ink-3">{t("comicReadingLists.noCurrentIssueMatches")}</p>
                        ) : (
                          <>
                            <ul className="max-h-64 divide-y divide-rule overflow-y-auto border-y border-rule">
                              {issueCandidates.map((candidate) => (
                                <li
                                  key={candidate.id}
                                  className="flex min-w-0 items-center justify-between gap-2 py-2"
                                >
                                  <span className="min-w-0 break-words text-meta text-ink">
                                    {candidate.seriesTitle} #{candidate.issueIdentifier}
                                    {candidate.title ? ` · ${candidate.title}` : ""}
                                  </span>
                                  <button
                                    type="button"
                                    aria-label={t("comicReadingLists.issue", { value: linkTargetKey ? t("comicReadingLists.link") : t("comicReadingLists.add"), seriesTitle: candidate.seriesTitle, issueIdentifier: candidate.issueIdentifier })}
                                    title={linkTargetKey ? t("comicReadingLists.linkExactIssue") : t("comicReadingLists.addExactIssue")}
                                    disabled={
                                      !canWrite ||
                                      (!linkTargetKey &&
                                        members.length >= COMIC_READING_LIST_LIMITS.maxItems)
                                    }
                                    onClick={() => chooseIssue(candidate)}
                                    className="grid size-9 shrink-0 place-items-center rounded-control text-accent hover:bg-interactive disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
                                  >
                                    <UiIcon name={linkTargetKey ? "link" : "add"} />
                                  </button>
                                </li>
                              ))}
                            </ul>
                            {issueQuery.hasNextPage && (
                              <Button
                                variant="secondary"
                                className="mt-2"
                                disabled={issueQuery.isFetchingNextPage}
                                onClick={() => void issueQuery.fetchNextPage()}
                              >
                                {issueQuery.isFetchingNextPage ? t("comicReadingLists.loading") : t("comicReadingLists.loadMoreIssues")}
                              </Button>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </section>

                  <section className="min-w-0">
                    <h3 className="text-label font-semibold uppercase text-ink-2">{t("comicReadingLists.addUnresolvedDescriptor")}</h3>
                    <form
                      onSubmit={addDescriptor}
                      className="mt-2 grid min-w-0 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(7rem,0.65fr)_auto] sm:items-end"
                    >
                      <label className="grid min-w-0 gap-1 text-meta text-ink-3">{t("comicReadingLists.seriesTitle")}<TextInput
                          value={descriptorSeries}
                          maxLength={COMIC_READING_LIST_LIMITS.maxSeriesTitleBytes}
                          disabled={!canWrite}
                          onChange={(event) => setDescriptorSeries(event.target.value)}
                        />
                      </label>
                      <label className="grid min-w-0 gap-1 text-meta text-ink-3">{t("comicReadingLists.issue2")}<TextInput
                          value={descriptorIssue}
                          maxLength={COMIC_READING_LIST_LIMITS.maxIssueIdentifierBytes}
                          disabled={!canWrite}
                          onChange={(event) => setDescriptorIssue(event.target.value)}
                        />
                      </label>
                      <Button
                        type="submit"
                        variant="secondary"
                        disabled={
                          !canWrite ||
                          !descriptorSeries.trim() ||
                          !descriptorIssue.trim() ||
                          members.length >= COMIC_READING_LIST_LIMITS.maxItems
                        }
                      >
                        <UiIcon name="add" />{t("comicReadingLists.add")}</Button>
                    </form>
                  </section>
                </div>
              </fieldset>
            </>
          ) : null}
        </section>
      </div>

      <WorkspaceDialog
        open={createOpen}
        onClose={() => {
          if (!lifecycle.current.pending) {
            setCreateOpen(false);
            setCreateReview(null);
          }
        }}
        title={t("comicReadingLists.newReadingList")}
        description={t("comicReadingLists.manualReadingList")}
        width="xl"
        closeDisabled={create.isPending}
      >
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!canWrite || createOutcomeUnknown || !createName.trim()) return;
            if (!createReview)
              setCreateReview(
                immutable({
                  actor: live.current.actor!,
                  name: createName,
                  description: createDescription,
                })
              );
            else create.mutate();
          }}
        >
          <label className="grid gap-1 text-meta text-ink-2">{t("comicReadingLists.name")}<TextInput
              autoFocus={autoFocusWithFinePointer()}
              required
              maxLength={COMIC_READING_LIST_LIMITS.maxNameBytes}
              value={createName}
              disabled={!canWrite || create.isPending || !!createReview}
              onChange={(event) => setCreateName(event.target.value)}
            />
          </label>
          <label className="grid gap-1 text-meta text-ink-2">{t("comicReadingLists.description")}<TextInput
              maxLength={COMIC_READING_LIST_LIMITS.maxDescriptionBytes}
              value={createDescription}
              disabled={!canWrite || create.isPending || !!createReview}
              onChange={(event) => setCreateDescription(event.target.value)}
            />
          </label>
          {(create.isError || createOutcomeUnknown) && (
            <p role="alert" className="text-meta text-danger">
              {create.error?.message ?? notice}
            </p>
          )}
          {createOutcomeUnknown && (
            <Button
              variant="secondary"
              onClick={() => void refreshIndex()}
              disabled={lists.isFetching}
            >
              <UiIcon name="refresh" />{t("comicReadingLists.refreshListIndex")}</Button>
          )}
          {(!canWrite || createOutcomeUnknown) && (
            <p className="text-meta text-ink">
              {createOutcomeUnknown
                ? t("comicReadingLists.theDraftIsRetainedConfirm")
                : disabledReason}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2 border-t border-rule pt-3">
            <Button
              variant="ghost"
              disabled={create.isPending}
              onClick={() => {
                setCreateOpen(false);
                setCreateReview(null);
              }}
            >{t("comicReadingLists.cancel")}</Button>
            <Button
              type="submit"
              variant="primary"
              disabled={!canWrite || !createName.trim() || create.isPending || createOutcomeUnknown}
            >
              {create.isPending ? t("comicReadingLists.creating") : createReview ? t("comicReadingLists.createList") : t("comicReadingLists.reviewNewList")}
            </Button>
          </div>
        </form>
      </WorkspaceDialog>

      <WorkspaceDialog
        open={reviewOpen && !!base}
        onClose={() => setReviewOpen(false)}
        title={
          archiveMode === null
            ? t("comicReadingLists.reviewReadingListChanges")
            : archiveMode
              ? t("comicReadingLists.archiveReadingList")
              : t("comicReadingLists.restoreReadingList")
        }
        description={base ? comicReadingListSourceLabel(base.source) : undefined}
        width="4xl"
        closeDisabled={save.isPending}
      >
        {base && (
          <div className="grid min-w-0 gap-5">
            {needsFreshReview && (
              <div className="grid gap-2 border-l-2 border-warning bg-warning/5 px-3 py-2">
                <p role="status" className="text-meta text-ink-2">
                  {latestLoaded
                    ? t("comicReadingLists.theLatestServerStateIs")
                    : t("comicReadingLists.refreshTheCurrentServerState")}
                </p>
                {!latestLoaded ? (
                  <Button
                    variant="secondary"
                    disabled={metadata.isFetching}
                    onClick={() => void refreshLatest()}
                  >
                    <UiIcon name="refresh" />{t("comicReadingLists.refreshCurrentList")}</Button>
                ) : (
                  <label className="flex items-start gap-2 text-meta text-ink-2">
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={latestAcknowledged}
                      onChange={(event) => {
                        setLatestAcknowledged(event.target.checked);
                        if (event.target.checked) {
                          if (archiveMode === null) captureReview();
                          else captureLifecycleReview(archiveMode);
                        } else reviewed.current = null;
                      }}
                      className="mt-0.5 accent-accent"
                    />
                    {archiveMode === null
                      ? t("comicReadingLists.iReviewedTheLatestList")
                      : t("comicReadingLists.iReviewedTheCurrentList")}
                  </label>
                )}
              </div>
            )}
            {archiveMode !== null ? (
              <dl className="grid min-w-0 gap-2 text-meta sm:grid-cols-2">
                <dt className="text-ink-3">{t("comicReadingLists.list")}</dt>
                <dd className="break-words">{base.name}</dd>
                <dt className="text-ink-3">{t("comicReadingLists.items2")}</dt>
                <dd>{base.items.length}</dd>
                <dt className="text-ink-3">{t("comicReadingLists.current")}</dt>
                <dd>{base.archivedAt === null ? t("comicReadingLists.active") : t("comicReadingLists.archived")}</dd>
                <dt className="text-ink-3">{t("comicReadingLists.proposed")}</dt>
                <dd>{archiveMode ? t("comicReadingLists.archived") : t("comicReadingLists.active")}</dd>
              </dl>
            ) : (
              <div className="grid min-w-0 gap-5 md:grid-cols-2">
                <ReviewColumn
                  title={t("comicReadingLists.current")}
                  name={base.name}
                  description={base.description ?? ""}
                  members={comicReadingListDraftFromSnapshot(base)}
                />
                <ReviewColumn
                  title={t("comicReadingLists.proposed")}
                  name={name}
                  description={description}
                  members={members}
                />
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-rule pt-3">
              <span className="text-meta text-ink-3">
                {t("comicReadingLists.items3", { length: members.length, value: archiveMode === null ? t("comicReadingLists.proposed2") : t("comicReadingLists.retained"), source: base.source })}
              </span>
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  variant="ghost"
                  disabled={save.isPending}
                  onClick={() => setReviewOpen(false)}
                >
                  {archiveMode === null ? t("comicReadingLists.backToDraft") : t("comicReadingLists.back")}
                </Button>
                <Button
                  variant="primary"
                  disabled={!canSaveAfterReview}
                  onClick={() => save.mutate()}
                >
                  {save.isPending
                    ? t("comicReadingLists.saving")
                    : archiveMode === null
                      ? t("comicReadingLists.saveReviewedChanges")
                      : archiveMode
                        ? t("comicReadingLists.archiveList")
                        : t("comicReadingLists.restoreList")}
                </Button>
              </div>
            </div>
            {save.isError && (
              <p role="alert" className="text-meta text-danger">
                {save.error?.message}
              </p>
            )}
          </div>
        )}
      </WorkspaceDialog>
    </section>
  );
}

function IconAction({
  label,
  icon,
  disabled,
  onClick,
}: {
  label: string;
  icon: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="grid size-9 place-items-center rounded-control text-ink-3 hover:bg-interactive hover:text-ink disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
    >
      <UiIcon name={icon} />
    </button>
  );
}

function ReviewColumn({
  title,
  name,
  description,
  members,
}: {
  title: string;
  name: string;
  description: string;
  members: ComicReadingListDraftMember[];
}) {
  return (
    <section className="min-w-0">
      <h3 className="border-b border-rule pb-2 text-label font-semibold uppercase text-ink-2">
        {title}
      </h3>
      <dl className="grid gap-2 border-b border-rule py-2 text-meta">
        <div className="grid min-w-0 gap-1 sm:grid-cols-[5.5rem_minmax(0,1fr)]">
          <dt className="text-ink-3">{t("comicReadingLists.name")}</dt>
          <dd className="min-w-0 [overflow-wrap:anywhere] text-ink">{name || t("comicReadingLists.empty")}</dd>
        </div>
        <div className="grid min-w-0 gap-1 sm:grid-cols-[5.5rem_minmax(0,1fr)]">
          <dt className="text-ink-3">{t("comicReadingLists.description")}</dt>
          <dd className="min-w-0 [overflow-wrap:anywhere] text-ink">{description || t("comicReadingLists.empty")}</dd>
        </div>
      </dl>
      <ol className="max-h-[40vh] divide-y divide-rule overflow-y-auto">
        {members.map((member, index) => (
          <li key={`${member.key}:${index}`} className="flex min-w-0 gap-2 py-2 text-meta">
            <span className="w-6 shrink-0 text-right text-ink-3">{index + 1}</span>
            <span className="min-w-0 break-words text-ink">
              {comicReadingListMemberLabel(member)}
            </span>
          </li>
        ))}
        {members.length === 0 && <li className="py-3 text-meta text-ink-3">{t("comicReadingLists.empty2")}</li>}
      </ol>
    </section>
  );
}
