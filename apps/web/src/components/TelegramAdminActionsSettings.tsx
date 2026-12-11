import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiRequestError } from "../lib/api.js";
import { useSettingsClientRead } from "../lib/settings-client-read.js";
import { useObserveMode, useRuntimeMode } from "../lib/observe-mode.js";
import { revalidateSessionAfterReadRefusal } from "../lib/query-client.js";
import {
  readTelegramAdminSettings,
  telegramAdminRequest,
  isTelegramAdminAck,
  type TelegramAdminSettings,
} from "../lib/telegram-admin-actions.js";
import { t } from "../i18n/messages.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";
import { confirmAction } from "./ConfirmHost.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { JobFeedback } from "./JobFeedback.js";
import { Button, FormField, QueryErrorState, TextInput, Toggle } from "./ui/index.js";

export function TelegramAdminActionsSettings(props: {
  targetId: string;
  targetEnabled: boolean;
  parentReady: () => boolean;
  onProtectedChange: (value: boolean) => void;
}) {
  const read = useSettingsClientRead(),
    [opened, setOpened] = useState(false);
  if (!read.allowed) return null;
  return (
    <details
      className="my-3 rounded-control border border-rule p-3"
      onToggle={(event) => {
        if (event.currentTarget.open) setOpened(true);
      }}
    >
      <summary className="min-h-11 cursor-pointer text-ui font-semibold">
        {t("telegramAdmin.title")}
      </summary>
      {opened && <Editor key={JSON.stringify([props.targetId, read.scope])} {...props} />}
    </details>
  );
}
function Editor({
  targetId,
  targetEnabled,
  parentReady,
  onProtectedChange,
}: {
  targetId: string;
  targetEnabled: boolean;
  parentReady: () => boolean;
  onProtectedChange: (value: boolean) => void;
}) {
  const read = useSettingsClientRead(),
    qc = useQueryClient(),
    mode = useObserveMode(),
    runtime = useRuntimeMode(),
    write = useSettingsWrite(`telegram-admin-${targetId}`),
    id = useId();
  const live = useRef({ parentReady, allowed: false }),
    alive = useRef(true),
    lock = useRef(false),
    pending = useRef<ReturnType<typeof telegramAdminRequest>>(null);
  live.current = {
    parentReady,
    allowed: mode.mutationsAllowed && runtime.normal && write.readReady,
  };
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      pending.current = null;
    };
  }, []);
  const key = ["telegram-admin-actions", targetId, ...(read.scope ?? [])],
    path = `/notifications/targets/${targetId}/telegram-admin-actions`;
  const current = () =>
    alive.current &&
    read.current() &&
    live.current.parentReady() &&
    qc.getQueryState(["session"])?.fetchStatus === "idle" &&
    !qc.getQueryState(["session"])?.isInvalidated;
  const [job, setJob] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const jobState = useQuery<{ status: string }>({
    queryKey: ["job-feedback", job],
    enabled: false,
  });
  const working =
    !!job &&
    !jobState.isError &&
    (!jobState.data || ["queued", "running"].includes(jobState.data.status));
  const query = useQuery({
    queryKey: key,
    enabled: current(),
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const value = readTelegramAdminSettings(await read.read<unknown>(path, signal), targetId);
      if (!value || !current()) throw new Error();
      return value;
    },
    refetchInterval: (q) => (working && q.state.status !== "error" ? 2000 : false),
  });
  const [baseline, setBaseline] = useState<TelegramAdminSettings | null>(null),
    [draft, setDraft] = useState<{ enabled: boolean; userId: string } | null>(null),
    [conflict, setConflict] = useState(false),
    [savedNotice, setSavedNotice] = useState(false);
  const known = current() && query.isSuccess && !qc.getQueryState(key)?.isInvalidated,
    saved = baseline ?? (known ? query.data : null);
  const values =
    draft ??
    (saved
      ? {
          enabled: saved.enabled,
          userId: saved.ownedByCurrentActor ? (saved.telegramUserId ?? "") : "",
        }
      : null);
  const foreign = saved?.enabled === true && !saved.ownedByCurrentActor;
  const dirty =
    !!draft &&
    !!saved &&
    (draft.enabled !== saved.enabled ||
      draft.userId !== (saved.ownedByCurrentActor ? (saved.telegramUserId ?? "") : ""));
  const ready = () =>
    current() &&
    live.current.allowed &&
    qc.getQueryState(key)?.status === "success" &&
    !qc.getQueryState(key)?.isInvalidated;
  const save = useMutation({
    mutationFn: async () => {
      const body = pending.current;
      pending.current = null;
      if (
        !body ||
        !ready() ||
        qc.getQueryData<TelegramAdminSettings>(key)?.revision !== body.expectedRevision
      )
        throw new Error();
      return write.request(
        path,
        { method: "PUT", body: JSON.stringify(body) },
        (input): input is { targetId: string; jobId: string | null; enabled: boolean } =>
          isTelegramAdminAck(input, targetId, body.enabled)
      );
    },
    onSuccess: (value) => {
      if (!current()) return;
      setBaseline(null);
      setDraft(null);
      setConflict(false);
      setSavedNotice(true);
      setJob(value.jobId);
      void qc.invalidateQueries({ queryKey: key, exact: true });
    },
    onError: (error) => {
      setConflict(error instanceof ApiRequestError && error.status === 409);
      revalidateSessionAfterReadRefusal(qc, error, key);
      void qc.invalidateQueries({ queryKey: key, exact: true });
    },
    onSettled: () => {
      lock.current = false;
    },
  });
  const busy = confirming || save.isPending || write.pending;
  useEffect(() => {
    onProtectedChange(dirty || busy || write.uncertain);
    return () => onProtectedChange(false);
  }, [dirty, busy, write.uncertain, onProtectedChange]);
  const change = (patch: Partial<{ enabled: boolean; userId: string }>) => {
    if (!saved || !values || foreign || busy) return;
    if (!baseline) setBaseline(saved);
    setDraft({ ...values, ...patch });
    setSavedNotice(false);
  };
  const request =
    saved && values ? telegramAdminRequest(saved, values.enabled, values.userId) : null;
  const canSave =
    known &&
    ready() &&
    !!request &&
    !foreign &&
    !busy &&
    !write.uncertain &&
    !working &&
    (!values?.enabled || targetEnabled) &&
    saved?.revision === query.data?.revision;
  async function submit() {
    if (!canSave || !request || lock.current) return;
    lock.current = true;
    setConfirming(true);
    if (!(await confirmAction(t("telegramAdmin.confirm")))) {
      lock.current = false;
      setConfirming(false);
      return;
    }
    if (
      !ready() ||
      !alive.current ||
      qc.getQueryData<TelegramAdminSettings>(key)?.revision !== request.expectedRevision
    ) {
      lock.current = false;
      setConfirming(false);
      return;
    }
    setConfirming(false);
    pending.current = request;
    save.mutate();
  }
  return (
    <div className="space-y-3 pt-3">
      <p className="text-meta text-ink-2">{t("telegramAdmin.scope")}</p>
      <p className="text-meta text-ink-3">{t("telegramAdmin.requirements")}</p>
      {query.isPending && <p role="status">{t("common.loading")}</p>}
      {query.isError && (
        <QueryErrorState error={query.error} onRetry={() => void query.refetch()} />
      )}
      {known && query.data && (
        <>
          <p className="text-meta" role="status">
            {t("telegramAdmin.state")}: {t(`telegramAdmin.state.${query.data.webhookState}`)}
          </p>
          {query.data.webhookUrl && (
            <p className="break-all font-normal text-meta">{query.data.webhookUrl}</p>
          )}
          {query.data.chatId && (
            <p className="text-meta">
              {t("telegramAdmin.chat")}: {query.data.chatId}
            </p>
          )}
          {foreign && (
            <p role="status" className="text-warning">
              {t("telegramAdmin.otherOwner")}
            </p>
          )}
        </>
      )}
      {known && values && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
          className="space-y-3"
        >
          <Toggle
            id={`${id}-enabled`}
            checked={values.enabled}
            onChange={(enabled) => change({ enabled })}
            disabled={foreign || busy || working}
            label={t("telegramAdmin.enabled")}
          />
          <FormField
            label={t("telegramAdmin.userId")}
            htmlFor={id}
            hint={t("telegramAdmin.userHint")}
          >
            <TextInput
              id={id}
              value={values.userId}
              inputMode="numeric"
              maxLength={16}
              autoComplete="off"
              disabled={foreign || busy || working}
              onChange={(event) => change({ userId: event.target.value })}
            />
          </FormField>
          {!targetEnabled && <p className="text-warning">{t("telegramAdmin.channelDisabled")}</p>}
          {!mode.mutationsAllowed || !runtime.normal ? (
            <p className="text-meta">{t("telegramAdmin.modeBlocked")}</p>
          ) : null}
          {(conflict || saved?.revision !== query.data?.revision) && (
            <p role="alert" className="text-warning">
              {t("telegramAdmin.conflict")}{" "}
              <Button
                type="button"
                disabled={!known || busy}
                onClick={() => {
                  if (query.data) {
                    setBaseline(query.data);
                    setConflict(false);
                  }
                }}
              >
                {t("telegramAdmin.rebase")}
              </Button>
            </p>
          )}
          <DirtyFormActions
            dirty={dirty}
            busy={busy}
            label={t("telegramAdmin.title")}
            cancel={dirty}
            onCancel={() => {
              setDraft(null);
              setBaseline(null);
              setConflict(false);
            }}
          >
            <Button type="submit" disabled={!canSave}>
              {busy ? t("common.loading") : t("telegramAdmin.save")}
            </Button>
          </DirtyFormActions>
        </form>
      )}
      {save.isError && <QueryErrorState error={save.error} />}
      {write.uncertain && (
        <p role="alert" className="text-warning">
          {t("settingsPanels.uncertain")}
        </p>
      )}
      {savedNotice && <p role="status">{t("telegramAdmin.saved")}</p>}
      <Button
        type="button"
        disabled={query.isFetching || busy || !current()}
        onClick={() => void query.refetch()}
      >
        {t("telegramAdmin.read")}
      </Button>
      {job && current() && (
        <JobFeedback
          jobId={job}
          label={t("telegramAdmin.setup")}
          refreshKey="telegram-admin-actions"
        />
      )}
    </div>
  );
}
