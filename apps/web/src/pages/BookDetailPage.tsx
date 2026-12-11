import { ReadingProgressDialog, captureReadingTarget, type CapturedReadingTarget } from "../components/ReadingProgressDialog.js";
import { BookAuthorFormats } from "../components/BookAuthorFormats.js";
import { BookMetadataConflicts } from "../components/BookMetadataConflicts.js";
import { Tooltip } from "../components/ui/Tooltip.js";
import { LibraryDeletion } from "../components/LibraryDeletion.js";
import { ArtworkSelectionAction } from "../components/ArtworkSelectionAction.js";
import { RepresentationUnitLifecycle } from "../components/RepresentationUnitLifecycle.js";
import { useState } from "react";
import { Link, useParams } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession, canOperate } from "../auth.js";
import { ApiRequestError, api } from "../lib/api.js";
import { audiobookMonitoringRecoveryHint } from "../lib/audiobook-monitoring.js";
import { formatBytes, formatDateTime } from "../lib/format.js";
import { BookDocumentFacts } from "../components/BookDocumentFacts.js";
import { bookDocumentSize } from "../lib/book-document-facts.js";
import { SizeSort, useSizeSort } from "../components/SizeSort.js";
import { sortBySize } from "../lib/size-sort.js";
import {
  bookWorkMonitoringAccess,
  createBookWorkMonitoringChange,
  isCurrentBookWorkMonitoringChange,
  resolveBookWorkMonitoring,
} from "../lib/book-work-monitoring.js";
import {
  bookEditionMonitoringAccess,
  createBookEditionMonitoringChange,
  isBookEditionMonitoringResponse,
  isCurrentBookEditionMonitoringChange,
  resolveBookEditionMonitoring,
  type BookEditionMonitoringChange,
} from "../lib/book-edition-monitoring.js";
import {
  bookAuthorMonitoringAccess,
  createBookAuthorMonitoringChange,
  isCurrentBookAuthorMonitoringChange,
  resolveBookAuthorMonitoring,
} from "../lib/book-author-monitoring.js";
import { BOOK_MONITORING_ANCHOR, bookEffectiveMonitoring } from "../lib/book-effective-monitoring.js";
import {
  bookFormatBindingLabel,
  deriveBookFormatSearchIntent,
} from "../lib/book-format-binding.js";
import {
  BOOK_QUALITY_PROFILES_QUERY_KEY,
  hasValidBookFormatPolicyAssignments,
  isCurrentBookFormatTargetSnapshot,
  parseBookQualityProfiles,
  type BookQualityProfileChoice,
  type BookFormatTargetSnapshot,
} from "../lib/book-format-policy.js";
import { t } from "../i18n/messages.js";
import { bookLengthLine, bookPageCount } from "../lib/book-reading-time.js";
import { crossFormatLinks } from "../lib/cross-format.js";
import { UiIcon } from "../components/UiIcon.js";
import { EditBookAuthorMetadata } from "../components/EditBookAuthorMetadata.js";
import { EditLibraryMetadata } from "../components/EditLibraryMetadata.js";
import { EditBookWorkSeries } from "../components/EditBookWorkSeries.js";
import { EditBookEditionName } from "../components/EditBookEditionName.js";
import { EditBookEditionLanguage } from "../components/EditBookEditionLanguage.js";
import { EditBookEditionIsbn } from "../components/EditBookEditionIsbn.js";
import { CopyIsbnButton } from "../components/CopyIsbnButton.js";
import { BookImportRecovery } from "../components/BookImportRecovery.js";
import { BookOrganization } from "../components/BookOrganization.js";
import {
  EditBookFormatPolicy,
  type BookFormatPolicySave,
} from "../components/EditBookFormatPolicy.js";
import { WorkspaceDialog } from "../components/WorkspaceDialog.js";
import { WhyPanel } from "../components/WhyPanel.js";
import { RelatedMedia } from "../components/RelatedMedia.js";
import { PersonLink } from "../components/PersonLink.js";
import { BookEditionChooser } from "../components/BookEditionChooser.js";
import { BookEditionBibliography } from "../components/BookEditionBibliography.js";
import { BookTranslationCredits } from "../components/BookTranslationCredits.js";
import { CrumbSiblings } from "../components/CrumbSiblings.js";
import { makerSiblings, parsePersonProfile, personHref } from "../lib/people.js";
import {
  Breadcrumb,
  Button,
  DetailHero,
  EmptyState,
  QueryErrorState,
  SelectInput,
  StateChip,
  type StateTone,
} from "../components/ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";

type BookFormat = "epub" | "pdf" | "azw3" | "mobi";

interface FormatTarget {
  id: string;
  format: BookFormat;
  requirement: "required" | "optional";
  state: "wanted" | "fulfilled";
  monitored: boolean;
  editionId: string | null;
  qualityProfileId: string | null;
}
type FormatTargetDraft = Omit<FormatTarget, "id"> & { id?: string };

interface BookDetail {
  work: {
    identityId: string;
    sizeBytes?: number | null;
    title: string;
    firstPublishedYear: number | null;
    seriesName: string | null;
    seriesPosition: number | null;
    monitored: boolean;
    authorIdentityId?: string;
    monitoring?: unknown;
    editions: {
      id: string;
      sizeBytes?: number | null;
      isbn: string | null;
      language: string | null;
      editionName: string | null;
      kind: string;
      narrator: string | null;
      monitored: boolean;
      monitoring?: unknown;
      bibliographicFacts?: unknown;
      matchingFileFormats?: string[];
      assets: {
        format: string;
        partNumber: number | null;
        file: { id?: string; path: string; size_bytes: number; sizeBytes?: number | null; documentFacts?: unknown; import_quality: string | null };
      }[];
    }[];
  };
  author: { identityId: string; name: string; monitoring?: unknown } | null;
  formats: FormatTarget[];
  /** SN106 — the same work's audiobook editions (absent on older servers) */
  alsoAsAudiobook?: unknown;
  resourceRef: string;
  posterUrl: string | null;
  metadata: {
    field: string;
    value: unknown;
    sourceProvider: string;
    sourceId: string | null;
    fetchedAt: string;
    confidence: number;
    locked: boolean;
    stale: boolean;
    candidates: {
      value: unknown;
      sourceProvider: string;
      fetchedAt: string;
      confidence: number;
    }[];
  }[];
}

type BookEdition = BookDetail["work"]["editions"][number];
type BookAsset = BookEdition["assets"][number];
type BookEditionRow = {
  edition: BookEdition;
  editionIndex: number;
  asset: BookAsset | null;
};

const ALL_FORMATS: BookFormat[] = ["epub", "pdf", "azw3", "mobi"];
const UNAVAILABLE_BINDING_OPTION = "__unavailable_for_this_work__";
const diskSizeLabel = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? formatBytes(value)
    : t("seriesPage.unknown");
type ExpectedFormatTarget = Pick<
  FormatTarget,
  "id" | "format" | "editionId" | "requirement" | "monitored" | "qualityProfileId"
>;
const STATE_TONE: Record<FormatTarget["state"], StateTone> = {
  fulfilled: "success",
  wanted: "wanted",
};

function useBookEffects() {
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: canOperate(session.data?.user.role) });
  const observing = observe.data?.observe === true;
  const sessionReady = session.isSuccess && !session.isFetching;
  // Page actions gate on a fresh read (audit W5: no flicker on the background poll) ...
  const observeFresh = observe.isSuccess && !observe.isStale && observe.data?.observe === false;
  // ... while the Book proof flows (editors, recovery, organization) also pause review/save while
  // an authority read is in flight, and re-read before apply.
  const observeReady = observeFresh && !observe.isFetching;
  const disabled = !isAdmin || !sessionReady || !observeFresh;
  // search and file re-check are operational: operators may run them too (TODO 322)
  const operateDisabled = !canOperate(session.data?.user.role) || !sessionReady || !observeFresh;
  const reason =
    !isAdmin && !session.isPending && !session.isError
      ? t("bookDetailPage.administratorAccessIsRequiredFor")
      : observing
        ? t("bookDetailPage.shadowObserveIsActiveThis")
        : t("bookDetailPage.runtimeAuthorizationAndEffectState");
  return {
    observing,
    disabled,
    operateDisabled,
    reason,
    sessionQuery: session,
    observeQuery: observe,
    sessionReady,
    isAdmin: Boolean(isAdmin),
    observeReady,
    observeValue: observe.data?.observe,
  };
}

