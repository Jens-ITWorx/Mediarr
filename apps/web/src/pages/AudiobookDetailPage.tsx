import { AudibleProposal } from "../components/AudibleProposal.js";
import type { AudiobookDetailResponse } from "@mediarr/contracts/list-responses";
import { LibraryDeletion } from "../components/LibraryDeletion.js";
import { RepresentationUnitLifecycle } from "../components/RepresentationUnitLifecycle.js";
import { Fragment, useEffect, useRef, useState } from "react";
import { ArtworkSelectionAction } from "../components/ArtworkSelectionAction.js";
import { LooseAudiobookFiles } from "../components/LooseAudiobookFiles.js";
import { Link, useParams } from "@tanstack/react-router";
import { AbsListeningProgress } from "../components/AbsListeningProgress.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { ApiRequestError, api } from "../lib/api.js";
import { formatBytes } from "../lib/format.js";
import { SizeSort, useSizeSort } from "../components/SizeSort.js";
import { sortBySize } from "../lib/size-sort.js";
import {
  readAudiobookVersions,
  versionAbridged,
  versionDuration,
  versionNarrators,
} from "../lib/audiobook-versions.js";
import {
  audiobookMonitoringAccess,
  audiobookMonitoringRecoveryHint,
  audiobookMonitoringView,
  createAudiobookMonitoringChange,
  type AudiobookMonitoringAccess,
  type AudiobookMonitoringSnapshot,
} from "../lib/audiobook-monitoring.js";
import type { AudiobookImportRecoveryAccess } from "../lib/audiobook-import-recovery.js";
import { EditAudiobookPublisher } from "../components/EditAudiobookPublisher.js";
import { EditAudiobookSubtitle } from "../components/EditAudiobookSubtitle.js";
import { EditAudiobookPublicationDate } from "../components/EditAudiobookPublicationDate.js";
import { EditAudiobookEditionIdentity } from "../components/EditAudiobookEditionIdentity.js";
import { AudiobookQualityAssignment } from "../components/AudiobookQualityAssignment.js";
import { AudiobookM4bGeneration } from "../components/AudiobookM4bGeneration.js";
import { AudiobookRepresentationWishes } from "../components/AudiobookRepresentationWishes.js";
import {
  Breadcrumb,
  Button,
  DetailHero,
  QueryErrorState,
  SelectInput,
  StateChip,
} from "../components/ui/index.js";
import { AudiobookJobStatus, ChapterEditor } from "./AudiobookWorkflows.js";
import { chapterProblems, type ChapterProblem } from "../lib/chapter-check.js";
import { ChapterTimeline } from "../components/ChapterTimeline.js";

function chapterProblemText(problem: ChapterProblem): string {
  switch (problem.kind) {
    case "numberGap":
      return t("audiobookDetailPage.chapterCheck.numberGap", { after: problem.after, missing: problem.missing });
    case "timeGap":
      return t("audiobookDetailPage.chapterCheck.timeGap", { chapter: problem.index + 1, minutes: Math.max(1, Math.round(problem.seconds / 60)) });
    case "tail":
      return t("audiobookDetailPage.chapterCheck.tail", { minutes: Math.max(1, Math.round(problem.seconds / 60)) });
    case "duplicateTitle":
      return t("audiobookDetailPage.chapterCheck.duplicate", { title: problem.title, count: problem.count });
  }
}

/** OM045: an incomplete chapter list is flagged with its reasons above the editor. */
function ChapterCheck({ chapters, duration }: { chapters: readonly { title: string; startSeconds: number; endSeconds: number | null }[]; duration: number | null | undefined }) {
  const problems = chapterProblems(chapters, duration);
  if (problems.length === 0) return null;
  return (
    <div className="mb-3 rounded-panel border border-warning/50 bg-warning/10 px-3 py-2 text-meta">
      <p className="flex items-center gap-2 font-medium text-ink">
        <StateChip tone="warning">{t("audiobookDetailPage.chapterCheck.incomplete")}</StateChip>
        {t("audiobookDetailPage.chapterCheck.intro")}
      </p>
      <ul className="mt-1 list-disc space-y-0.5 pl-5 text-ink-2">
        {problems.slice(0, 8).map((problem, index) => (
          <li key={index}>{chapterProblemText(problem)}</li>
        ))}
      </ul>
    </div>
  );
}
import { WhyPanel } from "../components/WhyPanel.js";
import { RelatedMedia } from "../components/RelatedMedia.js";
import { PersonLink } from "../components/PersonLink.js";
import { CrumbSiblings } from "../components/CrumbSiblings.js";
import { makerSiblings, parsePersonProfile, personHref } from "../lib/people.js";
import {
  RepresentationPanel,
  type RepRow,
  type SharedRepStatus,
} from "../components/RepresentationPanel.js";
import {
  AudiobookImportRecovery,
  type AudiobookImportRecoveryContextRef,
} from "./AudiobookImportRecovery.js";
import { hasActiveRepresentation, pollWhileActive } from "../lib/polling.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { AudiobookAudioFacts } from "../components/AudiobookAudioFacts.js";
import { AudiobookAudioSettings } from "../components/AudiobookAudioSettings.js";
import { RepresentationAudioPreview } from "../components/AudioPreview.js";
import { AudiobookChapterTitles } from "../components/AudiobookChapterTitles.js";
import { t } from "../i18n/messages.js";
import { crossFormatLinks } from "../lib/cross-format.js";
import { UiIcon } from "../components/UiIcon.js";

