import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { useSettingsClientRead } from "../lib/settings-client-read.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { revalidateSessionAfterReadRefusal } from "../lib/query-client.js";
import {
  collectionChoicesSchema,
  collectionTagsSchema,
  collectionLibrariesSchema,
  mediaCollectionListSchema,
  mediaCollectionStatusSchema,
  mediaCollectionPolicySchema,
  mediaCollectionAckSchema,
  mediaCollectionSource,
  readMediaCollectionPreview,
  mediaCollectionBusy,
  type MediaCollectionRequest,
  type MediaCollectionPreview,
  type MediaCollectionStatus,
} from "../lib/media-server-collections.js";
import { formatDateTime, formatNumber } from "../lib/format.js";
import { statusLabel } from "../lib/status-catalog.js";
import { t } from "../i18n/messages.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { confirmAction } from "./ConfirmHost.js";
import { JobFeedback } from "./JobFeedback.js";
import {
  Button,
  ExactTime,
  FormField,
  QueryErrorState,
  SelectInput,
  TextInput,
  Toggle,
} from "./ui/index.js";
type Props = {
  integrationId: string;
  parentReady: () => boolean;
  onProtectedChange: (value: boolean) => void;
};
export function MediaServerCollections(props: Props) {
  const read = useSettingsClientRead(),
    [opened, setOpened] = useState(false),
    summary = useRef<HTMLElement | null>(null);
  if (!read.allowed) return null;
  return (
    <details
      className="my-3 rounded-control border border-rule p-3"
      onToggle={(event) => {
        if (event.currentTarget.open) setOpened(true);
      }}
    >
      <summary ref={summary} className="min-h-11 cursor-pointer text-ui font-semibold">
        {t("serverCollections.title")}
      </summary>
      {opened && (
        <Editor
          key={JSON.stringify([props.integrationId, read.scope])}
          {...props}
          focusFallback={() => summary.current?.focus()}
        />
      )}
    </details>
  );
}
export function MediaServerCollectionReview({
  value,
}: {
  value: Omit<MediaCollectionPreview, "previewToken">;
}) {
  const number = (n: number | null) =>
    n === null
      ? t("serverCollections.unknown")
      : `${n === 101 && value.reasonCodes.includes("source-member-limit") ? "≥" : ""}${formatNumber(n)}`;
  return (
    <section className="space-y-2 border-t border-rule pt-3">
      <h4 className="text-ui font-semibold">{value.title}</h4>
      <p className="text-meta">
        {t("serverCollections.counts", {
          members: number(value.memberCount),
          current: number(value.currentMemberCount),
          additions: number(value.additions),
          removals: number(value.removals),
        })}
      </p>
      {value.status === "held" ? (
        <>
          <p role="status" className="text-warning">
            {t("serverCollections.held")}
          </p>
          {value.reasonCodes.map((reason) => (
            <p key={reason} className="text-meta">
              {reasonText(reason)}
            </p>
          ))}
        </>
      ) : (
        <>
          <p className="text-meta">
            {t(value.action === "create" ? "serverCollections.create" : "serverCollections.update")}
          </p>
          <ul className="max-h-64 space-y-1 overflow-auto text-meta">
            {value.members.map((member) => (
              <li key={member.identityId}>{member.title}</li>
            ))}
          </ul>
        </>
      )}
      {value.expiresAt && (
        <p className="text-meta">
          {t("serverCollections.expires")}:{" "}
          <ExactTime at={value.expiresAt}>{formatDateTime(value.expiresAt)}</ExactTime>
        </p>
      )}
    </section>
  );
}
function reasonText(reason: string) {
  const keys: Record<string, "identity" | "source" | "empty" | "limit" | "native"> = {
    "source-identity-conflict": "identity",
    "source-provider-identity-unverified": "identity",
    "source-private-or-unresolved": "identity",
    "source-members-ambiguous": "identity",
    "native-member-ambiguous": "identity",
    "source-unavailable": "source",
    "source-empty": "empty",
    "source-member-limit": "limit",
    "native-catalog-unavailable": "limit",
    "native-current-member-unverified": "native",
    "native-member-missing": "native",
    "native-member-limit-or-unavailable": "native",
  };
  return keys[reason]
    ? t(`serverCollections.reason.${keys[reason]}`)
    : t("serverCollections.reason.other");
}
function Editor({
  integrationId,
  parentReady,
  onProtectedChange,
  focusFallback,
}: Props & { focusFallback: () => void }) {
  const read = useSettingsClientRead(),
    qc = useQueryClient(),
    mode = useObserveMode(),
    id = useId(),
    write = useSettingsWrite(`server-collections-${integrationId}`),
    stopWrite = useSettingsWrite(`server-collections-stop-${integrationId}`);
  const busyRef = useRef(false),
    confirmTrigger = useRef<HTMLElement | null>(null),
    restoreConfirmationFocus = useRef(false);
  const live = useRef({ parentReady, allowed: false }),
    alive = useRef(true),
    token = useRef<string | null>(null),
    abort = useRef<AbortController | null>(null),
    lock = useRef(false),
    pending = useRef<{ token: string; ruleId: string } | null>(null),
    stopPending = useRef<{ id: string; revision: string; retire: boolean } | null>(null);
  live.current = {
    parentReady,
    allowed: mode.mutationsAllowed && write.readReady && stopWrite.readReady,
  };
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      token.current = null;
      abort.current?.abort();
    };
  }, []);
  const current = () =>
    alive.current &&
    read.current() &&
    live.current.parentReady() &&
    qc.getQueryState(["session"])?.fetchStatus === "idle" &&
    !qc.getQueryState(["session"])?.isInvalidated;
  const base = `/integrations/${integrationId}/media-collections`,
    key = ["server-collections", integrationId, ...(read.scope ?? [])];
  const [selected, setSelected] = useState(""),
    [draft, setDraft] = useState<MediaCollectionRequest>({
      sourceKind: "collection",
      sourceId: "",
      domain: "movie",
      libraryId: "",
      autoEnabled: false,
    }),
    [dirty, setDirty] = useState(false),
    [view, setView] = useState<Omit<MediaCollectionPreview, "previewToken"> | null>(null),
    [reading, setReading] = useState(false),
    [confirming, setConfirming] = useState(false),
    [error, setError] = useState<unknown>(null),
    [expired, setExpired] = useState(false),
    [job, setJob] = useState<string | null>(null),
    [search, setSearch] = useState(""),
    [queryText, setQueryText] = useState(""),
    [offset, setOffset] = useState(0);
  const list = useQuery({
    queryKey: key,
    enabled: current(),
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const result = mediaCollectionListSchema.parse(await read.read<unknown>(base, signal));
      if (!current()) throw new Error();
      return result;
    },
  });
  const statusKey = ["server-collection-status", selected, ...(read.scope ?? [])];
  const status = useQuery({
    queryKey: statusKey,
    enabled: current() && !!selected,
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const result = mediaCollectionStatusSchema.parse(
        await read.read<unknown>(`/media-collections/${selected}`, signal)
      );
      if (!current() || result.id !== selected || result.integrationId !== integrationId)
        throw new Error();
      return result;
    },
    refetchInterval: (q) =>
      q.state.status !== "error" && mediaCollectionBusy(q.state.data) ? 2000 : false,
  });
  const known = current() && list.isSuccess && !qc.getQueryState(key)?.isInvalidated,
    knownStatus = known && status.isSuccess && !qc.getQueryState(statusKey)?.isInvalidated;
  useEffect(() => {
    if (!dirty && !busyRef.current && status.data && status.data.id === selected) {
      const row = status.data;
      setDraft({
        sourceKind: row.sourceKind,
        sourceId: row.sourceId,
        domain: row.domain,
        libraryId: row.libraryId,
        ruleId: row.id,
        autoEnabled: row.autoEnabled,
      });
    }
  }, [status.data?.revision, selected]);
  const sourceKey = [
    "server-collection-sources",
    draft.domain,
    queryText,
    offset,
    ...(read.scope ?? []),
  ];
  const sources = useQuery({
    queryKey: sourceKey,
    enabled: current() && draft.sourceKind === "collection",
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const value = collectionChoicesSchema.parse(
        await read.read<unknown>(
          `/collections?domain=${draft.domain}&q=${encodeURIComponent(queryText)}&offset=${offset}&limit=100`,
          signal
        )
      );
      if (!current()) throw new Error();
      return value;
    },
  });
  const tags = useQuery({
    queryKey: ["server-collection-tags", ...(read.scope ?? [])],
    enabled: current() && draft.sourceKind === "tag",
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const value = collectionTagsSchema.parse(
        await read.read<unknown>("/library/tag-catalog", signal)
      );
      if (!current()) throw new Error();
      return value;
    },
  });
  const libraries = useQuery({
    queryKey: ["server-collection-libraries", integrationId, ...(read.scope ?? [])],
    enabled: false,
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error();
      const value = collectionLibrariesSchema.parse(
        await read.read<unknown>(`/integrations/${integrationId}/detail`, signal)
      );
      if (!current()) throw new Error();
      return value;
    },
  });
  const fresh = (k: readonly unknown[]) =>
    qc.getQueryState(k)?.status === "success" && !qc.getQueryState(k)?.isInvalidated;
  const ready = () => current() && live.current.allowed && fresh(key);
  const publish = useMutation({
    mutationFn: async () => {
      const p = pending.current;
      pending.current = null;
      if (!p || !ready()) throw new Error();
      return write.request(
        `${base}/publish`,
        { method: "POST", body: JSON.stringify({ previewToken: p.token }) },
        (value): value is { jobId: string; ruleId: string; operationId: string } => {
          const parsed = mediaCollectionAckSchema.safeParse(value);
          return parsed.success && parsed.data.ruleId === p.ruleId;
        }
      );
    },
    onSuccess: (value) => {
      if (!current()) return;
      setJob(value.jobId);
      setSelected(value.ruleId);
      setDraft((old) => ({ ...old, ruleId: value.ruleId }));
      setDirty(false);
      clear();
      void qc.invalidateQueries({ queryKey: key, exact: true });
      void qc.invalidateQueries({ queryKey: ["server-collection-status", value.ruleId] });
    },
    onError: (failure) => {
      clear();
      setError(failure);
      revalidateSessionAfterReadRefusal(qc, failure, key);
      void qc.invalidateQueries({ queryKey: key, exact: true });
    },
    onSettled: () => {
      lock.current = false;
    },
  });
  const stop = useMutation({
    mutationFn: async () => {
      const p = stopPending.current;
      stopPending.current = null;
      if (
        !p ||
        !ready() ||
        qc.getQueryData<MediaCollectionStatus>(statusKey)?.revision !== p.revision
      )
        throw new Error();
      return stopWrite.request(
        `/media-collections/${p.id}/disable`,
        {
          method: "POST",
          body: JSON.stringify({ expectedRevision: p.revision, retire: p.retire }),
        },
        (value): value is ReturnType<typeof mediaCollectionPolicySchema.parse> => {
          const parsed = mediaCollectionPolicySchema.safeParse(value);
          return (
            parsed.success &&
            parsed.data.id === p.id &&
            parsed.data.integrationId === integrationId &&
            !parsed.data.autoEnabled &&
            parsed.data.revision !== p.revision &&
            (!p.retire || parsed.data.status === "retired")
          );
        }
      );
    },
    onSuccess: () => {
      if (!current()) return;
      clear();
      setDirty(false);
      void qc.invalidateQueries({ queryKey: key, exact: true });
      void qc.invalidateQueries({ queryKey: statusKey, exact: true });
    },
    onError: (failure) => {
      clear();
      setError(failure);
      revalidateSessionAfterReadRefusal(qc, failure, key);
      void qc.invalidateQueries({ queryKey: statusKey, exact: true });
    },
    onSettled: () => {
      lock.current = false;
    },
  });
  const busy =
    reading ||
    confirming ||
    publish.isPending ||
    stop.isPending ||
    write.pending ||
    stopWrite.pending;
  busyRef.current = busy;
  useEffect(() => {
    onProtectedChange(dirty || busy || write.uncertain || stopWrite.uncertain);
    return () => onProtectedChange(false);
  }, [dirty, busy, write.uncertain, stopWrite.uncertain, onProtectedChange]);
  useEffect(() => {
    if (knownStatus && !mediaCollectionBusy(status.data))
      void qc.invalidateQueries({ queryKey: key, exact: true });
  }, [status.data?.revision, status.data?.status, status.data?.operation?.status]);
  function clear() {
    token.current = null;
    setView(null);
    setExpired(false);
  }
  const edit = (patch: Partial<MediaCollectionRequest>) => {
    if (busy) return;
    setDraft((old) => ({ ...old, ...patch }));
    setDirty(true);
    clear();
    setError(null);
  };
  function choose(value: string, discard = false) {
    if (busy || (dirty && !discard)) return;
    setSelected(value);
    clear();
    setError(null);
    setJob(null);
    const row = list.data?.rules.find((r) => r.id === value);
    setDraft(
      row
        ? {
            sourceKind: row.sourceKind,
            sourceId: row.sourceId,
            domain: row.domain,
            libraryId: row.libraryId,
            ruleId: row.id,
            autoEnabled: row.autoEnabled,
          }
        : {
            sourceKind: "collection",
            sourceId: "",
            domain: "movie",
            libraryId: "",
            autoEnabled: false,
          }
    );
  }
  const held =
    selected &&
    (!knownStatus ||
      status.data?.status === "retired" ||
      status.data?.status === "uncertain" ||
      mediaCollectionBusy(status.data));
  async function preview() {
    if (
      lock.current ||
      busy ||
      !known ||
      held ||
      !mediaCollectionSource.safeParse({
        sourceKind: draft.sourceKind,
        sourceId: draft.sourceId,
        domain: draft.domain,
        libraryId: draft.libraryId,
      }).success
    )
      return;
    lock.current = true;
    setReading(true);
    clear();
    setError(null);
    const controller = new AbortController();
    abort.current = controller;
    const timer = setTimeout(() => controller.abort(), 60000);
    const snapshot = { ...draft };
    try {
      const value = readMediaCollectionPreview(
        await api<unknown>(`${base}/preview`, {
          method: "POST",
          body: JSON.stringify(snapshot),
          signal: controller.signal,
        }),
        snapshot
      );
      if (!current() || !value) throw new Error();
      token.current = value.previewToken;
      const { previewToken: unused, ...display } = value;
      void unused;
      setView(display);
    } catch (failure) {
      if (current()) {
        setError(failure);
        revalidateSessionAfterReadRefusal(qc, failure, key);
      }
    } finally {
      clearTimeout(timer);
      abort.current = null;
      lock.current = false;
      if (alive.current) setReading(false);
    }
  }
  useEffect(() => {
    if (!view?.expiresAt) return;
    const timer = setTimeout(
      () => {
        token.current = null;
        setExpired(true);
      },
      Math.max(0, Date.parse(view.expiresAt) - Date.now())
    );
    return () => clearTimeout(timer);
  }, [view]);
  // The trigger becomes disabled while confirming/pending. Capture it before that commit;
  // restore after the closing commit, when WorkspaceDialog has removed its portal.
  useLayoutEffect(() => {
    if (confirming || !restoreConfirmationFocus.current) return;
    restoreConfirmationFocus.current = false;
    const trigger = confirmTrigger.current;
    confirmTrigger.current = null;
    if (trigger?.isConnected && !trigger.matches(":disabled") && trigger.getClientRects().length)
      trigger.focus();
    else focusFallback();
  }, [confirming, focusFallback]);
  function captureConfirmationFocus() {
    confirmTrigger.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    restoreConfirmationFocus.current = true;
  }
  async function submit() {
    if (
      lock.current ||
      busy ||
      !ready() ||
      !view ||
      !token.current ||
      expired ||
      write.uncertain ||
      held
    )
      return;
    lock.current = true;
    captureConfirmationFocus();
    setConfirming(true);
    const p = { token: token.current, ruleId: view.ruleId };
    const yes = await confirmAction(t("serverCollections.confirm"));
    setConfirming(false);
    if (!yes || !ready() || token.current !== p.token) {
      lock.current = false;
      return;
    }
    pending.current = p;
    token.current = null;
    publish.mutate();
  }
  async function disable(retire: boolean) {
    if (
      lock.current ||
      busy ||
      !ready() ||
      !knownStatus ||
      !status.data ||
      dirty ||
      stopWrite.uncertain
    )
      return;
    lock.current = true;
    captureConfirmationFocus();
    setConfirming(true);
    const p = { id: status.data.id, revision: status.data.revision, retire };
    const yes = await confirmAction(
      t(retire ? "serverCollections.retireConfirm" : "serverCollections.stopConfirm")
    );
    setConfirming(false);
    if (
      !yes ||
      !ready() ||
      !fresh(statusKey) ||
      qc.getQueryData<MediaCollectionStatus>(statusKey)?.revision !== p.revision
    ) {
      lock.current = false;
      return;
    }
    stopPending.current = p;
    stop.mutate();
  }
  return (
    <div className="space-y-3 pt-3">
      <p className="text-meta text-ink-2">{t("serverCollections.scope")}</p>
      <p className="text-meta text-ink-3">{t("serverCollections.visibility")}</p>
      {list.isPending && <p role="status">{t("common.loading")}</p>}
      {list.isError && <QueryErrorState error={list.error} onRetry={() => void list.refetch()} />}
      {known && (
        <>
          <FormField label={t("serverCollections.rule")} htmlFor={`${id}-rule`}>
            <SelectInput
              id={`${id}-rule`}
              value={selected}
              disabled={busy || dirty}
              onChange={(event) => choose(event.target.value)}
            >
              <option value="">{t("serverCollections.new")}</option>
              {list.data.rules.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.title}
                </option>
              ))}
            </SelectInput>
          </FormField>
          {list.data.incomplete && <p role="status">{t("serverCollections.moreRules")}</p>}
          {selected && status.isError && (
            <QueryErrorState error={status.error} onRetry={() => void status.refetch()} />
          )}
          {selected && status.isPending && <p role="status">{t("common.loading")}</p>}
          {knownStatus && status.data && (
            <div className="space-y-2 border-l-2 border-rule pl-3">
              <p>
                {statusLabel(status.data.status)} ·{" "}
                {t(
                  status.data.autoEnabled ? "serverCollections.autoOn" : "serverCollections.autoOff"
                )}
              </p>
              <p className="text-meta">{formatDateTime(status.data.updatedAt)}</p>
              {status.data.operation && (
                <p className="text-meta">{statusLabel(status.data.operation.status)}</p>
              )}
              {status.data.status === "uncertain" && (
                <p className="text-warning">{t("serverCollections.uncertain")}</p>
              )}
              {status.data.operation?.reasonCode && (
                <p className="text-warning">{t("serverCollections.needsReview")}</p>
              )}
              <div className="flex flex-wrap gap-2">
                <Button
                  disabled={
                    !ready() || busy || dirty || stopWrite.uncertain || !status.data.autoEnabled
                  }
                  onClick={() => void disable(false)}
                >
                  {t("serverCollections.stop")}
                </Button>
                <Button
                  disabled={
                    !ready() ||
                    busy ||
                    dirty ||
                    stopWrite.uncertain ||
                    status.data.status === "retired"
                  }
                  onClick={() => void disable(true)}
                >
                  {t("serverCollections.retire")}
                </Button>
              </div>
              <p className="text-meta">{t("serverCollections.retireHint")}</p>
            </div>
          )}
          <fieldset disabled={busy || !!held} className="space-y-3">
            <FormField label={t("serverCollections.domain")} htmlFor={`${id}-domain`}>
              <SelectInput
                id={`${id}-domain`}
                disabled={!!selected}
                value={draft.domain}
                onChange={(event) => {
                  setOffset(0);
                  edit({
                    domain: event.target.value === "series" ? "series" : "movie",
                    sourceId: "",
                  });
                }}
              >
                <option value="movie">{t("collectionsPage.movies")}</option>
                <option value="series">{t("collectionsPage.tvSeries")}</option>
              </SelectInput>
            </FormField>
            <FormField label={t("serverCollections.sourceKind")} htmlFor={`${id}-kind`}>
              <SelectInput
                id={`${id}-kind`}
                value={draft.sourceKind}
                onChange={(event) =>
                  edit({
                    sourceKind: event.target.value === "tag" ? "tag" : "collection",
                    sourceId: "",
                  })
                }
              >
                <option value="collection">{t("serverCollections.collection")}</option>
                <option value="tag">{t("serverCollections.tag")}</option>
              </SelectInput>
            </FormField>
            {draft.sourceKind === "collection" && (
              <>
                <FormField label={t("serverCollections.search")} htmlFor={`${id}-search`}>
                  <TextInput
                    id={`${id}-search`}
                    value={search}
                    maxLength={200}
                    onChange={(event) => setSearch(event.target.value)}
                  />
                </FormField>
                <Button
                  onClick={() => {
                    setOffset(0);
                    setQueryText(search);
                  }}
                >
                  {t("serverCollections.search")}
                </Button>
                {sources.isError && (
                  <QueryErrorState error={sources.error} onRetry={() => void sources.refetch()} />
                )}
              </>
            )}
            {draft.sourceKind === "tag" && tags.isError && (
              <QueryErrorState error={tags.error} onRetry={() => void tags.refetch()} />
            )}
            <FormField label={t("serverCollections.source")} htmlFor={`${id}-source`}>
              <SelectInput
                id={`${id}-source`}
                value={draft.sourceId}
                disabled={draft.sourceKind === "collection" ? !sources.isSuccess : !tags.isSuccess}
                onChange={(event) => edit({ sourceId: event.target.value })}
              >
                <option value="">{t("serverCollections.choose")}</option>
                {draft.sourceId && (
                  <option value={draft.sourceId}>{t("serverCollections.currentSource")}</option>
                )}
                {draft.sourceKind === "collection" &&
                  sources.isSuccess &&
                  sources.data.collections
                    .filter(
                      (row) =>
                        row.domain === draft.domain &&
                        !row.deletedAt &&
                        row.identityId !== draft.sourceId
                    )
                    .map((row) => (
                      <option key={row.identityId} value={row.identityId}>
                        {row.title}
                      </option>
                    ))}
                {draft.sourceKind === "tag" &&
                  tags.isSuccess &&
                  tags.data.catalog
                    .filter((row) => String(row.id) !== draft.sourceId)
                    .map((row) => (
                      <option key={row.id} value={String(row.id)}>
                        {row.label}
                      </option>
                    ))}
              </SelectInput>
            </FormField>
            {draft.sourceKind === "collection" && sources.isSuccess && (
              <div className="flex flex-wrap gap-2">
                <Button
                  disabled={offset === 0}
                  onClick={() => setOffset(Math.max(0, offset - 100))}
                >
                  {t("serverCollections.previous")}
                </Button>
                <Button
                  disabled={offset + sources.data.collections.length >= sources.data.total}
                  onClick={() => setOffset(offset + 100)}
                >
                  {t("serverCollections.next")}
                </Button>
              </div>
            )}
            {draft.sourceKind === "tag" && tags.data?.catalogTruncated && (
              <p>{t("serverCollections.moreSources")}</p>
            )}
            <Button disabled={libraries.isFetching} onClick={() => void libraries.refetch()}>
              {t("serverCollections.readLibraries")}
            </Button>
            {libraries.isError && (
              <QueryErrorState error={libraries.error} onRetry={() => void libraries.refetch()} />
            )}
            <FormField label={t("serverCollections.library")} htmlFor={`${id}-library`}>
              <SelectInput
                id={`${id}-library`}
                disabled={!!selected}
                value={draft.libraryId}
                onChange={(event) => edit({ libraryId: event.target.value })}
              >
                <option value="">{t("serverCollections.choose")}</option>
                {draft.libraryId &&
                  !libraries.data?.libraries.some((row) => row.id === draft.libraryId) && (
                    <option value={draft.libraryId}>{t("serverCollections.currentLibrary")}</option>
                  )}
                {libraries.isSuccess &&
                  libraries.data.libraries.map((row) => (
                    <option key={row.id} value={row.id}>
                      {row.name}
                    </option>
                  ))}
              </SelectInput>
            </FormField>
            <Toggle
              id={`${id}-auto`}
              label={t("serverCollections.auto")}
              checked={draft.autoEnabled}
              onChange={(autoEnabled) => edit({ autoEnabled })}
            />
            <p className="text-meta text-ink-3">{t("serverCollections.autoHint")}</p>
            <Button
              disabled={!known || !!held || busy || !draft.sourceId || !draft.libraryId}
              onClick={() => void preview()}
            >
              {reading ? t("common.loading") : t("serverCollections.preview")}
            </Button>
          </fieldset>
          {view && <MediaServerCollectionReview value={view} />}{" "}
          {expired && (
            <p role="status" className="text-warning">
              {t("serverCollections.expired")}
            </p>
          )}
          {error !== null && <QueryErrorState error={error} />}
          {(write.uncertain || stopWrite.uncertain) && (
            <p role="alert" className="text-warning">
              {t("settingsPanels.uncertain")}
            </p>
          )}
          {!mode.mutationsAllowed && <p className="text-meta">{t("serverCollections.mode")}</p>}
          <DirtyFormActions
            dirty={dirty}
            busy={busy}
            label={t("serverCollections.title")}
            cancel={dirty}
            onCancel={() => {
              setDirty(false);
              choose(selected, true);
            }}
          >
            <Button
              disabled={
                !ready() ||
                busy ||
                !!held ||
                !token.current ||
                expired ||
                write.uncertain ||
                view?.status !== "ready"
              }
              onClick={() => void submit()}
            >
              {t("serverCollections.publish")}
            </Button>
          </DirtyFormActions>
          <Button
            disabled={list.isFetching || busy || !current()}
            onClick={() => {
              clear();
              void list.refetch();
              if (selected) void status.refetch();
            }}
          >
            {t("serverCollections.readStatus")}
          </Button>
        </>
      )}
      {job && current() && (
        <JobFeedback
          jobId={job}
          label={t("serverCollections.publish")}
          refreshKey="server-collections"
          secondRefreshKey="server-collection-status"
        />
      )}
    </div>
  );
}
