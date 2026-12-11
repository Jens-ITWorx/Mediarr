import { useEffect, useId, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SessionResponse } from "@mediarr/contracts";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { formatDateTime, formatNumber } from "../lib/format.js";
import { useObserveMode } from "../lib/observe-mode.js";
import {
  isReadingBindingSaved,
  readReadingBinding,
  readReadingConnections,
  readReadingProgress,
  validReadingItemId,
  type ReadingBindingSaved,
  type ReadingBindingView,
  type ReadingConnection,
  type ReadingProgress,
  type ReadingTarget,
} from "../lib/reading-progress.js";
import { t } from "../i18n/messages.js";
import { confirmAction } from "./ConfirmHost.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import {
  Button,
  ExactTime,
  FormField,
  QueryErrorState,
  SelectInput,
  TextInput,
} from "./ui/index.js";
import { z } from "zod";
export type CapturedReadingTarget = ReadingTarget & { scopeKey: string };
export function captureReadingTarget(
  target: ReadingTarget,
  session: SessionResponse | null | undefined
): CapturedReadingTarget | null {
  const scope = mixedReadScope(session);
  if (
    !scope ||
    !session?.user.role ||
    ![target.identityId, target.parentId, target.fileAssetId].every(
      (id) => z.uuid().safeParse(id).success
    )
  )
    return null;
  return { ...target, scopeKey: JSON.stringify([...scope, session.user.role]) };
}
export function ReadingProgressFacts({ value }: { value: ReadingProgress }) {
  const progress = value.progress;
  const reason =
    value.reasonCode === "binding-required"
      ? "readingProgress.bindingRequired"
      : value.reasonCode === "binding-needs-review"
        ? "readingProgress.bindingChanged"
        : value.reasonCode === "provider-progress-unavailable"
          ? "readingProgress.providerUnknown"
          : "readingProgress.unknownSource";
  return (
    <div className="mt-3 space-y-2 text-meta">
      <p className="text-ui font-medium">{t(`readingProgress.state.${progress.state}`)}</p>
      {progress.state !== "unknown" &&
        progress.pagesRead !== null &&
        progress.pagesTotal !== null && (
          <p>
            {t("readingProgress.position", {
              read: formatNumber(progress.pagesRead),
              total: formatNumber(progress.pagesTotal),
            })}
          </p>
        )}
      {progress.state !== "unknown" &&
        (progress.pagesRead === null || progress.pagesTotal === null) && (
          <p className="text-ink-3">{t("readingProgress.positionUnknown")}</p>
        )}
      <p className="text-ink-3">
        {t("readingProgress.observed")}{" "}
        <ExactTime at={progress.observedAt}>{formatDateTime(progress.observedAt)}</ExactTime>
        {progress.providerUpdatedAt && (
          <>
            {" "}
            · {t("readingProgress.providerUpdated")}{" "}
            <ExactTime at={progress.providerUpdatedAt}>
              {formatDateTime(progress.providerUpdatedAt)}
            </ExactTime>
          </>
        )}
      </p>
      <p className="text-ink-3">{t("readingProgress.scope")}</p>
      {value.reasonCode && (
        <>
          <p role="status" className="text-warning">
            {t(reason)}
          </p>
          <details className="text-ink-3">
            <summary className="min-h-11 cursor-pointer md:min-h-0">
              {t("readingProgress.reason")}
            </summary>
            <p>{value.reasonCode}</p>
          </details>
        </>
      )}
    </div>
  );
}
export function ReadingProgressDialog({
  target,
  readReady,
  isSourceCurrent,
  onClose,
}: {
  target: CapturedReadingTarget | null;
  readReady: boolean;
  isSourceCurrent: () => boolean;
  onClose: () => void;
}) {
  const session = useSession(),
    scope = mixedReadScope(session.isSuccess ? session.data : undefined),
    role = session.data?.user.role;
  if (
    !target ||
    !scope ||
    !role ||
    target.scopeKey !== JSON.stringify([...scope, role]) ||
    ![target.identityId, target.parentId, target.fileAssetId].every(
      (id) => z.uuid().safeParse(id).success
    )
  )
    return null;
  return (
    <CurrentReadingProgressDialog
      key={JSON.stringify([target.fileAssetId, ...scope, role])}
      target={target}
      scope={scope}
      role={role}
      readReady={readReady && session.fetchStatus === "idle"}
      isSourceCurrent={isSourceCurrent}
      onClose={onClose}
    />
  );
}
function CurrentReadingProgressDialog({
  target,
  scope,
  role,
  readReady,
  isSourceCurrent,
  onClose,
}: {
  target: CapturedReadingTarget;
  scope: readonly [string, boolean];
  role: string;
  readReady: boolean;
  isSourceCurrent: () => boolean;
  onClose: () => void;
}) {
  const qc = useQueryClient(),
    base = useId(),
    mode = useObserveMode(),
    write = useSettingsWrite("reading-progress-binding"),
    admin = role === "admin";
  const [integrationId, setIntegrationId] = useState(""),
    [remoteId, setRemoteId] = useState(""),
    [result, setResult] = useState<ReadingProgress | null>(null),
    [preview, setPreview] = useState<ReadingBindingView | null>(null),
    [reading, setReading] = useState(false),
    [failed, setFailed] = useState(false),
    [expired, setExpired] = useState(false),
    [confirming, setConfirming] = useState(false);
  const sourceReady = useRef(isSourceCurrent);
  sourceReady.current = isSourceCurrent;
  const controller = useRef<AbortController | null>(null),
    token = useRef<string | null>(null),
    lock = useRef(false),
    alive = useRef(true),
    ready = useRef(readReady),
    liveWrite = useRef(false),
    pendingSave = useRef<{ token: string; integrationId: string } | null>(null);
  ready.current = readReady;
  liveWrite.current = admin && mode.mutationsAllowed && write.readReady;
  const current = () =>
    alive.current &&
    ready.current &&
    sourceReady.current() &&
    isCurrentMixedReadScope(qc, scope) &&
    qc.getQueryState(["session"])?.fetchStatus === "idle" &&
    !qc.getQueryState(["session"])?.isInvalidated &&
    qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === role;
  const connectionsKey = ["reading-progress-connections", ...scope, role];
  const connections = useQuery({
    queryKey: connectionsKey,
    enabled: readReady,
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error();
      const response = readReadingConnections(
        await api<unknown>("/reading-progress/connections", { signal })
      );
      signal.throwIfAborted();
      if (!current() || !response) throw new Error();
      return response;
    },
  });
  const choices =
    current() && connections.isSuccess && !connections.isFetching
      ? connections.data.connections
      : null;
  const selected = choices?.find((connection) => connection.id === integrationId) ?? null;
  const known = (connection: ReadingConnection) => {
    const state = qc.getQueryState(connectionsKey),
      value =
        qc.getQueryData<NonNullable<ReturnType<typeof readReadingConnections>>>(connectionsKey);
    return (
      current() &&
      state?.status === "success" &&
      state.fetchStatus === "idle" &&
      !state.isInvalidated &&
      value?.connections.some((row) => row.id === connection.id && row.kind === connection.kind) ===
        true
    );
  };
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      controller.current?.abort();
      controller.current = null;
      token.current = null;
      pendingSave.current = null;
    };
  }, []);
  useEffect(() => {
    if (!readReady) {
      controller.current?.abort();
      token.current = null;
      setResult(null);
      setPreview(null);
    }
  }, [readReady]);
  useEffect(() => {
    if (!preview?.expiresAt) return;
    const timer = setTimeout(
      () => {
        token.current = null;
        setExpired(true);
      },
      Math.max(0, Date.parse(preview.expiresAt) - Date.now())
    );
    return () => clearTimeout(timer);
  }, [preview]);
  const save = useMutation({
    mutationFn: async () => {
      const request = pendingSave.current;
      pendingSave.current = null;
      if (
        !request ||
        !selected ||
        request.integrationId !== selected.id ||
        !known(selected) ||
        !liveWrite.current ||
        !preview ||
        preview.status !== "ready" ||
        Date.parse(preview.expiresAt ?? "") <= Date.now()
      )
        throw new Error();
      return write.request(
        `/integrations/${encodeURIComponent(request.integrationId)}/reading-progress-binding`,
        { method: "PUT", body: JSON.stringify({ previewToken: request.token }) },
        (value): value is ReadingBindingSaved =>
          isReadingBindingSaved(value, request.integrationId, target.fileAssetId)
      );
    },
    onSuccess: () => {
      token.current = null;
      setPreview(null);
      setResult(null);
      setRemoteId("");
    },
    onSettled: () => {
      lock.current = false;
    },
  });
  const busy = reading || save.isPending || write.pending || write.uncertain || confirming;
  function clear() {
    token.current = null;
    setResult(null);
    setPreview(null);
    setFailed(false);
    setExpired(false);
    save.reset();
  }
  async function load(review: boolean) {
    if (
      busy ||
      lock.current ||
      !selected ||
      !known(selected) ||
      (review && (!admin || !validReadingItemId(selected.kind, remoteId)))
    )
      return;
    clear();
    lock.current = true;
    const abort = new AbortController();
    controller.current = abort;
    setReading(true);
    const timeout = setTimeout(() => abort.abort(), 30_000);
    try {
      const value = await api<unknown>(
        `/integrations/${encodeURIComponent(selected.id)}/reading-progress/${review ? "preview" : "read"}`,
        {
          method: "POST",
          body: JSON.stringify({
            fileAssetId: target.fileAssetId,
            ...(review ? { remoteItemId: remoteId } : {}),
          }),
          signal: abort.signal,
        }
      );
      abort.signal.throwIfAborted();
      if (!known(selected)) throw new Error();
      if (review) {
        const parsed = readReadingBinding(value, selected, target);
        if (!parsed) throw new Error();
        const { previewToken, ...view } = parsed;
        token.current = previewToken;
        setPreview(view);
        setExpired(false);
      } else {
        const parsed = readReadingProgress(value, selected, target);
        if (!parsed) throw new Error();
        setResult(parsed);
      }
    } catch {
      if (alive.current && controller.current === abort) setFailed(true);
    } finally {
      clearTimeout(timeout);
      if (alive.current && controller.current === abort) {
        controller.current = null;
        setReading(false);
        lock.current = false;
      }
    }
  }
  async function bind() {
    if (
      busy ||
      lock.current ||
      !selected ||
      !known(selected) ||
      !liveWrite.current ||
      !preview ||
      preview.status !== "ready" ||
      !token.current ||
      expired ||
      Date.parse(preview.expiresAt ?? "") <= Date.now()
    )
      return;
    lock.current = true;
    setConfirming(true);
    let issued = false;
    try {
      if (
        !(await confirmAction(t("readingProgress.confirm"), {
          confirmLabel: t("readingProgress.saveBinding"),
        }))
      )
        return;
      if (
        !known(selected) ||
        !liveWrite.current ||
        !token.current ||
        Date.parse(preview.expiresAt ?? "") <= Date.now()
      )
        return;
      pendingSave.current = { token: token.current, integrationId: selected.id };
      token.current = null;
      setExpired(true);
      issued = true;
      save.mutate();
    } finally {
      if (!issued) lock.current = false;
      setConfirming(false);
    }
  }
  const close = () => {
    if (save.isPending || write.pending || write.uncertain) return;
    controller.current?.abort();
    controller.current = null;
    token.current = null;
    setPreview(null);
    setResult(null);
    onClose();
  };
  return (
    <WorkspaceDialog
      open
      title={
        current()
          ? t("readingProgress.title", { title: target.title })
          : t("readingProgress.genericTitle")
      }
      description={t("readingProgress.intro")}
      onClose={close}
      closeDisabled={save.isPending || write.pending || write.uncertain}
      width="3xl"
      footer={
        <Button disabled={save.isPending || write.pending || write.uncertain} onClick={close}>
          {t("settings.client.close")}
        </Button>
      }
    >
      {!readReady && (
        <p role="status" className="text-meta text-warning">
          {t("readingProgress.parentRequired")}
        </p>
      )}
      {connections.isFetching && <p role="status">{t("common.loading")}</p>}
      {connections.isError && (
        <QueryErrorState
          error={null}
          code="READING-CONNECTIONS"
          onRetry={() => void connections.refetch()}
        />
      )}
      {choices?.length === 0 && (
        <p className="text-ui text-ink-3">{t("readingProgress.noConnections")}</p>
      )}
      {connections.isSuccess && connections.data.incomplete && (
        <p role="status" className="mt-2 text-meta text-warning">
          {t("readingProgress.connectionsIncomplete")}
        </p>
      )}
      {choices && (
        <FormField htmlFor={`${base}-connection`} label={t("readingProgress.connection")}>
          <SelectInput
            id={`${base}-connection`}
            value={integrationId}
            disabled={busy}
            onChange={(event) => {
              if (busy || lock.current) return;
              clear();
              setIntegrationId(event.target.value);
              setRemoteId("");
            }}
          >
            <option value="">{t("readingProgress.chooseConnection")}</option>
            {choices.map((connection) => (
              <option key={connection.id} value={connection.id}>
                {connection.name} · {connection.kind === "komga" ? "Komga" : "Kavita"}
              </option>
            ))}
          </SelectInput>
        </FormField>
      )}
      <Button
        className="mt-3"
        variant="secondary"
        disabled={busy || !selected || !known(selected)}
        onClick={() => void load(false)}
      >
        {t(reading ? "readingProgress.loading" : "readingProgress.read")}
      </Button>
      {failed && <QueryErrorState error={null} code="READING-PROGRESS" />}
      {current() && choices && result && <ReadingProgressFacts value={result} />}
      {admin && (
        <details className="mt-4 rounded-control border border-rule p-3">
          <summary className="min-h-11 cursor-pointer text-ui font-medium md:min-h-0">
            {t("readingProgress.bindingTitle")}
          </summary>
          <p className="mt-2 text-meta text-ink-3">{t("readingProgress.bindingScope")}</p>
          <p className="mt-2 text-meta text-ink-3">
            <Link to="/integrations" hash="reading-servers" className="text-accent underline">
              {t("readingProgress.configure")}
            </Link>
          </p>
          <FormField
            htmlFor={`${base}-remote`}
            label={
              selected?.kind === "kavita"
                ? t("readingProgress.kavitaId")
                : t("readingProgress.komgaId")
            }
          >
            <TextInput
              id={`${base}-remote`}
              value={remoteId}
              maxLength={128}
              autoComplete="off"
              disabled={busy || !selected || !current()}
              onChange={(event) => {
                if (busy || lock.current) return;
                clear();
                setRemoteId(event.target.value);
              }}
            />
          </FormField>
          <DirtyFormActions
            dirty={!!preview && preview.status === "ready" && !expired}
            busy={busy}
            surface="dialog"
            label={t("readingProgress.bindingTitle")}
            revision={preview?.expiresAt ?? remoteId}
            onCancel={clear}
            className="mt-3 flex flex-wrap gap-3"
          >
            <Button
              variant="secondary"
              disabled={
                busy ||
                !selected ||
                !known(selected) ||
                !validReadingItemId(selected.kind, remoteId)
              }
              onClick={() => void load(true)}
            >
              {t("readingProgress.previewBinding")}
            </Button>
            {preview?.status === "ready" && (
              <Button
                disabled={
                  busy ||
                  expired ||
                  !token.current ||
                  !selected ||
                  !known(selected) ||
                  !liveWrite.current
                }
                onClick={() => void bind()}
              >
                {t("readingProgress.saveBinding")}
              </Button>
            )}
          </DirtyFormActions>
          {preview && current() && choices && (
            <>
              <ReadingProgressFacts value={preview} />
              <p className="mt-2 text-meta text-ink-2">
                {t(
                  preview.status === "ready"
                    ? preview.existingRevision === null
                      ? "readingProgress.newBinding"
                      : "readingProgress.replaceBinding"
                    : "readingProgress.bindingUnknown"
                )}
              </p>
              {preview.expiresAt && (
                <p className="mt-1 text-meta text-ink-3">
                  {t("readingProgress.expires", { at: formatDateTime(preview.expiresAt) })}
                </p>
              )}
            </>
          )}
          {expired && preview && (
            <p role="status" className="mt-2 text-meta text-warning">
              {t("readingProgress.expired")}
            </p>
          )}
          {!mode.mutationsAllowed && (
            <p className="mt-2 text-meta text-warning">{t("readingProgress.modeBlocked")}</p>
          )}
        </details>
      )}
      {save.isError && (
        <p role="alert" className="mt-3 text-danger">
          {t(
            write.uncertain
              ? "settingsPanels.uncertain"
              : save.error instanceof ApiRequestError && save.error.status === 409
                ? "readingProgress.changed"
                : "readingProgress.saveFailed"
          )}
        </p>
      )}
      {save.isSuccess && current() && (
        <p role="status" className="mt-3 text-ui">
          {t("readingProgress.saved")}
        </p>
      )}
    </WorkspaceDialog>
  );
}