const IDENTITY_UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

interface AbRepresentation {
  key: string;
  sizeBytes?: number | null;
  label: string;
  status: SharedRepStatus;
  quality: string | null;
  filePath: string | null;
  detail: {
    audioFacts?: unknown;
    partCount: number;
    presentParts: number;
    container: string | null;
    source: string;
    generated: boolean;
    missingParts: { disc: number | null; part: number }[];
  };
  actions: { m4b?: boolean; publish?: boolean };
}

function durationLabel(totalSeconds: number | null) {
  if (!totalSeconds || totalSeconds <= 0) return t("audiobookDetailPage.unknown");
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}
const audioSizeLabel = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? formatBytes(value)
    : t("seriesPage.unknown");

function monitoringAccessMessage(access: AudiobookMonitoringAccess): string | null {
  if (access.allowed) return null;
  switch (access.reason) {
    case "session-unknown":
      return t("audiobookDetailPage.accountPermissionsCouldNotBe");
    case "admin-required":
      return t("audiobookDetailPage.administratorAccessIsRequiredTo");
    case "observe-unknown":
      return t("audiobookDetailPage.runtimeObserveStateCouldNot");
    case "observe-active":
      return t("audiobookDetailPage.observeModeIsActiveEdition");
    case "detail-unknown":
      return t("audiobookDetailPage.audiobookDetailIsRefreshingEdition");
    case "monitoring-unknown":
      return t("audiobookDetailPage.monitoringStateIsUnavailableOr");
  }
}

