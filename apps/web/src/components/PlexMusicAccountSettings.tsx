import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { readPlexMusicAccount, type PlexMusicAccount } from "../lib/music-playlists.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { revalidateSessionAfterReadRefusal } from "../lib/query-client.js";
import { t } from "../i18n/messages.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { Button, FormField, QueryErrorState, TextInput } from "./ui/index.js";

export function PlexMusicAccountSettings({
  integrationId,
  disabled,
  onProtectedChange,
}: {
  integrationId: string;
  disabled: boolean;
  onProtectedChange: (value: boolean) => void;
}) {
  const [open, setOpen] = useState(false),
    session = useSession(),
    scope = mixedReadScope(session.data);
  if (!scope || session.data?.user.role !== "admin") return null;
  return (
    <details
      className="mt-3 border-t border-rule pt-3"
      onToggle={(event) => {
        if (event.currentTarget.open) setOpen(true);
      }}
    >
      <summary className="min-h-11 cursor-pointer text-ui font-medium">
        {t("plexMusicAccount.title")}
      </summary>
      {open && (
        <PlexAccountEditor
          key={JSON.stringify([integrationId, ...scope])}
          integrationId={integrationId}
          scope={scope}
          disabled={disabled}
          onProtectedChange={onProtectedChange}
        />
      )}
    </details>
  );
}
function PlexAccountEditor({
  integrationId,
  scope,
  disabled,
  onProtectedChange,
}: {
  integrationId: string;
  scope: readonly [string, boolean];
  disabled: boolean;
  onProtectedChange: (value: boolean) => void;
}) {
  const qc = useQueryClient(),
    id = useId(),
    mode = useObserveMode(),
    write = useSettingsWrite(`plex-music-account:${integrationId}`),
    pending = useRef<{ expectedRevision: string; accountId: string | null } | null>(null);
  const key = ["plex-music-account", integrationId, ...scope],
    current = () =>
      isCurrentMixedReadScope(qc, scope) &&
      qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin" &&
      qc.getQueryState(["session"])?.fetchStatus === "idle" &&
      !qc.getQueryState(["session"])?.isInvalidated;
  const query = useQuery({
    queryKey: key,
    enabled: current(),
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error();
      const value = readPlexMusicAccount(
        await api<unknown>(`/integrations/${integrationId}/music-account`, { signal })
      );
      if (!current() || !value) throw new Error();
      return value;
    },
  });
  const [draft, setDraft] = useState<string | null>(null),
    [baseline, setBaseline] = useState<PlexMusicAccount | null>(null),
    [proposal, setProposal] = useState<PlexMusicAccount | null>(null),
    [conflict, setConflict] = useState(false);
  const known =
      current() && query.isSuccess && !query.isFetching && !qc.getQueryState(key)?.isInvalidated,
    value = draft ?? baseline?.accountId ?? query.data?.accountId ?? "",
    saved = baseline ?? (known ? query.data : null),
    dirty = saved !== null && value !== (saved?.accountId ?? ""),
    valid = value === "" || /^[1-9]\d{0,15}$/.test(value);
  const ready = () =>
    current() &&
    !disabled &&
    mode.mutationsAllowed &&
    write.readReady &&
    qc.getQueryState(key)?.status === "success" &&
    !qc.getQueryState(key)?.isInvalidated &&
    qc.getQueryState(key)?.fetchStatus === "idle";
  const preview = useMutation({
    mutationFn: async () => {
      const revision = qc.getQueryData<PlexMusicAccount>(key)?.revision;
      if (!known || !revision || !current()) throw new Error();
      const value = readPlexMusicAccount(
        await api<unknown>(`/integrations/${integrationId}/music-account/preview`, {
          method: "POST",
          body: JSON.stringify({ expectedRevision: revision }),
        })
      );
      if (!current() || !value || value.revision !== revision) throw new Error();
      return value;
    },
    onSuccess: setProposal,
    onError: (error) => revalidateSessionAfterReadRefusal(qc, error, key),
  });
  const save = useMutation({
    mutationFn: async () => {
      const request = pending.current;
      pending.current = null;
      if (
        !request ||
        !ready() ||
        qc.getQueryData<PlexMusicAccount>(key)?.revision !== request.expectedRevision
      )
        throw new Error();
      return write.request(
        `/integrations/${integrationId}/music-account`,
        { method: "PUT", body: JSON.stringify(request) },
        (value): value is { ok: true; revision: string } =>
          !!value &&
          typeof value === "object" &&
          "ok" in value &&
          value.ok === true &&
          "revision" in value &&
          typeof value.revision === "string" &&
          /^[a-f0-9]{64}$/.test(value.revision) &&
          value.revision !== request.expectedRevision
      );
    },
    onSuccess: () => {
      if (!current()) return;
      setDraft(null);
      setBaseline(null);
      setProposal(null);
      setConflict(false);
      void qc.invalidateQueries({ queryKey: key, exact: true });
      void qc.invalidateQueries({ queryKey: ["integrations"] });
      void qc.invalidateQueries({ queryKey: ["music-count"] });
    },
    onError: (error) => {
      setConflict(error instanceof ApiRequestError && error.status === 409);
      revalidateSessionAfterReadRefusal(qc, error, key);
      void qc.invalidateQueries({ queryKey: key, exact: true });
    },
  });
  const busy = save.isPending || write.pending || write.uncertain || preview.isPending;
  useEffect(() => {
    onProtectedChange(dirty || busy);
  }, [dirty, busy, onProtectedChange]);
  useEffect(() => () => onProtectedChange(false), [onProtectedChange]);
  return (
    <form
      className="space-y-3 pt-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (
          !ready() ||
          !known ||
          !saved ||
          !dirty ||
          !valid ||
          busy ||
          conflict ||
          saved.revision !== query.data?.revision
        )
          return;
        pending.current = { expectedRevision: saved.revision, accountId: value || null };
        save.mutate();
      }}
    >
      <p className="text-meta text-ink-3">{t("plexMusicAccount.scope")}</p>
      {query.isFetching && <p role="status">{t("common.loading")}</p>}
      {query.isError && (
        <QueryErrorState error={query.error} onRetry={() => void query.refetch()} />
      )}
      <FormField
        htmlFor={`${id}-account`}
        label={t("plexMusicAccount.account")}
        hint={t("plexMusicAccount.hint")}
      >
        <TextInput
          id={`${id}-account`}
          inputMode="numeric"
          value={value}
          disabled={!known || busy || disabled}
          onChange={(event) => {
            if (!baseline && known && query.data) setBaseline(query.data);
            setDraft(event.target.value);
          }}
        />
      </FormField>
      <Button
        variant="secondary"
        disabled={!known || busy || disabled}
        onClick={() => {
          setProposal(null);
          preview.mutate();
        }}
      >
        {t(preview.isPending ? "plexMusicAccount.reading" : "plexMusicAccount.preview")}
      </Button>
      {proposal && known && proposal.revision === query.data?.revision && (
        <div className="space-y-1 text-meta">
          <p>
            {t("plexMusicAccount.reported")}{" "}
            <span className="tabular-nums">{proposal.accountId ?? t("plexMusicAccount.unknown")}</span>
          </p>
          {proposal.accountId && (
            <Button
              variant="ghost"
              disabled={busy || disabled}
              onClick={() => {
                if (!baseline && query.data) setBaseline(query.data);
                setDraft(proposal.accountId);
              }}
            >
              {t("plexMusicAccount.use")}
            </Button>
          )}
        </div>
      )}
      {preview.isError && <QueryErrorState error={preview.error} />}
      {save.isError && <QueryErrorState error={save.error} />}
      {conflict && (
        <p role="alert" className="text-meta text-warning">
          {t("plexMusicAccount.conflict")}
        </p>
      )}
      {conflict && (
        <Button
          variant="secondary"
          disabled={!known || busy}
          onClick={() => {
            if (!query.data || !current()) return;
            setBaseline(query.data);
            setConflict(false);
            setProposal(null);
            save.reset();
          }}
        >
          {t("plexMusicAccount.rebase")}
        </Button>
      )}
      <DirtyFormActions
        dirty={dirty}
        busy={busy}
        onCancel={() => {
          if (busy) return;
          setDraft(null);
          setBaseline(null);
          setConflict(false);
          setProposal(null);
          save.reset();
          void query.refetch();
        }}
      >
        <Button
          type="submit"
          disabled={!known || !dirty || !valid || !ready() || busy || conflict}
          title={mode.mutationsAllowed ? undefined : t("plexMusicAccount.modeBlocked")}
        >
          {t(save.isPending ? "plexMusicAccount.saving" : "plexMusicAccount.save")}
        </Button>
      </DirtyFormActions>
    </form>
  );
}
