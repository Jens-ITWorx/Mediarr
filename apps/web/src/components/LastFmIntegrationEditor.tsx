import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { ApiRequestError } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import {
  buildLastFmConfiguration,
  lastFmDraft,
  type LastFmDraft,
  type LastFmConfigurationPayload,
  type LastFmRow,
} from "../lib/listening-gaps.js";
import { isReadingConfigurationAck } from "../lib/reading-configuration.js";
import { t } from "../i18n/messages.js";
import { confirmAction } from "./ConfirmHost.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";
import { Button, FormField, QueryErrorState, SecretInput, TextInput, Toggle } from "./ui/index.js";
type Props = {
  row?: LastFmRow;
  effectsDisabled: boolean;
  disabledReason: string;
  onDone?: () => void;
  onProtectedChange?: (protectedState: boolean) => void;
};
export function LastFmIntegrationEditor(props: Props) {
  const session = useSession(),
    scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return (
    <ScopedLastFmEditor
      key={JSON.stringify([props.row?.id ?? null, ...scope])}
      {...props}
      scope={scope}
    />
  );
}
function ScopedLastFmEditor({
  row,
  effectsDisabled,
  disabledReason,
  onDone,
  onProtectedChange,
  scope,
}: Props & { scope: readonly [string, boolean] }) {
  const qc = useQueryClient(),
    base = useId(),
    mode = useObserveMode(),
    write = useSettingsWrite("lastfm-configuration");
  const initial = lastFmDraft(row),
    [draft, setDraft] = useState<LastFmDraft | null>(() => initial),
    [revision, setRevision] = useState<string | null>(row ? (row.revision ?? "") : null),
    [baseline, setBaseline] = useState(() => JSON.stringify(initial)),
    [version, setVersion] = useState(0),
    [conflict, setConflict] = useState(false);
  const pending = useRef<LastFmConfigurationPayload | null>(null),
    lock = useRef(false),
    live = useRef(false);
  const current = () =>
    isCurrentMixedReadScope(qc, scope) &&
    qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin" &&
    qc.getQueryState(["session"])?.fetchStatus === "idle" &&
    !qc.getQueryState(["session"])?.isInvalidated;
  const currentRow = () =>
    qc
      .getQueryData<{ integrations: LastFmRow[] }>(["integrations"])
      ?.integrations.find((value) => value.id === row?.id && value.kind === "lastfm");
  const listReady = () => {
    const state = qc.getQueryState(["integrations"]);
    return (
      current() &&
      state?.status === "success" &&
      state.fetchStatus === "idle" &&
      !state.isInvalidated
    );
  };
  const rowReady = !row || currentRow()?.revision === row.revision;
  const credentialPresent =
    typeof row?.settings.apiKey === "string" && row.settings.apiKey.length > 0;
  const payload = draft ? buildLastFmConfiguration(draft, revision, credentialPresent) : null;
  const save = useMutation({
    mutationFn: async () => {
      const request = pending.current;
      pending.current = null;
      if (
        !request ||
        !current() ||
        !listReady() ||
        !live.current ||
        (row && (!request.expectedRevision || currentRow()?.revision !== request.expectedRevision))
      )
        throw new Error();
      return write.request(
        row ? `/integrations/${encodeURIComponent(row.id)}` : "/integrations",
        {
          method: row ? "PUT" : "POST",
          body: JSON.stringify(row ? request : { kind: "lastfm", ...request }),
        },
        (value): value is { id?: string; ok?: true; revision: string } =>
          isReadingConfigurationAck(value, row?.id ?? null)
      );
    },
    onSuccess: async () => {
      if (row) {
        setDraft(null);
        onDone?.();
      } else {
        const next = lastFmDraft();
        setDraft(next);
        setBaseline(JSON.stringify(next));
        setRevision(null);
        setVersion((value) => value + 1);
      }
      setConflict(false);
      await qc.invalidateQueries({ queryKey: ["integrations"] });
      void qc.invalidateQueries({ queryKey: ["listening-gap-connections"] });
    },
    onError: (error) => {
      if (current()) {
        setConflict(error instanceof ApiRequestError && error.status === 409);
        void qc.invalidateQueries({ queryKey: ["integrations"] });
      }
    },
    onSettled: () => {
      lock.current = false;
    },
  });
  const busy = save.isPending || write.pending || write.uncertain,
    dirty = draft !== null && JSON.stringify(draft) !== baseline;
  const ready = listReady() && rowReady && initial !== null;
  const stale = !!row && revision !== row.revision;
  live.current = !effectsDisabled && mode.mutationsAllowed && write.readReady;
  useEffect(() => {
    onProtectedChange?.(dirty || busy);
  }, [dirty, busy, onProtectedChange]);
  useEffect(() => () => onProtectedChange?.(false), [onProtectedChange]);
  function change(patch: Partial<LastFmDraft>) {
    if (!draft || busy || !ready) return;
    setDraft({ ...draft, ...patch });
    setVersion((value) => value + 1);
    setConflict(false);
    save.reset();
  }
  async function discard(close: boolean) {
    if (busy || lock.current) return;
    if (
      dirty &&
      !(await confirmAction(t("settings.form.discardConfirm"), {
        confirmLabel: t("ux.confirm.discard"),
      }))
    )
      return;
    if (close && onDone) {
      setDraft(null);
      onDone();
      return;
    }
    if (row) {
      await qc.refetchQueries({ queryKey: ["integrations"], exact: true });
      if (!listReady()) return;
      const value = currentRow(),
        next = value ? lastFmDraft(value) : null;
      if (!next) return;
      setDraft(next);
      setBaseline(JSON.stringify(next));
      setRevision(value?.revision ?? "");
    } else {
      const next = lastFmDraft();
      setDraft(next);
      setBaseline(JSON.stringify(next));
      setRevision(null);
    }
    setVersion((value) => value + 1);
    setConflict(false);
    save.reset();
  }
  const blocked = busy || !ready || !live.current;
  return (
    <form
      className="grid gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (blocked || !dirty || !payload || stale || lock.current) return;
        pending.current = payload;
        lock.current = true;
        save.mutate();
      }}
    >
      <p className="text-meta text-ink-2">{t("lastFmConfig.bootstrap")}</p>
      <p className="text-meta text-ink-3">{t("lastFmConfig.household")}</p>
      {!initial && <QueryErrorState error={null} code="READING-CONFIGURATION" />}
      {draft && initial && (
        <>
          <fieldset disabled={blocked} className="grid gap-3 sm:grid-cols-2">
            <legend className="sr-only">{t("lastFmConfig.title")}</legend>
            <FormField htmlFor={`${base}-name`} label={t("integrationsPage.name")}>
              <TextInput
                id={`${base}-name`}
                value={draft.name}
                maxLength={80}
                onChange={(event) => change({ name: event.target.value })}
              />
            </FormField>
            <FormField htmlFor={`${base}-username`} label={t("lastFmConfig.username")}>
              <TextInput
                id={`${base}-username`}
                value={draft.username}
                maxLength={64}
                autoComplete="off"
                onChange={(event) => change({ username: event.target.value })}
              />
            </FormField>
            <FormField
              htmlFor={`${base}-key`}
              label={t("integrationsPage.apiKey")}
              hint={t(row ? "lastFmConfig.keepKey" : "lastFmConfig.keyRequired")}
            >
              <SecretInput
                id={`${base}-key`}
                value={draft.apiKey}
                autoComplete="off"
                onChange={(event) => change({ apiKey: event.target.value })}
              />
            </FormField>
            <Toggle
              id={`${base}-enabled`}
              label={t("integrationsPage.enabled")}
              checked={draft.enabled}
              onChange={(enabled) => change({ enabled })}
            />
          </fieldset>
          {dirty && !payload && (
            <p role="status" className="text-meta text-warning">
              {t("lastFmConfig.invalid")}
            </p>
          )}
        </>
      )}
      {effectsDisabled && <p className="text-meta text-warning">{disabledReason}</p>}
      {(stale || conflict) && (
        <p role="alert" className="text-meta text-warning">
          {t("lastFmConfig.changed")}
        </p>
      )}
      {save.isError && !conflict && (
        <p role="alert" className="text-meta text-danger">
          {t(write.uncertain ? "settingsPanels.uncertain" : "lastFmConfig.failed")}
        </p>
      )}
      <DirtyFormActions
        dirty={dirty}
        busy={busy}
        revision={version}
        label={"Last.fm"}
        onCancel={() => void discard(false)}
        className="flex flex-wrap gap-3"
      >
        <Button type="submit" disabled={blocked || !dirty || !payload || stale}>
          {t(
            save.isPending ? "settings.form.saving" : row ? "lastFmConfig.save" : "lastFmConfig.add"
          )}
        </Button>
        {row && (
          <Button
            type="button"
            variant="ghost"
            disabled={busy || !listReady()}
            onClick={() => void discard(false)}
          >
            {t("lastFmConfig.reload")}
          </Button>
        )}
        {onDone && (
          <Button type="button" variant="ghost" disabled={busy} onClick={() => void discard(true)}>
            {t("settings.form.cancel")}
          </Button>
        )}
      </DirtyFormActions>
      {save.isSuccess && !row && (
        <p role="status" className="text-meta text-ink-2">
          {t("lastFmConfig.created")}
        </p>
      )}
    </form>
  );
}
