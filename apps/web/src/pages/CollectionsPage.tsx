import { CollectionCataloguePicker } from "../components/CollectionCataloguePicker.js";
import { CollectionMissingParts } from "../components/CollectionMissingParts.js";
import { CollectionSuggestions } from "../components/CollectionSuggestions.js";
import { UiIcon } from "../components/UiIcon.js";
import { collectionStatusLabel } from "../i18n/semantic-labels.js";
import type { CollectionAcquisitionPreview as AcquisitionPreview } from "@mediarr/contracts/list-responses";
import { applicationDisplayMessage } from "../i18n/application-message.js";
import type { DetailActivity } from "@mediarr/contracts";
import { hasActiveDetail, IDLE_POLL_MS, pollWhileActive } from "../lib/polling.js";
import { useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { ResourcePicker, type PickedResource } from "../components/ResourcePicker.js";
import {
  Breadcrumb,
  Button,
  DetailHero,
  EmptyState,
  FormField,
  PageHeader,
  Panel,
  PosterCard,
  PosterChip,
  PosterGrid,
  QueryErrorState,
  SectionLabel,
  SelectInput,
  StateChip,
  TextInput,
  Toggle,
} from "../components/ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { collectionCardArtwork } from "../lib/collection-mosaic.js";
import { moveCollectionMember, orderCollectionMembers, type CollectionOrder } from "../lib/collection-order.js";
import { t } from "../i18n/messages.js";

type CollectionDomain = "movie" | "series" | "anime";
type MonitorMode = "all" | "future-only" | "none";

interface CollectionListItem {
  identityId: string;
  revision: number;
  domain: CollectionDomain;
  title: string;
  description: string | null;
  provider: string | null;
  externalRef: string | null;
  monitored: boolean;
  monitorMode: MonitorMode;
  memberCount: number;
  deletedAt: string | null;
  lastRefreshAt: string | null;
  lastRefreshError: string | null;
  posterUrl: string | null;
  /** FS116 — optional for older servers. */
  memberPosterUrls?: string[];
}

interface CollectionMember {
  id: string;
  position: number;
  resourceRef: string;
  memberIdentityId: string | null;
  title: string;
  year: number | null;
  available: boolean;
  href: string | null;
}

interface CollectionDetail extends Omit<CollectionListItem, "memberCount"> {
  sortTitle: string;
  policy: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  deletedBy: string | null;
  members: CollectionMember[];
  history: {
    id: string;
    operation: string;
    createdAt: string;
    createdBy: string | null;
    undoneAt: string | null;
  }[];
  events: { id: string; type: string; occurredAt: string; payload: unknown }[];
}

interface CollectionMemberInput {
  resourceRef: string;
  memberIdentityId: string | null;
  title: string;
  year: number | null;
}


function messageFor(error: unknown): string {
  return error instanceof ApiRequestError
    ? error.message
    : error instanceof Error
      ? error.message
      : t("collectionsPage.theRequestFailed");
}

function domainLabel(domain: CollectionDomain): string {
  return domain === "movie" ? t("collectionsPage.movies") : domain === "series" ? t("collectionsPage.tvSeries") : t("collectionsPage.anime");
}

function modeLabel(mode: MonitorMode): string {
  return mode === "all" ? t("collectionsPage.monitorAllMembers") : mode === "future-only" ? t("collectionsPage.futureAdditionsOnly") : t("collectionsPage.doNotMonitor");
}

function monitorTone(item: CollectionListItem): "wanted" | "neutral" {
  return item.monitored && item.monitorMode === "all" ? "wanted" : "neutral";
}

export function CollectionsPage() {
  const session = useSession();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const isAdmin = session.data?.user.role === "admin";
  const [creating, setCreating] = useState(false);
  const [pickerQuery, setPickerQuery] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [form, setForm] = useState({
    domain: "movie" as CollectionDomain,
    title: "",
    provider: "tmdb",
    externalRef: "",
    monitored: false,
    monitorMode: "all" as MonitorMode,
  });
  const catalogueMode = form.domain === "movie" && form.provider === "tmdb";
  const observe = useObserveMode({ enabled: isAdmin });
  const effectsDisabled = !isAdmin || observe.isPending || observe.isError || observe.data?.observe === true;
  const disabledReason = !isAdmin
    ? t("collectionsPage.administratorAccessIsRequiredTo")
    : observe.data?.observe
      ? t("collectionsPage.shadowObserveIsActiveCollection")
      : t("collectionsPage.runtimeEffectStateMustBe");
  const collections = useQuery({
    queryKey: ["collections", query],
    queryFn: () => api<{ collections: CollectionListItem[]; total: number }>(`/collections?q=${encodeURIComponent(query)}`),
  });
  const create = useMutation({
    mutationFn: () =>
      api<{ id: string }>("/collections", {
        method: "POST",
        body: JSON.stringify({
          domain: form.domain,
          title: form.title.trim(),
          provider: form.provider || null,
          externalRef: form.externalRef.trim() || null,
          monitored: form.monitored,
          monitorMode: form.monitorMode,
          members: [],
        }),
      }),
    onSuccess: async (result) => {
      setCreating(false);
      setNotice(t("residual.collection_created_refresh_it_to_reconcile_provider__299510"));
      await qc.invalidateQueries({ queryKey: ["collections"] });
      await navigate({ to: "/collections/$id", params: { id: result.id } });
    },
    onError: (error) => setNotice(messageFor(error)),
  });
  const formValid = Boolean(form.title.trim()) && (!form.provider || Boolean(form.externalRef.trim()));

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (!catalogueMode && formValid && !effectsDisabled && !create.isPending) create.mutate();
  };

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4 px-5 pb-16 md:px-8">
      <PageHeader
        eyebrow={t("collectionsPage.libraryRelationships")}
        title={t("collectionsPage.collections")}
        subtitle={t("collectionsPage.groupMoviesSeriesAndAnime")}
        actions={
          <Button
            variant="primary"
            onClick={() => {
              setCreating((value) => !value);
              setNotice(null);
            }}
            disabled={!creating && !isAdmin}
            title={!creating && !isAdmin ? disabledReason : undefined}
          >
            {creating ? t("collectionsPage.cancel") : t("collectionsPage.newCollection")}
          </Button>
        }
      />

      {session.data && !isAdmin ? (
        <p className="border-l-4 border-info bg-info/10 px-3 py-2 text-ui text-ink-2">{t("collectionsPage.readOnlyAccountYouCan")}</p>
      ) : null}
      {observe.data?.observe ? (
        <p className="border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui text-ink-2">{t("collectionsPage.shadowObserveIsActiveBrowse")}</p>
      ) : null}
      {notice ? <p role="status" className="border-l-4 border-info bg-info/10 px-3 py-2 text-ui">{notice}</p> : null}

      {creating ? (
        <Panel title={t("collectionsPage.createACollection")} description={t("collectionsPage.aCollectionStartsEmptyUnless")}>
          <form onSubmit={submit} className="grid gap-4 md:grid-cols-2">
            {!catalogueMode && <>
            <FormField label={t("collectionsPage.collectionTitle")} htmlFor="collection-title" hint={t("collectionsPage.useTheOperatorFacingName")}
            >
              <TextInput id="collection-title" value={form.title} onChange={(event) => setForm({ ...form, title: event.target.value })} placeholder={t("collectionsPage.theMatrixCollection")} />
            </FormField>
            </>}
            <FormField label={t("collectionsPage.domain")} htmlFor="collection-domain">
              <SelectInput id="collection-domain" value={form.domain} onChange={(event) => setForm({ ...form, domain: event.target.value as CollectionDomain })}>
                <option value="movie">{t("collectionsPage.movies")}</option>
                <option value="series">{t("collectionsPage.tvSeries")}</option>
                <option value="anime">{t("collectionsPage.anime")}</option>
              </SelectInput>
            </FormField>
            <FormField label={t("collectionsPage.provider")} htmlFor="collection-provider" hint={t("collectionsPage.tmdbRefreshIsCurrentlySupported")}
            >
              <SelectInput id="collection-provider" value={form.provider} onChange={(event) => setForm({ ...form, provider: event.target.value })}>
                <option value="tmdb">{t("collectionsPage.tmdb")}</option>
                <option value="">{t("collectionsPage.manual")}</option>
              </SelectInput>
            </FormField>
            {catalogueMode ? <CollectionCataloguePicker initialQuery={pickerQuery} onCreated={(id) => { setCreating(false); void qc.invalidateQueries({ queryKey: ["collections"] }); void navigate({ to: "/collections/$id", params: { id } }); }} /> : <>
            <FormField label={t("collectionsPage.providerCollectionId")} htmlFor="collection-external-ref" hint={t("collectionsPage.forTmdbEnterTheNumeric")}
            >
              <TextInput id="collection-external-ref" value={form.externalRef} onChange={(event) => setForm({ ...form, externalRef: event.target.value })} placeholder="2344" inputMode="numeric" />
            </FormField>
            <div className="flex flex-wrap items-center gap-4 md:col-span-2">
              <Toggle id="collection-monitored" label={t("collectionsPage.monitorThisCollection")} checked={form.monitored} onChange={(monitored) => setForm({ ...form, monitored })} />
              <FormField label={t("collectionsPage.memberMonitoring")} htmlFor="collection-monitor-mode">
                <SelectInput id="collection-monitor-mode" value={form.monitorMode} onChange={(event) => setForm({ ...form, monitorMode: event.target.value as MonitorMode })}>
                  <option value="all">{t("collectionsPage.monitorAllMembers")}</option>
                  <option value="future-only">{t("collectionsPage.futureAdditionsOnly")}</option>
                  <option value="none">{t("collectionsPage.doNotMonitor")}</option>
                </SelectInput>
              </FormField>
            </div>
            <div className="flex items-center gap-2 md:col-span-2">
              <Button type="submit" variant="primary" disabled={!formValid || effectsDisabled || create.isPending} title={effectsDisabled ? disabledReason : undefined}>
                {create.isPending ? t("collectionsPage.creating") : t("collectionsPage.createCollection")}
              </Button>
              {!formValid ? <span className="text-meta text-ink-3">{t("collectionsPage.titleAndProviderIdAre")}</span> : null}
            </div>
            </>}
          </form>
        </Panel>
      ) : null}

      <Panel title={t("collectionsPage.collectionIndex")} description={t("collectionsPage.configuredRelationshipsMediaRemainsIndep", { total: collections.data?.total ?? 0 })}>
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <TextInput aria-label={t("collectionsPage.searchCollections")} value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("collectionsPage.searchCollections")} className="max-w-sm" />
          {collections.isFetching ? <span className="text-meta text-ink-3">{t("collectionsPage.refreshingIndex")}</span> : null}
        </div>
        {collections.isPending ? <p className="py-8 text-center text-ui text-ink-3">{t("collectionsPage.loadingCollections")}</p> : null}
        {collections.isError ? <QueryErrorState error={collections.error} onRetry={() => void collections.refetch()} code="COLLECTIONS" /> : null}
        {collections.data && collections.data.collections.length === 0 ? (
          <EmptyState title={t("collectionsPage.noCollectionsYet")} description={t("collectionsPage.createAProviderBackedMovie")} />
        ) : null}
        <CollectionSuggestions
          canCreate={isAdmin && !effectsDisabled}
          onPick={(title) => {
            setPickerQuery(title);
            setForm((value) => ({ ...value, domain: "movie", provider: "tmdb" }));
            setCreating(true);
            window.scrollTo({ top: 0 });
          }}
        />
        {collections.data && collections.data.collections.length > 0 ? (
          <PosterGrid minCardWidth={168}>
            {collections.data.collections.map((item) => {
              const art = collectionCardArtwork(item.posterUrl, item.memberPosterUrls);
              return (
              <Link key={item.identityId} to="/collections/$id" params={{ id: item.identityId }} className="rounded-panel outline-none focus-visible:ring-2 focus-visible:ring-accent">
                <PosterCard
                  title={item.title}
                  subtitle={`${domainLabel(item.domain)} · ${t(item.memberCount === 1 ? "collectionsPage.memberCount.one" : "collectionsPage.memberCount.other", { count: item.memberCount })}`}
                  posterUrl={art.posterUrl}
                  mosaic={art.mosaic}
                  state={<StateChip tone={monitorTone(item)}>{item.monitored ? modeLabel(item.monitorMode) : t("collectionsPage.notMonitored")}</StateChip>}
                />
              </Link>
              );
            })}
          </PosterGrid>
        ) : null}
      </Panel>
    </div>
  );
}