function displayMetadata(value: unknown): string {
  if (value === null || value === undefined) return t("bookDetailPage.unknown");
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function BookDetailPage() {
  const { id } = useParams({ from: "/books/$id" });
  const [sizeOrder, setSizeOrder] = useSizeSort("mediarr.books.editions.size-sort");
  const qc = useQueryClient();
  const effects = useBookEffects();
  const [readingTarget, setReadingTarget] = useState<CapturedReadingTarget | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [authorNotice, setAuthorNotice] = useState<{
    kind: "status" | "error";
    message: string;
  } | null>(null);
  const [authorReview, setAuthorReview] = useState<{
    authorId: string;
    expectedMonitored: boolean;
    monitored: boolean;
  } | null>(null);
  const [workNotice, setWorkNotice] = useState<{
    kind: "status" | "error";
    message: string;
  } | null>(null);
  const [workReview, setWorkReview] = useState<{
    workId: string;
    expectedMonitored: boolean;
    expectedAuthorId: string;
    expectedAuthorMonitored: boolean;
    monitored: boolean;
  } | null>(null);
  const [editionNotice, setEditionNotice] = useState<{
    kind: "status" | "error";
    message: string;
    retry?: boolean;
  } | null>(null);
  const [editionReview, setEditionReview] = useState<BookEditionMonitoringChange | null>(null);
  const [searchFormat, setSearchFormat] = useState<BookFormat>("epub");
  const detail = useQuery({
    queryKey: ["books", "work", id],
    queryFn: () => api<BookDetail>(`/books/works/${id}`),
  });
  const detailWorkIdentityMatches = detail.data?.work.identityId === id;
  const detailFormatsKnown = hasValidBookFormatPolicyAssignments(detail.data?.formats);
  const detailReady =
    detail.isSuccess &&
    !detail.isFetching &&
    !detail.isError &&
    detailWorkIdentityMatches &&
    detailFormatsKnown;
  const qualityProfiles = useQuery({
    queryKey: BOOK_QUALITY_PROFILES_QUERY_KEY,
    queryFn: async () => {
      const parsed = parseBookQualityProfiles(await api<unknown>("/policy/profiles"));
      if (!parsed) throw new Error(t("bookDetailPage.qualityProfileDataIsInvalid"));
      return parsed;
    },
    enabled: detail.isSuccess && detailWorkIdentityMatches,
    retry: false,
    staleTime: 0,
  });
  const bookActionsDisabled = effects.disabled || !detailReady;
  const bookOperateDisabled = effects.operateDisabled || !detailReady;
  const bookActionReason = detailReady
    ? effects.reason
    : !detailWorkIdentityMatches
      ? t("bookDetailPage.currentBookIdentityCouldNot")
      : t("bookDetailPage.currentBookDetailIsRefreshing");
  const bookDetailQueryReady = (expectedAuthorId?: string) => {
    const current = qc.getQueryState<BookDetail>(["books", "work", id]);
    const ready =
      current?.status === "success" &&
      current.fetchStatus === "idle" &&
      current.data?.work.identityId === id &&
      hasValidBookFormatPolicyAssignments(current.data.formats);
    if (!ready || !expectedAuthorId) return ready;
    return (
      current.data?.work.authorIdentityId === expectedAuthorId &&
      current.data.author?.identityId === expectedAuthorId
    );
  };
  const assertBookActionsAvailable = () => {
    if (effects.disabled) throw new Error(effects.reason);
    if (!bookDetailQueryReady()) {
      throw new Error(t("bookDetailPage.currentBookDetailIsRefreshing2"));
    }
  };
  const refreshAfterFormatConflict = async (error: Error, action: string) => {
    if (error instanceof ApiRequestError && error.status === 409) {
      const refreshed = await detail.refetch();
      setNotice(
        refreshed.isError
          ? t("residual.value0_conflicted_with_a_newer_format_change_the_lat_fafb6a", { value0: action })
          : t("residual.value0_conflicted_with_a_newer_format_change_the_lat_775fa8", { value0: action })
      );
      return;
    }
    setNotice(error.message);
  };

  const setFormats = useMutation({
    onMutate: () => setNotice(t("residual.saving_desired_formats_9c03d9")),
    mutationFn: ({
      formats,
      expectedTargets,
      isCurrent,
    }: {
      formats: FormatTargetDraft[];
      expectedTargets: ExpectedFormatTarget[];
      isCurrent?: () => boolean;
    }) =>
      Promise.all([effects.sessionQuery.refetch(), effects.observeQuery.refetch()]).then(
        ([freshSession, freshObserve]) => {
          if (
            !freshSession.isSuccess ||
            freshSession.data?.user.role !== "admin" ||
            !freshObserve.isSuccess ||
            freshObserve.data.observe !== false
          ) {
            throw new Error(
              t("bookDetailPage.freshAdministratorPermissionAndA")
            );
          }
          if (isCurrent && !isCurrent()) {
            throw new Error(
              t("bookDetailPage.thisFormatEditorIsNo")
            );
          }
          if (!bookDetailQueryReady()) {
            throw new Error(
              t("bookDetailPage.currentBookDetailIsRefreshing3")
            );
          }
          const current = qc.getQueryData<BookDetail>(["books", "work", id]);
          if (
            !current ||
            current.formats.some(
              (target) =>
                typeof target.id !== "string" ||
                !target.id.trim() ||
                (target.qualityProfileId !== null &&
                  (typeof target.qualityProfileId !== "string" || !target.qualityProfileId.trim()))
            ) ||
            !isCurrentBookFormatTargetSnapshot(
              current.formats as BookFormatTargetSnapshot[],
              expectedTargets
            ) ||
            formats.some(
              (target) =>
                target.qualityProfileId !== null &&
                (typeof target.qualityProfileId !== "string" || !target.qualityProfileId.trim())
            )
          ) {
            throw new Error(
              t("residual.a_book_format_or_its_quality_profile_changed_refresh_67d97b")
            );
          }
          return api<{ formats: FormatTarget[] }>(`/books/works/${id}/formats`, {
            method: "PUT",
            body: JSON.stringify({
              expectedTargets,
              formats: formats.map((target) => ({
                format: target.format,
                requirement: target.requirement,
                editionId: target.editionId,
                monitored: target.monitored,
                qualityProfileId: target.qualityProfileId,
              })),
            }),
          });
        }
      ),
    onSuccess: async () => {
      setNotice(t("residual.desired_formats_updated_a502e4"));
      await qc.invalidateQueries({ queryKey: ["books"] });
    },
    onError: (error: Error) => refreshAfterFormatConflict(error, t("residual.saving_desired_formats_64df10")),
  });
  const bindEdition = useMutation({
    onMutate: () => setNotice(t("residual.saving_edition_binding_d669ef")),
    mutationFn: (change: {
      format: BookFormat;
      targetId: string;
      expectedEditionId: string | null;
      editionId: string | null;
    }) => {
      assertBookActionsAvailable();
      return api<{ formats: FormatTarget[] }>(
        `/books/works/${id}/formats/${encodeURIComponent(change.format)}/edition`,
        {
          method: "PUT",
          body: JSON.stringify({
            targetId: change.targetId,
            expectedEditionId: change.expectedEditionId,
            editionId: change.editionId,
          }),
        }
      );
    },
    onSuccess: async (result) => {
      qc.setQueryData<BookDetail>(["books", "work", id], (current) =>
        current ? { ...current, formats: result.formats } : current
      );
      setNotice(t("residual.edition_binding_updated_0a12e2"));
      await qc.invalidateQueries({ queryKey: ["books"] });
    },
    onError: (error: Error) => refreshAfterFormatConflict(error, t("residual.updating_the_edition_binding_3ed8af")),
  });
  const acquire = useMutation({
    onMutate: () => setNotice(t("residual.queueing_search_fa876c")),
    mutationFn: ({
      format,
      editionId,
      targetId,
    }: {
      format: BookFormat;
      editionId: string | null;
      targetId?: string;
    }) => {
      assertBookActionsAvailable();
      if (targetId !== undefined && !targetId.trim()) {
        throw new Error(t("bookDetailPage.theCurrentFormatTargetIs"));
      }
      return api<{ jobId: string; format: string }>(`/books/works/${id}/search`, {
        method: "POST",
        body: JSON.stringify({ format, editionId, ...(targetId ? { targetId } : {}) }),
      });
    },
    onSuccess: (result) =>
      setNotice(t("residual.search_queued_for_value0_follow_progress_in_activity_827318", { value0: result.format.toUpperCase() })),
    onError: (error: Error) => setNotice(error.message),
  });
  const refresh = useMutation({
    mutationFn: () => {
      assertBookActionsAvailable();
      return api(`/books/works/${id}/refresh`, { method: "POST" });
    },
    onSuccess: async () => {
      setNotice(t("residual.format_state_re_derived_from_files_on_disk_01e1ec"));
      await qc.invalidateQueries({ queryKey: ["books"] });
    },
    onError: (error: Error) => setNotice(error.message),
  });
  const setWorkMonitoring = useMutation({
    onMutate: () => setWorkNotice({ kind: "status", message: t("bookDetailPage.savingWorkMonitoring") }),
    mutationFn: async (change: {
      workId: string;
      expectedMonitored: boolean;
      expectedAuthorId: string;
      expectedAuthorMonitored: boolean;
      monitored: boolean;
    }) => {
      const current = qc.getQueryData<BookDetail>(["books", "work", id]);
      const access = bookWorkMonitoringAccess({
        sessionReady: effects.sessionReady,
        isAdmin: effects.isAdmin,
        observeReady: effects.observeReady,
        observe: effects.observeValue,
        detailReady: bookDetailQueryReady(),
        work: current?.work,
        author: current?.author,
      });
      if (!access.allowed) {
        throw new Error(
          t("bookDetailPage.accountObserveWorkOrAuthor")
        );
      }
      if (!isCurrentBookWorkMonitoringChange(current?.work, current?.author, change)) {
        throw new Error(
          t("bookDetailPage.theWorkOrAuthorSetting")
        );
      }
      const result = await api<{
        ok: boolean;
        monitoring: { stored: boolean; author: boolean; effective: boolean };
      }>(`/books/works/${encodeURIComponent(change.workId)}/monitoring`, {
        method: "PUT",
        body: JSON.stringify({
          expectedMonitored: change.expectedMonitored,
          expectedAuthorId: change.expectedAuthorId,
          expectedAuthorMonitored: change.expectedAuthorMonitored,
          monitored: change.monitored,
        }),
      });
      if (
        result.ok !== true ||
        result.monitoring?.stored !== change.monitored ||
        result.monitoring.author !== change.expectedAuthorMonitored ||
        result.monitoring.effective !== (change.monitored && change.expectedAuthorMonitored)
      ) {
        throw new Error(
          t("bookDetailPage.theSavedWorkMonitoringResponse")
        );
      }
      return result;
    },
    onSuccess: async (result, change) => {
      const current = qc.getQueryData<BookDetail>(["books", "work", id]);
      if (current && isCurrentBookWorkMonitoringChange(current.work, current.author, change)) {
        qc.setQueryData<BookDetail>(["books", "work", id], {
          ...current,
          work: {
            ...current.work,
            monitored: result.monitoring.stored,
            monitoring: result.monitoring,
          },
        });
      }
      setWorkReview(null);
      setWorkNotice({
        kind: "status",
        message: result.monitoring.effective
          ? t("bookDetailPage.workMonitoringSavedThisPreference")
          : result.monitoring.stored
            ? t("bookDetailPage.workSettingSavedTheAuthor")
            : t("bookDetailPage.workMonitoringPausedChildSettings"),
      });
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["books"] }),
        qc.invalidateQueries({ queryKey: ["wanted"] }),
        qc.invalidateQueries({ queryKey: ["audiobooks"] }),
        qc.invalidateQueries({ queryKey: ["audiobook"] }),
      ]);
    },
    onError: async (error: Error, change) => {
      setWorkReview(null);
      const conflict = error instanceof ApiRequestError && error.status === 409;
      const refreshed = await detail.refetch();
      if (refreshed.isError) {
        setWorkNotice({
          kind: "error",
          message:
            t("bookDetailPage.theWorkMonitoringChangeFailed"),
        });
        return;
      }
      const latest = resolveBookWorkMonitoring(refreshed.data?.work, refreshed.data?.author);
      setWorkNotice({
        kind: "error",
        message:
          latest?.authorId !== change.expectedAuthorId
            ? t("bookDetailPage.thisWorkIsNowLinked")
            : (audiobookMonitoringRecoveryHint(error) ??
              (conflict
                ? t("bookDetailPage.workOrAuthorMonitoringChanged")
                : t("bookDetailPage.currentWorkAndAuthorSettings", { message: error.message }))),
      });
    },
  });
  const setAuthorMonitoring = useMutation({
    onMutate: () => setAuthorNotice({ kind: "status", message: t("bookDetailPage.savingAuthorMonitoring") }),
    mutationFn: async (change: {
      authorId: string;
      expectedMonitored: boolean;
      monitored: boolean;
    }) => {
      const current = qc.getQueryData<BookDetail>(["books", "work", id])?.author;
      const access = bookAuthorMonitoringAccess({
        sessionReady: effects.sessionReady,
        isAdmin: effects.isAdmin,
        observeReady: effects.observeReady,
        observe: effects.observeValue,
        detailReady: bookDetailQueryReady(),
        author: current,
      });
      if (!access.allowed) {
        throw new Error(
          t("bookDetailPage.accountObserveOrCurrentAuthor")
        );
      }
      if (!isCurrentBookAuthorMonitoringChange(current, change)) {
        throw new Error(
          t("bookDetailPage.theAuthorSettingChangedWhile")
        );
      }
      const result = await api<{ ok: boolean; monitoring: { stored: boolean } }>(
        `/books/authors/${encodeURIComponent(change.authorId)}/monitoring`,
        {
          method: "PUT",
          body: JSON.stringify({
            expectedMonitored: change.expectedMonitored,
            monitored: change.monitored,
          }),
        }
      );
      if (result.ok !== true || result.monitoring?.stored !== change.monitored) {
        throw new Error(
          t("bookDetailPage.theSavedAuthorMonitoringResponse")
        );
      }
      return result;
    },
    onSuccess: async (result, change) => {
      const current = qc.getQueryData<BookDetail>(["books", "work", id]);
      if (current?.author) {
        const currentAuthor = resolveBookAuthorMonitoring(current.author);
        if (currentAuthor?.authorId === change.authorId) {
          qc.setQueryData<BookDetail>(["books", "work", id], {
            ...current,
            author: {
              ...current.author,
              monitoring: result.monitoring,
            },
          });
        }
      }
      setAuthorReview(null);
      setAuthorNotice({
        kind: "status",
        message:
          t("bookDetailPage.authorMonitoringSavedThisPreference"),
      });
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["books"] }),
        qc.invalidateQueries({ queryKey: ["wanted"] }),
        qc.invalidateQueries({ queryKey: ["audiobooks"] }),
        qc.invalidateQueries({ queryKey: ["audiobook"] }),
      ]);
    },
    onError: async (error: Error, change) => {
      setAuthorReview(null);
      const conflict = error instanceof ApiRequestError && error.status === 409;
      const refreshed = await detail.refetch();
      if (refreshed.isError) {
        setAuthorNotice({
          kind: "error",
          message:
            t("bookDetailPage.theAuthorMonitoringChangeFailed"),
        });
        return;
      }
      const identityChanged = refreshed.data?.author?.identityId !== change.authorId;
      setAuthorNotice({
        kind: "error",
        message: identityChanged
          ? t("bookDetailPage.thisWorkNowHasA")
          : (audiobookMonitoringRecoveryHint(error) ??
            (conflict
              ? t("bookDetailPage.authorMonitoringChangedOrIs")
              : t("bookDetailPage.theCurrentAuthorSettingWas", { message: error.message }))),
      });
    },
  });
  const setEditionMonitoring = useMutation({
    onMutate: () => setEditionNotice(null),
    mutationFn: async (change: BookEditionMonitoringChange) => {
      const current = qc.getQueryData<BookDetail>(["books", "work", id]);
      const currentEdition = current?.work.editions.find(
        (edition) => edition.id === change.editionId
      );
      const access = bookEditionMonitoringAccess({
        sessionReady: effects.sessionReady,
        isAdmin: effects.isAdmin,
        observeReady: effects.observeReady,
        observe: effects.observeValue,
        detailReady: bookDetailQueryReady(),
        expectedWorkId: id,
        work: current?.work,
        author: current?.author,
        edition: currentEdition,
      });
      if (!access.allowed) {
        throw new Error(
          t("bookDetailPage.accountObserveWorkAuthorOr")
        );
      }
      if (
        !isCurrentBookEditionMonitoringChange(
          current?.work,
          current?.author,
          currentEdition,
          id,
          change
        )
      ) {
        throw new Error(
          t("bookDetailPage.theEditionOrParentSetting")
        );
      }
      const result = await api<unknown>(
        `/books/works/${encodeURIComponent(change.workId)}/editions/${encodeURIComponent(change.editionId)}/monitoring`,
        {
          method: "PUT",
          body: JSON.stringify({
            expectedMonitored: change.expectedMonitored,
            expectedWorkMonitored: change.expectedWorkMonitored,
            expectedAuthorId: change.expectedAuthorId,
            expectedAuthorMonitored: change.expectedAuthorMonitored,
            monitored: change.monitored,
          }),
        }
      );
      if (!isBookEditionMonitoringResponse(result, change)) {
        throw new Error(
          t("bookDetailPage.theSavedEditionMonitoringResponse")
        );
      }
      return result;
    },
    onSuccess: async (result, change) => {
      const current = qc.getQueryData<BookDetail>(["books", "work", id]);
      const currentEdition = current?.work.editions.find(
        (edition) => edition.id === change.editionId
      );
      if (
        current &&
        isCurrentBookEditionMonitoringChange(
          current.work,
          current.author,
          currentEdition,
          id,
          change
        )
      ) {
        qc.setQueryData<BookDetail>(["books", "work", id], {
          ...current,
          work: {
            ...current.work,
            editions: current.work.editions.map((edition) =>
              edition.id === change.editionId
                ? {
                    ...edition,
                    monitored: result.monitoring.stored,
                    monitoring: result.monitoring,
                  }
                : edition
            ),
          },
        });
      }
      setEditionReview(null);
      const suppressedBy = [
        !result.monitoring.work ? "Work" : null,
        !result.monitoring.author ? "Author" : null,
      ].filter((parent): parent is string => parent !== null);
      setEditionNotice({
        kind: "status",
        message: result.monitoring.effective
          ? t("bookDetailPage.editionMonitoringSavedThisEbook")
          : result.monitoring.stored
            ? t("bookDetailPage.editionSettingSavedFutureWanted", { suppressedBy: suppressedBy.join(t("residual.and_e3ee91")) })
            : t("bookDetailPage.editionMonitoringPausedWorkAuthor"),
      });
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["books"] }),
        qc.invalidateQueries({ queryKey: ["wanted"] }),
      ]);
    },
    onError: async (error: Error, change) => {
      setEditionReview(null);
      const conflict = error instanceof ApiRequestError && error.status === 409;
      const refreshed = await detail.refetch();
      if (refreshed.isError) {
        setEditionNotice({
          kind: "error",
          retry: true,
          message:
            t("bookDetailPage.theEditionMonitoringChangeFailed"),
        });
        return;
      }
      const current = refreshed.data;
      const currentEdition = current?.work.editions.find(
        (edition) => edition.id === change.editionId
      );
      const latest = current
        ? resolveBookEditionMonitoring(current.work, current.author, currentEdition, id)
        : null;
      setEditionNotice({
        kind: "error",
        message:
          current?.work.identityId !== change.workId ||
          current?.work.authorIdentityId !== change.expectedAuthorId ||
          current?.author?.identityId !== change.expectedAuthorId
            ? t("bookDetailPage.thisWorkOrItsParent")
            : !latest
              ? t("bookDetailPage.thisEditionIsNowUnavailable")
              : conflict
                ? t("bookDetailPage.editionWorkOrAuthorMonitoring")
                : t("bookDetailPage.currentEditionAndParentSettings", { message: error.message }),
      });
    },
  });

  const retryEditionDetail = async () => {
    setEditionNotice({ kind: "status", message: t("bookDetailPage.refreshingCurrentBookDetail") });
    const refreshed = await detail.refetch();
    setEditionNotice(
      refreshed.isError
        ? {
            kind: "error",
            retry: true,
            message:
              t("bookDetailPage.currentBookDetailIsStill"),
          }
        : {
            kind: "status",
            message:
              t("bookDetailPage.currentBookDetailLoadedReview"),
          }
    );
  };

  if (detail.isPending) return <div className="px-4 py-10 text-ink-3 md:px-5">{t("bookDetailPage.loadingBook")}</div>;
  if (detail.isError && !detail.data)
    return (
      <div className="px-4 py-8 md:px-5">
        {notice && (
          <p
            role="status"
            className="mb-3 border-l-2 border-warning bg-warning/5 px-3 py-2 text-ui"
          >
            {notice}
          </p>
        )}
        {authorNotice && (
          <p
            role="alert"
            className="mb-3 border-l-2 border-danger bg-danger/5 px-3 py-2 text-ui"
          >
            {authorNotice.message}
          </p>
        )}
        {workNotice && (
          <p
            role="alert"
            className="mb-3 border-l-2 border-danger bg-danger/5 px-3 py-2 text-ui"
          >
            {workNotice.message}
          </p>
        )}
        {editionNotice && (
          <p
            role={editionNotice.kind === "error" ? "alert" : "status"}
            className="mb-3 border-l-2 border-danger bg-danger/5 px-3 py-2 text-ui"
          >
            {editionNotice.message}{" "}
            {editionNotice.retry && (
              <Button onClick={() => void retryEditionDetail()}>{t("bookDetailPage.retryDetail")}</Button>
            )}
          </p>
        )}
        <QueryErrorState error={detail.error} onRetry={() => void detail.refetch()} />
      </div>
    );

  const data = detail.data;
  const authorMonitoring = resolveBookAuthorMonitoring(data.author);
  const authorMonitoringAccess = bookAuthorMonitoringAccess({
    sessionReady: effects.sessionReady,
    isAdmin: effects.isAdmin,
    observeReady: effects.observeReady,
    observe: effects.observeValue,
    detailReady,
    author: data.author,
  });
  const workMonitoring = resolveBookWorkMonitoring(data.work, data.author);
  const effectiveMonitoring = bookEffectiveMonitoring(
    workMonitoring,
    data.work.editions.filter((edition) => edition.kind === "ebook")
  );
  const workMonitoringAccess = bookWorkMonitoringAccess({
    sessionReady: effects.sessionReady,
    isAdmin: effects.isAdmin,
    observeReady: effects.observeReady,
    observe: effects.observeValue,
    detailReady,
    work: data.work,
    author: data.author,
  });
  const workReviewStillCurrent = isCurrentBookWorkMonitoringChange(
    data.work,
    data.author,
    workReview
  );
  const editionReviewTarget = editionReview
    ? data.work.editions.find((edition) => edition.id === editionReview.editionId)
    : undefined;
  const editionReviewStillCurrent = isCurrentBookEditionMonitoringChange(
    data.work,
    data.author,
    editionReviewTarget,
    id,
    editionReview
  );
  const editionReviewMonitoring = editionReview
    ? resolveBookEditionMonitoring(data.work, data.author, editionReviewTarget, id)
    : null;
  const monitoringWritePending =
    setWorkMonitoring.isPending || setAuthorMonitoring.isPending || setEditionMonitoring.isPending;
  const reviewStillCurrent = isCurrentBookAuthorMonitoringChange(data.author, authorReview);
  const readingSourceCurrent = () => {
    const state = qc.getQueryState<BookDetail>(["books", "work", id]);
    return !!readingTarget && readingTarget.domain === "book" && readingTarget.parentId === id && state?.status === "success" && state.fetchStatus === "idle" && !state.isInvalidated && state.data?.work.identityId === id && state.data.work.editions.some(edition => edition.id === readingTarget.identityId && edition.assets.some(asset => asset.file.id === readingTarget.fileAssetId));
  };
  const openReadingProgress = (edition: BookEdition, asset: BookAsset) => {
    if (!detailReady || !effects.sessionReady || !bookDetailQueryReady() || qc.getQueryState(["books", "work", id])?.isInvalidated || !asset.file.id) return;
    setReadingTarget(captureReadingTarget({ domain: "book", identityId: edition.id, parentId: data.work.identityId, fileAssetId: asset.file.id, title: `${data.work.title} · ${asset.format.toUpperCase()}` }, effects.sessionQuery.data));
  };
  const files = data.work.editions.flatMap((edition) => edition.assets);
  const wantedFormats = data.formats.filter(
    (target) => target.requirement === "required" && target.state === "wanted"
  ).length;
  const fulfilledFormats = data.formats.filter((target) => target.state === "fulfilled").length;
  const editionIndexes = new Map(data.work.editions.map((edition, index) => [edition.id, index]));
  const sortedEditions = sortBySize(
    data.work.editions,
    sizeOrder,
    (edition) => edition.sizeBytes,
    (edition) => edition.id
  );
  const editionRows = sortedEditions.flatMap<BookEditionRow>((edition) =>
    edition.assets.length > 0
      ? edition.assets.map((asset) => ({
          edition,
          editionIndex: editionIndexes.get(edition.id)!,
          asset,
        }))
      : [{ edition, editionIndex: editionIndexes.get(edition.id)!, asset: null }]
  );

  const formatChangesPending = setFormats.isPending || bindEdition.isPending;
  const ambiguousFormats = new Set(
    ALL_FORMATS.filter(
      (format) => data.formats.filter((target) => target.format === format).length > 1
    )
  );
  const updateFormat = (format: BookFormat, action: "toggle" | "requirement") => {
    if (bookActionsDisabled || formatChangesPending || ambiguousFormats.size > 0) return;
    const existing = data.formats.find((target) => target.format === format);
    const next =
      action === "toggle"
        ? existing
          ? data.formats.filter((target) => target.format !== format)
          : [
              ...data.formats,
              {
                format,
                requirement: "required" as const,
                state: "wanted" as const,
                monitored: true,
                editionId: null,
                qualityProfileId: null,
              },
            ]
        : data.formats.map((target) =>
            target.format === format
              ? {
                  ...target,
                  requirement:
                    target.requirement === "required"
                      ? ("optional" as const)
                      : ("required" as const),
                }
              : target
          );
    const expectedTargets = data.formats.map(
      ({ id, format: targetFormat, editionId, requirement, monitored, qualityProfileId }) => ({
        id,
        format: targetFormat,
        editionId,
        requirement,
        monitored,
        qualityProfileId,
      })
    );
    setFormats.mutate({ formats: next, expectedTargets });
  };
  const saveBookFormatPolicy = async (change: BookFormatPolicySave) => {
    const target = data.formats.find((item) => item.id === change.targetId);
    if (!target || target.qualityProfileId !== change.expectedQualityProfileId) {
      throw new Error(
        t("bookDetailPage.theBookFormatAssignmentChanged")
      );
    }
    const expectedTargets = data.formats.map(
      ({
        id: targetId,
        format: targetFormat,
        editionId,
        requirement,
        monitored,
        qualityProfileId,
      }) => ({
        id: targetId,
        format: targetFormat,
        editionId,
        requirement,
        monitored,
        qualityProfileId,
      })
    );
    const formats = data.formats.map((item) =>
      item.id === change.targetId ? { ...item, qualityProfileId: change.qualityProfileId } : item
    );
    await setFormats.mutateAsync({ formats, expectedTargets, isCurrent: change.isCurrent });
  };
  const refreshBookQualityProfiles = async (): Promise<BookQualityProfileChoice[] | null> => {
    const refreshed = await qualityProfiles.refetch();
    return refreshed.isSuccess && !refreshed.isFetching ? refreshed.data : null;
  };
  const chooseEditionBinding = (target: FormatTarget, selected: string) => {
    if (
      bookActionsDisabled ||
      formatChangesPending ||
      ambiguousFormats.has(target.format) ||
      selected === UNAVAILABLE_BINDING_OPTION
    )
      return;
    const editionId = selected === "" ? null : selected;
    if (editionId !== null && !data.work.editions.some((edition) => edition.id === editionId))
      return;
    if (editionId === target.editionId) return;
    bindEdition.mutate({
      format: target.format,
      targetId: target.id,
      expectedEditionId: target.editionId,
      editionId,
    });
  };
  const renderEditionBinding = (target: FormatTarget) => {
    return (
      <BookEditionChooser
        format={target.format}
        targetLabel={t("bookDetailPage.editionBindingFor", { toUpperCase: target.format.toUpperCase() })}
        label={bookFormatBindingLabel(target.editionId, data.work.editions)}
        editions={data.work.editions}
        value={target.editionId}
        onChange={(editionId) => chooseEditionBinding(target, editionId ?? "")}
        disabled={
          bookActionsDisabled || formatChangesPending || ambiguousFormats.has(target.format)
        }
      />
    );
  };
  const searchIntent = deriveBookFormatSearchIntent(
    id,
    searchFormat,
    data.formats,
    data.work.editions
  );
  const searchUnavailable = !searchIntent.allowed;

  return (
    <div className="px-4 pb-16 md:px-5">
      <Breadcrumb
        items={[
          { label: t("bookDetailPage.books"), href: "/books" },
          // SN061 / SN110: the author's page, and beside the title a menu of their other books
          ...(data.author?.name ? [{ label: data.author.name, href: personHref(data.author.name) }] : []),
          {
            label: data.work.title,
            siblings: data.author?.name ? (
              <CrumbSiblings
                label={t("crumbSiblings.otherBooks", { name: data.author.name })}
                queryKey={["book", data.author.name, id]}
                load={async (signal) => {
                  const profile = parsePersonProfile(await api<unknown>(`/people/profile?name=${encodeURIComponent(data.author!.name)}`, { signal }));
                  if (!profile) throw new Error(t("crumbSiblings.unavailable"));
                  return makerSiblings(profile, "book", id);
                }}
              />
            ) : undefined,
          },
        ]}
      />
      {(detail.isError || !detailWorkIdentityMatches || !detailFormatsKnown) && (
        <div
          role="alert"
          className="mt-3 flex flex-wrap items-center justify-between gap-2 border-l-2 border-danger bg-danger/5 px-3 py-2 text-meta text-ink-2"
        >
          <span>
            {detail.isError
              ? t("bookDetailPage.currentBookDetailCouldNot")
              : !detailWorkIdentityMatches
                ? t("bookDetailPage.currentBookDetailIdentityDoes")
                : t("bookDetailPage.oneOrMoreSavedBook")}
          </span>
          <Button
            variant="secondary"
            onClick={() => void detail.refetch()}
            disabled={detail.isFetching}
          >{t("bookDetailPage.retryBookDetail")}</Button>
        </div>
      )}
      <DetailHero
        gutter="standard"
        title={data.work.title}
        posterUrl={data.posterUrl}
        meta={
          <span className="text-xs text-ink-3">
            {/* SN110: the author opens their page with all their work in the library */}
            {data.author?.name ? <><PersonLink name={data.author.name} />{" · "}</> : null}
            {[
              data.work.firstPublishedYear != null
                ? t("residual.first_publication_value0_f186c6", { value0: data.work.firstPublishedYear })
                : null,
              data.work.seriesName
                ? `${data.work.seriesName}${data.work.seriesPosition != null ? ` #${data.work.seriesPosition}` : ""}`
                : null,
              // OM042: recorded page count and an estimated reading time, only when a provider knows it
              bookLengthLine(bookPageCount(data.metadata)),
              t("residual.value0_edition_value1_fd7fd7", { value0: data.work.editions.length, value1: data.work.editions.length === 1 ? "" : "s" }),
              t(files.length === 1 ? "residual.value0_file_30c450" : "residual.value0_files_57492a", { value0: files.length }),
            ]
              .filter(Boolean)
              .join(" · ")}
            {data.author && (
              // OM036: the author's works with ownership per format
              <>
                {" · "}
                <Link
                  to="/books/authors/$id"
                  params={{ id: data.author.identityId }}
                  className="text-accent underline decoration-accent/40 underline-offset-4 hover:decoration-accent"
                >
                  {t("authorOverview.openAuthor", { name: data.author.name })}
                </Link>
              </>
            )}
          </span>
        }
        state={
          <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            {wantedFormats > 0 ? (
              <StateChip tone="wanted">{t("bookDetailPage.wanted", { wantedFormats })}</StateChip>
            ) : data.formats.length > 0 ? (
              <StateChip tone="success">{t("bookDetailPage.complete")}</StateChip>
            ) : (
              <StateChip tone="neutral">{t("bookDetailPage.noDesiredFormats")}</StateChip>
            )}
            {/* OM030: the three monitoring levels as one sentence, linked to the level that decides */}
            {effectiveMonitoring && (
              <span className="text-ui text-ink-2">
                {effectiveMonitoring.cause === null ? (
                  t("bookDetailPage.effective.searched")
                ) : (
                  <a
                    href={`#${BOOK_MONITORING_ANCHOR[effectiveMonitoring.cause]}`}
                    className="underline decoration-rule-strong underline-offset-4 hover:text-accent"
                  >
                    {t(`bookDetailPage.effective.${effectiveMonitoring.cause}`)}
                  </a>
                )}
              </span>
            )}
          </span>
        }
        actions={
          <div className="flex flex-wrap gap-1.5">
            {detailWorkIdentityMatches ? (
              <>
                {/* OM035: choose the cover from OpenLibrary candidates (embedded cover shown alongside) */}
                <ArtworkSelectionAction domain="book" identityId={data.work.identityId} {...{ title: data.work.title }} detailReady={bookDetailQueryReady()} />
                <EditLibraryMetadata
                  domain="book"
                  itemId={data.work.identityId}
                  itemTitle={data.work.title}
                  bookDetailReady={bookDetailQueryReady}
                />
                <EditBookWorkSeries
                  workId={data.work.identityId}
                  work={data.work}
                  detailReady={detailReady}
                />
                {data.author ? (
                  <EditBookAuthorMetadata
                    authorId={data.author.identityId}
                    authorName={data.author.name}
                    bookDetailReady={() => bookDetailQueryReady(data.author!.identityId)}
                  />
                ) : null}
              </>
            ) : (
              <span
                aria-disabled="true"
                className="flex min-h-11 cursor-not-allowed items-center rounded-control border border-rule px-3 py-2 text-meta text-ink-2 md:min-h-8 md:py-1.5"
                title={bookActionReason}
              >{t("bookDetailPage.editBookMetadataUnavailable")}</span>
            )}
            <Link
              to="/workbench"
              className="flex min-h-11 items-center rounded-control border border-rule-strong px-3 py-2 text-meta text-ink hover:bg-interactive md:min-h-8 md:py-1.5"
            >{t("bookDetailPage.discoverFiles")}</Link>
            <Link
              to="/settings"
              hash="settings-group-connections"
              className="flex min-h-11 items-center rounded-control border border-rule px-3 py-2 text-meta text-ink-2 hover:bg-interactive hover:text-ink md:min-h-8 md:py-1.5"
            >{t("bookDetailPage.metadataSettings")}</Link>
          </div>
        }
      />
      {/* SN106: the same work as an audiobook in the library */}
      {crossFormatLinks("audiobook", data.alsoAsAudiobook).length > 0 && (
        <p className="mt-3 flex flex-wrap items-center gap-x-2 text-meta text-ink-2">
          <UiIcon name="headphones" className="text-meta text-ink-3" />
          <span>{t("crossFormat.alsoAudiobook")}</span>
          {crossFormatLinks("audiobook", data.alsoAsAudiobook).map((link, index) => (
            <a key={link.href} href={link.href} className="font-medium text-accent underline underline-offset-2">
              {index === 0 ? t("crossFormat.openAudiobook") : t("crossFormat.openEdition", { number: index + 1 })}
            </a>
          ))}
        </p>
      )}

      <div className="mt-4 grid gap-px border-y border-rule bg-rule sm:grid-cols-4">
        {[
          [t("ux.label.desired"), String(data.formats.length)],
          [t("ux.label.fulfilled"), String(fulfilledFormats)],
          [t("ux.label.wanted"), String(wantedFormats)],
          [t("residual.local_files_3eb956"), String(files.length)],
        ].map(([label, value]) => (
          <div key={label} className="bg-raised px-3 py-2">
            <p className="text-label uppercase tracking-label text-ink-3">{label}</p>
            <p className="mt-0.5 text-title text-ink">{value}</p>
          </div>
        ))}
      </div>

      <section
        className="mt-5 border-y border-rule py-3"
        aria-labelledby="book-work-monitoring-title"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="book-work-monitoring-title" className="text-body font-semibold">{t("bookDetailPage.workMonitoring")}</h2>
            {workMonitoring ? (
              <>
                <p className="mt-1 text-meta text-ink-2">{t("bookDetailPage.storedWorkSettingEffectiveMonitoring", { value: workMonitoring.stored ? t("bookDetailPage.on") : t("bookDetailPage.paused"), value2: workMonitoring.effective ? t("bookDetailPage.on") : t("bookDetailPage.paused") })}</p>
                {workMonitoring.parentSuppressed && (
                  <p className="mt-1 text-meta text-ink-2">{t("bookDetailPage.thisWorkIsCurrentlySuppressed")}</p>
                )}
              </>
            ) : (
              <p role="alert" className="mt-1 text-meta text-danger">{t("bookDetailPage.workMonitoringOrItsAuthor")}</p>
            )}
            <p className="mt-1 text-meta text-ink-3">{t("bookDetailPage.thisSettingGatesFutureWanted")}</p>
          </div>
          <Button
            variant={workMonitoring?.stored ? "secondary" : "primary"}
            disabled={!workMonitoringAccess.allowed || !workMonitoring || monitoringWritePending}
            title={
              !workMonitoringAccess.allowed
                ? workMonitoringAccess.reason === "admin-required"
                  ? t("bookDetailPage.administratorAccessIsRequiredTo")
                  : workMonitoringAccess.reason === "observe-active"
                    ? t("bookDetailPage.shadowObserveIsActiveWork")
                    : workMonitoringAccess.reason === "work-unknown"
                      ? t("bookDetailPage.workOrAuthorMonitoringIs")
                      : t("bookDetailPage.accountRuntimeOrWorkDetail")
                : undefined
            }
            onClick={() => {
              if (!workMonitoringAccess.allowed || !workMonitoring || monitoringWritePending)
                return;
              const change = createBookWorkMonitoringChange(
                data.work,
                data.author,
                !workMonitoring.stored
              );
              if (!change) {
                setWorkNotice({
                  kind: "error",
                  message:
                    t("bookDetailPage.theWorkOrAuthorSetting2"),
                });
                return;
              }
              setWorkNotice(null);
              setWorkReview(change);
            }}
          >
            {setWorkMonitoring.isPending
              ? t("bookDetailPage.saving")
              : !workMonitoring
                ? t("bookDetailPage.workMonitoringUnavailable")
                : workMonitoring.stored
                  ? t("bookDetailPage.pauseWorkMonitoring")
                  : t("bookDetailPage.resumeWorkMonitoring")}
          </Button>
        </div>
        {setWorkMonitoring.isPending && (
          <p role="status" className="mt-2 text-meta text-ink-3">{t("bookDetailPage.savingWorkMonitoring")}</p>
        )}
        {!workMonitoringAccess.allowed && workMonitoringAccess.reason !== "work-unknown" && (
          <p className="mt-2 text-meta text-ink-2">
            {workMonitoringAccess.reason === "admin-required"
              ? t("bookDetailPage.administratorAccessIsRequiredTo")
              : workMonitoringAccess.reason === "observe-active"
                ? t("bookDetailPage.shadowObserveIsActiveWork")
                : t("bookDetailPage.accountRuntimeOrWorkDetail")}
          </p>
        )}
        {workNotice && (
          <p
            role={workNotice.kind === "error" ? "alert" : "status"}
            className={`mt-2 border-l-2 px-3 py-2 text-meta ${workNotice.kind === "error" ? "border-danger bg-danger/5 text-danger" : "border-info bg-info/5 text-ink-2"}`}
          >
            {workNotice.message}
          </p>
        )}
      </section>

      <WorkspaceDialog
        open={workReview !== null}
        onClose={() => {
          if (!monitoringWritePending) setWorkReview(null);
        }}
        title={workReview?.monitored ? t("bookDetailPage.resumeWorkMonitoring2") : t("bookDetailPage.pauseWorkMonitoring2")}
        description={
          workReview?.monitored
            ? t("bookDetailPage.reviewTheCurrentWorkAnd")
            : t("bookDetailPage.reviewTheCurrentWorkAnd2")
        }
        width="lg"
      >
        <div className="grid gap-3 text-ui text-ink-2">
          <p>
            {t("bookDetailPage.controlsFutureWantedEligibilityFor", { title: data.work.title })}</p>
          {workMonitoring && (
            <p>{t("bookDetailPage.currentStoredSettingsWorkAuthor", { value: workMonitoring.stored ? t("bookDetailPage.on") : t("bookDetailPage.paused"), value2: workMonitoring.authorStored ? t("bookDetailPage.on") : t("bookDetailPage.paused"), value3: workMonitoring.effective ? t("bookDetailPage.on") : t("bookDetailPage.paused") })}</p>
          )}
          {workReview && !workReviewStillCurrent && (
            <p role="alert" className="border-l-2 border-danger bg-danger/5 px-3 py-2 text-danger">{t("bookDetailPage.theWorkOrAuthorIdentity")}</p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="secondary"
              disabled={monitoringWritePending}
              onClick={() => setWorkReview(null)}
            >{t("bookDetailPage.cancel")}</Button>
            <Button
              variant={workReview?.monitored ? "secondary" : "primary"}
              disabled={
                !workMonitoringAccess.allowed || !workReviewStillCurrent || monitoringWritePending
              }
              onClick={() => {
                if (!workReview || !workMonitoringAccess.allowed || monitoringWritePending) return;
                if (!isCurrentBookWorkMonitoringChange(data.work, data.author, workReview)) {
                  setWorkReview(null);
                  setWorkNotice({
                    kind: "error",
                    message:
                      t("bookDetailPage.theWorkOrAuthorSetting3"),
                  });
                  return;
                }
                setWorkNotice(null);
                setWorkMonitoring.mutate(workReview);
              }}
            >
              {setWorkMonitoring.isPending
                ? t("bookDetailPage.saving")
                : workReview?.monitored
                  ? t("bookDetailPage.resumeWorkMonitoring")
                  : t("bookDetailPage.pauseWorkMonitoring")}
            </Button>
          </div>
        </div>
      </WorkspaceDialog>

      <section
        className="mt-5 border-y border-rule py-3"
        aria-labelledby="book-author-monitoring-title"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="book-author-monitoring-title" className="text-body font-semibold">{t("bookDetailPage.authorMonitoring")}</h2>
            {data.author && <BookAuthorFormats authorId={data.author.identityId} authorName={data.author.name} detailReady={bookDetailQueryReady(data.author.identityId)} />}
            {authorMonitoring ? (
              <p className="mt-1 text-meta text-ink-2">{t("bookDetailPage.storedAuthorSettingThisSetting", { value: authorMonitoring.stored ? t("bookDetailPage.on") : t("bookDetailPage.paused") })}</p>
            ) : (
              <p role="alert" className="mt-1 text-meta text-danger">{t("bookDetailPage.authorMonitoringIsUnavailableOr")}</p>
            )}
            <p className="mt-1 text-meta text-ink-3">{t("bookDetailPage.pausingPreservesEachWorkFormat")}</p>
          </div>
          <Button
            variant={authorMonitoring?.stored ? "secondary" : "primary"}
            disabled={
              !authorMonitoringAccess.allowed || !authorMonitoring || monitoringWritePending
            }
            title={
              !authorMonitoringAccess.allowed
                ? authorMonitoringAccess.reason === "admin-required"
                  ? t("bookDetailPage.administratorAccessIsRequiredTo2")
                  : authorMonitoringAccess.reason === "observe-active"
                    ? t("bookDetailPage.shadowObserveIsActiveAuthor")
                    : authorMonitoringAccess.reason === "author-unknown"
                      ? t("bookDetailPage.authorMonitoringIsUnavailableRefresh")
                      : t("bookDetailPage.accountRuntimeOrWorkDetail")
                : undefined
            }
            onClick={() => {
              if (!authorMonitoringAccess.allowed || !authorMonitoring || monitoringWritePending)
                return;
              const change = createBookAuthorMonitoringChange(
                data.author,
                !authorMonitoring.stored
              );
              if (!change) {
                setAuthorNotice({
                  kind: "error",
                  message:
                    t("bookDetailPage.theAuthorSettingChangedRefresh"),
                });
                return;
              }
              setAuthorNotice(null);
              setAuthorReview(change);
            }}
          >
            {setAuthorMonitoring.isPending
              ? t("bookDetailPage.saving")
              : !authorMonitoring
                ? t("bookDetailPage.authorMonitoringUnavailable")
                : authorMonitoring.stored
                  ? t("bookDetailPage.pauseAuthorMonitoring")
                  : t("bookDetailPage.resumeAuthorMonitoring")}
          </Button>
        </div>
        {setAuthorMonitoring.isPending && (
          <p role="status" className="mt-2 text-meta text-ink-3">{t("bookDetailPage.savingAuthorMonitoring")}</p>
        )}
        {!authorMonitoringAccess.allowed && authorMonitoringAccess.reason !== "author-unknown" && (
          <p className="mt-2 text-meta text-ink-2">
            {authorMonitoringAccess.reason === "admin-required"
              ? t("bookDetailPage.administratorAccessIsRequiredTo2")
              : authorMonitoringAccess.reason === "observe-active"
                ? t("bookDetailPage.shadowObserveIsActiveAuthor")
                : t("bookDetailPage.accountRuntimeOrWorkDetail")}
          </p>
        )}
        {authorNotice && (
          <p
            role={authorNotice.kind === "error" ? "alert" : "status"}
            className={`mt-2 border-l-2 px-3 py-2 text-meta ${authorNotice.kind === "error" ? "border-danger bg-danger/5 text-danger" : "border-info bg-info/5 text-ink-2"}`}
          >
            {authorNotice.message}
          </p>
        )}
      </section>

      <WorkspaceDialog
        open={authorReview !== null}
        onClose={() => {
          if (!monitoringWritePending) setAuthorReview(null);
        }}
        title={authorReview?.monitored ? t("bookDetailPage.resumeAuthorMonitoring2") : t("bookDetailPage.pauseAuthorMonitoring2")}
        description={
          authorReview?.monitored
            ? t("bookDetailPage.reviewTheCurrentAuthorPreference")
            : t("bookDetailPage.reviewTheCurrentAuthorPreference2")
        }
        width="lg"
      >
        <div className="grid gap-3 text-ui text-ink-2">
          <p>
            {t("bookDetailPage.controlsFutureWantedEligibilityFor2", { name: data.author?.name ?? t("residual.this_author_6e4e6b") })}</p>
          {authorReview && !reviewStillCurrent && (
            <p role="alert" className="border-l-2 border-danger bg-danger/5 px-3 py-2 text-danger">{t("bookDetailPage.theAuthorIdentityOrSetting")}</p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="secondary"
              disabled={monitoringWritePending}
              onClick={() => setAuthorReview(null)}
            >{t("bookDetailPage.cancel")}</Button>
            <Button
              variant={authorReview?.monitored ? "secondary" : "primary"}
              disabled={
                !authorMonitoringAccess.allowed || !reviewStillCurrent || monitoringWritePending
              }
              onClick={() => {
                if (!authorReview || !authorMonitoringAccess.allowed || monitoringWritePending)
                  return;
                if (!isCurrentBookAuthorMonitoringChange(data.author, authorReview)) {
                  setAuthorReview(null);
                  setAuthorNotice({
                    kind: "error",
                    message:
                      t("bookDetailPage.theAuthorIdentityOrSetting2"),
                  });
                  return;
                }
                setAuthorNotice(null);
                setAuthorMonitoring.mutate(authorReview);
              }}
            >
              {setAuthorMonitoring.isPending
                ? t("bookDetailPage.saving")
                : authorReview?.monitored
                  ? t("bookDetailPage.resumeAuthorMonitoring")
                  : t("bookDetailPage.pauseAuthorMonitoring")}
            </Button>
          </div>
        </div>
      </WorkspaceDialog>

      <section
        className="mt-5 border-y border-rule py-3"
        aria-labelledby="book-edition-monitoring-title"
      >
        <div className="mb-3">
          <h2 id="book-edition-monitoring-title" className="text-body font-semibold">{t("bookDetailPage.editionMonitoring")}</h2>
          <p className="mt-1 text-meta text-ink-3">{t("bookDetailPage.ebookEditionSettingsControlFuture")}</p>
        </div>
        {data.work.editions.length === 0 ? (
          <p className="text-meta text-ink-3">{t("bookDetailPage.thisWorkHasNoEditions")}</p>
        ) : (
          <div className="grid gap-2">
            {data.work.editions.map((edition, editionIndex) => {
              const label = bookFormatBindingLabel(edition.id, data.work.editions);
              const monitoring = resolveBookEditionMonitoring(data.work, data.author, edition, id);
              const access = bookEditionMonitoringAccess({
                sessionReady: effects.sessionReady,
                isAdmin: effects.isAdmin,
                observeReady: effects.observeReady,
                observe: effects.observeValue,
                detailReady,
                expectedWorkId: id,
                work: data.work,
                author: data.author,
                edition,
              });
              const isEbook = edition.kind === "ebook";
              const isKnownOtherKind = edition.kind === "audiobook" || edition.kind === "print-ref";
              const isSavingEdition =
                setEditionMonitoring.isPending &&
                setEditionMonitoring.variables?.editionId === edition.id;
              const accessMessage = !access.allowed
                ? access.reason === "admin-required"
                  ? t("bookDetailPage.administratorAccessIsRequiredTo3")
                  : access.reason === "observe-active"
                    ? t("bookDetailPage.shadowObserveIsActiveEdition")
                    : access.reason === "observe-unknown"
                      ? t("bookDetailPage.runtimeObserveStateCouldNot")
                      : access.reason === "session-unknown"
                        ? t("bookDetailPage.accountPermissionsCouldNotBe")
                        : access.reason === "detail-unknown"
                          ? t("bookDetailPage.bookDetailIsRefreshingOr")
                          : t("bookDetailPage.editionOrParentMonitoringState")
                : null;
              return (
                <div
                  key={edition.id + "-" + editionIndex}
                  role="group"
                  aria-label={label + " monitoring"}
                  className="flex flex-wrap items-start justify-between gap-3 border-t border-rule px-1 py-2 first:border-t-0"
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-ui font-medium text-ink">{label}</p>
                    {monitoring ? (
                      <>
                        <p className="mt-0.5 text-meta text-ink-2">{t("bookDetailPage.storedEditionSettingEffectiveMonitoring", { value: monitoring.stored ? t("bookDetailPage.on") : t("bookDetailPage.paused"), value2: monitoring.effective ? t("bookDetailPage.on") : t("bookDetailPage.paused"), value3: monitoring.workStored ? t("bookDetailPage.on") : t("bookDetailPage.paused"), value4: monitoring.authorStored ? t("bookDetailPage.on") : t("bookDetailPage.paused") })}</p>
                        {monitoring.suppressedBy.length > 0 && (
                          <p className="mt-0.5 text-meta text-ink-2">{t("bookDetailPage.effectiveMonitoringIsSuppressedBy", { suppressedBy: monitoring.suppressedBy.join(t("residual.and_e3ee91")) })}</p>
                        )}
                      </>
                    ) : isEbook ? (
                      <p role="alert" className="mt-0.5 text-meta text-danger">{t("bookDetailPage.editionMonitoringIsUnavailableOr")}</p>
                    ) : isKnownOtherKind ? (
                      <p className="mt-0.5 text-meta text-ink-3">
                        {edition.kind === "audiobook"
                          ? t("bookDetailPage.audiobookMonitoringIsManagedFrom")
                          : t("bookDetailPage.printReferenceEditionsDoNot")}
                      </p>
                    ) : (
                      <p role="alert" className="mt-0.5 text-meta text-danger">{t("bookDetailPage.thisEditionKindIsUnknown")}</p>
                    )}
                    {isEbook && !access.allowed && accessMessage && (
                      <p className="mt-1 text-meta text-ink-2">{accessMessage}</p>
                    )}
                  </div>
                  {isEbook ? (
                    <Button
                      variant={monitoring?.stored ? "secondary" : "primary"}
                      disabled={!access.allowed || !monitoring || monitoringWritePending}
                      title={accessMessage ?? undefined}
                      onClick={() => {
                        if (!access.allowed || !monitoring || monitoringWritePending) return;
                        const current = qc.getQueryData<BookDetail>(["books", "work", id]);
                        const currentEdition = current?.work.editions.find(
                          (candidate) => candidate.id === edition.id
                        );
                        const currentAccess = bookEditionMonitoringAccess({
                          sessionReady: effects.sessionReady,
                          isAdmin: effects.isAdmin,
                          observeReady: effects.observeReady,
                          observe: effects.observeValue,
                          detailReady,
                          expectedWorkId: id,
                          work: current?.work,
                          author: current?.author,
                          edition: currentEdition,
                        });
                        const change = createBookEditionMonitoringChange(
                          current?.work,
                          current?.author,
                          currentEdition,
                          id,
                          !monitoring.stored
                        );
                        if (!currentAccess.allowed || !change) {
                          setEditionNotice({
                            kind: "error",
                            message:
                              t("bookDetailPage.theEditionOrParentSettings"),
                          });
                          return;
                        }
                        setEditionNotice(null);
                        setEditionReview(change);
                      }}
                    >
                      {isSavingEdition
                        ? t("bookDetailPage.saving")
                        : !monitoring
                          ? t("bookDetailPage.monitoringUnavailable")
                          : monitoring.stored
                            ? t("bookDetailPage.pauseEditionMonitoring")
                            : t("bookDetailPage.resumeEditionMonitoring")}
                    </Button>
                  ) : !isKnownOtherKind ? (
                    <Tooltip content={t("bookDetailPage.unknownEditionKindIsClosed")}><span tabIndex={0} className="inline-flex"><Button disabled>{t("bookDetailPage.monitoringUnavailable")}</Button></span></Tooltip>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
        {setEditionMonitoring.isPending && (
          <p role="status" className="mt-2 text-meta text-ink-3">{t("bookDetailPage.savingEditionMonitoring")}</p>
        )}
        {editionNotice && (
          <p
            role={editionNotice.kind === "error" ? "alert" : "status"}
            className={
              editionNotice.kind === "error"
                ? "mt-2 border-l-2 border-danger bg-danger/5 px-3 py-2 text-meta text-danger"
                : "mt-2 border-l-2 border-info bg-info/5 px-3 py-2 text-meta text-ink-2"
            }
          >
            {editionNotice.message}{" "}
            {editionNotice.retry && (
              <Button onClick={() => void retryEditionDetail()}>{t("bookDetailPage.retryDetail")}</Button>
            )}
          </p>
        )}
      </section>

      <WorkspaceDialog
        open={editionReview !== null}
        onClose={() => {
          if (!monitoringWritePending) setEditionReview(null);
        }}
        title={
          editionReview?.monitored ? t("bookDetailPage.resumeEditionMonitoring2") : t("bookDetailPage.pauseEditionMonitoring2")
        }
        description={
          editionReview?.monitored
            ? t("bookDetailPage.reviewTheCurrentEditionAnd")
            : t("bookDetailPage.reviewTheCurrentEditionAnd2")
        }
        width="lg"
      >
        <div className="grid gap-3 text-ui text-ink-2">
          <p>
            {t("bookDetailPage.controlsFutureWantedEligibilityFor3", { value: editionReviewTarget
              ? bookFormatBindingLabel(editionReviewTarget.id, data.work.editions)
              : t("residual.this_edition_16d063") })}</p>
          {editionReviewMonitoring && (
            <p>{t("bookDetailPage.currentStoredSettingsEditionWork", { value: editionReviewMonitoring.stored ? t("bookDetailPage.on") : t("bookDetailPage.paused"), value2: editionReviewMonitoring.workStored ? t("bookDetailPage.on") : t("bookDetailPage.paused"), value3: editionReviewMonitoring.authorStored ? t("bookDetailPage.on") : t("bookDetailPage.paused"), value4: editionReviewMonitoring.effective ? t("bookDetailPage.on") : t("bookDetailPage.paused") })}</p>
          )}
          {editionReview && !editionReviewStillCurrent && (
            <p role="alert" className="border-l-2 border-danger bg-danger/5 px-3 py-2 text-danger">{t("bookDetailPage.theWorkAuthorOrEdition")}</p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="secondary"
              disabled={monitoringWritePending}
              onClick={() => setEditionReview(null)}
            >{t("bookDetailPage.cancel")}</Button>
            <Button
              variant={editionReview?.monitored ? "secondary" : "primary"}
              disabled={
                !editionReview ||
                !editionReviewStillCurrent ||
                monitoringWritePending ||
                !bookEditionMonitoringAccess({
                  sessionReady: effects.sessionReady,
                  isAdmin: effects.isAdmin,
                  observeReady: effects.observeReady,
                  observe: effects.observeValue,
                  detailReady,
                  expectedWorkId: id,
                  work: data.work,
                  author: data.author,
                  edition: editionReviewTarget,
                }).allowed
              }
              onClick={() => {
                if (!editionReview || monitoringWritePending) return;
                const current = qc.getQueryData<BookDetail>(["books", "work", id]);
                const currentEdition = current?.work.editions.find(
                  (candidate) => candidate.id === editionReview.editionId
                );
                const currentAccess = bookEditionMonitoringAccess({
                  sessionReady: effects.sessionReady,
                  isAdmin: effects.isAdmin,
                  observeReady: effects.observeReady,
                  observe: effects.observeValue,
                  detailReady,
                  expectedWorkId: id,
                  work: current?.work,
                  author: current?.author,
                  edition: currentEdition,
                });
                if (
                  !currentAccess.allowed ||
                  !isCurrentBookEditionMonitoringChange(
                    current?.work,
                    current?.author,
                    currentEdition,
                    id,
                    editionReview
                  )
                ) {
                  setEditionReview(null);
                  setEditionNotice({
                    kind: "error",
                    message:
                      t("bookDetailPage.theEditionOrParentSetting2"),
                  });
                  return;
                }
                setEditionNotice(null);
                setEditionMonitoring.mutate(editionReview);
              }}
            >
              {setEditionMonitoring.isPending
                ? t("bookDetailPage.saving")
                : editionReview?.monitored
                  ? t("bookDetailPage.resumeEditionMonitoring")
                  : t("bookDetailPage.pauseEditionMonitoring")}
            </Button>
          </div>
        </div>
      </WorkspaceDialog>

      {effects.observing && (
        <p className="mt-4 border-l-2 border-warning bg-warning/5 px-3 py-2 text-meta text-ink-2">{t("bookDetailPage.shadowObserveIsActiveFormat")}</p>
      )}
      {notice && (
        <p role="status" className="mt-4 border-l-2 border-info bg-info/5 px-3 py-2 text-ui">
          {notice}
        </p>
      )}

      <section className="mt-5">
        {ambiguousFormats.size > 0 && (
          <p role="alert" className="mb-2 border-l-2 border-warning pl-2 text-meta text-ink-2">{t("bookDetailPage.multipleEditionTargetsExistFor", { map: Array.from(ambiguousFormats)
              .map((format) => format.toUpperCase())
              .join(", ") })}</p>
        )}
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2 border-b border-rule pb-2">
          <div>
            <h2 className="text-title font-semibold">{t("bookDetailPage.desiredFormats")}</h2>
            <p className="mt-0.5 text-meta text-ink-3">{t("bookDetailPage.requiredFormatsKeepTheWork")}</p>
          </div>
          <span className="text-meta text-ink-3">
            {t("bookDetailPage.fulfilled", { fulfilledFormats, length: data.formats.length })}</span>
        </div>

        <div
          role="region"
          aria-label={t("bookDetailPage.desiredBookFormats")}
          tabIndex={0}
          className="hidden overflow-x-auto border-y border-rule outline-none focus-visible:ring-2 focus-visible:ring-accent md:block"
        >
          <table className="w-full min-w-[760px] border-collapse text-meta">
            <thead>
              <tr className="border-b border-rule text-label uppercase tracking-label text-ink-3">
                <th className="w-40 py-1.5 pr-3 text-left font-medium">{t("bookDetailPage.format")}</th>
                <th className="w-40 py-1.5 pr-3 text-left font-medium">{t("bookDetailPage.requirement")}</th>
                <th className="w-36 py-1.5 pr-3 text-left font-medium">{t("bookDetailPage.state")}</th>
                <th className="py-1.5 pr-3 text-left font-medium">
                  {t("books.formatBinding.label")}
                </th>
                <th className="w-28 py-1.5 text-right font-medium">{t("bookDetailPage.tracking")}</th>
              </tr>
            </thead>
            <tbody>
              {ALL_FORMATS.map((format) => {
                const target = data.formats.find((item) => item.format === format);
                return (
                  <tr key={format} className="border-b border-rule hover:bg-interactive/30">
                    <td className="py-2 pr-3">
                      <label className="flex items-center gap-2 font-medium">
                        <input
                          type="checkbox"
                          checked={Boolean(target)}
                          onChange={() => updateFormat(format, "toggle")}
                          disabled={
                            bookActionsDisabled || formatChangesPending || ambiguousFormats.size > 0
                          }
                        />
                        {format.toUpperCase()}
                      </label>
                    </td>
                    <td className="py-2 pr-3">
                      {target ? (
                        <button
                          type="button"
                          className="text-accent hover:underline"
                          onClick={() => updateFormat(format, "requirement")}
                          disabled={
                            bookActionsDisabled || formatChangesPending || ambiguousFormats.size > 0
                          }
                        >
                          {target.requirement}
                        </button>
                      ) : (
                        <span className="text-ink-3">{t("bookDetailPage.notDesired")}</span>
                      )}
                    </td>
                    <td className="py-2 pr-3">
                      {target ? (
                        <StateChip tone={STATE_TONE[target.state]}>{target.state}</StateChip>
                      ) : (
                        <StateChip tone="neutral">{t("bookDetailPage.off")}</StateChip>
                      )}
                    </td>
                    <td className="py-2 pr-3 text-ink-3">
                      {target ? renderEditionBinding(target) : "—"}
                    </td>
                    <td className="py-2 text-right text-ink-2">
                      {target ? (target.monitored ? t("bookDetailPage.monitored") : t("bookDetailPage.paused2")) : "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="divide-y divide-rule border-y border-rule md:hidden">
          {ALL_FORMATS.map((format) => {
            const target = data.formats.find((item) => item.format === format);
            return (
              <div key={format} className="py-3">
                <div className="flex items-center justify-between gap-2">
                  <label className="flex items-center gap-2 text-ui font-medium">
                    <input
                      type="checkbox"
                      checked={Boolean(target)}
                      onChange={() => updateFormat(format, "toggle")}
                      disabled={
                        bookActionsDisabled || formatChangesPending || ambiguousFormats.size > 0
                      }
                    />
                    {format.toUpperCase()}
                  </label>
                  {target ? (
                    <StateChip tone={STATE_TONE[target.state]}>{target.state}</StateChip>
                  ) : (
                    <StateChip tone="neutral">{t("bookDetailPage.off")}</StateChip>
                  )}
                </div>
                {target && (
                  <>
                    <div className="mt-2 flex items-center justify-between gap-2 text-meta text-ink-3">
                      <button
                        type="button"
                        className="text-accent hover:underline"
                        onClick={() => updateFormat(format, "requirement")}
                        disabled={
                          bookActionsDisabled || formatChangesPending || ambiguousFormats.size > 0
                        }
                      >
                        {target.requirement}
                      </button>
                      <span>{target.monitored ? t("bookDetailPage.monitored") : t("bookDetailPage.paused2")}</span>
                    </div>
                    <label className="mt-2 grid gap-1 text-meta text-ink-3">
                      <span className="font-medium">{t("books.formatBinding.label")}</span>
                      {renderEditionBinding(target)}
                    </label>
                  </>
                )}
              </div>
            );
          })}
        </div>

        <section className="mt-3 grid gap-2" aria-label={t("bookDetailPage.bookFormatQualityProfileAssignments")}>
          <div>
            <h3 className="text-ui font-medium text-ink">{t("bookDetailPage.qualityProfilesByFormat")}</h3>
            <p className="mt-0.5 text-meta text-ink-3">{t("bookDetailPage.assignASharedQualityProfile")}</p>
          </div>
          {data.formats.length === 0 ? (
            <p className="text-meta text-ink-3">{t("bookDetailPage.addADesiredFormatBefore")}</p>
          ) : (
            <div role="list" className="grid gap-2">
              {data.formats.map((target, targetIndex) => (
                <div
                  key={`${target.format}:${target.id || targetIndex}`}
                  role="listitem"
                  className="border-t border-rule pt-2 first:border-t-0 first:pt-0"
                >
                  <EditBookFormatPolicy
                    targetId={typeof target.id === "string" ? target.id : ""}
                    format={target.format}
                    qualityProfileId={target.qualityProfileId}
                    disabled={
                      bookActionsDisabled ||
                      formatChangesPending ||
                      ambiguousFormats.has(target.format)
                    }
                    disabledReason={bookActionReason}
                    profiles={qualityProfiles.data ?? null}
                    profilesLoading={qualityProfiles.isPending || qualityProfiles.isFetching}
                    profilesError={qualityProfiles.isError}
                    refreshProfiles={refreshBookQualityProfiles}
                    onSave={saveBookFormatPolicy}
                  />
                </div>
              ))}
            </div>
          )}
        </section>

        <div className="mt-3 flex flex-wrap items-end gap-2 border-y border-rule py-3">
          <label className="grid gap-1 text-meta text-ink-3">{t("bookDetailPage.formatToAcquire")}<SelectInput
              aria-label={t("bookDetailPage.formatToSearch")}
              value={searchFormat}
              onChange={(event) => setSearchFormat(event.target.value as BookFormat)}
              disabled={!detailReady || formatChangesPending}
              className="min-w-32"
            >
              {ALL_FORMATS.map((format) => (
                <option key={format} value={format}>
                  {format.toUpperCase()}
                </option>
              ))}
            </SelectInput>
          </label>
          <Button
            variant="primary"
            onClick={() => {
              if (searchIntent.allowed) {
                acquire.mutate({
                  format: searchFormat,
                  editionId: searchIntent.editionId,
                  ...(searchIntent.targetId ? { targetId: searchIntent.targetId } : {}),
                });
              }
            }}
            disabled={
              bookOperateDisabled || acquire.isPending || formatChangesPending || searchUnavailable
            }
            title={
              searchUnavailable
                ? t("bookDetailPage.chooseACurrentWorkEdition")
                : bookOperateDisabled
                  ? bookActionReason
                  : undefined
            }
          >
            {acquire.isPending ? t("bookDetailPage.queueing") : t("bookDetailPage.automaticSearch")}
          </Button>
          {searchIntent.allowed && detailReady && !formatChangesPending ? (
            <a
              className="flex min-h-11 items-center rounded-control border border-rule px-3 py-2 text-meta text-accent hover:bg-interactive md:min-h-8 md:py-1.5"
              href={`/explorer?resourceRef=${encodeURIComponent(searchIntent.resourceRef)}&representationTag=${encodeURIComponent(searchFormat)}`}
            >{t("bookDetailPage.manualSearch")}</a>
          ) : (
            <span
              aria-disabled="true"
              className="flex min-h-11 cursor-not-allowed items-center rounded-control border border-rule px-3 py-2 text-meta text-ink-3 md:min-h-8 md:py-1.5"
            >{t("bookDetailPage.manualSearch")}</span>
          )}
          <Button
            variant="secondary"
            onClick={() => refresh.mutate()}
            disabled={bookOperateDisabled || refresh.isPending}
            title={bookOperateDisabled ? bookActionReason : undefined}
          >
            {refresh.isPending ? t("bookDetailPage.checking") : t("bookDetailPage.reCheckFiles")}
          </Button>
          <LibraryDeletion kind="book" identityId={id} title={data.work.title} label={t("bookDetailPage.deleteFiles")} />
          {bookActionsDisabled && (
            <span className="text-meta text-ink-2">{bookActionReason}</span>
          )}
          {searchUnavailable && (
            <p
              role="alert"
              className="basis-full border-l-2 border-warning pl-2 text-meta text-ink-2"
            >
              {searchIntent.reason === "ambiguous-target"
                ? t("bookDetailPage.theSelectedFormatHasMultiple")
                : searchIntent.reason === "target-unavailable"
                  ? t("bookDetailPage.theSelectedFormatTargetHas")
                  : t("bookDetailPage.theSelectedFormatPointsTo")}
            </p>
          )}
        </div>
      </section>

      <section className="mt-6">
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2 border-b border-rule pb-2">
          <h2 className="text-title font-semibold">{t("bookDetailPage.editionsFiles")}</h2>
          <span className="text-meta text-ink-3">
            {t("bookDetailPage.editionsFiles2", { length: data.work.editions.length, length2: files.length, diskSizeLabel: diskSizeLabel(data.work.sizeBytes) })}
          </span>
          <SizeSort value={sizeOrder} onChange={setSizeOrder} label={t("bookDetailPage.sortEditions")} />
        </div>
        <RepresentationUnitLifecycle domain="book" parentId={data.work.identityId} title={t("bookDetailPage.ebookRetention")} />
        {data.work.editions.length === 0 ? (
          <EmptyState
            title={t("bookDetailPage.noImportedEditionYet")}
            description={t("bookDetailPage.theWorkCanStillBe")}
          />
        ) : (
          <>
            <div className="mb-3 grid gap-2" role="list" aria-label={t("bookDetailPage.editionNameControls")}>
              {sortedEditions.map((edition) => (
                <div
                  key={`${data.work.identityId}:${edition.id}`}
                  role="listitem"
                  className="flex min-w-0 flex-wrap items-center justify-between gap-3 border-b border-rule py-2 last:border-b-0"
                >
                  <div className="min-w-[12rem] flex-1">
                    <p className="break-words text-ui font-medium text-ink">
                      {edition.editionName ??
                        edition.isbn ??
                        t("bookDetailPage.edition", { get: editionIndexes.get(edition.id)! + 1 })}
                    </p>
                    <BookTranslationCredits value={edition.bibliographicFacts} />
                    <p className="mt-0.5 break-all text-meta text-ink-3">
                      {edition.kind}
                      {edition.isbn ? t("bookDetailPage.isbn", { isbn: edition.isbn }) : ""}
                      <CopyIsbnButton isbn={edition.isbn} />
                    </p>
                  </div>
                  <EditBookEditionName
                    workId={id}
                    editionId={edition.id}
                    editionLabel={bookFormatBindingLabel(edition.id, data.work.editions)}
                    work={data.work}
                    edition={edition}
                    detailReady={detailReady}
                    sessionReady={effects.sessionReady}
                    isAdmin={effects.isAdmin}
                    observeReady={effects.observeReady}
                    observe={effects.observeValue}
                    refreshWorkDetail={async () => {
                      const refreshed = await detail.refetch();
                      return { isError: refreshed.isError };
                    }}
                  />
                  <BookEditionBibliography workId={id} editionId={edition.id} isbn={edition.isbn} kind={edition.kind} facts={edition.bibliographicFacts} detailReady={detailReady} />
                  <EditBookEditionLanguage
                    workId={id}
                    editionId={edition.id}
                    editionLabel={bookFormatBindingLabel(edition.id, data.work.editions)}
                    work={data.work}
                    edition={edition}
                    detailReady={detailReady}
                    refreshWorkDetail={async () => {
                      const refreshed = await detail.refetch();
                      return { isError: refreshed.isError };
                    }}
                  />
                  <EditBookEditionIsbn
                    workId={id}
                    editionId={edition.id}
                    editionLabel={bookFormatBindingLabel(edition.id, data.work.editions)}
                    work={data.work}
                    edition={edition}
                    detailReady={detailReady}
                  />
                  <BookImportRecovery
                    workId={id}
                    editionId={edition.id}
                    editionLabel={bookFormatBindingLabel(edition.id, data.work.editions)}
                    detailReady={detailReady}
                    ebook={edition.kind === "ebook"}
                  />
                </div>
              ))}
            </div>
            <div
              role="region"
              aria-label={t("bookDetailPage.bookEditionsAndFiles")}
              tabIndex={0}
              className="hidden overflow-x-auto border-y border-rule outline-none focus-visible:ring-2 focus-visible:ring-accent md:block"
            >
              <table className="w-full min-w-[980px] border-collapse text-meta">
                <thead>
                  <tr className="border-b border-rule text-label uppercase tracking-label text-ink-3">
                    <th className="w-56 py-1.5 pr-3 text-left font-medium">{t("bookDetailPage.edition2")}</th>
                    <th className="w-32 py-1.5 pr-3 text-left font-medium">{t("bookDetailPage.language")}</th>
                    <th className="w-28 py-1.5 pr-3 text-right font-medium">{t("bookDetailPage.totalSize")}</th>
                    <th className="py-1.5 pr-3 text-left font-medium">{t("bookDetailPage.file")}</th>
                    <th className="w-24 py-1.5 pr-3 text-left font-medium">{t("bookDetailPage.format")}</th>
                    <th className="w-28 py-1.5 pr-3 text-right font-medium">{t("bookDetailPage.recordedSize")}</th>
                    <th className="w-36 py-1.5 text-right font-medium">{t("bookDetailPage.quality")}</th>
                  </tr>
                </thead>
                <tbody>
                  {editionRows.map(({ edition, editionIndex, asset }, rowIndex) => (
                    <tr
                      key={`${edition.id}:${asset?.file.id ?? asset?.file.path ?? "empty"}:${rowIndex}`}
                      className="border-b border-rule align-middle hover:bg-interactive/30"
                    >
                      <td className="py-2 pr-3">
                        <p className="font-medium">
                          {edition.editionName ?? edition.isbn ?? t("bookDetailPage.edition3", { editionIndex: editionIndex + 1 })}
                        </p>
                        <BookTranslationCredits value={edition.bibliographicFacts} />
                        <p className="mt-0.5 text-meta text-ink-3">
                          {[
                            edition.kind,
                            edition.isbn ? `ISBN ${edition.isbn}` : null,
                            edition.narrator ? t("residual.narrator_value0_f25163", { value0: edition.narrator }) : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </p>
                      </td>
                      <td className="py-2 pr-3 text-ink-2">{edition.language ?? "—"}</td>
                      <td className="py-2 pr-3 text-right text-meta text-ink-2">
                        {diskSizeLabel(edition.sizeBytes)}
                      </td>
                      <td className="max-w-[34rem] py-2 pr-3">
                        {asset ? (
                          <>
                            <div className="flex min-w-0 items-center gap-2">
                              <p
                                className="min-w-0 flex-1 truncate text-meta"
                                title={asset.file.path}
                              >
                                {asset.file.path.split(/[\\/]/).pop()}
                              </p>
                              <BookOrganization
                                workId={id}
                                editionId={edition.id}
                                editionLabel={bookFormatBindingLabel(
                                  edition.id,
                                  data.work.editions
                                )}
                                asset={asset}
                                ebook={edition.kind === "ebook"}
                                detailReady={detailReady && effects.sessionReady && effects.isAdmin}
                              />
                            </div>
                            <p
                              className="truncate font-mono text-meta text-ink-3"
                              title={asset.file.path}
                            >
                              {asset.file.path}
                            </p>
                            <BookDocumentFacts format={asset.format} documentFacts={asset.file.documentFacts} showSize={false} />
                            {asset.file.id && <Button variant="ghost" className="mt-2" disabled={!detailReady || !effects.sessionReady} onClick={() => openReadingProgress(edition, asset)}>{t("readingProgress.open")}</Button>}
                          </>
                        ) : (
                          <span className="text-ink-3">{t("bookDetailPage.noFileAttached")}</span>
                        )}
                      </td>
                      <td className="py-2 pr-3">
                        {asset ? (
                          <StateChip tone="success">{asset.format.toUpperCase()}</StateChip>
                        ) : (
                          <StateChip tone="neutral">{t("bookDetailPage.none")}</StateChip>
                        )}
                      </td>
                      <td className="py-2 pr-3 text-right text-meta text-ink-2">
                        {asset ? diskSizeLabel(bookDocumentSize(asset.file.sizeBytes)) : "—"}
                      </td>
                      <td className="py-2 text-right text-ink-2">
                        {asset?.file.import_quality ?? "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="divide-y divide-rule border-y border-rule md:hidden">
              {editionRows.map(({ edition, editionIndex, asset }, rowIndex) => (
                <div
                  key={`${edition.id}:${asset?.file.id ?? asset?.file.path ?? "empty"}:${rowIndex}`}
                  className="py-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="text-ui font-medium">
                        {edition.editionName ?? edition.isbn ?? t("bookDetailPage.edition3", { editionIndex: editionIndex + 1 })}
                      </p>
                      <BookTranslationCredits value={edition.bibliographicFacts} />
                      <p className="mt-0.5 text-meta text-ink-3">
                        {[
                          edition.kind,
                          edition.language,
                          edition.isbn ? `ISBN ${edition.isbn}` : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                      <p data-field="size" className="mt-1 text-meta text-ink-2">
                        {diskSizeLabel(edition.sizeBytes)}
                      </p>
                    </div>
                    {asset ? (
                      <div className="flex shrink-0 items-center gap-2">
                        <StateChip tone="success">{asset.format.toUpperCase()}</StateChip>
                        <BookOrganization
                          workId={id}
                          editionId={edition.id}
                          editionLabel={bookFormatBindingLabel(edition.id, data.work.editions)}
                          asset={asset}
                          ebook={edition.kind === "ebook"}
                          detailReady={detailReady && effects.sessionReady && effects.isAdmin}
                        />
                      </div>
                    ) : (
                      <StateChip tone="neutral">{t("bookDetailPage.noFile")}</StateChip>
                    )}
                  </div>
                  {asset && <>
                    <p className="mt-2 break-all font-mono text-meta text-ink-3">
                      {t("bookDocumentFacts.recorded", { path: asset.file.path, quality: asset.file.import_quality ?? t("residual.quality_not_reported_44dda7") })}
                    </p>
                    <BookDocumentFacts format={asset.format} documentFacts={asset.file.documentFacts} sizeBytes={asset.file.sizeBytes} />
                    {asset.file.id && <Button variant="ghost" className="mt-2" disabled={!detailReady || !effects.sessionReady} onClick={() => openReadingProgress(edition, asset)}>{t("readingProgress.open")}</Button>}
                  </>}
                </div>
              ))}
            </div>
          </>
        )}
      </section>

      <BookMetadataConflicts
        workId={id}
        fields={data.metadata}
        canWrite={effects.sessionReady && effects.isAdmin && effects.observeReady && effects.observeValue === false}
        blockedReason={
          !effects.isAdmin
            ? t("bookConflicts.adminOnly")
            : effects.observeValue === false
              ? null
              : t("bookConflicts.observe")
        }
      />
      <details className="mt-6 border-y border-rule py-2">
        <summary className="cursor-pointer text-ui font-medium">{t("bookDetailPage.advancedMetadataEvidenceFields", { length: data.metadata.length })}</summary>
        <div className="mt-2 border-t border-rule">
          {data.metadata.length === 0 ? (
            <p className="py-3 text-meta text-ink-3">{t("bookDetailPage.noFieldLevelMetadataEvidence")}</p>
          ) : (
            data.metadata.map((field) => (
              <div key={field.field} className="border-b border-rule py-3 last:border-b-0">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-ui font-medium">{field.field}</span>
                  <span className="text-meta text-ink-3">
                    {field.sourceProvider} · {Math.round(field.confidence * 100)}% ·{" "}
                    {formatDateTime(field.fetchedAt)}
                  </span>
                </div>
                <p className="mt-1 break-words text-meta text-ink-2">
                  {displayMetadata(field.value)}
                </p>
                <div className="mt-1 flex flex-wrap gap-1">
                  {field.locked && <StateChip tone="info">{t("bookDetailPage.locked")}</StateChip>}
                  {field.stale && <StateChip tone="warning">{t("bookDetailPage.stale")}</StateChip>}
                  {field.candidates.length > 0 && (
                    <StateChip tone="warning">
                      {(Boolean(field.candidates.length === 1) ? t("bookDetailPage.conflictCandidate", { length: field.candidates.length }) : t("bookDetailPage.conflictCandidates", { length: field.candidates.length }))}
                    </StateChip>
                  )}
                </div>
                {field.candidates.length > 0 && (
                  <ul className="mt-2 border-l-2 border-warning/40 pl-3 text-meta text-ink-3">
                    {field.candidates.map((candidate, index) => (
                      <li key={`${candidate.sourceProvider}:${candidate.fetchedAt}:${index}`}>
                        {candidate.sourceProvider} ({Math.round(candidate.confidence * 100)}%):{" "}
                        {displayMetadata(candidate.value)}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ))
          )}
        </div>
      </details>
      <ReadingProgressDialog target={readingTarget} readReady={detailReady && effects.sessionReady && readingSourceCurrent()} isSourceCurrent={readingSourceCurrent} onClose={() => setReadingTarget(null)} />
      <WhyPanel resourceRef={`book-work:${id}`} />
      <RelatedMedia resourceRef={`book-work:${id}`} />
    </div>
  );
}
