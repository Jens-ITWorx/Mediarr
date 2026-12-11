import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { mixedReadScope, isCurrentMixedReadScope, useSession } from "../auth.js";
import { api, ApiRequestError, isDefinitiveRefusal, isOfflineMutation } from "../lib/api.js";
import {
  downloadMovePath,
  readDownloadMoveFolders,
  readDownloadMoveReceipt,
  readDownloadMoveReview,
  readDownloadMoveRoots,
  settleDownloadMoveFlow,
  type DownloadMoveFlow,
  type DownloadMovePreview,
  type DownloadMoveReceipt,
  type DownloadMoveTarget,
} from "../lib/download-move-completed.js";
import { createRequestId } from "../lib/request-id.js";
import { formatDateTime } from "../lib/format.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";
import { confirmAction } from "./ConfirmHost.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { Button, FormField, QueryErrorState, SelectInput } from "./ui/index.js";
type Props = { clientId: string; externalId: string; parentReady: () => boolean };
export function DownloadMoveCompleted(props: Props) {
  const session = useSession(),
    scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (
    !scope ||
    session.data?.user.role !== "admin" ||
    !downloadMovePath(props.clientId, props.externalId)
  )
    return null;
  return (
    <CurrentDownloadMoveCompleted
      key={JSON.stringify([props.clientId, props.externalId, ...scope])}
      {...props}
      scope={scope}
    />
  );
}
export function DownloadMoveReceiptFacts({ receipt }: { receipt: DownloadMoveReceipt }) {
  return (
    <div className="space-y-2 text-meta">
      <p
        role="status"
        className={receipt.outcome === "outcome-unknown" ? "text-warning" : "text-ink"}
      >
        {t(`downloadMove.outcome.${receipt.outcome}`)}
      </p>
      <p>
        {t(
          receipt.confirmedNativeState
            ? "downloadMove.nativeStateConfirmed"
            : "downloadMove.nativeStateUnknown"
        )}
      </p>
      <p className="text-ink-3">{t("downloadMove.bytesUnknown")}</p>
      {receipt.outcome === "outcome-unknown" && (
        <p className="text-warning">{t("downloadMove.noRetry")}</p>
      )}
    </div>
  );
}
function CurrentDownloadMoveCompleted({
  clientId,
  externalId,
  parentReady,
  scope,
}: Props & { scope: readonly [string, boolean] }) {
  const qc = useQueryClient(),
    id = useId(),
    path = downloadMovePath(clientId, externalId)!,
    parent = useRef(parentReady),
    alive = useRef(true),
    controller = useRef<AbortController | null>(null),
    lock = useRef(false),
    token = useRef<string | null>(null),
    requestRef = useRef<{
      reviewToken: string;
      expectedRevision: string;
      operationId: string;
      mode: DownloadMoveReceipt["mode"];
    } | null>(null),
    mode = useObserveMode(),
    write = useSettingsWrite(`download-move-completed:${clientId}:${externalId}`);
  parent.current = parentReady;
  const [intent, setIntent] = useState<"" | "set" | "disable">(""),
    [rootId, setRootId] = useState(""),
    [relative, setRelative] = useState(""),
    [offsets, setOffsets] = useState([0]),
    [target, setTarget] = useState<DownloadMoveTarget | null>(null),
    [preview, setPreview] = useState<Omit<DownloadMovePreview, "reviewToken"> | null>(null),
    [expired, setExpired] = useState(false),
    [reading, setReading] = useState(false),
    [failed, setFailed] = useState(false),
    [confirming, setConfirming] = useState(false),
    [receiptFailed, setReceiptFailed] = useState(false);
  const liveWrite = useRef(false);
  liveWrite.current = mode.mutationsAllowed && write.readReady;
  const current = () =>
    alive.current &&
    parent.current() &&
    isCurrentMixedReadScope(qc, scope) &&
    qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin" &&
    qc.getQueryState(["session"])?.fetchStatus === "idle" &&
    !qc.getQueryState(["session"])?.isInvalidated;
  const flowKey = ["download-move-flow", clientId, externalId, ...scope, "admin"],
    readReady = current(),
    offset = offsets.at(-1) ?? 0;
  const flow = useQuery<DownloadMoveFlow>({
    queryKey: flowKey,
    queryFn: async () => null,
    enabled: false,
    initialData: null,
    staleTime: Infinity,
    gcTime: Infinity,
  });
  const rootsKey = ["download-move-roots", clientId, externalId, ...scope];
  const roots = useQuery({
    queryKey: rootsKey,
    enabled: readReady,
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error();
      const value = readDownloadMoveRoots(await api<unknown>(`${path}/roots`, { signal }));
      signal.throwIfAborted();
      if (!current() || !value) throw new Error();
      return value;
    },
  });
  const selectedRoot =
    readReady && roots.isSuccess && !roots.isFetching
      ? roots.data.roots.find((root) => root.id === rootId)
      : undefined;
  const folderKey = [
    "download-move-folders",
    clientId,
    externalId,
    rootId,
    relative,
    offset,
    ...scope,
  ];
  const folders = useQuery({
    queryKey: folderKey,
    enabled: readReady && !!selectedRoot && intent === "set",
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      if (!current() || !selectedRoot) throw new Error();
      const query = new URLSearchParams({ rootId, relativePath: relative, offset: String(offset) });
      const value = readDownloadMoveFolders(
        await api<unknown>(`${path}/folders?${query}`, { signal }),
        rootId,
        relative,
        offset
      );
      signal.throwIfAborted();
      if (!current() || !value) throw new Error();
      return value;
    },
  });
  const rootKnown = () => {
    const state = qc.getQueryState(rootsKey);
    return (
      current() &&
      state?.status === "success" &&
      !state.isInvalidated &&
      state.fetchStatus === "idle" &&
      qc.getQueryData<NonNullable<ReturnType<typeof readDownloadMoveRoots>>>(rootsKey)
        ?.allowTargets === true
    );
  };
  const folderKnown = () => {
    const state = qc.getQueryState(folderKey);
    return (
      rootKnown() &&
      selectedRoot !== undefined &&
      state?.status === "success" &&
      !state.isInvalidated &&
      state.fetchStatus === "idle" &&
      folders.data?.selectable === true
    );
  };
  const settle = (operationId: string, next: DownloadMoveFlow) =>
    qc.setQueryData<DownloadMoveFlow>(flowKey, (old) =>
      settleDownloadMoveFlow(old, operationId, next)
    );
  const save = useMutation({
    retry: false,
    mutationFn: async () => {
      const request = requestRef.current;
      requestRef.current = null;
      const prior = qc.getQueryData<DownloadMoveFlow>(flowKey);
      if (
        !request ||
        !current() ||
        !rootKnown() ||
        !liveWrite.current ||
        write.uncertain ||
        prior?.stage === "pending" ||
        prior?.stage === "uncertain" ||
        !preview ||
        preview.state !== "ready" ||
        preview.revision !== request.expectedRevision ||
        Date.parse(preview.expiresAt ?? "") <= Date.now() ||
        isOfflineMutation({ method: "PUT" })
      )
        throw new Error();
      const pending: DownloadMoveFlow = {
        operationId: request.operationId,
        stage: "pending",
        mode: request.mode,
      };
      qc.setQueryData<DownloadMoveFlow>(flowKey, () => pending);
      const operationAbort = new AbortController();
      const timeout = setTimeout(() => operationAbort.abort(), 45000);
      try {
        return await write.request(
          path,
          {
            method: "PUT",
            signal: operationAbort.signal,
            body: JSON.stringify({
              reviewToken: request.reviewToken,
              expectedRevision: request.expectedRevision,
              operationId: request.operationId,
              confirmed: true,
            }),
          },
          (value): value is DownloadMoveReceipt =>
            readDownloadMoveReceipt(
              value,
              clientId,
              externalId,
              request.operationId,
              request.mode
            ) !== null
        );
      } catch (error) {
        const refused =
          error instanceof ApiRequestError &&
          isDefinitiveRefusal(error.status, error.apiError, true);
        settle(
          request.operationId,
          refused
            ? null
            : { operationId: request.operationId, stage: "uncertain", mode: request.mode }
        );
        throw error;
      } finally {
        clearTimeout(timeout);
      }
    },
    onSuccess: (receipt) => {
      settle(receipt.operationId, {
        operationId: receipt.operationId,
        stage: receipt.outcome === "outcome-unknown" ? "uncertain" : "settled",
        mode: receipt.mode,
        receipt,
      });
      if (current()) {
        setPreview(null);
        setIntent("");
        setTarget(null);
        token.current = null;
        void qc.invalidateQueries({ queryKey: ["downloads"] });
        void qc.invalidateQueries({ queryKey: ["torrent", clientId, externalId] });
      }
    },
    onSettled: () => {
      lock.current = false;
    },
  });
  const uncertain = flow.data?.stage === "uncertain" || write.uncertain,
    busy =
      reading || confirming || save.isPending || write.pending || flow.data?.stage === "pending";
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      controller.current?.abort();
      token.current = null;
      requestRef.current = null;
    };
  }, []);
  useEffect(() => {
    if (!readReady) {
      controller.current?.abort();
      token.current = null;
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
  function clear() {
    token.current = null;
    setPreview(null);
    setExpired(false);
    setFailed(false);
    save.reset();
  }
  function navigate(next: string) {
    if (busy || uncertain || lock.current) return;
    clear();
    setTarget(null);
    setRelative(next.replace(/\\/g, "/"));
    setOffsets([0]);
  }
  async function review() {
    if (
      busy ||
      uncertain ||
      lock.current ||
      !rootKnown() ||
      !intent ||
      (intent === "set" && !target)
    )
      return;
    clear();
    lock.current = true;
    setReading(true);
    const abort = new AbortController();
    controller.current = abort;
    const timer = setTimeout(() => abort.abort(), 30000);
    try {
      const enabled = intent === "set",
        destination = enabled ? target : null;
      const value = readDownloadMoveReview(
        await api<unknown>(`${path}/preview`, {
          method: "POST",
          body: JSON.stringify({ enabled, target: destination }),
          signal: abort.signal,
        }),
        clientId,
        externalId,
        enabled,
        destination
      );
      abort.signal.throwIfAborted();
      if (!current() || !rootKnown() || !value) throw new Error();
      const { reviewToken, ...view } = value;
      token.current = reviewToken;
      setPreview(view);
    } catch {
      if (alive.current && controller.current === abort) setFailed(true);
    } finally {
      clearTimeout(timer);
      if (alive.current && controller.current === abort) {
        controller.current = null;
        setReading(false);
        lock.current = false;
      }
    }
  }
  async function apply() {
    if (
      busy ||
      uncertain ||
      lock.current ||
      !rootKnown() ||
      !liveWrite.current ||
      !preview ||
      preview.state !== "ready" ||
      !preview.mode ||
      !preview.revision ||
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
        !(await confirmAction(
          t(
            preview.effect === "move-completed-data-now"
              ? "downloadMove.confirmNow"
              : "downloadMove.confirmFuture"
          ),
          { confirmLabel: t("downloadMove.apply") }
        ))
      )
        return;
      if (
        !current() ||
        !rootKnown() ||
        !liveWrite.current ||
        !token.current ||
        Date.parse(preview.expiresAt ?? "") <= Date.now()
      )
        return;
      requestRef.current = {
        reviewToken: token.current,
        expectedRevision: preview.revision,
        operationId: createRequestId(),
        mode: preview.mode,
      };
      token.current = null;
      setExpired(true);
      issued = true;
      save.mutate();
    } finally {
      if (!issued) lock.current = false;
      setConfirming(false);
    }
  }
  async function readReceipt() {
    const prior = qc.getQueryData<DownloadMoveFlow>(flowKey);
    if (!current() || busy || lock.current || !prior) return;
    lock.current = true;
    setReading(true);
    setReceiptFailed(false);
    const abort = new AbortController();
    controller.current = abort;
    const timer = setTimeout(() => abort.abort(), 15000);
    try {
      const value = readDownloadMoveReceipt(
        await api<unknown>(`${path}/operations/${encodeURIComponent(prior.operationId)}`, {
          signal: abort.signal,
        }),
        clientId,
        externalId,
        prior.operationId,
        prior.mode
      );
      abort.signal.throwIfAborted();
      if (!current() || !value) throw new Error();
      settle(prior.operationId, {
        operationId: prior.operationId,
        stage: value.outcome === "outcome-unknown" ? "uncertain" : "settled",
        mode: value.mode,
        receipt: value,
      });
    } catch {
      if (alive.current && controller.current === abort) setReceiptFailed(true);
    } finally {
      clearTimeout(timer);
      if (alive.current && controller.current === abort) {
        controller.current = null;
        lock.current = false;
        setReading(false);
      }
    }
  }
  return (
    <section className="space-y-3 border-t border-rule pt-3">
      <h4 className="text-ui font-medium">{t("downloadMove.title")}</h4>
      <p className="text-meta text-ink-3">{t("downloadMove.scope")}</p>
      {!readReady && (
        <p role="status" className="text-warning">
          {t("downloadMove.parentRequired")}
        </p>
      )}
      {roots.isFetching && <p role="status">{t("common.loading")}</p>}
      {roots.isError && (
        <QueryErrorState
          error={null}
          code="DOWNLOAD-MOVE-ROOTS"
          onRetry={() => void roots.refetch()}
        />
      )}
      {readReady && roots.data?.allowTargets === false && (
        <p className="text-warning">{t("downloadMove.targetsDisabled")}</p>
      )}
      {readReady && roots.isSuccess && roots.data.roots.length === 0 && (
        <p>{t("downloadMove.noRoots")}</p>
      )}
      <FormField htmlFor={`${id}-intent`} label={t("downloadMove.intent")}>
        <SelectInput
          id={`${id}-intent`}
          value={intent}
          disabled={busy || uncertain || !rootKnown()}
          onChange={(event) => {
            if (lock.current) return;
            const value = event.target.value;
            if (value !== "" && value !== "set" && value !== "disable") return;
            clear();
            setTarget(null);
            setIntent(value);
          }}
        >
          <option value="">{t("downloadMove.chooseIntent")}</option>
          <option value="set">{t("downloadMove.set")}</option>
          <option value="disable">{t("downloadMove.disable")}</option>
        </SelectInput>
      </FormField>
      {intent === "set" && readReady && roots.isSuccess && (
        <>
          <FormField htmlFor={`${id}-root`} label={t("downloadMove.root")}>
            <SelectInput
              id={`${id}-root`}
              value={rootId}
              disabled={busy || uncertain || !rootKnown()}
              onChange={(event) => {
                if (lock.current) return;
                clear();
                setTarget(null);
                setRootId(event.target.value);
                setRelative("");
                setOffsets([0]);
              }}
            >
              <option value="">{t("downloadMove.chooseRoot")}</option>
              {roots.data.roots.map((root, index) => (
                <option key={root.id} value={root.id}>
                  {root.label ?? `${t(`downloadMove.rootKind.${root.kind}`)} ${index + 1}`} ·{" "}
                  {root.id}
                </option>
              ))}
            </SelectInput>
          </FormField>
          {selectedRoot && (
            <div className="space-y-2 rounded-control border border-rule p-3">
              <p className="break-words font-medium">{relative || t("downloadMove.rootFolder")}</p>
              <div className="flex flex-wrap gap-3">
                <Button
                  variant="ghost"
                  disabled={busy || uncertain || !relative || folders.isFetching}
                  onClick={() => {
                    if (folders.isSuccess && folders.data.parent !== null)
                      navigate(folders.data.parent);
                  }}
                >
                  {t("downloadMove.up")}
                </Button>
                <Button
                  variant="secondary"
                  disabled={busy || uncertain || !folderKnown()}
                  onClick={() => {
                    if (!folderKnown() || !folders.data) return;
                    clear();
                    setTarget({ rootId, relativePath: folders.data.relativePath });
                  }}
                >
                  {t("downloadMove.chooseFolder")}
                </Button>
              </div>
              {folders.isFetching && <p role="status">{t("common.loading")}</p>}
              {folders.isError && (
                <QueryErrorState
                  error={null}
                  code="DOWNLOAD-MOVE-FOLDERS"
                  onRetry={() => void folders.refetch()}
                />
              )}
              {readReady && folders.isSuccess && !folders.isFetching && (
                <>
                  {folders.data.blockedReason && (
                    <p className="text-warning">
                      {t(`downloadMove.reason.${folders.data.blockedReason}`)}
                    </p>
                  )}
                  <ul className="divide-y divide-rule">
                    {folders.data.entries.map((entry) => (
                      <li key={entry.relativePath}>
                        <Button
                          variant="ghost"
                          disabled={busy || uncertain}
                          className="min-h-11 w-full break-words py-2 text-left text-ui text-accent hover:underline disabled:opacity-50"
                          onClick={() => navigate(entry.relativePath)}
                        >
                          {entry.name}
                        </Button>
                      </li>
                    ))}
                  </ul>
                  {folders.data.entries.length === 0 && (
                    <p className="text-ink-3">{t("downloadMove.emptyPage")}</p>
                  )}
                  <div className="flex flex-wrap gap-3">
                    <Button
                      variant="ghost"
                      disabled={busy || uncertain || offsets.length === 1}
                      onClick={() => {
                        clear();
                        setTarget(null);
                        setOffsets((value) => value.slice(0, -1));
                      }}
                    >
                      {t("downloadMove.previous")}
                    </Button>
                    <Button
                      variant="ghost"
                      disabled={busy || uncertain || folders.data.nextOffset === null}
                      onClick={() => {
                        const next = folders.data?.nextOffset;
                        if (next !== null && next !== undefined) {
                          clear();
                          setTarget(null);
                          setOffsets((value) => [...value, next]);
                        }
                      }}
                    >
                      {t("downloadMove.more")}
                    </Button>
                  </div>
                </>
              )}
            </div>
          )}
          {target && (
            <p className="text-meta">
              {t("downloadMove.selected")}{" "}
              <span className="break-all">
                {target.rootId} / {target.relativePath || t("downloadMove.rootFolder")}
              </span>
            </p>
          )}
        </>
      )}
      <DirtyFormActions
        dirty={intent !== "" && flow.data?.stage !== "pending" && flow.data?.stage !== "uncertain"}
        busy={busy || uncertain}
        surface="nested-dialog"
        label={t("downloadMove.title")}
        revision={JSON.stringify([intent, target])}
        onCancel={() => {
          clear();
          setIntent("");
          setTarget(null);
        }}
        className="flex flex-wrap gap-3"
      >
        <Button
          variant="secondary"
          disabled={busy || uncertain || !rootKnown() || !intent || (intent === "set" && !target)}
          onClick={() => void review()}
        >
          {t(reading ? "downloadMove.reviewing" : "downloadMove.review")}
        </Button>
        {preview?.state === "ready" && (
          <Button
            disabled={
              busy || uncertain || expired || !token.current || !liveWrite.current || !rootKnown()
            }
            onClick={() => void apply()}
          >
            {t("downloadMove.apply")}
          </Button>
        )}
      </DirtyFormActions>
      {failed && <QueryErrorState error={null} code="DOWNLOAD-MOVE-REVIEW" />}
      {preview && readReady && (
        <div className="space-y-2 text-meta">
          {preview.state === "held" && preview.blockedReason ? (
            <p role="status" className="text-warning">
              {t(`downloadMove.reason.${preview.blockedReason}`)}
            </p>
          ) : (
            <>
              <p className="font-medium">
                {t(
                  preview.effect === "move-completed-data-now"
                    ? "downloadMove.effectNow"
                    : preview.enabled
                      ? "downloadMove.effectFuture"
                      : "downloadMove.effectDisable"
                )}
              </p>
              {preview.proof && <p className="text-ink-3">{t("downloadMove.proof")}</p>}
              {preview.expiresAt && (
                <p>{t("downloadMove.expires", { at: formatDateTime(preview.expiresAt) })}</p>
              )}
            </>
          )}
        </div>
      )}
      {expired && preview && (
        <p role="status" className="text-warning">
          {t("downloadMove.expired")}
        </p>
      )}
      {!mode.mutationsAllowed && <p className="text-warning">{t("downloadMove.modeBlocked")}</p>}
      {save.isError && !uncertain && (
        <p role="alert" className="text-danger">
          {t("downloadMove.changed")}
        </p>
      )}
      {uncertain && (
        <p role="alert" className="text-warning">
          {t("downloadMove.noRetry")}
        </p>
      )}
      {flow.data && readReady && (
        <>
          {flow.data.stage === "pending" && <p role="status">{t("downloadMove.pending")}</p>}
          {flow.data.receipt && <DownloadMoveReceiptFacts receipt={flow.data.receipt} />}
          <Button variant="ghost" disabled={busy || !current()} onClick={() => void readReceipt()}>
            {t("downloadMove.receipt")}
          </Button>
        </>
      )}
      {receiptFailed && <QueryErrorState error={null} code="DOWNLOAD-MOVE-RECEIPT" />}
    </section>
  );
}