export function AudiobookDetailPage() {
  const [chapterEditing, setChapterEditing] = useState(false), [chapterTitlePending, setChapterTitlePending] = useState(false), [audiblePending, setAudiblePending] = useState(false);
  const { id } = useParams({ from: "/audiobooks/$id" });
  const [sizeOrder, setSizeOrder] = useSizeSort("mediarr.audiobooks.representations.size-sort");
  const qc = useQueryClient();
  const session = useSession();
  const edition = useQuery({
    queryKey: ["audiobook", id],
    queryFn: () => api<AudiobookDetailResponse>(`/audiobooks/${id}`),
  });
  const reps = useQuery({
    queryKey: ["audiobook-reps", id],
    queryFn: () =>
      api<{ representations: AbRepresentation[]; sizeBytes?: number | null }>(
        `/audiobooks/${id}/representations`
      ),
    refetchInterval: pollWhileActive(hasActiveRepresentation, 6000),
  });
  const observe = useObserveMode();
  const initialRecoveryAccess: AudiobookImportRecoveryAccess = {
    actorId: null,
    sessionReady: false,
    isAdmin: false,
    observeReady: false,
    observe: undefined,
    detailReady: false,
    routeEditionId: id,
    editionIdentityId: null,
  };
  const importRecoveryContextRef = useRef<AudiobookImportRecoveryContextRef["current"]>({
    access: initialRecoveryAccess,
    refreshAccess: async () => initialRecoveryAccess,
  });
  const currentDetailIdentityId = edition.data?.edition.identityId ?? null;
  const currentDetailReady =
    edition.isSuccess &&
    !edition.isError &&
    !edition.isFetching &&
    IDENTITY_UUID_PATTERN.test(id) &&
    IDENTITY_UUID_PATTERN.test(currentDetailIdentityId ?? "") &&
    currentDetailIdentityId === id;
  const currentRecoveryAccess: AudiobookImportRecoveryAccess = {
    actorId: session.data?.user.id ?? null,
    sessionReady: session.isSuccess && !session.isError && !session.isFetching,
    isAdmin: session.data?.user.role === "admin",
    // proof flow: an in-flight authority read pauses review/apply (fresh re-read before apply)
    observeReady: observe.isSuccess && !observe.isError && !observe.isStale && !observe.isFetching,
    observe: observe.data?.observe,
    detailReady: currentDetailReady,
    routeEditionId: id,
    editionIdentityId: currentDetailIdentityId,
  };
  const refreshRecoveryAccess = async (): Promise<AudiobookImportRecoveryAccess> => {
    const [freshSession, freshObserve, freshEdition] = await Promise.all([
      session.refetch(),
      observe.refetch(),
      edition.refetch(),
    ]);
    const freshEditionIdentityId = freshEdition.data?.edition.identityId ?? null;
    const freshAccess: AudiobookImportRecoveryAccess = {
      actorId: freshSession.data?.user.id ?? null,
      sessionReady: freshSession.isSuccess && !freshSession.isError && !freshSession.isFetching,
      isAdmin: freshSession.data?.user.role === "admin",
      observeReady: freshObserve.isSuccess && !freshObserve.isError && !freshObserve.isFetching,
      observe: freshObserve.data?.observe,
      detailReady:
        freshEdition.isSuccess &&
        !freshEdition.isError &&
        !freshEdition.isFetching &&
        IDENTITY_UUID_PATTERN.test(id) &&
        IDENTITY_UUID_PATTERN.test(freshEditionIdentityId ?? "") &&
        freshEditionIdentityId === id,
      routeEditionId: id,
      editionIdentityId: freshEditionIdentityId,
    };
    importRecoveryContextRef.current.access = freshAccess;
    return freshAccess;
  };
  importRecoveryContextRef.current = {
    access: currentRecoveryAccess,
    refreshAccess: refreshRecoveryAccess,
  };
  const monitoring = edition.data?.monitoring ?? null;
  const monitoringAccess = audiobookMonitoringAccess({
    sessionReady: session.isSuccess && !session.isError && !session.isFetching,
    isAdmin: session.data?.user.role === "admin",
    observeReady: observe.isSuccess && !observe.isError && !observe.isStale,
    observe: observe.data?.observe,
    detailReady: currentDetailReady,
    monitoring,
  });
  const canEdit =
    currentDetailReady &&
    session.isSuccess &&
    !session.isError &&
    !session.isFetching &&
    session.data?.user.role === "admin" &&
    observe.isSuccess &&
    !observe.isError &&
    !observe.isStale &&
    observe.data.observe === false;
  const [monitoringNotice, setMonitoringNotice] = useState<{
    kind: "success" | "error";
    message: string;
  } | null>(null);
  const setEditionMonitoring = useMutation({
    mutationFn: async (change: { expectedMonitored: boolean; monitored: boolean }) => {
      if (!monitoringAccess.allowed) {
        throw new Error(
          monitoringAccessMessage(monitoringAccess) ??
            t("audiobookDetailPage.monitoringEditIsUnavailable")
        );
      }
      const queryKey = ["audiobook", id] as const;
      const currentQueryState = qc.getQueryState<AudiobookDetailResponse>(queryKey);
      const currentDetail = qc.getQueryData<AudiobookDetailResponse>(queryKey);
      if (
        currentQueryState?.status !== "success" ||
        currentQueryState.fetchStatus !== "idle" ||
        !IDENTITY_UUID_PATTERN.test(id) ||
        !IDENTITY_UUID_PATTERN.test(currentDetail?.edition.identityId ?? "") ||
        currentDetail?.edition.identityId !== id
      ) {
        throw new Error(t("audiobookDetailPage.audiobookDetailChangedOrIs"));
      }
      if (
        !createAudiobookMonitoringChange(
          currentDetail.monitoring,
          change.expectedMonitored,
          change.monitored
        )
      ) {
        throw new Error(t("audiobookDetailPage.monitoringStateChangedSinceThis"));
      }
      return api<{ monitoring: AudiobookMonitoringSnapshot }>(`/audiobooks/${id}/monitoring`, {
        method: "PUT",
        body: JSON.stringify(change),
      });
    },
    onSuccess: async (result) => {
      const view = audiobookMonitoringView(result.monitoring);
      if (!view) {
        await edition.refetch();
        setMonitoringNotice({
          kind: "error",
          message: t("audiobookDetailPage.theSavedMonitoringResponseWas"),
        });
        return;
      }
      qc.setQueryData<AudiobookDetailResponse>(["audiobook", id], (current) =>
        current ? { ...current, monitoring: result.monitoring } : current
      );
      setMonitoringNotice({
        kind: "success",
        message: t("audiobookDetailPage.editionMonitoringSavedEffectiveMonitorin", {
          value: view.effective ? t("audiobookDetailPage.active") : t("audiobookDetailPage.paused"),
        }),
      });
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["audiobook", id] }),
        qc.invalidateQueries({ queryKey: ["audiobooks"] }),
        qc.invalidateQueries({ queryKey: ["wanted"] }),
      ]);
    },
    onError: async (error: Error) => {
      const refreshed = await edition.refetch();
      const conflicted = error instanceof ApiRequestError && error.status === 409;
      setMonitoringNotice({
        kind: "error",
        message: refreshed.isError
          ? t("audiobookDetailPage.theMonitoringChangeFailedAnd")
          : (audiobookMonitoringRecoveryHint(error) ??
            (conflicted
              ? t("audiobookDetailPage.monitoringChangedElsewhereTheLatest")
              : t("audiobookDetailPage.theMonitoringChangeFailedThe"))),
      });
    },
  });
  const canReadIntegrations =
    session.isSuccess && !session.isFetching && session.data?.user.role === "admin";
  const integrations = useQuery({
    queryKey: ["integrations", session.data?.user.id, session.data?.user.role, session.data?.features?.adult],
    enabled: canReadIntegrations,
    queryFn: ({ signal }) =>
      api<{ integrations: { id: string; kind: string; name: string; enabled: boolean }[] }>(
        "/integrations", { signal }
      ),
  });
  const [selectedAbs, setSelectedAbs] = useState("");
  const targets =
    canReadIntegrations && integrations.isSuccess && !integrations.isFetching
      ? integrations.data.integrations.filter((item) => item.kind === "audiobookshelf" && item.enabled)
      : [];
  const absId = targets.find((item) => item.id === selectedAbs)?.id ?? targets[0]?.id ?? "";
  const [action, setAction] = useState<{ kind: "m4b" | "publish"; repId: string } | null>(null);
  const [generationPending, setGenerationPending] = useState(false);
  const [queued, setQueued] = useState<{ jobId: string; label: string } | null>(null);
  const actionHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (action) actionHeading.current?.focus();
  }, [action]);

  const execute = useMutation({
    mutationFn: async () => {
      if (!action || !canEdit || action.kind !== "publish")
        throw new Error(t("audiobookDetailPage.administratorAccessAndAnActive"));
      if (action.kind === "publish" && !absId)
        throw new Error(t("audiobookDetailPage.chooseAnEnabledAudiobookshelfConnection"));
      return api<{ jobId: string }>(`/audiobooks/${id}/publish`, {
        method: "POST",
        body: JSON.stringify({ integrationId: absId, representationId: action.repId }),
      });
    },
    onSuccess: (result) => {
      setQueued({
        jobId: result.jobId,
        label:
          action?.kind === "m4b"
            ? "M4B conversion"
            : t("audiobookDetailPage.audiobookshelfPublishing"),
      });
      setAction(null);
      void qc.invalidateQueries({ queryKey: ["audiobook-reps", id] });
    },
  });

  if (edition.isPending && !edition.data)
    return (
      <div className="px-4 py-10 text-ink-3 md:px-5">
        {t("audiobookDetailPage.loadingAudiobook")}
      </div>
    );
  if (edition.isError && !edition.data)
    return (
      <div className="px-4 py-8 md:px-5">
        {monitoringNotice && (
          <p
            role={monitoringNotice.kind === "error" ? "alert" : "status"}
            className="mb-3 border-l-2 border-warning bg-warning/5 px-3 py-2 text-meta"
          >
            {monitoringNotice.message}
          </p>
        )}
        <QueryErrorState
          error={edition.error}
          onRetry={() => void edition.refetch()}
          code="AUDIOBOOK"
        />
      </div>
    );

  const ed = edition.data.edition;
  const sharedWorkId =
    edition.isSuccess &&
    !edition.isError &&
    !edition.isFetching &&
    IDENTITY_UUID_PATTERN.test(id) &&
    ed.identityId === id &&
    IDENTITY_UUID_PATTERN.test(ed.identityId) &&
    IDENTITY_UUID_PATTERN.test(ed.workIdentityId)
      ? ed.workIdentityId
      : null;
  const monitoringView = audiobookMonitoringView(edition.data.monitoring);
  const sortedRepresentations = sortBySize(
    reps.data?.representations ?? [],
    sizeOrder,
    (representation) => representation.sizeBytes,
    (representation) => representation.key
  );
  const rows: RepRow[] = sortedRepresentations.map((representation) => ({
    key: representation.key,
    label: representation.label,
    status: representation.status,
    monitored: monitoringView?.effective ?? false,
    quality: representation.quality,
    filePath: representation.filePath,
    detailContent: <AudiobookAudioFacts facts={representation.detail.audioFacts} />,
    detail:
      (representation.status === "incomplete"
        ? t("residual.value0_value1_parts_value2_missing_20f302", {
            value0: representation.detail.presentParts,
            value1: representation.detail.partCount,
            value2: representation.detail.missingParts.length,
          })
        : t(
            representation.detail.partCount === 1
              ? "residual.value0_part_value2_25165b"
              : "residual.value0_parts_value2_d0de5b",
            {
              value0: representation.detail.partCount,
              value2: representation.detail.generated ? t("residual.generated_83e209") : "",
            }
          )) +
      t("residual.total_size_value0_05504f", { value0: audioSizeLabel(representation.sizeBytes) }),
    can: {
      search: false,
      monitor: false,
      m4b: Boolean(representation.actions.m4b && canEdit),
      publish: Boolean(representation.actions.publish && canEdit),
    },
  }));
  const incomplete =
    reps.data?.representations.filter((representation) => representation.status === "incomplete")
      .length ?? 0;
  const attachedParts =
    reps.data?.representations.reduce(
      (sum, representation) => sum + representation.detail.presentParts,
      0
    ) ?? 0;

  return (
    <div className="px-4 pb-16 md:px-5">
      <Breadcrumb
        items={[
          { label: t("audiobookDetailPage.audiobooks"), href: "/audiobooks" },
          // SN061 / SN110: the author's page, and beside the title a menu of their other audiobooks
          ...(ed.author ? [{ label: ed.author, href: personHref(ed.author) }] : []),
          {
            label: ed.title,
            siblings: ed.author ? (
              <CrumbSiblings
                label={t("crumbSiblings.otherAudiobooks", { name: ed.author })}
                queryKey={["audiobook", ed.author, id]}
                load={async (signal) => {
                  const profile = parsePersonProfile(await api<unknown>(`/people/profile?name=${encodeURIComponent(ed.author!)}`, { signal }));
                  if (!profile) throw new Error(t("crumbSiblings.unavailable"));
                  return makerSiblings(profile, "audiobook", id);
                }}
              />
            ) : undefined,
          },
        ]}
      />
      {edition.isError && (
        <div className="mt-3">
          <QueryErrorState
            error={edition.error}
            onRetry={() => void edition.refetch()}
            code="AUDIOBOOK"
          />
        </div>
      )}
      <DetailHero
        title={ed.title}
        posterUrl={ed.posterUrl}
        gutter="standard"
        meta={
          <span className="text-xs text-ink-3">
            {/* SN110: the author opens their page with all their work in the library */}
            {ed.author ? <>{t("person.by")}{" "}<PersonLink name={ed.author} />{ed.seriesName || ed.language || ed.abridged != null ? " · " : ""}</> : null}
            {[
              ed.seriesName
                ? `${ed.seriesName}${ed.seriesPosition != null ? ` #${ed.seriesPosition}` : ""}`
                : null,
              ed.language,
              // OM050: the translated Abridged / Unabridged label
              ed.abridged == null ? null : versionAbridged(Boolean(ed.abridged)),
            ]
              .filter(Boolean)
              .join(" · ")}
            {ed.narrators.length > 0 && (
              // SN110 (was OM058): each narrator opens their page; it lists every audiobook they read
              // and links on to the library filtered on them
              <>
                {ed.author || ed.seriesName || ed.language || ed.abridged != null ? " · " : ""}
                {t("audiobookDetailPage.narratedBy")}{" "}
                {ed.narrators.map((name, index) => (
                  <Fragment key={name}>
                    {index > 0 ? ", " : ""}
                    <PersonLink name={name} />
                  </Fragment>
                ))}
              </>
            )}
          </span>
        }
        overview={ed.subtitle}
        state={
          reps.isPending ? (
            <StateChip tone="neutral">{t("audiobookDetailPage.checkingFiles")}</StateChip>
          ) : incomplete > 0 ? (
            <StateChip tone="warning">
              {t("audiobookDetailPage.incomplete", { incomplete })}
            </StateChip>
          ) : rows.length > 0 ? (
            <StateChip tone="success">{t("audiobookDetailPage.available")}</StateChip>
          ) : (
            <StateChip tone="wanted">{t("audiobookDetailPage.noFiles")}</StateChip>
          )
        }
        actions={
          <div className="flex flex-wrap gap-1.5">
            <ArtworkSelectionAction
              domain="audiobook"
              identityId={id}
              title={ed.title}
              detailReady={currentDetailReady}
            />
            <LibraryDeletion
              kind="audiobook-edition"
              identityId={id}
              title={ed.title}
              label={t("audiobookDetailPage.deleteFiles")}
            />
            {sharedWorkId && (
              <Link
                to="/books/$id"
                params={{ id: sharedWorkId }}
                className="flex min-h-11 items-center rounded-control border border-rule-strong px-3 py-2 text-meta text-ink hover:bg-interactive md:min-h-8 md:py-1.5"
              >
                {t("audiobookDetailPage.openSharedWorkAndAuthor")}
              </Link>
            )}
            <Link
              to="/workbench"
              className="flex min-h-11 items-center rounded-control border border-rule-strong px-3 py-2 text-meta text-ink hover:bg-interactive md:min-h-8 md:py-1.5"
            >
              {t("audiobookDetailPage.discoverFiles")}
            </Link>
            <Link
              to="/integrations"
              className="flex min-h-11 items-center rounded-control border border-rule px-3 py-2 text-meta text-ink-2 hover:bg-interactive hover:text-ink md:min-h-8 md:py-1.5"
            >
              {t("audiobookDetailPage.publishingIntegrations")}
            </Link>
          </div>
        }
      />
      {/* SN106: the same work as a book in the library */}
      {crossFormatLinks("book", edition.data.alsoAsBook).map((link) => (
        <p key={link.href} className="mt-3 flex flex-wrap items-center gap-x-2 text-meta text-ink-2">
          <UiIcon name="menu_book" className="text-meta text-ink-3" />
          <span>{t("crossFormat.alsoBook")}</span>
          <a href={link.href} className="font-medium text-accent underline underline-offset-2">{t("crossFormat.openBook")}</a>
        </p>
      ))}

      {/* OM051: several editions of one work (different narrators) side by side */}
      {readAudiobookVersions(edition.data.versions).length > 1 && (
        <section aria-labelledby="audiobook-versions" className="mt-4">
          <h2 id="audiobook-versions" className="text-ui font-semibold">{t("audiobookVersions.heading")}</h2>
          <div role="region" aria-label={t("audiobookVersions.tableRegion")} tabIndex={0} className="mt-1 overflow-x-auto border-t border-rule">
            <table className="w-full min-w-[640px] border-collapse text-meta">
              <thead>
                <tr className="border-b border-rule text-left text-label uppercase tracking-label text-ink-3">
                  <th className="py-1.5 pr-3 font-medium">{t("audiobookVersions.narrator")}</th>
                  <th className="py-1.5 pr-3 font-medium">{t("audiobookVersions.length")}</th>
                  <th className="py-1.5 pr-3 font-medium">{t("audiobookVersions.edition")}</th>
                  <th className="py-1.5 pr-3 font-medium">{t("audiobookVersions.year")}</th>
                  <th className="py-1.5 font-medium">{t("audiobookVersions.state")}</th>
                </tr>
              </thead>
              <tbody>
                {readAudiobookVersions(edition.data.versions).map((version) => (
                  <tr key={version.identityId} className={`border-b border-rule ${version.identityId === id ? "bg-interactive/30" : ""}`}>
                    <td className="py-1.5 pr-3">
                      {version.identityId === id ? (
                        <span className="font-medium text-ink">{versionNarrators(version.narrators)}</span>
                      ) : (
                        <Link to="/audiobooks/$id" params={{ id: version.identityId }} className="font-medium text-accent underline underline-offset-2">
                          {versionNarrators(version.narrators)}
                        </Link>
                      )}
                      {version.subtitle ? <span className="block text-ink-3">{version.subtitle}</span> : null}
                    </td>
                    <td className="py-1.5 pr-3 text-ink-2">{versionDuration(version.durationSeconds)}</td>
                    <td className="py-1.5 pr-3 text-ink-2">{versionAbridged(version.abridged)}</td>
                    <td className="py-1.5 pr-3 text-ink-2">{version.year ?? "—"}</td>
                    <td className="py-1.5">
                      <span className="flex flex-wrap gap-1">
                        {version.identityId === id && <StateChip tone="info">{t("audiobookVersions.thisEdition")}</StateChip>}
                        <StateChip tone={version.monitored ? "wanted" : "neutral"}>
                          {version.monitored ? t("audiobookVersions.followed") : t("audiobookVersions.notFollowed")}
                        </StateChip>
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <div className="mt-4 grid gap-px border-y border-rule bg-rule sm:grid-cols-4">
        {[
          [t("ux.label.representations"), reps.isSuccess ? String(rows.length) : "—"],
          [t("residual.audio_parts_5857a8"), reps.isSuccess ? String(attachedParts) : "—"],
          [t("ux.label.chapters"), String(ed.chapters.length)],
          [t("ux.label.duration"), durationLabel(ed.totalDurationSeconds)],
        ].map(([label, value]) => (
          <div key={label} className="bg-raised px-3 py-2">
            <p className="text-label uppercase tracking-label text-ink-3">{label}</p>
            <p className="mt-0.5 text-title text-ink">{value}</p>
          </div>
        ))}
      </div>

      <RepresentationUnitLifecycle domain="audiobook-edition" parentId={id} headingLevel="h2" />
      <EditAudiobookPublisher editionId={id} pageDetailReady={currentDetailReady} />
      <AudiobookQualityAssignment
        key={`audio-policy:${id}`}
        editionId={id}
        detailReady={currentDetailReady}
        canEdit={canEdit}
      />
      <EditAudiobookEditionIdentity
        key={`edition-identity:${id}`}
        editionId={id}
        pageDetailReady={currentDetailReady}
      />
      <EditAudiobookPublicationDate
        key={`publication-date:${id}`}
        editionId={id}
        pageDetailReady={currentDetailReady}
      />
      <EditAudiobookSubtitle
        key={`subtitle:${id}`}
        editionId={id}
        pageDetailReady={currentDetailReady}
      />

      {!canEdit && (
        <p className="mt-4 border-l-2 border-warning bg-warning/5 px-3 py-2 text-meta text-ink-2">
          {observe.data?.observe
            ? t("audiobookDetailPage.observeModeIsActiveChapter")
            : session.data?.user.role !== "admin"
              ? t("audiobookDetailPage.administratorAccessIsRequiredTo2")
              : t("audiobookDetailPage.checkingRuntimePermissions")}
        </p>
      )}
      {observe.isError && (
        <p
          role="alert"
          className="mt-4 border-l-2 border-danger bg-danger/5 px-3 py-2 text-meta text-danger"
        >
          {t("audiobookDetailPage.runtimeStateCouldNotBe")}
          <Button onClick={() => void observe.refetch()}>{t("audiobookDetailPage.retry")}</Button>
        </p>
      )}

      <section
        className="mt-5 border-y border-rule py-3"
        aria-labelledby="audiobook-monitoring-title"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="audiobook-monitoring-title" className="text-body font-semibold">
              {t("audiobookDetailPage.editionMonitoring")}
            </h2>
            {monitoringView ? (
              <>
                <p className="mt-1 text-meta text-ink-2">
                  {t("audiobookDetailPage.storedEditionSettingEffectiveMonitoring", {
                    value: monitoringView.edition
                      ? t("audiobookDetailPage.on")
                      : t("audiobookDetailPage.paused2"),
                    value2: monitoringView.effective
                      ? t("audiobookDetailPage.on")
                      : t("audiobookDetailPage.paused2"),
                  })}
                </p>
                <p className="mt-0.5 text-meta text-ink-3">
                  {t("audiobookDetailPage.parentSettingsWorkAuthor", {
                    value: monitoringView.work
                      ? t("audiobookDetailPage.on")
                      : t("audiobookDetailPage.paused2"),
                    value2: monitoringView.author
                      ? t("audiobookDetailPage.on")
                      : t("audiobookDetailPage.paused2"),
                  })}
                  {monitoringView.suppressedBy.length > 0 && (
                    <>
                      {t("audiobookDetailPage.effectiveMonitoringIsSuppressedBy", {
                        suppressedBy: monitoringView.suppressedBy.join(t("residual.and_e3ee91")),
                      })}
                    </>
                  )}
                </p>
              </>
            ) : (
              <p role="alert" className="mt-1 text-meta text-danger">
                {t("audiobookDetailPage.monitoringStateIsMissingOr")}
              </p>
            )}
          </div>
          <Button
            variant={monitoringView?.edition ? "secondary" : "primary"}
            disabled={
              !monitoringAccess.allowed || setEditionMonitoring.isPending || !monitoringView
            }
            title={monitoringAccessMessage(monitoringAccess) ?? undefined}
            onClick={() => {
              if (!monitoringView) return;
              const change = createAudiobookMonitoringChange(
                edition.data.monitoring,
                monitoringView.edition,
                !monitoringView.edition
              );
              if (!change) {
                setMonitoringNotice({
                  kind: "error",
                  message: t("audiobookDetailPage.editionMonitoringChangedSinceThis"),
                });
                void edition.refetch();
                return;
              }
              setMonitoringNotice(null);
              setEditionMonitoring.mutate(change);
            }}
          >
            {setEditionMonitoring.isPending
              ? t("audiobookDetailPage.saving")
              : !monitoringView
                ? t("audiobookDetailPage.monitoringUnavailable")
                : monitoringView.edition
                  ? t("audiobookDetailPage.pauseEditionMonitoring")
                  : t("audiobookDetailPage.resumeEditionMonitoring")}
          </Button>
        </div>
        {setEditionMonitoring.isPending && (
          <p role="status" className="mt-2 text-meta text-ink-3">
            {t("audiobookDetailPage.savingEditionMonitoring")}
          </p>
        )}
        {monitoringNotice && (
          <p
            role={monitoringNotice.kind === "error" ? "alert" : "status"}
            className={`mt-2 border-l-2 px-3 py-2 text-meta ${monitoringNotice.kind === "error" ? "border-danger bg-danger/5 text-danger" : "border-info bg-info/5 text-ink-2"}`}
          >
            {monitoringNotice.message}
          </p>
        )}
        {!monitoringAccess.allowed && (
          <p className="mt-2 text-meta text-ink-2">{monitoringAccessMessage(monitoringAccess)}</p>
        )}
      </section>

      <AudiobookImportRecovery key={`import-recovery:${id}`} editionId={id} contextRef={importRecoveryContextRef} />
      {/* OM052: merge/split loose files into this book; imports only through the guarded import route */}
      <LooseAudiobookFiles key={`loose-${id}`} editionId={id} />

      <section className="mt-5">
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2 border-b border-rule pb-2">
          <div>
            <h2 className="text-title font-semibold">
              {t("audiobookDetailPage.representationsPublishing")}
            </h2>
            <p className="mt-0.5 text-meta text-ink-3">
              {t("audiobookDetailPage.inspectTheCanonicalAudioSet")}
            </p>
          </div>
          <span className="text-meta text-ink-3">
            {reps.isSuccess
              ? t("audiobookDetailPage.representations", {
                  length: rows.length,
                  audioSizeLabel: audioSizeLabel(reps.data.sizeBytes),
                })
              : t("audiobookDetailPage.checking")}
          </span>
          {reps.isSuccess && (
            <SizeSort
              value={sizeOrder}
              onChange={setSizeOrder}
              label={t("audiobookDetailPage.sortRepresentations")}
            />
          )}
        </div>

        {reps.isPending && (
          <p role="status" className="border-y border-rule py-3 text-meta text-ink-3">
            {t("audiobookDetailPage.loadingRepresentations")}
          </p>
        )}
        {reps.isError && (
          <p role="alert" className="border-y border-rule py-3 text-meta text-danger">
            {t("audiobookDetailPage.representationsCouldNotBeLoaded")}
            <Button onClick={() => void reps.refetch()}>{t("audiobookDetailPage.retry")}</Button>
          </p>
        )}
        {reps.isSuccess && rows.length === 0 && (
          <p className="border-y border-rule py-3 text-meta text-ink-2">
            {t("audiobookDetailPage.noAudioFilesAreAttached")}
            <Link to="/workbench" className="text-accent underline">
              {t("audiobookDetailPage.openImportWorkbench")}
            </Link>
          </p>
        )}
        {rows.length > 0 && (
          <RepresentationPanel
            title={t("audiobookDetailPage.representations2")}
            rows={rows}
            handlers={{
              onM4b: (repId) => {
                execute.reset();
                setAction({ kind: "m4b", repId });
              },
              onPublish: (repId) => {
                execute.reset();
                setAction({ kind: "publish", repId });
              },
              pending: execute.isPending || generationPending,
            }}
          />
        )}
      </section>

      <AudiobookRepresentationWishes key={`plan:${id}`} editionId={id} canEdit={canEdit} />
      <AudiobookAudioSettings editionId={id} detailReady={currentDetailReady} />
      {session.data?.user.role === "admin" && <RepresentationAudioPreview key={`audio-preview:${id}`} editionId={id} representations={reps.data?.representations ?? []} readReady={currentDetailReady && reps.isSuccess && reps.fetchStatus === "idle"} />}

      {action && (
        <section
          className="mt-4 border-y border-rule py-3"
          aria-labelledby="audiobook-action-title"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2
                id="audiobook-action-title"
                ref={actionHeading}
                tabIndex={-1}
                className="text-body font-semibold outline-none"
              >
                {action.kind === "m4b"
                  ? t("audiobookDetailPage.createASingleM4b")
                  : t("audiobookDetailPage.publishToAudiobookshelf")}
              </h2>
              <p className="mt-0.5 text-meta text-ink-3">
                {t("audiobookDetailPage.representation", {
                  label: rows.find((row) => row.key === action.repId)?.label,
                })}
              </p>
            </div>
            <Button
              disabled={execute.isPending || generationPending}
              onClick={() => setAction(null)}
            >
              {t("audiobookDetailPage.cancel")}
            </Button>
          </div>

          {action.kind === "m4b" ? (
            <AudiobookM4bGeneration
              key={`${id}:${action.repId}`}
              editionId={id}
              representationId={action.repId}
              session={session.data}
              allowed={canEdit}
              onPending={setGenerationPending}
              chapterCount={ed.chapters.length}
              durationSeconds={ed.totalDurationSeconds}
              onQueued={(jobId) => {
                setQueued({ jobId, label: t("ux.label.m4bConversion") });
                setAction(null);
                void qc.invalidateQueries({ queryKey: ["audiobook-reps", id] });
              }}
            />
          ) : (
            <div className="mt-3 flex flex-wrap items-end gap-2">
              {integrations.isPending && (
                <p role="status" className="text-meta text-ink-3">
                  {t("audiobookDetailPage.loadingConnections")}
                </p>
              )}
              {integrations.isError && (
                <p role="alert" className="text-meta text-danger">
                  {t("audiobookDetailPage.connectionsCouldNotBeLoaded")}
                  <Button onClick={() => void integrations.refetch()}>
                    {t("audiobookDetailPage.retry")}
                  </Button>
                </p>
              )}
              {targets.length > 0 ? (
                <label className="grid gap-1 text-meta text-ink-3">
                  {t("audiobookDetailPage.audiobookshelfConnection")}
                  <SelectInput
                    value={absId}
                    onChange={(event) => setSelectedAbs(event.target.value)}
                    disabled={execute.isPending}
                    className="min-w-60"
                  >
                    {targets.map((target) => (
                      <option key={target.id} value={target.id}>
                        {target.name}
                      </option>
                    ))}
                  </SelectInput>
                </label>
              ) : (
                integrations.isSuccess && (
                  <p className="text-meta text-warning">
                    {t("audiobookDetailPage.noEnabledAudiobookshelfConnection")}
                    <Link to="/integrations" className="underline">
                      {t("audiobookDetailPage.configureAConnection")}
                    </Link>
                  </p>
                )
              )}
              <Button
                variant="primary"
                onClick={() => execute.mutate()}
                disabled={execute.isPending || !canEdit || !absId}
              >
                {execute.isPending
                  ? t("audiobookDetailPage.queuing")
                  : t("audiobookDetailPage.queuePublishing")}
              </Button>
              <p className="max-w-2xl text-meta text-ink-3">
                {t("audiobookDetailPage.publishingUsesTheSelectedConnection")}
              </p>
            </div>
          )}
          {execute.error && (
            <p role="alert" className="mt-2 text-meta text-danger">
              {execute.error.message}
            </p>
          )}
        </section>
      )}

      {queued && (
        <div className="mt-4">
          <AudiobookJobStatus
            key={queued.jobId}
            jobId={queued.jobId}
            label={queued.label}
            editionId={id}
          />
        </div>
      )}

      {/* FE090: listening position from Audiobookshelf, read on request (admin, enabled connection) */}
      {session.data?.user.role === "admin" && targets.length > 0 && <AbsListeningProgress editionId={id} />}

      <section className="mt-6">
        <div className="mb-2 flex items-baseline justify-between gap-2 border-b border-rule pb-2">
          <div>
            <h2 className="text-title font-semibold">{t("audiobookDetailPage.chapters")}</h2>
            <p className="mt-0.5 text-meta text-ink-3">
              {t("audiobookDetailPage.reviewChapterBoundariesAndTitles")}
            </p>
          </div>
          <span className="text-meta text-ink-3">
            {t("audiobookDetailPage.chapters2", {
              length: ed.chapters.length,
              durationLabel: durationLabel(ed.totalDurationSeconds),
            })}
          </span>
        </div>
        <ChapterTimeline chapters={ed.chapters} durationSeconds={ed.totalDurationSeconds} />
        <ChapterCheck chapters={ed.chapters} duration={ed.totalDurationSeconds} />
        <AudibleProposal editionId={id} representations={reps.data?.representations ?? []} chapters={ed.chapters} narrators={ed.narrators} readReady={currentDetailReady && reps.isSuccess && reps.fetchStatus === "idle"} manualEditing={chapterEditing || chapterTitlePending} onPendingChange={setAudiblePending} onRefresh={() => Promise.all([edition.refetch(), reps.refetch()])} />
        <AudiobookChapterTitles editionId={id} representations={reps.data?.representations ?? []} chapters={ed.chapters} readReady={currentDetailReady && edition.fetchStatus === "idle" && reps.isSuccess && reps.fetchStatus === "idle"} manualEditing={chapterEditing || audiblePending} onPendingChange={setChapterTitlePending} onRefresh={() => Promise.all([edition.refetch(), reps.refetch()])} />
        <ChapterEditor
          key={id}
          editionId={id}
          chapters={ed.chapters}
          duration={ed.totalDurationSeconds}
          canEdit={canEdit && !chapterTitlePending && !audiblePending}
          onEditingChange={setChapterEditing}
          actorId={
            session.isSuccess && !session.isError && session.data?.user.role === "admin"
              ? session.data.user.id
              : null
          }
        />
      </section>
      <WhyPanel resourceRef={`audiobook-edition:${id}`} />
      <RelatedMedia resourceRef={`audiobook-edition:${id}`} />
    </div>
  );
}
