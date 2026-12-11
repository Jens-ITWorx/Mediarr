import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import {
  normalizedIndexerWebsite,
  readIndexerWebsite,
  isIndexerWebsiteSaved,
  type IndexerWebsite,
} from "../lib/indexer-favicon.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { confirmAction } from "./ConfirmHost.js";
import { Button, FormField, QueryErrorState, TextInput } from "./ui/index.js";
export function IndexerWebsiteSettings({
  indexerId,
  parentReady,
  onSaved,
  onProtectedChange,
}: {
  indexerId: string;
  parentReady: () => boolean;
  onSaved: () => void;
  onProtectedChange: (value: boolean) => void;
}) {
  const session = useSession(),
    scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return (
    <CurrentIndexerWebsite
      key={JSON.stringify([indexerId, ...scope])}
      indexerId={indexerId}
      scope={scope}
      parentReady={parentReady}
      onSaved={onSaved}
      onProtectedChange={onProtectedChange}
    />
  );
}
function CurrentIndexerWebsite({
  indexerId,
  scope,
  parentReady,
  onSaved,
  onProtectedChange,
}: {
  indexerId: string;
  scope: readonly [string, boolean];
  parentReady: () => boolean;
  onSaved: () => void;
  onProtectedChange: (value: boolean) => void;
}) {
  const qc = useQueryClient(),
    id = useId(),
    mode = useObserveMode(),
    write = useSettingsWrite("indexer-website"),
    parent = useRef(parentReady),
    pending = useRef<{ websiteOrigin: string | null; expectedRevision: string } | null>(null),
    lock = useRef(false);
  parent.current = parentReady;
  const current = () =>
    parent.current() &&
    isCurrentMixedReadScope(qc, scope) &&
    qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin" &&
    qc.getQueryState(["session"])?.fetchStatus === "idle" &&
    !qc.getQueryState(["session"])?.isInvalidated;
  const queryKey = ["indexer-website", indexerId, ...scope];
  const query = useQuery({
    queryKey,
    enabled: current(),
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const value = readIndexerWebsite(
        await api<unknown>(`/indexers/${encodeURIComponent(indexerId)}/website`, { signal })
      );
      signal.throwIfAborted();
      if (!current() || !value) throw new Error();
      return value;
    },
  });
  const [draft, setDraft] = useState<string | null>(null),
    [baseline, setBaseline] = useState<IndexerWebsite | null>(null),
    [conflict, setConflict] = useState(false);
  const known =
    current() && query.isSuccess && !query.isFetching && !qc.getQueryState(queryKey)?.isInvalidated;
  const value = draft ?? baseline?.websiteOrigin ?? query.data?.websiteOrigin ?? "",
    saved = baseline ?? (known ? query.data : null),
    dirty = saved !== null && value !== (saved?.websiteOrigin ?? ""),
    origin = value.trim() ? normalizedIndexerWebsite(value.trim()) : null,
    valid = !value.trim() || origin !== null;
  const requestReady = () => {
    const state = qc.getQueryState(queryKey);
    return (
      current() &&
      state?.status === "success" &&
      state.fetchStatus === "idle" &&
      !state.isInvalidated &&
      mode.mutationsAllowed &&
      write.readReady
    );
  };
  const save = useMutation({
    mutationFn: async () => {
      const request = pending.current;
      pending.current = null;
      if (
        !request ||
        !requestReady() ||
        qc.getQueryData<IndexerWebsite>(queryKey)?.revision !== request.expectedRevision
      )
        throw new Error();
      return write.request(
        `/indexers/${encodeURIComponent(indexerId)}/website`,
        { method: "PUT", body: JSON.stringify(request) },
        (input): input is IndexerWebsite =>
          isIndexerWebsiteSaved(input, request.expectedRevision, request.websiteOrigin)
      );
    },
    onSuccess: (result) => {
      if (!current()) return;
      qc.setQueryData(queryKey, result);
      setDraft(null);
      setBaseline(null);
      setConflict(false);
      onSaved();
    },
    onError: (error) => {
      setConflict(error instanceof ApiRequestError && error.status === 409);
      void qc.invalidateQueries({ queryKey, exact: true });
    },
    onSettled: () => {
      lock.current = false;
    },
  });
  const busy = save.isPending || write.pending || write.uncertain;
  useEffect(() => {
    onProtectedChange(dirty || busy);
  }, [dirty, busy, onProtectedChange]);
  useEffect(() => () => onProtectedChange(false), [onProtectedChange]);
  async function reload() {
    if (busy || lock.current) return;
    if (
      dirty &&
      !(await confirmAction(t("settings.form.discardConfirm"), {
        confirmLabel: t("ux.confirm.discard"),
      }))
    )
      return;
    const fresh = await query.refetch();
    if (!fresh.isSuccess || !current()) return;
    setDraft(null);
    setBaseline(null);
    setConflict(false);
    save.reset();
  }
  useEffect(() => {
    if (!current()) pending.current = null;
  });
  return (
    <form
      className="mt-4 space-y-3 border-t border-rule pt-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (
          lock.current ||
          busy ||
          !known ||
          !dirty ||
          !valid ||
          !saved ||
          !requestReady() ||
          saved.revision !== query.data?.revision ||
          conflict
        )
          return;
        pending.current = { websiteOrigin: origin, expectedRevision: saved.revision };
        lock.current = true;
        save.mutate();
      }}
    >
      <h4 className="text-ui font-medium">{t("indexerWebsite.title")}</h4>
      <p className="text-meta text-ink-3">{t("indexerWebsite.scope")}</p>
      {query.isFetching && <p role="status">{t("common.loading")}</p>}
      {query.isError && (
        <QueryErrorState error={null} code="INDEXER-WEBSITE" onRetry={() => void query.refetch()} />
      )}
      {known && query.data && (
        <p className="text-meta text-ink-3">{t(`indexerWebsite.source.${query.data.source}`)}</p>
      )}
      <FormField
        htmlFor={`${id}-origin`}
        label={t("indexerWebsite.origin")}
        hint={t("indexerWebsite.clear")}
      >
        <TextInput
          id={`${id}-origin`}
          value={known ? value : (draft ?? "")}
          type="url"
          maxLength={2048}
          autoComplete="off"
          disabled={busy || !known || !mode.mutationsAllowed || !write.readReady}
          onChange={(event) => {
            if (!known || busy) return;
            setBaseline((previous) => previous ?? query.data ?? null);
            setDraft(event.target.value);
            save.reset();
          }}
        />
      </FormField>
      {dirty && !valid && (
        <p role="status" className="text-warning">
          {t("indexerWebsite.invalid")}
        </p>
      )}
      {(conflict || (baseline && query.data?.revision !== baseline.revision)) && (
        <p role="alert" className="text-warning">
          {t("indexerWebsite.changed")}
        </p>
      )}
      {save.isError && !conflict && (
        <p role="alert" className="text-danger">
          {t(write.uncertain ? "settingsPanels.uncertain" : "indexerWebsite.failed")}
        </p>
      )}
      {save.isSuccess && <p role="status">{t("indexerWebsite.saved")}</p>}
      {!mode.mutationsAllowed && (
        <p className="text-meta text-warning">{t("indexerWebsite.modeBlocked")}</p>
      )}
      <DirtyFormActions
        dirty={dirty}
        busy={busy}
        label={t("indexerWebsite.title")}
        revision={value}
        onCancel={() => void reload()}
        className="flex flex-wrap gap-3"
      >
        <Button
          type="submit"
          disabled={
            busy ||
            !known ||
            !dirty ||
            !valid ||
            !requestReady() ||
            conflict ||
            (baseline !== null && baseline.revision !== query.data?.revision)
          }
        >
          {t(save.isPending ? "settings.form.saving" : "indexerWebsite.save")}
        </Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={() => void reload()}>
          {t("indexerWebsite.reload")}
        </Button>
      </DirtyFormActions>
    </form>
  );
}