export function CollectionDetailPage() {
  const { id } = useParams({ from: "/collections/$id" });
  const session = useSession();
  const qc = useQueryClient();
  const isAdmin = session.data?.user.role === "admin";
  const [notice, setNotice] = useState<{ tone: "info" | "danger"; text: string } | null>(null);
  const [editingMembers, setEditingMembers] = useState(false);
  // FS114: members read in release order by default; editing shows and saves the stored order
  const [memberOrder, setMemberOrder] = useState<CollectionOrder>("release");
  const observe = useObserveMode({ enabled: isAdmin });
  const detail = useQuery({
    queryKey: ["collections", id],
    queryFn: () => api<{ activity?: DetailActivity; collection: CollectionDetail; history: CollectionDetail["history"]; events: CollectionDetail["events"] }>(`/collections/${id}${isAdmin ? "?includeDeleted=true" : ""}`),
    refetchInterval: pollWhileActive(hasActiveDetail, 15_000),
  });
  const collectionActive = detail.data ? hasActiveDetail(detail.data) : false;
  const preview = useQuery({
    queryKey: ["collections", id, "acquisition-preview"],
    queryFn: () => api<AcquisitionPreview>(`/collections/${id}/acquisition-preview`),
    enabled: detail.isSuccess,
    // The preview is heavy (exclusion matcher per member): it follows the collection's activity.
    refetchInterval: (query) =>
      query.state.status === "error" ? false : collectionActive ? 15_000 : IDLE_POLL_MS,
  });
  const effectsDisabled = !isAdmin || observe.isPending || observe.isError || observe.data?.observe === true;
  const disabledReason = !isAdmin
    ? t("collectionsPage.administratorAccessIsRequiredTo")
    : observe.data?.observe
      ? t("collectionsPage.shadowObserveIsActiveCollection")
      : t("collectionsPage.runtimeEffectStateMustBe");
  const invalidate = async () => {
    await qc.invalidateQueries({ queryKey: ["collections", id] });
    await qc.invalidateQueries({ queryKey: ["collections"] });
    await qc.invalidateQueries({ queryKey: ["collections", id, "acquisition-preview"] });
  };
  const revisionForMutation = (): number => {
    const revision = detail.data?.collection.revision;
    if (revision === undefined) {
      throw new Error(t("collectionsPage.collectionStateIsNotLoaded"));
    }
    return revision;
  };
  const handleMutationError = (error: unknown): void => {
    setNotice({ tone: "danger", text: messageFor(error) });
    // A 409 means another actor advanced the revision. Refresh all related queries so retrying a
    // visible action uses the current fence instead of trapping the operator in a stale view.
    void invalidate();
  };
  const patch = useMutation({
    mutationFn: (input: { monitored?: boolean; monitorMode?: MonitorMode }) =>
      api(`/collections/${id}`, {
        method: "PUT",
        body: JSON.stringify({ ...input, expectedRevision: revisionForMutation() }),
      }),
    onSuccess: () => void invalidate(),
    onError: handleMutationError,
  });
  const refresh = useMutation({
    mutationFn: () => api<{ jobId: string }>(`/collections/${id}/refresh`, { method: "POST" }),
    onSuccess: (result) =>
      setNotice({
        tone: "info",
        text: t("collectionsPage.collectionRefreshQueuedMembershipIs", { slice: result.jobId.slice(0, 8) }),
      }),
    onError: handleMutationError,
  });
  const acquire = useMutation({
    mutationFn: () =>
      api<{ queued: string[]; suppressed: { resourceRef: string; reason: string }[] }>(
        `/collections/${id}/acquire`,
        { method: "POST" }
      ),
    onSuccess: (result) => {
      setNotice({
        tone: result.queued.length ? "info" : "danger",
        text: result.queued.length
          ? t("collectionsPage.missingCollectionMemberSSubmitted", { length: result.queued.length })
          : t("collectionsPage.noMissingMemberWasQueued"),
      });
      void invalidate();
    },
    onError: handleMutationError,
  });
  const remove = useMutation({
    mutationFn: () =>
      api(`/collections/${id}`, {
        method: "DELETE",
        body: JSON.stringify({ expectedRevision: revisionForMutation() }),
      }),
    onSuccess: () => {
      setNotice({
        tone: "info",
        text: t("collectionsPage.collectionArchivedItsMoviesSeries"),
      });
      void invalidate();
    },
    onError: handleMutationError,
  });
  const restore = useMutation({
    mutationFn: () =>
      api(`/collections/${id}/restore`, {
        method: "POST",
        body: JSON.stringify({ expectedRevision: revisionForMutation() }),
      }),
    onSuccess: () => void invalidate(),
    onError: handleMutationError,
  });
  const undo = useMutation({
    mutationFn: () =>
      api(`/collections/${id}/undo`, {
        method: "POST",
        body: JSON.stringify({ expectedRevision: revisionForMutation() }),
      }),
    onSuccess: () => {
      setNotice({ tone: "info", text: t("collectionsPage.theLastCollectionChangeWas") });
      void invalidate();
    },
    onError: handleMutationError,
  });
  const replaceMembers = useMutation({
    mutationFn: (members: CollectionMemberInput[]) =>
      api(`/collections/${id}/members`, {
        method: "PUT",
        body: JSON.stringify({ members, expectedRevision: revisionForMutation() }),
      }),
    onSuccess: async () => {
      setNotice({
        tone: "info",
        text: t("collectionsPage.collectionMembershipSavedUnderlyingMedia"),
      });
      await invalidate();
    },
    onError: handleMutationError,
  });

  if (detail.isPending) return <div className="mx-auto max-w-6xl px-5 py-10 text-ui text-ink-3 md:px-8">{t("collectionsPage.loadingCollection")}</div>;
  if (detail.isError) return <div className="mx-auto max-w-6xl px-5 pb-16 md:px-8"><QueryErrorState error={detail.error} onRetry={() => void detail.refetch()} code="COLLECTION" /></div>;
  const { collection, history, events } = detail.data;
  const active = !collection.deletedAt;
  const canRefresh = active && collection.provider === "tmdb" && collection.domain === "movie" && Boolean(collection.externalRef);
  const memberDomain = collection.domain === "movie" ? "movie" : "series";
  const savedMembers = orderCollectionMembers(collection.members, "saved");
  const shownMembers = editingMembers ? savedMembers : orderCollectionMembers(collection.members, memberOrder);
  const memberInputs = (): CollectionMemberInput[] =>
    savedMembers.map((member) => ({
      resourceRef: member.resourceRef,
      memberIdentityId: member.memberIdentityId,
      title: member.title,
      year: member.year,
    }));
  const addMember = (picked: PickedResource): void => {
    if (picked.domain !== memberDomain) {
      setNotice({
        tone: "danger",
        text: collection.domain === "anime" ? t("collectionsPage.animeCollectionsUseSeriesRecords") : t("collectionsPage.chooseAResultFromThe"),
      });
      return;
    }
    if (collection.members.some((member) => member.resourceRef === picked.resourceRef)) {
      setNotice({ tone: "info", text: t("collectionsPage.thatTitleIsAlreadyA") });
      return;
    }
    replaceMembers.mutate([
      ...memberInputs(),
      { resourceRef: picked.resourceRef, memberIdentityId: picked.memberIdentityId, title: picked.title, year: picked.year },
    ]);
  };
  const moveMember = (index: number, delta: -1 | 1): void => {
    const next = moveCollectionMember(memberInputs(), index, delta);
    if (next) replaceMembers.mutate(next);
  };
  const removeMember = (resourceRef: string): void => {
    replaceMembers.mutate(memberInputs().filter((member) => member.resourceRef !== resourceRef));
  };

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4 px-5 pb-16 md:px-8">
      <Breadcrumb items={[{ label: t("collectionsPage.collections"), href: "/collections" }, { label: collection.title }]} />
      <DetailHero
        title={collection.title}
        meta={<><StateChip tone="info">{domainLabel(collection.domain)}</StateChip><span className="text-meta text-ink-3">{t("collectionsPage.members", { length: collection.members.length })}</span>{collection.provider ? <span className="text-meta text-ink-3">{collection.provider}{collection.externalRef ? ` · ${collection.externalRef}` : ""}</span> : null}</>}
        overview={collection.description}
        posterUrl={collection.posterUrl}
        state={
          <>
            {collection.deletedAt ? <StateChip tone="warning">{t("collectionsPage.archivedRecoverable")}</StateChip> : collection.monitored ? <StateChip tone="wanted">{modeLabel(collection.monitorMode)}</StateChip> : <StateChip tone="neutral">{t("collectionsPage.notMonitored")}</StateChip>}
            {/* VI111: every member is here */}
            {!collection.deletedAt && collection.members.length > 0 && collection.members.every((member) => member.available) ? (
              <span className="ml-2 inline-flex items-center gap-1 rounded-control border border-accent/60 px-1.5 py-0.5 text-meta font-medium text-ink">
                <UiIcon name="workspace_premium" className="text-meta text-accent" />
                {t("collectionsPage.complete")}
              </span>
            ) : null}
          </>
        }
        actions={
          <div className="flex flex-wrap gap-2">
            {collection.deletedAt ? <Button variant="secondary" onClick={() => restore.mutate()} disabled={effectsDisabled || restore.isPending} title={effectsDisabled ? disabledReason : undefined}>{t("collectionsPage.restore")}</Button> : null}
            <Button variant="ghost" onClick={() => undo.mutate()} disabled={effectsDisabled || undo.isPending} title={effectsDisabled ? disabledReason : undefined}>{t("collectionsPage.undoLastChange")}</Button>
            {active ? <Button variant="danger" onClick={() => remove.mutate()} disabled={effectsDisabled || remove.isPending} title={effectsDisabled ? disabledReason : undefined}>{t("collectionsPage.archive")}</Button> : null}
          </div>
        }
      />

      {session.data && !isAdmin ? (
        <p className="border-l-4 border-info bg-info/10 px-3 py-2 text-ui text-ink-2">{t("collectionsPage.readOnlyAccountCollectionMembership")}</p>
      ) : null}
      {observe.data?.observe ? <p className="border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui text-ink-2">{t("collectionsPage.shadowObserveIsActiveInspection")}</p> : null}
      {notice ? <p role="status" className={`border-l-4 px-3 py-2 text-ui ${notice.tone === "danger" ? "border-danger bg-danger/10 text-danger" : "border-info bg-info/10"}`}>{notice.text}</p> : null}
      {collection.lastRefreshError ? <p className="border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui text-warning">{t("collectionsPage.lastRefreshNeedsAttention", { lastRefreshError: collection.lastRefreshError })}</p> : null}

      {isAdmin && active && collection.domain === "movie" && collection.provider === "tmdb" && collection.externalRef && /^[1-9][0-9]{0,31}$/.test(collection.externalRef) ? <CollectionMissingParts id={id} providerId={collection.externalRef} /> : null}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <Panel title={t("collectionsPage.membership")} description={t("collectionsPage.membersAreReferencesRemovingA")}>
          <div className="mb-4 flex flex-wrap items-start justify-between gap-3 border-b border-rule pb-3">
            <div>
              <p className="text-meta text-ink-2">{t("collectionsPage.chooseLocalTitlesByName")}</p>
              {collection.domain === "anime" ? <p className="mt-1 text-meta text-ink-3">{t("collectionsPage.animeMembershipIsStoredAgainst")}</p> : null}
            </div>
            <Button
              variant="secondary"
              onClick={() => setEditingMembers((value) => !value)}
              disabled={!active || effectsDisabled || replaceMembers.isPending}
              title={!active ? t("collectionsPage.restoreTheCollectionBeforeEditing") : effectsDisabled ? disabledReason : undefined}
            >
              {editingMembers ? t("collectionsPage.closeEditor") : t("collectionsPage.editMembership")}
            </Button>
          </div>
          {!editingMembers && collection.members.length > 1 ? (
            <div role="group" aria-label={t("collectionsPage.memberOrder")} className="mb-3 flex flex-wrap gap-1">
              {(["release", "saved"] as const).map((order) => (
                <Button
                  key={order}
                  variant={memberOrder === order ? "primary" : "ghost"}
                  aria-pressed={memberOrder === order}
                  className="px-2 text-meta"
                  onClick={() => setMemberOrder(order)}
                >
                  {t(`collectionsPage.memberOrder.${order}`)}
                </Button>
              ))}
            </div>
          ) : null}
          {editingMembers ? (
            <div className="mb-4 rounded-panel border border-rule bg-canvas p-3">
              <p className="mb-2 text-label uppercase tracking-label text-accent">{t("collectionsPage.addA", { value: memberDomain === "movie" ? t("collectionsPage.movie") : t("collectionsPage.series") })}</p>
              <ResourcePicker onPick={addMember} disabled={effectsDisabled || replaceMembers.isPending} />
              <p className="mt-2 text-meta text-ink-3">{t("collectionsPage.searchesTheLocalLibraryAnd")}</p>
            </div>
          ) : null}
          {collection.members.length === 0 ? <EmptyState title={t("collectionsPage.noMembers")} description={canRefresh ? t("collectionsPage.runAGovernedProviderRefresh") : t("collectionsPage.useEditMembershipToAdd")} /> : (
            <div className="divide-y divide-rule">
              {shownMembers.map((member, index) => (
                <div key={member.id} className="flex items-center gap-3 py-2.5">
                  <PosterChip title={member.title} />
                  <div className="min-w-0 flex-1">
                    {member.href ? <Link to={member.href as "/movie/$id" | "/series/$id"} params={{ id: member.memberIdentityId ?? member.resourceRef.split(":")[1] ?? "" }} className="truncate text-ui font-medium hover:text-accent">{member.title}</Link> : <p className="truncate text-ui font-medium">{member.title}</p>}
                    <p className="text-meta text-ink-3">{member.year ?? "—"} · {member.resourceRef}</p>
                  </div>
                  <StateChip tone={member.available ? "success" : "wanted"}>{member.available ? t("collectionsPage.available") : t("collectionsPage.missing")}</StateChip>
                  {editingMembers ? (
                    <span className="flex shrink-0 gap-1">
                      <Button variant="ghost" className="px-2" aria-label={t("collectionsPage.moveMemberUp", { title: member.title })} onClick={() => moveMember(index, -1)} disabled={index === 0 || replaceMembers.isPending}><UiIcon name="arrow_upward" /></Button>
                      <Button variant="ghost" className="px-2" aria-label={t("collectionsPage.moveMemberDown", { title: member.title })} onClick={() => moveMember(index, 1)} disabled={index === shownMembers.length - 1 || replaceMembers.isPending}><UiIcon name="arrow_downward" /></Button>
                    </span>
                  ) : null}
                  {editingMembers ? <Button variant="ghost" className="shrink-0 text-danger" onClick={() => removeMember(member.resourceRef)} disabled={replaceMembers.isPending}>{t("collectionsPage.remove")}</Button> : null}
                </div>
              ))}
            </div>
          )}
        </Panel>

        <div className="space-y-4">
          <Panel title={t("collectionsPage.collectionControls")} description={t("collectionsPage.theseControlsChangeCollectionIntent")}>
            <div className="space-y-4">
              <Toggle id="detail-monitored" label={t("collectionsPage.monitorThisCollection")} checked={collection.monitored} disabled={effectsDisabled || patch.isPending} onChange={(monitored) => patch.mutate({ monitored })} />
              <FormField label={t("collectionsPage.memberMonitoring")} htmlFor="detail-monitor-mode" hint={t("collectionsPage.futureOnlyLeavesTheCurrent")}
              >
                <SelectInput id="detail-monitor-mode" value={collection.monitorMode} disabled={effectsDisabled || patch.isPending} onChange={(event) => patch.mutate({ monitorMode: event.target.value as MonitorMode })}>
                  <option value="all">{t("collectionsPage.monitorAllMembers")}</option>
                  <option value="future-only">{t("collectionsPage.futureAdditionsOnly")}</option>
                  <option value="none">{t("collectionsPage.doNotMonitor")}</option>
                </SelectInput>
              </FormField>
              {/* FS115: what the chosen mode does, in one example sentence */}
              <p className="text-meta text-ink-2">{t(`collectionsPage.modeExample.${collection.monitorMode}`)}</p>
              <div className="flex flex-wrap gap-2">
                <Button variant="secondary" onClick={() => refresh.mutate()} disabled={!canRefresh || effectsDisabled || refresh.isPending} title={!canRefresh ? t("collectionsPage.onlyTmdbMovieCollectionsWith") : effectsDisabled ? disabledReason : undefined}>{refresh.isPending ? t("collectionsPage.queueing") : t("collectionsPage.refreshMembership")}</Button>
                <Button variant="primary" onClick={() => acquire.mutate()} disabled={!active || effectsDisabled || acquire.isPending || !preview.data?.wouldQueue} title={effectsDisabled ? disabledReason : !preview.data?.wouldQueue ? t("collectionsPage.noUnblockedMissingMembersAre") : undefined}>{acquire.isPending ? t("collectionsPage.queueing") : t("collectionsPage.acquireMissing")}</Button>
              </div>
              {collection.lastRefreshAt ? <p className=" text-meta text-ink-3">{t("collectionsPage.lastAttempted", { formatDateTime: formatDateTime(collection.lastRefreshAt) })}</p> : null}
            </div>
          </Panel>

          <Panel title={t("collectionsPage.acquisitionPreview")} description={t("collectionsPage.aReadOnlyExplanationOf")}>
            {preview.isPending ? <p className="text-meta text-ink-3">{t("collectionsPage.evaluating")}</p> : null}
            {preview.isError ? <QueryErrorState error={preview.error} onRetry={() => void preview.refetch()} code="ACQUISITION" /> : null}
            {preview.data ? <div className="space-y-2"><p className="text-meta text-ink-2">{t("collectionsPage.wouldQueueBlockedNeedSetup", { wouldQueue: preview.data.wouldQueue, blocked: preview.data.blocked, unsupported: preview.data.unsupported })}</p><div className="space-y-1.5">{preview.data.statuses.filter((item) => item.status !== "available").slice(0, 12).map((item) => <div key={item.resourceRef} className="flex items-start gap-2 text-meta"><StateChip tone={item.status === "would_queue" ? "success" : item.status === "blocked" ? "warning" : "neutral"}>{collectionStatusLabel(item.status)}</StateChip><span className="min-w-0 flex-1">{item.title}{item.reason ? <span className="block text-meta text-ink-3">{applicationDisplayMessage(item.reason, item.reasonMessage)}</span> : null}</span></div>)}</div></div> : null}
          </Panel>
        </div>
      </div>

      <Panel title={t("collectionsPage.recoveryAndAudit")} description={t("collectionsPage.undoRestoresTheLastSaved")}>
        <div className="grid gap-4 lg:grid-cols-2">
          <div>
            <SectionLabel trailing={t("collectionsPage.recorded", { length: history.length })}>{t("collectionsPage.changeHistory")}</SectionLabel>
            {history.length === 0 ? <p className="text-meta text-ink-3">{t("collectionsPage.noChangesRecordedYet")}</p> : <div className="space-y-2">{history.slice(0, 8).map((change) => <div key={change.id} className="flex items-center justify-between gap-3 text-meta"><span className="text-ink-2">{change.operation}</span><span className="text-ink-3">{formatDateTime(change.createdAt)}{change.undoneAt ? t("collectionsPage.undone") : ""}</span></div>)}</div>}
          </div>
          <div>
            <SectionLabel trailing={t("collectionsPage.events", { length: events.length })}>{t("collectionsPage.activityEvidence")}</SectionLabel>
            {events.length === 0 ? <p className="text-meta text-ink-3">{t("collectionsPage.noActivityEventsRecorded")}</p> : <div className="space-y-2">{events.slice(0, 8).map((event) => <div key={event.id} className="flex items-center justify-between gap-3 text-meta"><span className="text-ink-2">{event.type}</span><span className="text-ink-3">{formatDateTime(event.occurredAt)}</span></div>)}</div>}
          </div>
        </div>
      </Panel>
    </div>
  );
}
